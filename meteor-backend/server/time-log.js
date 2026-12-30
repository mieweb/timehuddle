/**
 * The session time log (#981): how a clock session's worked time is shared
 * across the tickets worked in it, one period at a time (see time-log-core.js).
 *
 * One `timelogs` row per period, unique on `userId` + `clockEventId` + `cutAt`:
 *   userId, clockEventId, teamId
 *   cutAt            null for the final period (up to clock-out); otherwise the
 *                    server time "Send time so far" was pressed
 *   entries          [{ key, minutes, github: [{ url, minutes }] }], null until saved;
 *                    `key` is normally `source:ticketId`. Relinked tickets keep
 *                    that as `baseKey` and have a distinct editor key for each
 *                    `redmineIssueId`. Tickets added without a timer carry
 *                    `manual: { date, issueId }`.
 *   savedAt          when the entries were last saved
 *   localReview      { issueIds, excludedTimerIds } for a complete, locally approved split,
 *                    null for a draft or send. No Redmine receipts are created.
 *   sendStartedAt    when sending to Redmine began (time-log-send.js): the
 *                    entries are frozen from then, and a cut sent is where the
 *                    session's next period starts
 *   redmineBaseUrl   canonical Redmine instance at the first send, including its path
 *   shares           written with sendStartedAt: each Redmine ticket-day the
 *                    send covers, [{ key, baseKey?, issueId, date, seconds, minutes }]
 *                    (`datedShares`), reused by every retry so a timer edited
 *                    or deleted since can't change what goes
 *   sentToRedmineAt  when every entry for a Redmine issue had gone
 *   createdAt
 *
 * The Redmine entries a send created are ledger rows (redmine-time-sync.js)
 * carrying this row's `_id` as `timeLogId`.
 *
 * A **day** is how clocked-out sessions go to Redmine: every session of the
 * day not sent yet, its tickets merged and its budgets added up, sent as one
 * entry per ticket. Mid-session sends stay one period. A day send is one
 * `timelogdays` row, whose `_id` its ledger rows carry as `timeLogId`:
 *   userId, date, clockEventIds  the day and the sessions it covers, oldest first
 *   sessionAllocations    approved minutes by session and editor key for timesheets
 *   entries, redmineBaseUrl, shares, savedAt, sendStartedAt, sentToRedmineAt, createdAt  as above; the
 *                    row is written when the send starts
 *
 * Titles, budgets, defaults and timer totals are worked out at read time, never
 * stored. Every time written here is the server's, read once per call.
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { coveredSeconds } from '@timehuddle/time-spans';

import { requireIdentity } from './auth-bridge';
import { findBreaksForEvent } from './clock-core';
import { isValidId, rawDb } from './collections';
import { linkedGithubWork } from './github-work';
import { findRedmineAccount } from './redmine-account';
import {
  accountLimiter,
  enforceRedmineLimit,
  issueDetails,
  roundingStepByShift,
  withPushLock,
} from './redmine';
import { manualTicket, resolveManualTicket } from './time-log-manual';
import { normalizeRedmineUrl, onDefaultRedmine, optionalRedmineBaseUrl } from './redmine-client';
import { buildPushRows, wholeMinutes } from './redmine-time-entries';
import { RedmineTimeSyncs } from './collections';
import { recordCovered } from './redmine-time-sync';
import { requireTicketPermission } from './permissions';
import { dayAllocations } from './allocation-report-core';
import {
  huddleDisplay,
  normalizeSource,
  refKey,
  resolveTicketRefs,
  HUDDLE,
  REDMINE,
} from './ticket-refs';
import {
  dayTicketSplit,
  earlierSends,
  entriesProblem,
  evenTicketSplit,
  handledOutsideLogs,
  handledSpans,
  ledgerSecondsIn,
  mergeTickets,
  periodBounds,
  periodDay,
  periodBudget,
  periodTickets,
  ranIn,
  sentMinutesBefore,
  shareKey,
  splitByDays,
  workedSeconds,
} from './time-log-core';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

export const timeLogs = () => rawDb().collection('timelogs');
export const timeLogDays = () => rawDb().collection('timelogdays');
const clockEvents = () => rawDb().collection('clockevents');
const timers = () => rawDb().collection('timers');
const workItems = () => rawDb().collection('workitems');

const ERRORS = {
  'unknown-ticket': 'Choose each ticket once and add any missed tickets before saving.',
  'bad-minutes': 'Times must be whole, non-negative minutes.',
  'bad-github': 'GitHub work must be a pull request or issue link.',
  'github-over': 'A ticket’s GitHub work adds up to more than the ticket.',
  'over-budget': 'The tickets add up to more than the session.',
  'bad-request': 'entries must be a list.',
};

/** How far back to discover unreviewed sessions. Started sends never age out. */
const UNSENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const toObjectIds = (ids) => [...new Set(ids)].filter(isValidId).map((id) => new ObjectId(id));

/** Issue numbers and receipts are meaningful only within the original instance. */
function destinationOf(account) {
  const url = normalizeRedmineUrl(account?.baseUrl);
  if (!url) throw new Meteor.Error('not-connected', 'Connect your Redmine account first.');
  return url;
}

function sameDestination(log, account) {
  if (log?.sendStartedAt == null) return true;
  // Earlier logs predate the stamp. Never take those to a custom instance.
  const original = normalizeRedmineUrl(log.redmineBaseUrl ?? optionalRedmineBaseUrl());
  return original != null && original === normalizeRedmineUrl(account?.baseUrl);
}

function requireDestination(log, account) {
  if (!sameDestination(log, account)) {
    throw new Meteor.Error(
      'redmine-instance-changed',
      'Reconnect to the original Redmine server to review or finish this send.',
    );
  }
}

// Keep the full history in budget calculations. Only offer retries that the
// current account can open, including in the earlier-sends section.
function visibleSends(logs, cutAt, account) {
  return earlierSends(
    logs.filter((log) => log.sentToRedmineAt != null || sameDestination(log, account)),
    cutAt,
  );
}

/** The caller's own clock session, or a hard stop. */
async function ownSession(userId, clockEventId) {
  const session = isValidId(clockEventId)
    ? await clockEvents().findOne({ _id: new ObjectId(clockEventId), userId })
    : null;
  if (!session) throw new Meteor.Error('not-found', 'Clock session not found');
  return session;
}

/** `cutAt` as given: null for the final period, else a time. */
function cutTime(cutAt) {
  if (cutAt == null) return null;
  if (!Number.isFinite(cutAt)) throw new Meteor.Error('bad-request', 'cutAt must be a time');
  return cutAt;
}

