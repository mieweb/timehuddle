/**
 * Redmine account linking.
 *
 * A TimeHuddle user links their personal Redmine account by pasting their API
 * key. We validate it against `GET /users/current.json`, then store one
 * `redmine_links` row per user with the key encrypted at rest. The key is never
 * returned to the client or logged.
 *
 * Any Redmine account can be linked to any TimeHuddle account: the key alone
 * identifies the Redmine user, so there is no email matching or admin step.
 */
import { randomUUID } from 'node:crypto';

import { Meteor } from 'meteor/meteor';
import { Mongo } from 'meteor/mongo';
import { ObjectId } from 'mongodb';

import {
  ClockEvents,
  DUPLICATE_KEY_ERROR_CODE,
  RedmineLinks,
  Teams,
  Timers,
  WorkItems,
  isObjectIdHex,
  rawDb,
} from './collections';
import { requireIdentity } from './auth-bridge';
import {
  createTimeEntry,
  findRecentBillable,
  getCurrentUser,
  getTimeEntry,
  isRedmineBudgetExhausted,
  isRedmineTimeout,
  listIssuesByIds,
  listOwnTimeEntries,
  customRedmineUrlAllowed,
  linkedRedmineBaseUrl,
  normalizeRedmineUrl,
  onDefaultRedmine,
  optionalRedmineBaseUrl,
  redmineUrlRefusal,
} from './redmine-client';
import { encryptSecret, envKey } from './redmine-crypto';
import {
  findRedmineAccount,
  requireRedmineAccount,
  tooManyRedmineRequests,
} from './redmine-account';
import { toStatus } from './redmine-status';
import {
  getActivitiesByProject,
  getActivitiesForUser,
  pickDefaultActivity,
} from './redmine-activities';
import {
  billableByIssue,
  hasValue,
  isAllowedBillable,
  isBillableLookupIncomplete,
  isBillableValue,
  sameBillable,
  withCopiedChoices,
} from './redmine-billable';
import { billableDefinition, forgetBillableReads } from './redmine-billable-field';
import { bustUserCaches, createUserTtlCache } from './redmine-cache';
import { createRateLimiter } from './rate-limit';
import { removeUserIssuePrefs } from './redmine-prefs';
import {
  buildPushRows,
  hoursAgree,
  MAX_COMMENT_LENGTH,
  PUSH_COMMENT,
  loggedDaySeconds,
  sendableForTicketDay,
  unsentTotals,
} from './redmine-time-entries';
import {
  flagEntry,
  pushedEntryIdsFor,
  pushLedgerFor,
  recordDiscard,
  recordEntry,
} from './redmine-time-sync';
import { ticketDayKey } from './redmine-net-hours';
import { ROUNDING_STEPS, hostOf } from './ticket-ids';
import { HUDDLE, REDMINE, normalizeSource, refKey } from './ticket-refs';
import { redmineTicketDaysFor } from './timer-core';

/**
 * Count this call against `limiter` (see rate-limit.js), or refuse it with
 * `too-many-requests`. Every Redmine method that a client could call in a loop
 * is metered, because an unmetered loop there is an unmetered loop against Redmine.
 */
export function enforceRedmineLimit(limiter, userId) {
  const { allowed, retryAfterMs } = limiter.check(userId);
  if (!allowed) throw tooManyRedmineRequests(retryAfterMs);
}

/**
 * What one user may ask of the account and push methods below. Each
 * can reach Redmine, and none is called more than a few times a minute by a
 * person using the app, so one shared, generous bound covers them.
 */
export const accountLimiter = createRateLimiter({ limit: 60, windowMs: 60 * 1000 });

/**
 * Map a failed Redmine request onto the Meteor error the client expects.
 * A rejected key is actionable ("re-link in Settings"); a timeout is told as
 * one, so a slow Redmine is not mistaken for a misconfigured one; anything else
 * collapses to "unreachable". Timeouts keep the `unreachable` code, so callers
 * that branch on it need no change.
 *
 * Nothing is logged here. The failure is logged where it happens, in
 * `redmineRequest`, which knows what must stay out of the log.
 */
export function toRedmineMeteorError(err) {
  if (isRedmineBudgetExhausted(err)) return tooManyRedmineRequests();
  if (err?.status === 401 || err?.status === 403) {
    return new Meteor.Error('invalid-key', 'Your Redmine API key was rejected.');
  }
  if (isRedmineTimeout(err)) {
    return new Meteor.Error(
      'unreachable',
      'Redmine took too long to respond. Try again in a moment.',
    );
  }
  return new Meteor.Error(
    'unreachable',
    'Could not reach Redmine. Check the server URL and that the REST API is enabled.',
  );
}

// Enforce the "one link per user" invariant at the storage layer so concurrent
// first-time `redmine.connect` calls can't both insert (Mongo `_id` uniqueness
// alone doesn't guard the `userId` upsert key). Mirrors the unique-index pattern
// in org-helpers.js used for the same concurrent-upsert race.
Meteor.startup(async () => {
  try {
    await RedmineLinks.createIndexAsync(
      { userId: 1 },
      { unique: true, name: 'unique_redmine_link_user' },
    );
  } catch (error) {
    console.error('[redmine] failed to create unique userId index:', error);
  }
});

// Redmine is on when a base URL is set, and every personal key is encrypted with
// REDMINE_ENCRYPTION_KEY. Without it the first connect fails with a 500, so refuse
// to boot instead.
Meteor.startup(() => {
  if (optionalRedmineBaseUrl() && !process.env.REDMINE_ENCRYPTION_KEY) {
    throw new Error('REDMINE_BASE_URL is set but REDMINE_ENCRYPTION_KEY is not.');
  }
});