/** The ticket key (`source:ticketId`) each work item stands for, by work item id. */
async function keysByWorkItem(workItemIds) {
  const rows = await workItems()
    .find({ _id: { $in: toObjectIds(workItemIds) } }, { projection: { source: 1, ticketId: 1 } })
    .toArray();
  return new Map(
    rows.map((row) => [
      row._id.toHexString(),
      refKey(normalizeSource(row.source), String(row.ticketId)),
    ]),
  );
}

/**
 * A historical timer or saved allocation is not authority to read today's
 * title, description or links. Only use the document the permission check
 * returned, including for work recorded before leaving a team.
 */
async function logMetadata(userId, worked, account, shares) {
  const keys = [...new Set(worked.map((ticket) => ticket.baseKey ?? ticket.key))];
  const refs = keys.map((key) => {
    const [source, ...id] = key.split(':');
    return { source, ticketId: id.join(':') };
  });
  const byKey = new Map();
  const display = await resolveTicketRefs(
    userId,
    refs.filter((ref) => ref.source === REDMINE),
  );
  await Promise.all(
    refs
      .filter((ref) => ref.source === HUDDLE)
      .map(async ({ ticketId }) => {
        try {
          const ticket = await requireTicketPermission(userId, ticketId, 'read');
          const key = refKey(HUDDLE, ticketId);
          byKey.set(key, ticket);
          display.set(key, huddleDisplay(ticket.title, ticketId));
        } catch (error) {
          if (error.error !== 'forbidden' && error.error !== 'not-found') throw error;
        }
      }),
  );
  const visible = worked.filter(
    ({ key, baseKey }) => byKey.has(baseKey ?? key) || key.startsWith(`${REDMINE}:`),
  );
  const github = account ? await githubByKey(userId, visible, byKey, shares) : new Map();
  return { display, github };
}

function githubByKey(userId, worked, byKey, shares) {
  // The ticket description is shared, but each editor row has its own recorded
  // Redmine destination. Use the same shares as the send, including on retries.
  const issueByKey = new Map(shares.map(({ key, issueId }) => [key, issueId]));
  return linkedGithubWork(
    userId,
    worked.map(({ key, baseKey }) => {
      if (key.startsWith(`${REDMINE}:`)) {
        return { key, redmineIssue: { id: key.slice(REDMINE.length + 1) } };
      }
      const id = issueByKey.get(key);
      return {
        key,
        description: byKey.get(baseKey ?? key).description ?? null,
        redmineIssue: id ? { id, host: null } : null,
      };
    }),
  );
}

/**
 * The push dialog's actions outside session logs on these timers' ticket-days
 * up to `before`, by `issueId|date`, oldest first: `{at, discarded, seconds,
 * minutes}`, `minutes` being what an entry logged. A row with no time
 * recorded (from before times were kept) is taken as the latest, covering the
 * whole day.
 */
async function dialogActions(userId, sessionTimers, issueOf, before) {
  const days = new Map();
  for (const timer of sessionTimers) {
    const issueId = issueOf(timer);
    if (issueId) {
      days.set(`${issueId}|${timer.date}`, { ticketId: String(issueId), date: timer.date });
    }
  }
  if (!days.size) return new Map();
  const rows = await RedmineTimeSyncs.find(
    {
      userId,
      timeLogId: { $exists: false },
      $and: [
        { $or: [{ redmineTimeEntryId: { $type: 'number' } }, { discardedAt: { $type: 'date' } }] },
        { $or: [...days.values()] },
      ],
    },
    {
      fields: {
        ticketId: 1,
        date: 1,
        lastAttemptAt: 1,
        discardedAt: 1,
        syncedSeconds: 1,
        syncedHours: 1,
      },
    },
  ).fetchAsync();
  const byDay = new Map();
  for (const row of rows) {
    const recorded = (row.discardedAt ?? row.lastAttemptAt)?.getTime();
    if (recorded > before) continue;
    const seconds = row.syncedSeconds ?? 0;
    const day = `${row.ticketId}|${row.date}`;
    byDay.set(day, [
      ...(byDay.get(day) ?? []),
      {
        at: recorded ?? Infinity,
        discarded: Boolean(row.discardedAt),
        seconds,
        minutes: row.discardedAt ? 0 : Math.round((row.syncedHours ?? seconds / 3600) * 60),
      },
    ]);
  }
  for (const actions of byDay.values()) actions.sort((a, b) => a.at - b.at);
  return byDay;
}

/**
 * Everything about one period: its bounds, budget and tickets, and its saved
 * row if any. Throws when the period can't exist (an open session's final
 * period, or a cut that isn't pending or sent).
 */