/**
 * The caller's connection status, plus what Settings needs to offer a custom
 * Redmine URL: whether the deployment allows one, and the server default to
 * prefill it with.
 */
function statusFor(link) {
  return {
    ...toStatus(link, link ? linkedRedmineBaseUrl(link.baseUrl) : null),
    customUrlAllowed: customRedmineUrlAllowed(),
    defaultBaseUrl: optionalRedmineBaseUrl(),
  };
}

/**
 * The instance a `redmine.connect` call links to: the requested URL when custom
 * URLs are allowed and one was sent, otherwise the server's.
 */
function requestedBaseUrl(rawBaseUrl) {
  if (!customRedmineUrlAllowed() || rawBaseUrl == null || rawBaseUrl === '') {
    const fallback = optionalRedmineBaseUrl();
    if (!fallback) {
      throw new Meteor.Error(
        'not-configured',
        'This TimeHuddle has no Redmine server set up. Whoever runs it needs to set REDMINE_BASE_URL.',
      );
    }
    return fallback;
  }
  const baseUrl = normalizeRedmineUrl(rawBaseUrl);
  if (!baseUrl) {
    throw new Meteor.Error('bad-request', 'Enter the Redmine URL as http(s)://host[/path].');
  }
  // Refused at link time as well as per request, so a user who cannot be served
  // is told why while they are looking at the field, rather than meeting
  // "Redmine is unreachable" on the Tickets page later.
  const refusal = redmineUrlRefusal(baseUrl);
  if (refusal) throw new Meteor.Error('bad-request', `${refusal}.`);
  return baseUrl;
}

/** Whether the caller is clocked in (their main clock has an open shift). */
async function hasOpenShift(userId) {
  return Boolean(await ClockEvents.findOneAsync({ userId, endTime: null }));
}

/**
 * Whether the caller is idle enough to push.
 *
 * Both halves matter. An open shift means the day is not finished, and a
 * running ticket session has no final duration — entries are create-only, so
 * either would write a partial total that can never be corrected.
 */
async function isIdleForPush(userId) {
  if (await hasOpenShift(userId)) return false;
  const runningTimer = await Timers.findOneAsync({ userId, endTime: null });
  return !runningTimer;
}

/**
 * A lock not renewed for this long is treated as abandoned (a crashed push). A
 * running push renews it before every entry, and one entry is two requests with
 * an 8-second timeout each, so a live push never comes near it.
 */
const PUSH_LOCK_STALE_MS = 2 * 60 * 1000;

/**
 * Claim the caller's push lock, returning the owner token that renews and
 * releases it, or null if a push is already running.
 *
 * A ticket-day may take several entries, so the storage layer does not reject
 * a second one. Without this, two tabs pressing Send together would both
 * compute the same unsent time and both create an entry for it. The claim is a
 * single atomic update on the caller's `redmine_links` row, so exactly one of
 * two concurrent pushes wins.
 */
async function acquirePushLock(userId) {
  const now = new Date();
  const owner = randomUUID();
  const claimed = await RedmineLinks.updateAsync(
    {
      userId,
      $or: [
        { pushingSince: null },
        { pushingSince: { $exists: false } },
        { pushingSince: { $lt: new Date(now.getTime() - PUSH_LOCK_STALE_MS) } },
      ],
    },
    { $set: { pushingSince: now, pushLockOwner: owner } },
  );
  return claimed === 1 ? owner : null;
}

/**
 * Extend the lease, or return false when this push no longer holds the lock.
 * Matched on the owner token, so a push that lost its lock cannot extend — or,
 * in `releasePushLock`, clear — the one that took over.
 */
async function renewPushLock(userId, owner) {
  const renewed = await RedmineLinks.updateAsync(
    { userId, pushLockOwner: owner },
    { $set: { pushingSince: new Date() } },
  );
  return renewed === 1;
}

function releasePushLock(userId, owner) {
  return RedmineLinks.updateAsync(
    { userId, pushLockOwner: owner },
    { $set: { pushingSince: null, pushLockOwner: null } },
  );
}

/**
 * Run `work` holding the caller's push lock, or refuse with `push-in-progress`.
 * `work` is handed a `stillHeld()` to call before each write to Redmine.
 */
export async function withPushLock(userId, work) {
  const owner = await acquirePushLock(userId);
  if (!owner) {
    throw new Meteor.Error(
      'push-in-progress',
      'A push to Redmine is already running. Wait for it to finish, then try again.',
    );
  }
  try {
    return await work(() => renewPushLock(userId, owner));
  } finally {
    await releasePushLock(userId, owner);
  }
}

/**
 * The caller's ticket-days with time that has been neither sent nor discarded.
 * Local data only: nothing is read from Redmine. `only` is one ticket-day,
 * `{ ticketId, date }`: that day alone is read, not the user's whole history.
 */
async function unsentTicketDays(userId, account, only) {
  const totals = await redmineTicketDaysFor(userId, {
    includeLinked: onDefaultRedmine(account),
    only,
  });
  if (!totals.length) return [];
  const [ledger, steps] = await Promise.all([
    pushLedgerFor(userId, only),
    roundingStepsFor(totals, account),
  ]);
  return unsentTotals(totals, ledger, steps);
}

const objectIds = (ids) =>
  [...new Set(ids.filter(isObjectIdHex))].map((id) => new Mongo.ObjectID(id));

/**
 * The minutes each ticket-day rounds up to: the rounding its organization set
 * on the user's Redmine server, found through the team of the shift the day's
 * latest session ran in. A day with no shift on record, or a server with no
 * rounding, is left out and goes exact.
 */
export async function roundingStepsFor(totals, account) {
  const stepByShift = await roundingStepByShift(
    totals.map((total) => total.clockEventId),
    account,
  );
  const steps = new Map();
  for (const total of totals) {
    const step = stepByShift.get(total.clockEventId);
    if (step) steps.set(ticketDayKey(total.ticketId, total.date), step);
  }
  return steps;
}

/**
 * The minutes each shift's time rounds up to on the user's Redmine server, by
 * shift id: the rounding the organization of the shift's team set. A shift with
 * no such rounding has no entry and goes exact.
 */
export async function roundingStepByShift(clockEventIds, account) {
  const host = hostOf(account.baseUrl);
  const shiftIds = objectIds(clockEventIds);
  if (!host || !shiftIds.length) return new Map();
  const shifts = await ClockEvents.find(
    { _id: { $in: shiftIds } },
    { fields: { teamId: 1 } },
  ).fetchAsync();
  const teamIds = objectIds(shifts.map((shift) => shift.teamId));
  const teams = teamIds.length
    ? await Teams.find({ _id: { $in: teamIds } }, { fields: { orgId: 1 } }).fetchAsync()
    : [];
  const orgIds = [...new Set(teams.map((team) => team.orgId).filter(isObjectIdHex))];
  const orgs = orgIds.length
    ? await rawDb()
        .collection('organizations')
        .find({ _id: { $in: orgIds.map((id) => new ObjectId(id)) } })
        .project({ sourcePrefixes: 1 })
        .toArray()
    : [];
  const stepByOrg = new Map(
    orgs.map((org) => {
      const server = (org.sourcePrefixes ?? []).find((entry) => entry.host === host);
      return [org._id.toHexString(), ROUNDING_STEPS[server?.rounding]];
    }),
  );
  const orgByTeam = new Map(teams.map((team) => [team._id.toHexString(), team.orgId]));
  const steps = new Map();
  for (const shift of shifts) {
    const step = stepByOrg.get(orgByTeam.get(shift.teamId));
    if (step) steps.set(shift._id.toHexString(), step);
  }
  return steps;
}

/**
 * Each Redmine issue's logged time as it goes to Redmine, in seconds by issue
 * id: every day's total, linked time included, less what was marked "Never
 * send", rounded up to the step its organization set for the user's server, as
 * a send rounds it. A day with no rounding counts as it is. Time a session
 * time log sent (#981) counts as the minutes it logged. Only issues in
 * `issueIds` are returned.
 */
export async function roundedIssueSeconds(userId, issueIds) {
  const account = await findRedmineAccount(userId);
  if (!account || !issueIds.length) return new Map();
  const wanted = new Set(issueIds.map(String));
  const totals = (
    await redmineTicketDaysFor(userId, { includeLinked: onDefaultRedmine(account) })
  ).filter((total) => wanted.has(String(total.ticketId)));
  const [steps, ledger] = await Promise.all([
    roundingStepsFor(totals, account),
    pushLedgerFor(userId),
  ]);
  const byIssue = new Map();
  for (const total of totals) {
    const key = ticketDayKey(total.ticketId, total.date);
    const held = ledger.get(key);
    const seconds = loggedDaySeconds(
      total.seconds,
      held?.discardedSeconds ?? 0,
      steps.get(key),
      held && sumSessions(held.sessions.values()),
    );
    byIssue.set(String(total.ticketId), (byIssue.get(String(total.ticketId)) ?? 0) + seconds);
  }
  return byIssue;
}

/** What session time logs sent for a day, all tickets together. */
function sumSessions(sends) {
  let seconds = 0;
  let minutes = 0;
  for (const sent of sends) {
    seconds += sent.seconds;
    minutes += sent.minutes;
  }
  return { seconds, minutes };
}

/**
 * How much a send changes TimeHuddle tickets' logged time, in seconds by ticket
 * id: the part of each day that went to a linked Redmine issue counts as that
 * issue gets it, less what was marked "Never send" and rounded up to the step
 * its organization set (#916). Added to the ticket's exact time, so it is
 * negative when time was kept from Redmine. Nothing for a ticket with no
 * linked time.
 */