export async function loadPeriod(
  userId,
  clockEventId,
  rawCutAt,
  { frozenAt, account: linked } = {},
) {
  const cutAt = cutTime(rawCutAt);
  const session = await ownSession(userId, clockEventId);
  const [logs, breaks, sessionTimers, account] = await Promise.all([
    timeLogs().find({ userId, clockEventId }).toArray(),
    findBreaksForEvent(clockEventId),
    timers()
      .find(
        { userId, clockEventId },
        {
          projection: {
            workItemId: 1,
            startTime: 1,
            endTime: 1,
            date: 1,
            tz: 1,
            durationSeconds: 1,
            redmineIssueId: 1,
          },
        },
      )
      .toArray(),
    linked === undefined ? findRedmineAccount(userId) : linked,
  ]);
  const row = logs.find((log) => (log.cutAt ?? null) === cutAt) ?? null;
  requireDestination(row, account);
  // A cut not sent by clock-out is dropped: the clock-out prompt covers its
  // time. So is one a later cut's send passed: that send covers it.
  const superseded =
    cutAt != null &&
    logs.some((log) => log.cutAt != null && log.cutAt > cutAt && log.sendStartedAt != null);
  const dropped = row?.sendStartedAt == null && (session.endTime != null || superseded);
  if (cutAt != null && (!row || dropped)) {
    throw new Meteor.Error('not-found', 'That send was cancelled');
  }
  const bounds = periodBounds(session, logs, cutAt);
  if (!bounds) throw new Meteor.Error('session-open', 'Clock out to log this session');

  const keyOf = await keysByWorkItem(sessionTimers.map((timer) => timer.workItemId));
  const key = (timer) => keyOf.get(timer.workItemId);
  // Time the push dialog already sent or marked "Never send" isn't this log's
  // to share: its runs are left out, and the time they took off the budget.
  const issueOf = (timer) =>
    key(timer)
      ? redmineIssueOf({ key: key(timer), redmineIssueId: timer.redmineIssueId }, account)
      : null;
  // A log frozen by a send keeps what it froze: the dialog's later actions are
  // reported when it is sent again (`sent-from-panel`), not dropped here.
  const handledBefore = row?.sendStartedAt ?? frozenAt ?? Infinity;
  const actions = await dialogActions(userId, sessionTimers, issueOf, handledBefore);
  const actionsOf = (timer) => actions.get(`${issueOf(timer)}|${timer.date}`) ?? [];
  const handledAt = new Map([...actions].map(([day, list]) => [day, list.at(-1).at]));
  const handled = handledOutsideLogs(sessionTimers, issueOf, handledAt);
  const handledSet = new Set(handled);
  const ownTimers = sessionTimers.filter((timer) => !handledSet.has(timer));
  const worked = periodTickets(ownTimers, bounds.start, bounds.end, key);
  // Each handled run goes with the dialog action that took it: the first after
  // it ended. Discarded time was never owed, so it comes off before rounding;
  // time the dialog sent comes off the rounded target as the minutes it
  // logged (an entry covering more than this run, its share by seconds).
  const discardedSpans = [];
  let dialogMinutes = 0;
  for (const timer of handled) {
    const action = actionsOf(timer).find((each) => each.at >= timer.endTime);
    if (!action) continue;
    const spans = handledSpans([timer], () => action.at, {
      sessionStart: session.startTime,
      cutAt,
      end: bounds.end,
      logs,
    });
    if (action.discarded) {
      discardedSpans.push(...spans);
    } else if (action.seconds > 0) {
      // As the ledger counted the run (its recorded seconds, edits and all).
      const seconds = spans.reduce(
        (sum, span) => sum + ledgerSecondsIn(timer, span.start, span.end),
        0,
      );
      dialogMinutes += (action.minutes * Math.min(seconds, action.seconds)) / action.seconds;
    }
  }
  const step = account
    ? (await roundingStepByShift([clockEventId], account)).get(clockEventId)
    : undefined;
  const sentMinutes = sentMinutesBefore(logs, cutAt) + Math.round(dialogMinutes);
  const budget = periodBudget({
    sessionWorkedSeconds: Math.max(
      0,
      workedSeconds(session.startTime, bounds.end, breaks) - coveredSeconds(discardedSpans),
    ),
    step,
    sentMinutes,
  });
  return {
    clockEventId,
    session,
    logs,
    row,
    cutAt,
    bounds,
    breaks,
    worked,
    excludedTimerIds: handled.map((timer) => String(timer._id)),
    // Do not reopen a period whose only runs went through the old push dialog.
    canAddTickets:
      budget > 0 &&
      row?.sendStartedAt == null &&
      (worked.length > 0 || !sessionTimers.some((timer) => ranIn(timer, bounds.start, bounds.end))),
    step,
    sentMinutes,
    budget,
    account,
  };
}

// An editor row's destination is significant only when a ticket was relinked.
// Derive both fields from the recorded timers, never from a client-supplied key.
const destinationFields = (ticket) =>
  ticket?.baseKey ? { baseKey: ticket.baseKey, redmineIssueId: ticket.redmineIssueId } : {};

/**
 * What a saved split records of a ticket's destination. A relinked ticket names
 * its issue (above). Any other worked ticket records the issue its timers had,
 * or null when unlinked, so reports still find the minutes after those timers
 * move to another ticket. A direct Redmine ticket and a manual row carry theirs.
 */
const savedDestination = (ticket) =>
  !ticket || ticket.baseKey || ticket.manual || ticket.key.startsWith(`${REDMINE}:`)
    ? destinationFields(ticket)
    : { redmineIssueId: ticket.redmineIssueId ?? null };

/** The entries to show: as saved, else the budget split evenly. */
function entriesOf(row, worked, even) {
  if (row?.entries) return row.entries;
  return worked.map((ticket, i) => ({
    key: ticket.key,
    ...destinationFields(ticket),
    minutes: even[i],
    github: [],
  }));
}

/** The Redmine issue a period ticket's time goes to, or null for none. */
function redmineIssueOf(ticket, account) {
  const [source, ...id] = (ticket.baseKey ?? ticket.key).split(':');
  if (source === REDMINE) return id.join(':');
  // A link names an issue on the deployment's own Redmine (see `redmineStampFor`).
  return ticket.redmineIssueId && account && onDefaultRedmine(account)
    ? ticket.redmineIssueId
    : null;
}

/**
 * A log's Redmine tickets by day, as they are sent: each ticket's minutes
 * shared across the days it ran on (`splitByDays`), one share per ticket-day,
 * `{key, issueId, date, seconds, minutes}` with `seconds` as the ledger counts
 * them. Tickets with no Redmine issue are left out; one not in `entries` has
 * no minutes.
 */
export function datedShares(account, worked, entries) {
  const minutesOf = new Map(entries.map((entry) => [entry.key, entry.minutes]));
  return worked.flatMap((ticket) => {
    const issueId = redmineIssueOf(ticket, account);
    if (!issueId) return [];
    // A worked ticket left out of the entries was given no minutes: its time
    // is covered like any zero share, never left for the push dialog.
    const minutes = splitByDays(minutesOf.get(ticket.key) ?? 0, ticket.days);
    return ticket.days.map((day, i) => ({
      key: ticket.key,
      ...(ticket.baseKey && { baseKey: ticket.baseKey }),
      issueId,
      date: day.date,
      ...(day.coverage && { coverage: day.coverage }),
      seconds: day.seconds,
      minutes: minutes[i],
    }));
  });
}

/**
 * The push dialog's row (`buildPushRows`) for each share, by `shareKey`, and
 * one per ticket for the send dialog (`byTicket`, its whole minutes on its
 * first day), which shows a ticket as one line.
 */
export async function redmineRowsFor(userId, account, shares) {
  if (!shares.length) return { byShare: new Map(), byTicket: new Map() };
  const { issuesById, resolveActivity } = await issueDetails(
    userId,
    account,
    shares.map((share) => share.issueId),
  );
  const rowOf = (share) =>
    buildPushRows(
      [
        {
          ticketId: share.issueId,
          date: share.date,
          seconds: share.seconds,
          minutes: share.minutes,
        },
      ],
      issuesById,
      resolveActivity,
    )[0];
  const byTicket = new Map();
  for (const share of shares) {
    const into = byTicket.get(share.key);
    byTicket.set(
      share.key,
      into
        ? { ...into, seconds: into.seconds + share.seconds, minutes: into.minutes + share.minutes }
        : { ...share },
    );
  }
  return {
    byShare: new Map(shares.map((share) => [shareKey(share), rowOf(share)])),
    byTicket: new Map([...byTicket].map(([key, share]) => [key, rowOf(share)])),
  };
}