export async function linkedSendAdjustment(userId, ticketIds) {
  const account = await findRedmineAccount(userId);
  // As the send: a link names an issue on the default Redmine only.
  if (!account || !onDefaultRedmine(account) || !ticketIds.length) return new Map();
  const items = await rawDb()
    .collection('workitems')
    .find(
      { userId, ticketId: { $in: ticketIds }, source: { $in: ['huddle', null] } },
      { projection: { ticketId: 1 } },
    )
    .toArray();
  if (!items.length) return new Map();
  const ticketByItem = new Map(items.map((item) => [item._id.toHexString(), item.ticketId]));
  const days = await rawDb()
    .collection('timers')
    .aggregate([
      {
        $match: {
          userId,
          workItemId: { $in: [...ticketByItem.keys()] },
          redmineIssueId: { $type: 'string' },
          endTime: { $ne: null },
        },
      },
      { $sort: { endTime: 1 } },
      {
        $group: {
          _id: { workItemId: '$workItemId', date: '$date', issueId: '$redmineIssueId' },
          seconds: { $sum: '$durationSeconds' },
          clockEventId: { $last: '$clockEventId' },
        },
      },
    ])
    .toArray();
  const totals = days.map((day) => ({
    ticketId: ticketByItem.get(day._id.workItemId),
    issueId: day._id.issueId,
    date: day._id.date,
    seconds: day.seconds,
    clockEventId: day.clockEventId,
  }));
  const [steps, ledger] = await Promise.all([
    roundingStepsFor(totals, account),
    pushLedgerFor(userId),
  ]);
  // "Never send" is kept per issue-day; tickets sharing that issue-day share it.
  const discardLeft = new Map();
  const adjustment = new Map();
  for (const total of totals) {
    if (!(total.seconds > 0)) continue;
    const issueDay = ticketDayKey(total.issueId, total.date);
    if (!discardLeft.has(issueDay)) {
      discardLeft.set(issueDay, ledger.get(issueDay)?.discardedSeconds ?? 0);
    }
    const discarded = Math.min(total.seconds, discardLeft.get(issueDay));
    discardLeft.set(issueDay, discardLeft.get(issueDay) - discarded);
    const step = steps.get(ticketDayKey(total.ticketId, total.date));
    const sent = ledger.get(issueDay)?.sessions.get(refKey(HUDDLE, total.ticketId));
    const added = loggedDaySeconds(total.seconds, discarded, step, sent) - total.seconds;
    if (added) adjustment.set(total.ticketId, (adjustment.get(total.ticketId) ?? 0) + added);
  }
  return adjustment;
}

// The caller's own newest entries read for "logged in Redmine only": 5 pages of
// 100, kept five minutes (a send busts it, so its entry is not counted twice).
const OWN_ENTRY_PAGES = 5;
const OWN_ENTRY_PAGE_SIZE = 100;
const ownEntriesCache = createUserTtlCache(5 * 60 * 1000);

async function readOwnEntries(account) {
  const entries = [];
  for (let page = 0; page < OWN_ENTRY_PAGES; page += 1) {
    const rows = await listOwnTimeEntries(account, {
      limit: OWN_ENTRY_PAGE_SIZE,
      offset: page * OWN_ENTRY_PAGE_SIZE,
    });
    entries.push(...rows);
    if (rows.length < OWN_ENTRY_PAGE_SIZE) break;
  }
  return entries;
}

/**
 * The caller's own time in Redmine that this TimeHuddle did not send (logged
 * in Redmine itself, or sent by another TimeHuddle), in seconds by issue id,
 * out of their newest 500 entries, and the server it is on. Empty without an
 * account, or when Redmine cannot be read.
 */
export async function ownRedmineOnlyByIssue(userId) {
  try {
    const account = await findRedmineAccount(userId);
    if (!account) return { host: null, byIssue: new Map() };
    const [entries, pushed] = await Promise.all([
      ownEntriesCache.get(userId, 'own-entries', () => readOwnEntries(account)),
      pushedEntryIdsFor(userId),
    ]);
    const byIssue = new Map();
    for (const entry of entries) {
      if (!entry.issueId || pushed.has(entry.id)) continue;
      // Redmine keeps whole minutes but reports them as two-decimal hours.
      const seconds = Math.round(entry.hours * 60) * 60;
      byIssue.set(entry.issueId, (byIssue.get(entry.issueId) ?? 0) + seconds);
    }
    return { host: hostOf(account.baseUrl), byIssue };
  } catch {
    return { host: null, byIssue: new Map() };
  }
}

/**
 * Seconds of the caller's own Redmine time on one issue that this TimeHuddle
 * did not send; 0 for an issue on another server than their account's.
 *
 * @param {string|null} host the issue's server; null for the account's own
 */
export async function ownRedmineOnlySeconds(userId, issueId, host = null) {
  const own = await ownRedmineOnlyByIssue(userId);
  if (host && host !== own.host) return 0;
  return own.byIssue.get(String(issueId)) ?? 0;
}

/** The Redmine issue a timer session's time belongs to, as a string id, or null. */
async function redmineIssueOf(session, account) {
  // A link names an issue on the deployment's own Redmine (see `redmineStampFor`).
  if (session.redmineIssueId) return onDefaultRedmine(account) ? session.redmineIssueId : null;
  // `isValidId` also passes legacy Meteor ids, which `Mongo.ObjectID` throws on.
  if (!isObjectIdHex(session.workItemId)) return null;
  const workItem = await WorkItems.findOneAsync(new Mongo.ObjectID(session.workItemId), {
    fields: { source: 1, ticketId: 1 },
  });
  return normalizeSource(workItem?.source) === REDMINE ? workItem.ticketId : null;
}

/**
 * What a session that has just closed left to send to Redmine: its issue-day
 * and the hours not yet sent, or null when there is nothing worth sending (not
 * a Redmine issue, no linked account, or time an earlier entry already covers).
 *
 * The answer to "should the user be asked for a comment now?" (#688). Local
 * data only, and never a reason for the stop that asked to fail.
 * @returns {Promise<{ticketId: string, date: string, hours: number} | null>}
 */
export async function unsentRedmineFor(userId, session) {
  if (!session) return null;
  try {
    const account = await findRedmineAccount(userId);
    if (!account) return null;
    const ticketId = await redmineIssueOf(session, account);
    if (!ticketId) return null;
    const only = { ticketId, date: session.date };
    return sendableForTicketDay(
      await unsentTicketDays(userId, account, only),
      ticketId,
      session.date,
    );
  } catch (err) {
    console.error('[redmine] could not work out unsent time for a closed session:', err);
    return null;
  }
}