/**
 * The ticket-days (`shareKey`) a log's sends (its row id, hex) have handled:
 * put in Redmine, or covered with no minutes.
 */
export async function handledShares(timeLogId) {
  if (!timeLogId) return new Set();
  const rows = await RedmineTimeSyncs.find(
    {
      timeLogId,
      $or: [
        { redmineTimeEntryId: { $type: 'number' } },
        { coveredAt: { $type: 'date' } },
        { coveredByEntryId: { $type: 'number' } },
      ],
    },
    { fields: { ticketKey: 1, ticketId: 1, date: 1 } },
  ).fetchAsync();
  return new Set(
    rows.map((row) => shareKey({ key: row.ticketKey, issueId: row.ticketId, date: row.date })),
  );
}

/**
 * Records the log's shares with no minutes, not handled yet, as covered: once
 * a log is done, every ticket it split is handled, a zero share included, so
 * the push dialog never offers that time again.
 */
export async function coverZeroShares(userId, timeLogId, shares, at, session) {
  // Only a newly claimed empty period supplies a transaction. Its first
  // coverage rows commit with the log itself, so there are no prior receipts.
  const handled = session ? new Set() : await handledShares(timeLogId);
  for (const share of shares) {
    if (share.minutes > 0 || !share.seconds || handled.has(shareKey(share))) continue;
    await recordCovered(userId, share.issueId, share.date, {
      seconds: share.seconds,
      coverage: share.coverage,
      timeLogId,
      ticketKey: share.baseKey ?? share.key,
      at: new Date(at),
      session,
    });
  }
}

/** Validate the proposed split before doing any per-ticket network lookups. */
async function eligibleTickets(userId, log, entries, { tz, sending }) {
  const added = Array.isArray(entries) ? entries.filter((entry) => entry?.manual) : [];
  const problem = entriesProblem(entries, {
    keys: [...log.worked, ...added].map((ticket) => ticket.key),
    budget: log.budget,
  });
  if (problem) throw new Meteor.Error(problem, ERRORS[problem]);
  // A stale prompt may know only the original ticket, or its first destination
  // may have changed while its editor key stayed the same. Require even zero
  // rows for a relinked ticket before freezing any of its timer seconds.
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  if (
    log.worked.some(
      (ticket) => ticket.baseKey && byKey.get(ticket.key)?.redmineIssueId !== ticket.redmineIssueId,
    )
  ) {
    throw new Meteor.Error(
      'ticket-changed',
      'The ticket destination changed. Check the split again.',
    );
  }
  // A send covers every timer, even those omitted from the split. Only an
  // editable draft without manual tickets may leave minutes unallocated.
  if (
    (sending || added.length) &&
    entries.reduce((sum, entry) => sum + entry.minutes, 0) !== log.budget
  ) {
    throw new Meteor.Error('bad-minutes', 'Allocate the full time before saving.');
  }
  if (!added.length) return log.worked;
  const eligible = [...log.worked];
  for (const { key, manual } of added) {
    const ticket = await resolveManualTicket(userId, log, key, tz);
    if (manual.date !== ticket.manual.date || manual.issueId !== ticket.manual.issueId) {
      throw new Meteor.Error(
        'ticket-changed',
        'The ticket or date changed. Remove it and add it again.',
      );
    }
    eligible.push(ticket);
  }
  return eligible;
}

/** "Save split" must never create an entry, even after a concurrent send
 * or a change to the account's Redmine destination. Check before freezing too.
 */
export function checkLocalSplit(localOnly, shares) {
  if (localOnly && shares.some((share) => share.minutes > 0)) {
    throw new Meteor.Error('day-changed', 'This split now includes Redmine time. Review it again.');
  }
}

/** Only the fields a log entry has, in whole minutes. */
function cleanEntries(entries, eligible, { sending }) {
  const byKey = new Map(eligible.map((ticket) => [ticket.key, ticket]));
  const saved = entries.map((entry) => ({
    key: entry.key,
    ...savedDestination(byKey.get(entry.key)),
    minutes: entry.minutes,
    ...(entry.manual && { manual: { date: entry.manual.date, issueId: entry.manual.issueId } }),
    github: (entry.github ?? []).map((item) => ({ url: item.url, minutes: item.minutes })),
  }));
  // A send covers every eligible timer. Without an explicit zero, an
  // unlinked ticket has no Redmine share to keep its raw time out of reports.
  if (sending && saved.length < byKey.size) {
    for (const entry of saved) byKey.delete(entry.key);
    for (const ticket of byKey.values()) {
      saved.push({ key: ticket.key, ...savedDestination(ticket), minutes: 0, github: [] });
    }
  }
  return saved;
}

/**
 * Manual ticket lookups can outlast the push lock. Renew it in the same
 * transaction as the freeze so a former owner cannot leave a second log to
 * retry. Day and standalone sends claim the same final periods across two
 * collections. A mid-session cut only claims its own unique period.
 */
async function freezeSend(userId, finalIds, stillHeld, write) {
  return rawDb().client.withSession((session) =>
    session.withTransaction(async () => {
      if (!(await stillHeld(session))) {
        throw new Meteor.Error(
          'push-interrupted',
          'The send was interrupted. Check the time log again.',
        );
      }
      if (finalIds.length) {
        const shifts = { $in: finalIds };
        const options = { session, projection: { _id: 1 } };
        const claimed =
          (await timeLogDays().findOne({ userId, clockEventIds: shifts }, options)) ||
          (await timeLogs().findOne(
            { userId, clockEventId: shifts, cutAt: null, sendStartedAt: { $ne: null } },
            options,
          ));
        if (claimed) {
          throw new Meteor.Error(
            'day-changed',
            'This time is already in another send. Check the time log again.',
          );
        }
      }
      return write(session);
    }),
  );
}

/**
 * Saves a period's entries after checking them against the period, with any
 * extra fields (`savedAt`, `sendStartedAt`). Refuses once a send has started:
 * from then the entries are what Redmine was told.
 * @returns the period's row as written
 */