/** Refuse anything that is not one ticket-day: a Redmine issue id and a day. */
function requireTicketDay(ticketId, date) {
  if (
    typeof ticketId !== 'string' ||
    !/^\d+$/.test(ticketId) ||
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date)
  ) {
    throw new Meteor.Error('bad-request', 'A ticket id and a YYYY-MM-DD date are required.');
  }
}

/**
 * A time entry's comment as it will be sent: trimmed, or '' for none. Refuses
 * anything that is not text, or is longer than Redmine accepts.
 */
export function requireComment(comment) {
  if (comment != null && typeof comment !== 'string') {
    throw new Meteor.Error('bad-request', 'The comment must be text.');
  }
  const text = (comment ?? '').trim();
  if (text.length > MAX_COMMENT_LENGTH) {
    throw new Meteor.Error(
      'bad-request',
      `Keep the comment to ${MAX_COMMENT_LENGTH} characters or fewer.`,
    );
  }
  return text;
}

/**
 * The Billable field the user was shown before confirming: `null` for none,
 * `undefined` when the caller did not say (nothing is checked then). Only its
 * id and value are read; an explicit value edit is kept separate from this snapshot.
 */
export function requireShownBillable(shown) {
  if (shown == null) return shown;
  if (!Number.isInteger(shown.id) || !isBillableValue(shown.value)) {
    throw new Meteor.Error('bad-request', 'The Billable value must be an id and a value.');
  }
  return { id: shown.id, value: shown.value };
}

export function requireBillableValue(value) {
  if (value !== undefined && !isBillableValue(value)) {
    throw new Meteor.Error(
      'bad-request',
      'The Billable status must be text or a list of text values.',
    );
  }
  return value;
}

/**
 * True when the row's hours are no longer what the user was shown: the
 * organization changed the server's rounding since. `undefined` checks nothing.
 */
function hoursChanged(row, shownHours) {
  if (shownHours === undefined) return false;
  if (typeof shownHours !== 'number') {
    throw new Meteor.Error('bad-request', 'The hours shown must be a number.');
  }
  return Math.abs(row.hours - shownHours) > 0.001;
}

/**
 * True when the row's Billable is no longer what the user was shown. Only a
 * default left as it was is checked: a value the user picked is theirs.
 */
function billableChanged(row, shown, value) {
  return value === undefined && shown !== undefined && !sameBillable(shown, row.billable);
}

/**
 * The copied Billable value to start the dropdown on, or null. Only one of the
 * definition's own choices on the same field: Redmine may hold an older field
 * under a Billable name, whose value the current field would refuse.
 */
function defaultBillable(copied, definition) {
  if (!copied || !definition) return copied;
  return copied.id === definition.id && isAllowedBillable(definition, copied.value) ? copied : null;
}

/**
 * The Billable custom field an entry goes with: the value picked, else the
 * row's default. A `reason` instead when it cannot go: a value Redmine does not
 * offer (`invalid-billable`), or none where Redmine requires one
 * (`billable-required`), so nothing is sent only to be refused.
 */
function chosenBillable(row, value) {
  const definition = row.billableField;
  const id = definition?.id ?? row.billable?.id ?? null;
  if (
    value !== undefined &&
    (id == null || (definition && !isAllowedBillable(definition, value)))
  ) {
    return { reason: 'invalid-billable' };
  }
  const chosen = value ?? row.billable?.value ?? null;
  if (definition?.required && !hasValue(chosen)) return { reason: 'billable-required' };
  return { customFields: id != null && hasValue(chosen) ? [{ id, value: chosen }] : [] };
}

/**
 * The activity a row goes under: the one asked for, when the issue's project
 * allows it (the list the row's drop-down was built from), else the row's
 * default when none was asked for. Null for one the project does not allow:
 * the entry is permanent, and writing an activity the user did not choose is
 * worse than writing nothing.
 */
function chosenActivity(row, requestedId) {
  if (requestedId == null) return { id: row.activityId, name: row.activityName };
  return row.activityOptions.find((option) => option.id === requestedId) ?? null;
}

/**
 * The unsynced ticket-days for a user, shaped for the dialog.
 *
 * Shared by `preview` and `push` so the two can never disagree about what is
 * eligible — `push` re-derives this rather than trusting what the client sends.
 */
async function buildPreviewRows(userId, account, { only } = {}) {
  // `only` is one ticket-day, `{ ticketId, date }`: sending one issue's time
  // reads neither the user's other days nor their issues from Redmine.
  const unsynced = await unsentTicketDays(userId, account, only);
  if (!unsynced.length) return [];
  const { issuesById, resolveActivity } = await issueDetails(
    userId,
    account,
    unsynced.map((total) => total.ticketId),
  );
  return buildPushRows(unsynced, issuesById, resolveActivity);
}

/**
 * What sending time to these issues needs from Redmine: each issue's subject,
 * tracker, project and default Billable (`issuesById`, for `buildPushRows`),
 * and `resolveActivity`, the activity and options its project allows.
 */