export async function writeEntries(
  userId,
  period,
  entries,
  fields,
  tz,
  { localOnly, stillHeld } = {},
) {
  if (period.row?.sendStartedAt != null || (await sentByDay(userId, period))) {
    throw new Meteor.Error('already-sent', 'Sent entries can only be changed in Redmine');
  }
  const sending = fields.sendStartedAt != null;
  const eligible = await eligibleTickets(userId, period, entries, { tz, sending });
  // Record what this save means while we know which destinations were
  // available. Connecting or disconnecting later must not reclassify it.
  const local =
    !sending &&
    period.cutAt == null &&
    (!period.account || !eligible.some((ticket) => redmineIssueOf(ticket, period.account))) &&
    entries.reduce((sum, entry) => sum + entry.minutes, 0) === period.budget;
  const savedEntries = cleanEntries(entries, eligible, { sending });
  let localReview = null;
  if (local) {
    const included = new Set(entries.map((entry) => entry.key));
    const issueIds = new Set();
    for (const ticket of eligible) {
      const issue = ticket.redmineIssueId ?? redmineIssueOf(ticket, period.account);
      if (issue) issueIds.add(issue);
      // Omitted direct issues receive zero. Do not infer this from every
      // timer on the shift, since an older push may already cover some.
      if (ticket.key.startsWith(REDMINE + ':') && !included.has(ticket.key)) {
        savedEntries.push({ key: ticket.key, minutes: 0, github: [] });
      }
    }
    localReview = { issueIds: [...issueIds], excludedTimerIds: period.excludedTimerIds };
  }
  const frozen = sending
    ? {
        redmineBaseUrl: destinationOf(period.account),
        shares: datedShares(period.account, eligible, savedEntries),
      }
    : {};
  if (frozen.shares) checkLocalSplit(localOnly, frozen.shares);
  // A local save can start before another tab connects Redmine, when there
  // is no link to lock. Check the freeze in the write itself, even for an
  // existing draft. The unique period index prevents a second copy.
  const key = { userId, clockEventId: period.clockEventId, cutAt: period.cutAt };
  try {
    // A day has a separate frozen row. A manual ticket lookup may have
    // yielded to a day send since the initial check.
    if (!sending && entries.some((entry) => entry.manual) && (await sentByDay(userId, period))) {
      throw new Meteor.Error('already-sent', 'Sent entries can only be changed in Redmine');
    }
    const write = (session) =>
      timeLogs().findOneAndUpdate(
        { ...key, sendStartedAt: null },
        {
          $set: {
            entries: savedEntries,
            localReview,
            teamId: period.session.teamId,
            ...fields,
            ...frozen,
          },
          $setOnInsert: { sentToRedmineAt: null, createdAt: fields.savedAt },
        },
        { session, upsert: true, returnDocument: 'after' },
      );
    if (!sending) return await write();
    const finalIds = period.cutAt == null ? [period.clockEventId] : [];
    return await freezeSend(userId, finalIds, stillHeld, write);
  } catch (error) {
    if (
      error?.code === 11000 &&
      (await timeLogs().findOne({ ...key, sendStartedAt: { $ne: null } }))
    ) {
      throw new Meteor.Error('already-sent', 'Sent entries can only be changed in Redmine');
    }
    throw error;
  }
}

/** Whether a session's final period went with its day (a day send covers it). */
async function sentByDay(userId, period) {
  if (period.cutAt != null) return false;
  const row = await timeLogDays().findOne(
    { userId, clockEventIds: period.clockEventId },
    { projection: { redmineBaseUrl: 1, sendStartedAt: 1 } },
  );
  requireDestination(row, period.account);
  return Boolean(row);
}

/**
 * The caller's clocked-out periods not sent yet, from sessions ended in the
 * last week, oldest first, each with its `date`. A session a day send covers,
 * or whose final period was sent on its own, is left out, and so is a period
 * with no Redmine ticket: nothing of it would go.
 */
async function unsentPeriods(userId, now, { preview = false, account } = {}) {
  const sessions = await clockEvents()
    .find({ userId, endTime: { $gte: now - UNSENT_WINDOW_MS } }, { projection: { _id: 1 } })
    .toArray();
  const ids = sessions.map((session) => session._id.toHexString());
  const [sentAlone, days] = await Promise.all([
    timeLogs()
      .find(
        { userId, clockEventId: { $in: ids }, cutAt: null, sendStartedAt: { $ne: null } },
        { projection: { clockEventId: 1 } },
      )
      .toArray(),
    timeLogDays()
      .find({ userId, clockEventIds: { $in: ids } }, { projection: { clockEventIds: 1 } })
      .toArray(),
  ]);
  const sent = new Set([
    ...sentAlone.map((row) => row.clockEventId),
    ...days.flatMap((day) => day.clockEventIds),
  ]);
  const periods = (
    await Promise.all(
      ids.filter((id) => !sent.has(id)).map((id) => loadPeriod(userId, id, null, { account })),
    )
  ).filter((period) => period.worked.some((ticket) => redmineIssueOf(ticket, period.account)));
  const settled = await Promise.all(
    periods.map(
      (period) => period.budget === 0 && (preview || settleEmptyPeriod(userId, period, now)),
    ),
  );
  return periods
    .filter((_, i) => !settled[i])
    .map((period) => ({ ...period, date: periodDay(period.worked) }))
    .sort((a, b) => a.bounds.start - b.bounds.start);
}

/**
 * Settles a final period with nothing left to share (what was sent mid-session
 * already covers the session's rounded time): it is logged as sent with every
 * ticket at zero, and its time is covered in the ledger with no Redmine entry,
 * so neither the day prompt nor the push dialog offers it again.
 * Commit the final log and every covered share together. On failure the
 * next queue read still sees an unsettled period and can try again.
 */
async function settleEmptyPeriod(userId, period, now) {
  const entries = period.worked.map((ticket) => ({
    key: ticket.key,
    ...destinationFields(ticket),
    minutes: 0,
    github: [],
  }));
  const shares = datedShares(period.account, period.worked, entries);
  const key = { userId, clockEventId: period.clockEventId, cutAt: null };
  try {
    await rawDb().client.withSession((session) =>
      session.withTransaction(async () => {
        const log = await timeLogs().findOneAndUpdate(
          { ...key, sendStartedAt: null },
          {
            $set: {
              entries,
              teamId: period.session.teamId,
              savedAt: now,
              sendStartedAt: now,
              sentToRedmineAt: now,
              redmineBaseUrl: destinationOf(period.account),
              shares,
            },
            $setOnInsert: { createdAt: now },
          },
          { session, upsert: true, returnDocument: 'after' },
        );
        await coverZeroShares(userId, log._id.toHexString(), shares, now, session);
      }),
    );
  } catch (error) {
    // Concurrent reads can race on the final-period unique index. A duplicate
    // from the ledger instead must propagate so its failed settlement retries.
    if (
      error?.code !== 11000 ||
      !(await timeLogs().findOne({ ...key, sendStartedAt: { $ne: null } }))
    ) {
      throw error;
    }
  }
  return true;
}

/**
 * Standalone sends on closed sessions stay retryable until finished. The
 * seven-day discovery window must not release a frozen split's issue-days
 * to the older push dialog. Open sessions offer retries on their own card.
 */