export async function issueDetails(userId, account, ticketIds) {
  // Without a definition the row has no dropdown, and its copied value goes as before.
  let billableField = await billableDefinition(userId, account).catch(() => null);

  const issueIds = [...new Set(ticketIds.map(String))];

  // A Redmine outage must not blank the dialog: without issue detail every row
  // is reported as `issue-unavailable`, which is the truth rather than silence.
  let issuesById = new Map();
  let enumeration = [];
  let activitiesByProject = new Map();
  try {
    const [issues, fetchedEnumeration] = await Promise.all([
      listIssuesByIds(account, issueIds),
      getActivitiesForUser(userId, account),
    ]);
    // A failed lookup means no Billable value, not a failed preview: the entry
    // goes without one, as before #686, and Redmine says if it needed one. Two
    // things pass through instead. An exhausted request budget fails the read
    // like any other Redmine outage, rather than sending entries that will be
    // refused. A lookup that stopped before reading every entry is left for
    // `billableByIssue`, which leaves that issue without a value rather than
    // answering from a wider scope.
    const billable = await billableByIssue(issues, (params) =>
      findRecentBillable(account, params).catch((err) => {
        if (isRedmineBudgetExhausted(err) || isBillableLookupIncomplete(err)) throw err;
        return null;
      }),
    );
    billableField = withCopiedChoices(billableField, [...billable.values()]);
    issuesById = new Map(
      issues.map((issue) => [
        String(issue.id),
        {
          subject: issue.subject ?? '',
          trackerName: issue.tracker?.name ?? null,
          projectId: issue.project?.id ?? null,
          billable: defaultBillable(billable.get(String(issue.id)) ?? null, billableField),
          billableField,
        },
      ]),
    );
    enumeration = fetchedEnumeration;
    // Each project is asked once, however many of the issues share it.
    const projectIds = [...issuesById.values()].map((issue) => issue.projectId);
    activitiesByProject = await getActivitiesByProject(
      userId,
      account,
      [...new Set(projectIds.filter((id) => id != null))],
      enumeration,
    );
  } catch {
    /* fall through with empty maps */
  }

  const resolveActivity = (issue) => {
    // An issue with no project id falls back to the instance list, as an
    // unreadable project does; a project that allows none still gets [].
    const allowed = issue ? (activitiesByProject.get(issue.projectId) ?? enumeration) : [];
    const { activity, reason } = pickDefaultActivity(allowed, issue?.trackerName ?? null);
    return {
      activityId: activity?.id ?? null,
      activityName: activity?.name ?? null,
      reason,
      options: allowed.map(({ id, name }) => ({ id, name })),
    };
  };

  return { issuesById, resolveActivity };
}

/**
 * Create one entry, confirm it by reading it back, and record the outcome.
 *
 * The read-back is not ceremony: Redmine can answer `201` while storing
 * something other than what was sent, and a create-only entry leaves no second
 * chance to correct it — so a mismatch is surfaced rather than assumed away. The
 * comparison allows a minute of slack (`hoursAgree`), because Redmine keeps
 * time to the minute; a larger gap means it stored something else entirely.
 */
async function pushOneEntry(userId, account, row, activityId, comment, customFields, ledger) {
  const base = { ticketId: row.ticketId, date: row.date, hours: row.hours };

  let created;
  try {
    created = await createTimeEntry(account, {
      issueId: Number(row.ticketId),
      hours: row.hours,
      activityId,
      spentOn: row.date,
      comments: comment || PUSH_COMMENT,
      customFields,
    });
  } catch (err) {
    // 403 here is the signature of a role without `log_time`, which is a
    // different user action from "Redmine was unreachable".
    const reason =
      err?.status === 403
        ? 'no-log-time-permission'
        : err?.status === 422
          ? 'rejected-by-redmine'
          : 'unreachable';
    // Nothing was created, so nothing is recorded: the time stays unsent and
    // is offered again on the next push. A 422 carries Redmine's own validation
    // messages ("Activity is not included in the list"), which say what to fix.
    const detail = reason === 'rejected-by-redmine' && err?.errors?.length ? err.errors : undefined;
    return { ...base, ok: false, reason, ...(detail ? { detail } : {}) };
  }

  const entryId = created?.id ?? null;
  if (entryId == null) {
    return { ...base, ok: false, reason: 'no-entry-id' };
  }

  // Record before confirming: if the read-back fails, the entry still exists in
  // Redmine, and forgetting it is what would resend the same time as a duplicate.
  await recordEntry(userId, row.ticketId, row.date, {
    redmineTimeEntryId: entryId,
    seconds: row.seconds,
    hours: row.hours,
    ...ledger,
  });

  // A read-back that fails, or that Redmine will not show this key, confirms
  // nothing. The entry stays recorded as sent, and the user is told it went
  // unconfirmed rather than that it was verified.
  const stored = await getTimeEntry(account, entryId).catch(() => null);
  if (!stored) {
    await flagEntry(entryId, 'unconfirmed');
    return { ...base, ok: false, reason: 'unconfirmed', entryId };
  }
  if (!hoursAgree(row.hours, Number(stored.hours))) {
    await flagEntry(entryId, 'hours-mismatch');
    return {
      ...base,
      ok: false,
      reason: 'hours-mismatch',
      storedHours: Number(stored.hours),
      entryId,
    };
  }

  return { ...base, ok: true, entryId };
}