async function unfinishedCuts(userId, reserve, account) {
  const rows = await timeLogs()
    .find(
      { userId, sendStartedAt: { $ne: null }, sentToRedmineAt: null },
      { projection: { clockEventId: 1, cutAt: 1, sendStartedAt: 1, redmineBaseUrl: 1, shares: 1 } },
    )
    .toArray();
  if (!rows.length) return [];
  const ended = await clockEvents()
    .find(
      {
        userId,
        _id: { $in: toObjectIds(rows.map((row) => row.clockEventId)) },
        endTime: { $ne: null },
      },
      { projection: { _id: 1 } },
    )
    .toArray();
  const endedIds = new Set(ended.map((session) => session._id.toHexString()));
  const cuts = await Promise.all(
    rows
      .filter((row) => {
        if (!endedIds.has(row.clockEventId)) return false;
        if (sameDestination(row, account)) return true;
        // Still reserved against a send from the older push dialog.
        reserve(row.shares ?? []);
        return false;
      })
      .map(async (row) => {
        const period = await loadPeriod(userId, row.clockEventId, row.cutAt, { account });
        reserve(period.row?.shares ?? datedShares(period.account, period.worked, []));
        return {
          clockEventId: row.clockEventId,
          cutAt: row.cutAt,
          date: periodDay(period.worked) ?? period.row?.shares?.[0]?.date ?? null,
        };
      }),
  );
  return cuts.sort((a, b) => a.cutAt - b.cutAt);
}

/**
 * The days with clocked-out time not sent yet, oldest first: `{date, sessions, clockEventIds}`.
 * A day whose send started and didn't finish stands for its date until it does.
 */
async function unsentDays(userId, now, reserve, account) {
  const [started, periods] = await Promise.all([
    timeLogDays().find({ userId, sentToRedmineAt: null }).toArray(),
    unsentPeriods(userId, now, { account }),
  ]);
  const byDate = new Map();
  for (const day of started) {
    reserve(day.shares ?? []);
    if (sameDestination(day, account)) byDate.set(day.date, day.clockEventIds);
  }
  for (const period of periods) {
    reserve(datedShares(period.account, period.worked, []));
    if (!started.some((day) => day.date === period.date)) {
      const ids = byDate.get(period.date) ?? [];
      ids.push(period.clockEventId);
      byDate.set(period.date, ids);
    }
  }
  return [...byDate]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, clockEventIds]) => ({ date, sessions: clockEventIds.length, clockEventIds }));
}

/**
 * Everything about one day: its periods, their tickets merged and budgets
 * added up, and its `timelogdays` row once a send started. That row's
 * sessions are the day until it finishes; before it, the day's unsent periods.
 */
export async function loadDay(userId, date, now, options) {
  if (typeof date !== 'string' || !DATE.test(date)) {
    throw new Meteor.Error('bad-request', 'date must be a day');
  }
  const [row, account] = await Promise.all([
    timeLogDays().findOne({ userId, date, sentToRedmineAt: null }),
    options?.account ?? findRedmineAccount(userId),
  ]);
  requireDestination(row, account);
  const periods = row
    ? await frozenDayPeriods(userId, row, account)
    : (await unsentPeriods(userId, now, { ...options, account })).filter(
        (period) => period.date === date,
      );
  // A frozen day retries from its frozen shares, even with every session gone.
  if (!periods.length && !row) {
    throw new Meteor.Error('not-found', 'Nothing left to send for that day');
  }
  const worked = mergeTickets(periods.map((period) => period.worked));
  return {
    date,
    row,
    periods,
    worked,
    budget: periods.reduce((sum, period) => sum + period.budget, 0),
    // The default split keeps each session's own: its budget split evenly
    // across its tickets, a ticket's shares added up over the day.
    even: dayTicketSplit(periods, worked),
    account,
  };
}

/**
 * A frozen day's sessions still there. One deleted after the send started is
 * left out: what it held is in the day's frozen entries and shares, so the
 * rest still goes.
 */
async function frozenDayPeriods(userId, row, account) {
  const periods = await Promise.all(
    row.clockEventIds.map((id) =>
      loadPeriod(userId, id, null, { frozenAt: row.sendStartedAt, account }).catch((error) => {
        if (error?.error === 'not-found') return null;
        throw error;
      }),
    ),
  );
  return periods.filter(Boolean);
}

/**
 * Starts a day's send: checks the entries against the day as the prompt
 * showed it (`shown`: its `clockEventIds` and `budget`) and writes its row,
 * frozen from now. Runs under the push lock, so a day is only started once.
 * @returns the row as written
 */
export async function startDaySend(userId, day, entries, now, shown, stillHeld) {
  // The split was made for the day as the prompt showed it: a session ended
  // or a budget moved since, and it would cover time it never saw.
  const ids = day.periods.map((period) => period.clockEventId);
  const sameSessions =
    Array.isArray(shown?.clockEventIds) &&
    shown.clockEventIds.length === ids.length &&
    ids.every((id) => shown.clockEventIds.includes(id));
  if (!sameSessions || shown.budget !== day.budget) {
    throw new Meteor.Error(
      'day-changed',
      'This day changed since you opened it. Check the split again, then send.',
    );
  }
  const eligible = await eligibleTickets(userId, day, entries, { sending: true });
  const savedEntries = cleanEntries(entries, eligible, { sending: true });
  const row = {
    userId,
    date: day.date,
    clockEventIds: day.periods.map((period) => period.clockEventId),
    sessionAllocations: dayAllocations(day.periods, eligible, savedEntries),
    entries: savedEntries,
    // Frozen with the entries: what each ticket-day is sent as on every retry.
    redmineBaseUrl: destinationOf(day.account),
    shares: datedShares(day.account, eligible, savedEntries),
    savedAt: now,
    sendStartedAt: now,
    sentToRedmineAt: null,
    createdAt: now,
  };
  checkLocalSplit(shown.localOnly, row.shares);
  const { insertedId } = await freezeSend(userId, ids, stillHeld, (session) =>
    timeLogDays().insertOne(row, { session }),
  );
  return { ...row, _id: insertedId };
}

/**
 * What the views show of a log, a period's or a day's: the interface, the
 * tickets with their titles, timer time, linked GitHub work, even share and
 * Redmine entry, and the entries as saved or split evenly.
 */
/**
 * A frozen log's tickets: those its frozen entries hold, worked now or gone
 * from the timers (a work entry deleted or moved after a partial send), so
 * what is left to retry stays on screen and nothing new blocks it. Their days come from the
 * frozen shares; they have no timer time now.
 */
function withFrozenTickets(worked, row) {
  if (row?.sendStartedAt == null || !row.entries) return worked;
  // Only what was frozen: a ticket worked now but not in the entries (a work
  // entry moved to it since) has no share to send, and would block the rest.
  const live = new Map(worked.map((ticket) => [ticket.key, ticket]));
  return row.entries.map((entry) => {
    const ticket = live.get(entry.key);
    if (ticket && (!entry.baseKey || entry.redmineIssueId === ticket.redmineIssueId)) {
      return { ...ticket, ...destinationFields(entry) };
    }
    return {
      key: entry.key,
      timerSeconds: 0,
      days: (row.shares ?? [])
        .filter((share) => share.key === entry.key)
        .map((share) => ({ date: share.date, seconds: share.seconds })),
      redmineIssueId: null,
      ...destinationFields(entry),
    };
  });
}

async function logView(userId, { worked: live, budget, row, account, even: given }) {
  // An edited timer may now cover a ticket added to a saved draft. Prefer
  // the real run in that case, but keep frozen destinations stable on retry.
  const added = (row?.entries ?? []).filter((entry) => entry.manual);
  const timed = new Set(live.map((ticket) => ticket.key));
  const manual = added
    .filter((entry) => row?.sendStartedAt != null || !timed.has(entry.key))
    .map((entry) => manualTicket(entry.key, entry.manual));
  const manualKeys = new Set(manual.map((ticket) => ticket.key));
  const worked = withFrozenTickets(
    [...live.filter((ticket) => !manualKeys.has(ticket.key)), ...manual],
    row,
  );
  const even =
    given && !manual.length && row?.sendStartedAt == null ? given : evenTicketSplit(budget, worked);
  const entries = entriesOf(row, worked, even);
  const shares = account ? (row?.shares ?? datedShares(account, worked, entries)) : [];
  const [{ display, github }, redmine, handled] = await Promise.all([
    logMetadata(userId, worked, account, shares),
    redmineRowsFor(userId, account, shares),
    handledShares(row?._id.toHexString()),
  ]);
  // Show each outgoing date for an overnight run. A retry uses the
  // frozen dates and minutes even if its timers were later changed.
  const byDate = new Map();
  for (const share of shares) {
    const days = byDate.get(share.key) ?? [];
    days.push({
      date: share.date,
      seconds: share.seconds,
      minutes: share.minutes,
      sent: share.minutes > 0 && handled.has(shareKey(share)),
    });
    byDate.set(share.key, days);
  }
  return {
    interface: account ? 'redmine' : 'github',
    budget,
    tickets: worked.map((ticket, i) => {
      const dates = byDate.get(ticket.key) ?? [];
      const positive = dates.filter((day) => day.minutes > 0);
      return {
        key: ticket.key,
        ...destinationFields(ticket),
        timerSeconds: ticket.timerSeconds,
        ...(ticket.baseKey && {
          destinationSeconds: ticket.days.reduce((sum, day) => sum + day.seconds, 0),
        }),
        ...(ticket.manual && { manual: ticket.manual }),
        evenMinutes: even[i],
        title: display.get(ticket.baseKey ?? ticket.key)?.title ?? null,
        url: display.get(ticket.baseKey ?? ticket.key)?.url ?? null,
        github: github.get(ticket.key) ?? [],
        redmine: redmine.byTicket.get(ticket.key) ?? null,
        ...(dates.length > 1 && { redmineDays: dates }),
        sent: positive.length > 0 && positive.every((day) => day.sent),
      };
    }),
    entries,
    savedAt: row?.savedAt ?? null,
    sendStartedAt: row?.sendStartedAt ?? null,
    sentToRedmineAt: row?.sentToRedmineAt ?? null,
  };
}

const periodWorkedMinutes = ({ bounds, breaks }) =>
  wholeMinutes(workedSeconds(bounds.start, bounds.end, breaks));
const sessionWorkedMinutes = ({ session, bounds, breaks }) =>
  wholeMinutes(workedSeconds(session.startTime, bounds.end, breaks));
const sumOf = (periods, minutesOf) => periods.reduce((sum, period) => sum + minutesOf(period), 0);

Meteor.startup(async () => {
  try {
    await timeLogs().createIndex({ userId: 1, clockEventId: 1, cutAt: 1 }, { unique: true });
    await timeLogDays().createIndex({ userId: 1, date: 1 });
    await timeLogDays().createIndex({ userId: 1, clockEventIds: 1 });
  } catch (error) {
    console.error('[time-log] failed to create indexes:', error);
  }
});