Meteor.methods({
  /**
   * Validate a personal Redmine API key and link it to the calling user.
   * Upsert is keyed on `userId`, so reconnecting with a different key re-links.
   */
  async 'redmine.connect'({ apiKey, baseUrl: rawBaseUrl } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);

    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      throw new Meteor.Error('bad-request', 'A Redmine API key is required.');
    }
    const key = apiKey.trim();

    const baseUrl = requestedBaseUrl(rawBaseUrl);
    const existing = await RedmineLinks.findOneAsync({ userId });

    // Issue ids mean nothing across instances, so the instance may only change
    // between shifts. Compared against the default when unlinked, so
    // disconnecting mid-shift is not a way around it.
    const currentBaseUrl = linkedRedmineBaseUrl(existing?.baseUrl);
    if (baseUrl !== currentBaseUrl && (await hasOpenShift(userId))) {
      throw new Meteor.Error(
        'clocked-in',
        'Clock out before switching to a different Redmine URL.',
      );
    }

    let user;
    try {
      user = await getCurrentUser({ userId, apiKey: key, baseUrl });
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) {
        throw new Meteor.Error('invalid-key', 'That API key was rejected by Redmine.');
      }
      throw new Meteor.Error(
        'unreachable',
        'Could not reach Redmine. Check the server URL and that the REST API is enabled.',
      );
    }
    if (!user) {
      throw new Meteor.Error('invalid-key', 'That API key was rejected by Redmine.');
    }

    // The instance is part of the credential — a key only works where it was
    // issued — so a custom URL is stored with it. Without one the row carries no
    // URL and follows `REDMINE_BASE_URL`.
    const fields = {
      userId,
      redmineUserId: user.id,
      redmineLogin: user.login,
      firstname: user.firstname ?? '',
      lastname: user.lastname ?? '',
      mail: user.mail ?? '',
      apiKey: encryptSecret(key, envKey()),
      linkedAt: new Date(),
    };
    const update = customRedmineUrlAllowed()
      ? { $set: { ...fields, baseUrl } }
      : { $set: fields, $unset: { baseUrl: '' } };
    try {
      await RedmineLinks.upsertAsync({ userId }, update);
    } catch (err) {
      // Lost a concurrent first-insert race against the unique userId index;
      // the row now exists, so retry as a plain update.
      if (err?.code === DUPLICATE_KEY_ERROR_CODE) {
        await RedmineLinks.updateAsync({ userId }, update);
      } else {
        throw err;
      }
    }

    // A new key, or a new instance, must not be served the previous one's
    // activities, projects or members, nor what the old key could read of Billable.
    bustUserCaches(userId);
    forgetBillableReads(userId);

    return statusFor(await RedmineLinks.findOneAsync({ userId }));
  },

  /** Remove the caller's Redmine link. */
  async 'redmine.disconnect'() {
    const { userId } = await requireIdentity(this);
    await RedmineLinks.removeAsync({ userId });
    // Pins and dismissals are issue ids from one instance, and mean nothing on
    // another — a stale pin would resolve to whatever issue happens to hold that
    // number next. Unlinking is also how a user says "forget my Redmine data".
    await removeUserIssuePrefs(userId);
    // Re-linking with a key for a different Redmine account must not be served
    // the previous account's activities, projects or members.
    bustUserCaches(userId);
    forgetBillableReads(userId);
    return statusFor(null);
  },

  /** Report the caller's Redmine connection status (never the key). */
  async 'redmine.status'() {
    const { userId } = await requireIdentity(this);
    return statusFor(await RedmineLinks.findOneAsync({ userId }));
  },

  /**
   * What a push would send, for the confirmation dialog.
   *
   * Pure read — it creates nothing in Redmine. Rows that cannot be sent are
   * still returned, carrying a `blockedReason`, so the dialog can explain the
   * omission rather than quietly showing a shorter list than the user's day.
   */
  async 'redmine.timeEntries.preview'({ ticketId, date } = {}) {
    const { userId } = await requireIdentity(this);
    // One ticket-day only, for the prompt shown when a timer ends (#688): it
    // needs that issue's activities, not every unsent day.
    const one = ticketId != null || date != null;
    if (one) requireTicketDay(ticketId, date);

    const account = await findRedmineAccount(userId);
    if (!account)
      return { connected: false, idle: true, rows: [], baseUrl: optionalRedmineBaseUrl() };
    enforceRedmineLimit(accountLimiter, userId);

    const idle = await isIdleForPush(userId);
    const rows = await buildPreviewRows(userId, account, one ? { only: { ticketId, date } } : {});
    return { connected: true, idle, rows, baseUrl: account.baseUrl };
  },

  /**
   * Never send one ticket-day's unsent time to Redmine ("Never send" in the push
   * dialog). Writes nothing to Redmine: the seconds unsent right now are recorded
   * as handled, so the row leaves the dialog for good. Time tracked on that day
   * afterwards is offered as new. The seconds are re-derived here, never taken
   * from the client.
   */
  async 'redmine.timeEntries.discard'({ ticketId, date } = {}) {
    const { userId } = await requireIdentity(this);
    // Not metered with `enforceRedmineLimit`, unlike its neighbours: it never
    // calls Redmine (local timer data and one Mongo write), and the push lock
    // below already serializes it per user.
    requireTicketDay(ticketId, date);
    const account = await requireRedmineAccount(userId);

    // The push lock: a push running now could otherwise send the same seconds.
    return withPushLock(userId, async () => {
      const [unsent] = await unsentTicketDays(userId, account, { ticketId, date });
      if (!unsent) return { discardedSeconds: 0 };
      await recordDiscard(userId, ticketId, date, unsent.seconds);
      return { discardedSeconds: unsent.seconds };
    });
  },

  /**
   * Create one Redmine time entry per confirmed ticket-day.
   *
   * **Irreversible: time entries are never edited or deleted.** The
   * client says *which* ticket-days to send and may override the activity; it
   * never supplies the hours. Those are recomputed here from the timer
   * sessions, because a client-supplied number would let a stale or tampered
   * dialog write a figure nobody worked.
   */
  async 'redmine.timeEntries.push'({ entries = [] } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);

    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Meteor.Error('bad-request', 'Nothing to send.');
    }
    // Checked before anything is sent: a bad comment on one row must not leave
    // the rows before it already written.
    for (const entry of entries) {
      requireComment(entry?.comment);
      requireShownBillable(entry?.billable);
      requireBillableValue(entry?.billableValue);
    }

    const account = await requireRedmineAccount(userId);

    // The same gate the button enforces, re-checked server-side: a timer that
    // started after the dialog opened would otherwise have its partial total
    // written permanently.
    if (!(await isIdleForPush(userId))) {
      throw new Meteor.Error(
        'not-idle',
        'Clock out and stop every ticket timer before sending time to Redmine.',
      );
    }

    // Held across both the unsent-time calculation and the writes: releasing it
    // between them would let a second push read the same unsent figure before
    // this one records its entry.
    return withPushLock(userId, async (stillHeld) => {
      const results = await pushRequestedEntries(userId, account, entries, stillHeld);
      // Logged time is one of the relevant list's signals, so the cached list is
      // now out of date about the issues this push covered.
      bustUserCaches(userId);
      return { results };
    });
  },

  /**
   * Send one ticket-day's unsent time as a single entry, with the user's own
   * comment: what the prompt shown when a ticket timer ends calls (#688).
   *
   * **Irreversible**, like `push`, and built from the same parts: the hours are
   * recomputed here, under the same lock and against the same ledger, so the
   * two can never send the same time twice. Unlike `push` it is allowed while
   * clocked in or with another timer running. Only closed sessions are ever
   * summed, so neither can put partial time in the entry. The activity is the
   * one the issue's project rules choose, unless `activityId` names another
   * that the project allows.
   */
  async 'redmine.timeEntries.sendTicketDay'({
    ticketId,
    date,
    comment,
    activityId,
    billable,
    billableValue,
    hours,
  } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    requireTicketDay(ticketId, date);
    const text = requireComment(comment);
    if (activityId != null && !Number.isInteger(activityId)) {
      throw new Meteor.Error('bad-request', 'The activity must be an id.');
    }
    const shownBillable = requireShownBillable(billable);
    requireBillableValue(billableValue);
    const account = await requireRedmineAccount(userId);

    return withPushLock(userId, async (stillHeld) => {
      const [row] = await buildPreviewRows(userId, account, { only: { ticketId, date } });
      if (!row) return { ticketId, date, ok: false, reason: 'already-synced-or-gone' };
      const outcome = await sendRow(userId, account, row, stillHeld, {
        comment: text,
        activityId,
        billable: shownBillable,
        billableValue,
        hours,
      });
      // As in `push`: logged time is one of the relevant list's signals.
      bustUserCaches(userId);
      return outcome;
    });
  },
});