Meteor.methods({
  /**
   * One period of a clock session, ready to log: its bounds, the interface
   * (`redmine` when the user has linked Redmine, else `github`), the budget and
   * how it was reached, the tickets worked with their titles, timer time,
   * linked GitHub work and even share (for Split evenly), and the entries as
   * saved or split evenly.
   */
  async 'timeLog.forPeriod'({ clockEventId, cutAt = null } = {}) {
    const { userId } = await requireIdentity(this);
    const period = await loadPeriod(userId, clockEventId, cutAt);
    const { logs, bounds, step, sentMinutes } = period;
    const coveredByDay = await sentByDay(userId, period);
    return {
      clockEventId,
      cutAt: period.cutAt,
      start: bounds.start,
      end: bounds.end,
      final: bounds.final,
      canAddTickets: period.canAddTickets && !coveredByDay,
      step: step ?? null,
      workedMinutes: periodWorkedMinutes(period),
      sessionWorkedMinutes: sessionWorkedMinutes(period),
      sentMinutes,
      earlierSends: visibleSends(logs, period.cutAt, period.account),
      ...(await logView(userId, period)),
    };
  },

  /**
   * The days with clocked-out time not sent to Redmine yet, oldest first, and
   * the unfinished standalone sends of ended sessions (`cuts`).
   */
  async 'timeLog.days'() {
    const { userId } = await requireIdentity(this);
    const account = await findRedmineAccount(userId);
    if (!account) return { days: [], cuts: [] };
    const now = Date.now();
    // The older dialog operates on entire issue-days. Only offer independent
    // rows there, even when a session spans several recorded work dates.
    const reserved = new Map();
    const reserve = (shares) => {
      for (const share of shares) {
        for (const { date, seconds } of share.coverage ?? [share]) {
          if (seconds > 0)
            reserved.set(`${share.issueId}|${date}`, { ticketId: share.issueId, date });
        }
      }
    };
    const [days, cuts] = await Promise.all([
      unsentDays(userId, now, reserve, account),
      unfinishedCuts(userId, reserve, account),
    ]);
    return { days, cuts, reservedEntries: [...reserved.values()] };
  },

  /**
   * One day's clocked-out sessions as one log for the Send time to Redmine
   * prompt: `timeLog.forPeriod`'s shape, its minutes the sessions' added up.
   */
  async 'timeLog.forDay'({ date } = {}) {
    const { userId } = await requireIdentity(this);
    const day = await loadDay(userId, date, Date.now());
    const { periods } = day;
    return {
      date,
      sessions: periods.length,
      // Sent back with the day's first send, so a day that changed since is refused.
      clockEventIds: day.row?.clockEventIds ?? periods.map((period) => period.clockEventId),
      clockEventId: null,
      cutAt: null,
      start: periods[0]?.bounds.start ?? day.row.sendStartedAt,
      end: periods.at(-1)?.bounds.end ?? day.row.sendStartedAt,
      final: true,
      step: periods[0]?.step ?? null,
      workedMinutes: sumOf(periods, periodWorkedMinutes),
      sessionWorkedMinutes: sumOf(periods, sessionWorkedMinutes),
      sentMinutes: sumOf(periods, (period) => period.sentMinutes),
      earlierSends: periods.flatMap((period) =>
        visibleSends(period.logs, period.cutAt, day.account),
      ),
      ...(await logView(userId, day)),
    };
  },

  /**
   * "Send time so far": freezes a cut at now on the caller's open session. Any
   * earlier cut not yet sent is dropped; the clock and timers keep running.
   */
  async 'timeLog.cut'({ clockEventId } = {}) {
    const { userId } = await requireIdentity(this);
    const session = await ownSession(userId, clockEventId);
    if (session.endTime != null) throw new Meteor.Error('session-ended', 'This session has ended');
    const breaks = await findBreaksForEvent(clockEventId);
    if (breaks.some((b) => b.endTime == null)) {
      throw new Meteor.Error('on-break', 'Resume from your break to send time so far');
    }
    // Under the sends' lock: two cuts at once would each drop the other's
    // before inserting their own, leaving two to send. The lock is on the
    // Redmine link; without one nothing is sent.
    const cut = async () => {
      const now = Date.now();
      await timeLogs().deleteMany({
        userId,
        clockEventId,
        cutAt: { $ne: null },
        sendStartedAt: null,
      });
      await timeLogs().insertOne({
        userId,
        clockEventId,
        teamId: session.teamId,
        cutAt: now,
        entries: null,
        savedAt: null,
        sendStartedAt: null,
        sentToRedmineAt: null,
        createdAt: now,
      });
      return { cutAt: now };
    };
    return (await findRedmineAccount(userId)) ? withPushLock(userId, cut) : cut();
  },

  /** The session's mid-session sends so far, oldest first: `{clockEventId, cutAt, sentAt, minutes, unfinished}`. */
  async 'timeLog.sends'({ clockEventId } = {}) {
    const { userId } = await requireIdentity(this);
    await ownSession(userId, clockEventId);
    const logs = await timeLogs().find({ userId, clockEventId }).toArray();
    return { sends: visibleSends(logs, null, await findRedmineAccount(userId)) };
  },

  /** Drops a cut that hasn't been sent ("Later" on Send time so far). */
  async 'timeLog.cancelCut'({ clockEventId, cutAt } = {}) {
    const { userId } = await requireIdentity(this);
    await ownSession(userId, clockEventId);
    const cut = cutTime(cutAt);
    if (cut == null) throw new Meteor.Error('bad-request', 'cutAt is required');
    const { deletedCount } = await timeLogs().deleteOne({
      userId,
      clockEventId,
      cutAt: cut,
      sendStartedAt: null,
    });
    return { cancelled: deletedCount === 1 };
  },

  /**
   * Resolve an uncertain response without sending anything. Wait for the
   * writer's lock and identify the exact log, even after a completed day has
   * left the queue or later sessions have ended on the same date.
   */
  async 'timeLog.sendStatus'({ clockEventId, cutAt = null, date, clockEventIds } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    let collection, selector;
    if (date != null) {
      if (
        typeof date !== 'string' ||
        !DATE.test(date) ||
        !Array.isArray(clockEventIds) ||
        !clockEventIds.length ||
        !clockEventIds.every((id) => typeof id === 'string' && isValidId(id)) ||
        new Set(clockEventIds).size !== clockEventIds.length
      )
        throw new Meteor.Error('bad-request', 'Provide the day and its clock sessions.');
      collection = timeLogDays();
      selector = {
        userId,
        date,
        clockEventIds: { $all: clockEventIds, $size: clockEventIds.length },
      };
    } else {
      if (typeof clockEventId !== 'string' || !isValidId(clockEventId)) {
        throw new Meteor.Error('bad-request', 'Provide a clock session.');
      }
      collection = timeLogs();
      selector = { userId, clockEventId, cutAt: cutTime(cutAt) };
    }
    return withPushLock(userId, async () => {
      const log = await collection.findOne(selector, {
        projection: { sendStartedAt: 1, sentToRedmineAt: 1, redmineBaseUrl: 1 },
      });
      if (log?.sendStartedAt != null) requireDestination(log, await findRedmineAccount(userId));
      if (log?.sentToRedmineAt != null) return { state: 'complete' };
      return { state: log?.sendStartedAt == null ? 'not-started' : 'partial' };
    });
  },

  /** Preview only. No timer, work item, post, or allocation is written. */
  async 'timeLog.previewTicket'({ clockEventId, cutAt = null, date, key, tz } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    const log =
      date != null
        ? await loadDay(userId, date, Date.now(), { preview: true })
        : await loadPeriod(userId, clockEventId, cutAt);
    if (log.row?.sendStartedAt != null || (date == null && (await sentByDay(userId, log)))) {
      throw new Meteor.Error('already-sent', 'Sent entries can only be changed in Redmine');
    }
    const ticket = await resolveManualTicket(userId, log, key, tz);
    const view = await logView(userId, {
      worked: [ticket],
      budget: log.budget,
      account: log.account,
    });
    return view.tickets[0];
  },

  /** Saves a period's entries after checking them against the period. */
  async 'timeLog.save'({ clockEventId, cutAt = null, entries, tz } = {}) {
    const { userId } = await requireIdentity(this);
    const save = async () => {
      const period = await loadPeriod(userId, clockEventId, cutAt);
      const now = Date.now();
      await writeEntries(userId, period, entries, { savedAt: now }, tz);
      return { savedAt: now };
    };
    // Use the link's lock when present. writeEntries also guards saves that
    // started without a link and overlapped a connection in another tab.
    return (await findRedmineAccount(userId)) ? withPushLock(userId, save) : save();
  },
});