/**
 * Push each requested ticket-day, holding the caller's push lock.
 *
 * Unsent time is recomputed here rather than taken from the client, then
 * matched against the requested rows.
 */
async function pushRequestedEntries(userId, account, entries, stillHeld) {
  const previewRows = await buildPreviewRows(userId, account);
  const byKey = new Map(previewRows.map((row) => [ticketDayKey(row.ticketId, row.date), row]));

  // A ticket-day listed twice would otherwise have its unsent time sent twice.
  const handled = new Set();

  const results = [];
  for (const requested of entries) {
    const key = ticketDayKey(requested?.ticketId, requested?.date);
    const row = handled.has(key) ? undefined : byKey.get(key);
    handled.add(key);

    if (!row) {
      results.push({
        ticketId: requested?.ticketId ?? null,
        date: requested?.date ?? null,
        ok: false,
        reason: 'already-synced-or-gone',
      });
      continue;
    }
    results.push(
      await sendRow(userId, account, row, stillHeld, {
        ...requested,
        comment: requireComment(requested.comment),
        billable: requireShownBillable(requested.billable),
      }),
    );
  }

  return results;
}

/**
 * Send one preview row as one entry, after checking it still matches what the
 * user confirmed, or say why it can't go. Shared by every way of sending time.
 *
 * `choice` is what the user confirmed: `comment` (already checked), and
 * optionally `activityId`, the `billable` value shown, a picked
 * `billableValue` and the `hours` shown. `ledger` is extra fields for the
 * ledger row (a session send's `timeLogId`).
 */
export async function sendRow(userId, account, row, stillHeld, choice, ledger) {
  const fail = (reason) => ({ ticketId: row.ticketId, date: row.date, ok: false, reason });
  if (row.blockedReason) return fail(row.blockedReason);
  // Billable is read again here, and a sent entry is permanent: a value that
  // moved since the user confirmed it needs confirming again.
  if (billableChanged(row, choice.billable, choice.billableValue)) return fail('billable-changed');
  // Likewise the hours, which the server's rounding can move.
  if (hoursChanged(row, choice.hours)) return fail('hours-changed');
  // An override the project does not allow rejects the row (`chosenActivity`).
  const activity = chosenActivity(row, choice.activityId);
  if (!activity) return fail('invalid-activity');
  const billableChoice = chosenBillable(row, choice.billableValue);
  if (billableChoice.reason) return fail(billableChoice.reason);
  // Renewed right before every write: reading Redmine can take long enough for
  // the lock to go stale, and losing it means another send may be writing this
  // same time. Stop rather than risk both sending it.
  if (!(await stillHeld())) return fail('push-interrupted');
  const outcome = await pushOneEntry(
    userId,
    account,
    row,
    activity.id,
    choice.comment,
    billableChoice.customFields,
    ledger,
  );
  return { ...outcome, activityName: activity.name };
}
