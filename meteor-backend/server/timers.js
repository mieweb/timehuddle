/**
 * Ticket timers — WorkItems (one row per user + ticket + day) and the Timer
 * sessions inside them.
 *
 * A WorkItem is source-aware: it points at a Huddle ticket or a Redmine issue
 * via `{ source, ticketId }` (see ticket-refs.js), and starting a session
 * requires an active shift, which is what guarantees every session is contained
 * by — and auto-closed with — the shift it belongs to.
 */
import { Meteor } from 'meteor/meteor';
import { Mongo, MongoInternals } from 'meteor/mongo';
import { Timers, WorkItems, Tickets, Teams, ClockEvents, isObjectIdHex, isValidId, rawDb } from './collections';
import { readableTeamIds } from './permissions';
import { requireIdentity } from './auth-bridge';
import { createNotification, userDisplayName } from './notify-core';
import { requiresApproval, submitChangeRequest } from './timesheet-change-requests';
import {
  HUDDLE,
  REDMINE,
  normalizeSource,
  refKey,
  resolveTicketRef,
  resolveTicketRefs,
  sourceSelector,
} from './ticket-refs';
import { findRedmineAccount } from './redmine-account';
import { onDefaultRedmine } from './redmine-client';
import {
  linkedSendAdjustment,
  ownRedmineOnlyByIssue,
  ownRedmineOnlySeconds,
  roundedIssueSeconds,
} from './redmine';
import { redmineReceiptsFor } from './redmine-receipts';
import { pushLedgerFor } from './redmine-time-sync';
import { sessionIssuesAfterMove } from './ticket-link-core';
import { coveredSeconds } from '@timehuddle/time-spans';
import { closeAllForUser, redmineStampFor } from './timer-core';
import { resolveSettings } from './settings';
import { discardTimerUpdate, postCheckedOff, postTimerUpdate } from './timer-updates';
import { TimerUpdate, startAction } from './timer-updates-core';
import { planTouchAndGo } from './session-plan';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * @param {{title: string|null, url: string|null}|null} display  resolved at read
 *   time by ticket-refs.js — never persisted on the row itself.
 */
function toPublicEntry(e, display = null) {
  return {
    id: e._id.toHexString(),
    userId: e.userId,
    source: normalizeSource(e.source),
    ticketId: e.ticketId,
    displayTitle: display?.title ?? null,
    displayUrl: display?.url ?? null,
    date: e.date,
    note: e.note ?? null,
    sortOrder: e.sortOrder ?? null,
    createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : new Date(e.createdAt).toISOString(),
    updatedAt: e.updatedAt ? (e.updatedAt instanceof Date ? e.updatedAt.toISOString() : new Date(e.updatedAt).toISOString()) : null,
  };
}

function toPublicSession(s) {
  return {
    id: s._id.toHexString(),
    workItemId: s.workItemId,
    userId: s.userId,
    clockEventId: s.clockEventId ?? null,
    date: s.date,
    startTime: s.startTime,
    endTime: s.endTime ?? null,
    durationSeconds: s.durationSeconds ?? null,
    createdAt: s.createdAt instanceof Date ? s.createdAt.toISOString() : new Date(s.createdAt).toISOString(),
  };
}

/** "YYYY-MM-DD" for the given tz (IANA name), falling back to UTC if tz is
 * missing/invalid — must match the client's `date` computation (also local),
 * or WorkItems created "today" locally silently vanish from UTC-bucketed
 * lookups for hours around midnight in any timezone behind UTC. */
function todayInTz(tz) {
  if (tz) {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    } catch {
      // fall through to UTC
    }
  }
  return new Date().toISOString().slice(0, 10);
}

function isPreviousDate(date, tz) {
  return date < todayInTz(tz);
}

/** Whether the organization of the shift's team lets timers run side by side (#981). */
async function parallelTimersIn(shift) {
  if (!isValidId(shift.teamId)) return false;
  const team = await Teams.findOneAsync(new Mongo.ObjectID(shift.teamId));
  return team ? (await resolveSettings(team)).parallelTimers.value : false;
}

/**
 * The caller's timer running on `entry`'s ticket, whichever day's work item it
 * runs under (a timer started yesterday runs on yesterday's), or null.
 */
async function runningOnTicket(userId, entry) {
  const sourceOf = (item) => item.source || 'huddle';
  const items = await WorkItems.find(
    { userId, ticketId: entry.ticketId },
    { fields: { source: 1 } },
  ).fetchAsync();
  const ids = items
    .filter((item) => sourceOf(item) === sourceOf(entry))
    .map((item) => item._id.toHexString());
  return Timers.findOneAsync({ userId, workItemId: { $in: ids }, endTime: null });
}

/**
 * Start a timer on `entry` inside the caller's shift, at `now`, and tell
 * Huddle. Without parallel timers every running timer closes first and the
 * newest of them is `previous`, as before #981. With them nothing else stops,
 * and starting a ticket already running gives back its running session.
 */
async function startTimer(userId, entry, now, discardSessionId) {
  const shift = await requireActiveShift(userId);
  const workItemId = entry._id.toHexString();
  const parallel = await parallelTimersIn(shift);
  const insert = async () =>
    Timers.insertAsync({
      workItemId,
      userId,
      clockEventId: shift._id.toHexString(),
      date: entry.date,
      startTime: now,
      endTime: null,
      createdAt: new Date(now),
      ...(await redmineStampFor(entry)),
    });
  if (parallel) {
    // Two devices starting the same ticket at once: the second waits for the
    // first and gets its running timer back, rather than a second one.
    const result = await withTicketStartLock(userId, entry, async () => {
      const running = await runningOnTicket(userId, entry);
      return running ? { running } : { sessionId: await insert() };
    });
    if (result.running) return { started: result.running, previous: null, update: null };
    const started = await Timers.findOneAsync(result.sessionId);
    const update = await announceStart(userId, started, null, discardSessionId);
    return { started, previous: null, update };
  }
  const previous = (await closeAllForUser(userId, now))[0] ?? null;
  const started = await Timers.findOneAsync(await insert());
  const update = await announceStart(userId, started, previous, discardSessionId);
  return { started, previous, update };
}

const timerStartLocks = () => rawDb().collection('timerstartlocks');
/** A start lock older than this was left by a crash, and is taken over. */
const START_LOCK_STALE_MS = 10_000;
const START_LOCK_WAIT_MS = 100;
const START_LOCK_TRIES = 50;

/**
 * Runs `work` holding the caller's lock on `entry`'s ticket (any day's work
 * item for it), across server instances: a row in `timerstartlocks` whose
 * unique `_id` is the user and ticket. A second start waits for the first.
 */
async function withTicketStartLock(userId, entry, work) {
  const _id = `${userId}|${entry.source || 'huddle'}|${entry.ticketId}`;
  for (let tries = 0; ; tries += 1) {
    try {
      await timerStartLocks().insertOne({ _id, at: new Date() });
      break;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const stale = new Date(Date.now() - START_LOCK_STALE_MS);
      await timerStartLocks().deleteOne({ _id, at: { $lt: stale } });
      if (tries >= START_LOCK_TRIES) {
        throw new Meteor.Error('start-in-progress', 'This ticket is already starting. Try again.');
      }
      await new Promise((resolve) => setTimeout(resolve, START_LOCK_WAIT_MS));
    }
  }
  try {
    return await work();
  } finally {
    await timerStartLocks().deleteOne({ _id });
  }
}

/**
 * Tell the team's Huddle about a session that just started (#681): "Started",
 * or "Switched to" when it took over from another ticket.
 *
 * `discardSessionId` names the session whose own update its owner chose not
 * to keep. It is honoured only when that is the session this start closed: if
 * another tab has moved on since the question was asked, the update of
 * whatever is running now is kept and this reads as an ordinary switch.
 * Best-effort: the session is running either way.
 * @returns {Promise<{ postId: string, teamId: string } | null>}
 */
async function announceStart(userId, session, previous, discardSessionId) {
  const discardPrevious =
    typeof discardSessionId === 'string' && previous?._id.toHexString() === discardSessionId;
  if (discardPrevious) await discardTimerUpdate(userId, previous);
  const action = startAction({
    previousWorkItemId: previous?.workItemId ?? null,
    workItemId: session.workItemId,
    discardPrevious,
  });
  // Touch and go on today's plan (M4): a check-off is its own update, read
  // before the one for what's started.
  const checkedOff = await planTouchAndGo(userId, previous, session, { discardPrevious });
  if (checkedOff) await postCheckedOff(userId, checkedOff, { at: session.startTime - 1 });
  return action ? await postTimerUpdate(action, session, { remember: true, at: session.startTime }) : null;
}

/**
 * The caller's running shift, or a hard stop.
 *
 * A ticket timer may only run inside a shift. That is what lets the
 * existing 8h auto-clockout close ticket sessions for free, and what lets the
 * Dashboard timesheet nest a session under the shift that contains it.
 * Source-agnostic on purpose: it works the same for a Huddle team and a
 * personal workspace.
 */
async function requireActiveShift(userId) {
  const shift = await ClockEvents.findOneAsync({ userId, endTime: null });
  if (!shift) throw new Meteor.Error('no-active-shift', 'Clock in to start a ticket timer');
  return shift;
}

/** Admin timesheet notifications are a Huddle-team concept; Redmine has no team. */
async function notifyTimesheetAdmins(actorUserId, ticketId, date, action) {
  if (!isValidId(ticketId)) return;
  const ticket = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));
  if (!ticket || !isValidId(ticket.teamId)) return;
  const team = await Teams.findOneAsync(new Mongo.ObjectID(ticket.teamId));
  if (!team || !team.admins || team.admins.length === 0) return;
  const actorName = await userDisplayName(actorUserId);
  await Promise.all(
    team.admins
      .filter((adminId) => adminId !== actorUserId)
      .map((adminId) =>
        createNotification({
          userId: adminId,
          title: 'Timesheet Update',
          body: `${actorName} has ${action} a timesheet entry for ${date} in ${team.name}`,
          data: {
            type: 'timesheet-entry-changed',
            ticketId,
            date,
            teamId: ticket.teamId,
            userId: actorUserId,
            url: `/app/dashboard?tab=timesheet&memberId=${actorUserId}&teamId=${ticket.teamId}`,
          },
        }).catch(() => {})
      )
  );
}

/**
 * Shape a day's entries + sessions for the wire, resolving titles in one batch.
 * Titles are resolved under `viewerId`'s access, which differs from `userId`
 * when an admin reads a member's day.
 */
async function toPublicDay(userId, entries, viewerId = userId) {
  const display = await resolveTicketRefs(
    userId,
    entries.map(({ entry }) => entry),
    viewerId,
  );
  return entries.map(({ entry, sessions }) => ({
    entry: toPublicEntry(entry, display.get(refKey(normalizeSource(entry.source), entry.ticketId))),
    sessions: sessions.map(toPublicSession),
  }));
}

/** The team that owns a ticket. Null when the ticket is untracked or gone. */
export async function teamForTicket(ticketId) {
  if (!isValidId(ticketId)) return null;
  const ticket = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));
  if (!ticket || !isValidId(ticket.teamId)) return null;
  return Teams.findOneAsync(new Mongo.ObjectID(ticket.teamId));
}

/** The team that owns a work item, via its ticket. Null when untracked. */
export async function teamForEntry(entry) {
  return teamForTicket(entry?.ticketId);
}

/** Total logged seconds across a work item's completed sessions. */
async function loggedSeconds(entryId) {
  const sessions = await Timers.find({ workItemId: entryId, endTime: { $ne: null } }).fetchAsync();
  return sessions.reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0);
}

/**
 * Moving an entry to another ticket says its time was spent on that ticket, so
 * its sessions now belong to whatever that ticket is linked to, if anything —
 * except time on an issue-day that has already been sent (see
 * `sessionIssuesAfterMove`).
 *
 * @returns {Promise<() => Promise<void>>} puts the stamps back, for a caller
 *   whose own write then fails
 */
async function restampSessions(entry, newTicketId) {
  const [sessions, stamp, ledger] = await Promise.all([
    Timers.find(
      { workItemId: entry._id.toHexString() },
      { fields: { redmineIssueId: 1, date: 1, endTime: 1 } },
    ).fetchAsync(),
    redmineStampFor({ source: HUDDLE, ticketId: newTicketId }),
    pushLedgerFor(entry.userId),
  ]);
  const moved = sessionIssuesAfterMove({
    sessions,
    date: entry.date,
    previousIssueId: normalizeSource(entry.source) === REDMINE ? entry.ticketId : null,
    nextIssueId: stamp.redmineIssueId ?? null,
    ledger,
  });

  const writeStamps = (stamps) => {
    const idsByIssue = new Map();
    for (const { sessionId, issueId } of stamps) {
      idsByIssue.set(issueId, [...(idsByIssue.get(issueId) ?? []), sessionId]);
    }
    return Promise.all(
      [...idsByIssue].map(([issueId, ids]) =>
        Timers.updateAsync(
          { _id: { $in: ids } },
          issueId ? { $set: { redmineIssueId: issueId } } : { $unset: { redmineIssueId: '' } },
          { multi: true },
        ),
      ),
    );
  };

  // There are no transactions here, and a stamp decides which Redmine issue
  // time is sent to, which can never be taken back. So the stamps move first,
  // and are put back if anything after them fails; a restore that itself fails
  // is logged for reconciliation by hand.
  const original = sessions.map((s) => ({ sessionId: s._id, issueId: s.redmineIssueId ?? null }));
  const restore = async () => {
    try {
      await writeStamps(original);
    } catch (err) {
      console.error('[timers] RECONCILE: session stamps left moved after a failed entry move', {
        workItemId: entry._id.toHexString(),
        userId: entry.userId,
        err,
      });
    }
  };
  try {
    await writeStamps(moved);
  } catch (err) {
    await restore();
    throw err;
  }
  return restore;
}

// ─── Mutations ───────────────────────────────────────────────────────────────
// Extracted so an approved change request can replay the same write the direct
// path would have made. `actorId` is who the change is attributed to — the
// requester, even when an admin is the one approving it.

/**
 * Apply a note/duration/ticket change to a work item.
 *
 * `onCommit` fires immediately before the first write — see applyClockUpdate.
 */
export async function applyTimerUpdate(
  entry,
  { note, durationSeconds, ticketId },
  actorId,
  { notifyAdmins = true, onCommit } = {}
) {
  const entryId = entry._id.toHexString();
  const $set = { updatedAt: new Date() };
  const $unset = {};
  if (ticketId && ticketId !== entry.ticketId) {
    // Retargeting always picks a Huddle ticket, so a Redmine entry moved this
    // way becomes a Huddle one and must stop being matched by `sourceSelector`.
    $set.ticketId = ticketId;
    $set.source = HUDDLE;
  }
  if (note !== undefined) {
    if (note === null || note === '') $unset.note = '';
    else $set.note = note;
  }
  const updateDoc = { $set };
  if (Object.keys($unset).length) updateDoc.$unset = $unset;
  onCommit?.();
  // Stamps before the entry: if the entry's write fails they are put back, so
  // an entry is never left on the new ticket with time still stamped for the old.
  const restoreStamps = $set.ticketId ? await restampSessions(entry, $set.ticketId) : null;
  try {
    await WorkItems.updateAsync(entry._id, updateDoc);
  } catch (err) {
    await restoreStamps?.();
    throw err;
  }

  if (durationSeconds !== undefined) {
    const isRunning = await Timers.findOneAsync({ workItemId: entryId, endTime: null });
    if (!isRunning) {
      const sessions = await Timers.find(
        { workItemId: entryId, endTime: { $ne: null } },
        { sort: { startTime: -1 } }
      ).fetchAsync();
      if (sessions.length > 0) {
        const otherTotal = sessions.slice(1).reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0);
        const lastDuration = Math.max(0, durationSeconds - otherTotal);
        await Timers.updateAsync(sessions[0]._id, { $set: { durationSeconds: lastDuration } });
      }
    }
  }

  const updated = await WorkItems.findOneAsync(entry._id);
  const finalSource = normalizeSource(updated.source);
  // Source-aware title/link: a Redmine entry has no row in `Tickets`, so its
  // subject comes from the instance instead.
  const display = await resolveTicketRefs(actorId, [updated]);
  // Timesheet admins are a Huddle team concept; a Redmine entry has no team.
  if (notifyAdmins && finalSource === HUDDLE) {
    notifyTimesheetAdmins(actorId, updated.ticketId, updated.date, 'updated').catch(() => {});
  }
  return { entry: toPublicEntry(updated, display.get(refKey(finalSource, updated.ticketId))) };
}

/** Delete a work item and every timer session under it. */
export async function applyTimerDelete(entry, actorId, notifyAdmins = true, onCommit) {
  const entryId = entry._id.toHexString();
  onCommit?.();
  const deletedSessions = await Timers.removeAsync({ workItemId: entryId });
  await WorkItems.removeAsync(entry._id);
  if (notifyAdmins && normalizeSource(entry.source) === HUDDLE) {
    notifyTimesheetAdmins(actorId, entry.ticketId, entry.date, 'deleted').catch(() => {});
  }
  return { deletedEntry: true, deletedSessions };
}

async function getDayEntries(userId, dateStr) {
  const entries = await WorkItems.find({ userId, date: dateStr }).fetchAsync();
  if (!entries.length) return [];
  const entryIds = entries.map((e) => e._id.toHexString());
  const sessions = await Timers.find(
    { userId, workItemId: { $in: entryIds }, date: dateStr },
    { sort: { startTime: 1 } }
  ).fetchAsync();
  const sessionsByWorkItem = new Map();
  for (const s of sessions) {
    const arr = sessionsByWorkItem.get(s.workItemId) ?? [];
    arr.push(s);
    sessionsByWorkItem.set(s.workItemId, arr);
  }
  return entries.map((e) => ({
    entry: e,
    sessions: sessionsByWorkItem.get(e._id.toHexString()) ?? [],
  }));
}

// ─── Methods ──────────────────────────────────────────────────────────────────

/** Most sessions a ticket page's Activity lists. */
const TICKET_SESSIONS_LIMIT = 100;

/** Most tickets one `getTicketTotals` call answers for: a page of the Tickets list. */
const TICKET_TOTALS_LIMIT = 500;

/** Each session with its work item, as `redmineReceiptsFor` takes them. */
async function withWorkItems(sessions) {
  const ids = [...new Set(sessions.map((s) => s.workItemId))].filter(isObjectIdHex);
  const items = ids.length
    ? await WorkItems.find({ _id: { $in: ids.map((id) => new Mongo.ObjectID(id)) } }, {
        fields: { source: 1, ticketId: 1 },
      }).fetchAsync()
    : [];
  const byId = new Map(items.map((e) => [e._id.toHexString(), e]));
  return sessions.map((session) => ({ session, workItem: byId.get(session.workItemId) ?? null }));
}

/** Ids (hex) of the caller's WorkItems for one ticket in one source. */
async function callerWorkItemIds(userId, ticketId, source) {
  const items = await WorkItems.find(
    { userId, ticketId, ...sourceSelector(normalizeSource(source)) },
    { fields: { _id: 1 } }
  ).fetchAsync();
  return items.map((e) => e._id.toHexString());
}

/**
 * Selector for the caller's own sessions on one ticket. For a Redmine issue
 * that is the time logged on the issue itself plus the time logged on
 * TimeHuddle tickets while they were linked to it — the same time the push
 * sends to that issue.
 */
async function callerSessionSelector(userId, ticketId, source) {
  const entryIds = await callerWorkItemIds(userId, ticketId, source);
  const onWorkItems = { workItemId: { $in: entryIds } };
  if (normalizeSource(source) !== REDMINE) return { userId, ...onWorkItems };

  // A link names an issue on the deployment's own Redmine. For a caller on a
  // custom instance (dev/test) the same number is a different issue.
  const account = await findRedmineAccount(userId);
  return !account || onDefaultRedmine(account)
    ? { userId, $or: [onWorkItems, { redmineIssueId: String(ticketId) }] }
    : { userId, ...onWorkItems };
}

/**
 * The caller's own closed seconds on one ticket in TimeHuddle; a Redmine
 * issue's, and the part of a ticket's that went to a linked issue, with each
 * day rounded as a send rounds it.
 */
async function trackedTicketSeconds(userId, ticketId, source) {
  if (normalizeSource(source) === REDMINE) {
    const rounded = await roundedIssueSeconds(userId, [String(ticketId)]);
    if (rounded.has(String(ticketId))) return rounded.get(String(ticketId));
  }
  const selector = await callerSessionSelector(userId, ticketId, source);
  const agg = await rawDb().collection('timers').aggregate([
    { $match: { ...selector, endTime: { $ne: null } } },
    { $group: { _id: null, total: { $sum: '$durationSeconds' } } },
  ]).toArray();
  const total = agg[0]?.total ?? 0;
  if (!total || normalizeSource(source) !== HUDDLE) return total;
  const extra = await linkedSendAdjustment(userId, [String(ticketId)]);
  return total + (extra.get(String(ticketId)) ?? 0);
}

/**
 * The caller's own time in Redmine on the ticket's issue (a Redmine issue, or
 * the one a TimeHuddle ticket is linked to) that this TimeHuddle did not send.
 */
async function redmineOnlySecondsOn(userId, ticketId, source) {
  if (normalizeSource(source) === REDMINE) return ownRedmineOnlySeconds(userId, String(ticketId));
  if (!isValidId(ticketId)) return 0;
  const ticket = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId), {
    fields: { linkedIssue: 1 },
  });
  const link = ticket?.linkedIssue;
  if (link?.source !== REDMINE) return 0;
  return ownRedmineOnlySeconds(userId, String(link.id), link.host ?? null);
}

Meteor.methods({
  /** Get entries + sessions for a calendar day (YYYY-MM-DD). */
  async 'timers.getDay'({ date, tz = 'UTC' } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const entries = await getDayEntries(userId, date);
    return { entries: await toPublicDay(userId, entries) };
  },

  /** Get entries + sessions for today. Admin can pass userId. */
  async 'timers.getToday'({ tz = 'UTC', userId: targetUserId } = {}) {
    const identity = await requireIdentity(this);
    const requesterId = identity.userId;
    let userId = requesterId;

    if (targetUserId && targetUserId !== requesterId) {
      const adminTeam = await Teams.findOneAsync({
        admins: requesterId,
        $or: [{ members: targetUserId }, { admins: targetUserId }],
      });
      if (!adminTeam) throw new Meteor.Error('forbidden', 'Forbidden');
      userId = targetUserId;
    }

    const today = todayInTz(tz);
    const entries = await getDayEntries(userId, today);
    return { entries: await toPublicDay(userId, entries, requesterId) };
  },

  /** Get per-day totals for a 7-day week starting at date (YYYY-MM-DD). */
  async 'timers.getWeek'({ date, tz = 'UTC' } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const [year, month, day] = date.split('-').map(Number);
    const now = Date.now();
    const dates = Array.from({ length: 7 }, (_, i) =>
      new Date(Date.UTC(year, month - 1, day + i)).toISOString().slice(0, 10),
    );
    const timers = await rawDb()
      .collection('timers')
      .find(
        { userId, date: { $in: dates } },
        { projection: { date: 1, startTime: 1, endTime: 1, durationSeconds: 1 } },
      )
      .toArray();
    // Timers running side by side (#981) count their shared time once. A
    // closed timer spans its duration, which an edit may have changed.
    const days = dates.map((date) => ({
      date,
      totalSeconds: coveredSeconds(
        timers
          .filter((timer) => timer.date === date)
          .map((timer) => ({
            start: timer.startTime,
            end: timer.endTime == null ? now : timer.startTime + (timer.durationSeconds ?? 0) * 1000,
          })),
      ),
    }));
    return { days };
  },

  /**
   * The current user's running timers, newest first (#981), and whether the
   * shift they run in allows several at once. `session` is the newest or null,
   * for app versions that know only one.
   */
  async 'timers.getRunning'() {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const [running, shift] = await Promise.all([
      Timers.find({ userId, endTime: null }, { sort: { startTime: -1 } }).fetchAsync(),
      ClockEvents.findOneAsync({ userId, endTime: null }),
    ]);
    const sessions = running.map(toPublicSession);
    const parallel = shift ? await parallelTimersIn(shift) : false;
    return { session: sessions[0] ?? null, sessions, parallel };
  },

  /** Get all running timers for members of a team. */
  async 'timers.getTeamRunning'({ teamId } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(teamId)) throw new Meteor.Error('not-found', 'Team not found');
    const team = await rawDb().collection('teams').findOne({ _id: new ObjectId(teamId) });
    if (!team) throw new Meteor.Error('not-found', 'Team not found');
    const allMembers = Array.from(new Set([...(team.members ?? []), ...(team.admins ?? [])]));
    if (!allMembers.includes(userId)) throw new Meteor.Error('forbidden', 'Forbidden');

    const tickets = await Tickets.find(
      { teamId },
      { fields: { title: 1, priority: 1 } }
    ).fetchAsync();
    const ticketMap = new Map(tickets.map((t) => [t._id.toHexString(), t]));
    const ticketIds = [...ticketMap.keys()];
    if (!ticketIds.length) return { timers: [] };

    // Team-scoped by definition, so Huddle-sourced only: a Redmine WorkItem is
    // personal to its owner's API key and has no team to surface it under.
    const runningWorkItems = await WorkItems.find({
      ticketId: { $in: ticketIds },
      userId: { $in: allMembers },
      ...sourceSelector(HUDDLE),
    }).fetchAsync();
    const workItemIds = runningWorkItems.map((wi) => wi._id.toHexString());
    if (!workItemIds.length) return { timers: [] };

    const runningTimers = await Timers.find({
      workItemId: { $in: workItemIds },
      endTime: null,
    }).fetchAsync();
    if (!runningTimers.length) return { timers: [] };

    const userIds = [...new Set(runningTimers.map((t) => t.userId))];
    const db = rawDb();
    const [users, profiles] = await Promise.all([
      db.collection('users').find({ _id: { $in: userIds.map(String) } }, { projection: { image: 1 } }).toArray(),
      db.collection('profiles').find({ userId: { $in: userIds }, app: 'timeharbor' }, { projection: { userId: 1, displayName: 1, avatar: 1 } }).toArray(),
    ]);

    const imageMap = new Map(users.map(u => [String(u._id), u.image ?? null]));
    const profileMap = new Map(profiles.map((p) => [p.userId, p]));
    const workItemMap = new Map(runningWorkItems.map((wi) => [wi._id.toHexString(), wi]));

    const names = await Promise.all(userIds.map(id => userDisplayName(id)));
    const nameMap = new Map(userIds.map((id, i) => [id, names[i]]));

    return {
      timers: runningTimers.map((timer) => {
        const workItem = workItemMap.get(timer.workItemId);
        const profile = profileMap.get(timer.userId);
        return {
          timerId: timer._id.toHexString(),
          workItemId: timer.workItemId,
          userId: timer.userId,
          userName: profile?.displayName || nameMap.get(timer.userId) || 'Unknown',
          userImage: profile?.avatar ?? imageMap.get(timer.userId) ?? null,
          ticketId: workItem?.ticketId ?? '',
          ticketTitle: workItem ? (ticketMap.get(workItem.ticketId)?.title ?? '') : '',
          ticketPriority: workItem ? (ticketMap.get(workItem.ticketId)?.priority ?? null) : null,
          startTime: timer.startTime,
        };
      }),
    };
  },

  /**
   * Get the caller's own total seconds for a ticket: their closed sessions
   * (Redmine-bound days rounded as a send rounds them), plus their own time on
   * its Redmine issue that this TimeHuddle did not send, read live.
   * Scoped to the caller: unscoped, any user could read everyone's time on any ticket.
   */
  async 'timers.getTicketTotal'({ ticketId, source } = {}) {
    const { userId } = await requireIdentity(this);
    const [tracked, inRedmineOnly] = await Promise.all([
      trackedTicketSeconds(userId, ticketId, source),
      redmineOnlySecondsOn(userId, ticketId, source),
    ]);
    return { totalSeconds: tracked + inRedmineOnly };
  },

  /**
   * The caller's own timer sessions on one ticket, newest first, for the ticket
   * page's Activity. A running session is included with `endTime: null`.
   * Scoped to the caller, like `getTicketTotal`: other people's sessions on the
   * same ticket are never returned.
   */
  async 'timers.getTicketSessions'({ ticketId, source } = {}) {
    const { userId } = await requireIdentity(this);
    if (typeof ticketId !== 'string' || !ticketId) {
      throw new Meteor.Error('bad-request', 'ticketId is required');
    }
    const sessions = await Timers.find(
      await callerSessionSelector(userId, ticketId, source),
      { sort: { startTime: -1 }, limit: TICKET_SESSIONS_LIMIT }
    ).fetchAsync();
    const receipts = await redmineReceiptsFor(userId, await withWorkItems(sessions));
    return {
      sessions: sessions.map((t, i) => ({
        id: t._id.toHexString(),
        date: t.date,
        startTime: t.startTime,
        endTime: t.endTime ?? null,
        durationSeconds: t.durationSeconds ?? null,
        redmine: receipts[i],
      })),
    };
  },

  /**
   * The caller's own total closed seconds on each of several tickets, of any
   * source, for the Tickets list's rows: `{ totals: { [source:ticketId]: seconds } }`,
   * with tickets that have none left out. The same time `getTicketTotal` counts
   * for one ticket: a Redmine issue's includes time on TimeHuddle tickets while
   * they were linked to it, and each of its days is rounded as a send rounds it.
   * A source with no timers has nothing to add.
   */
  async 'timers.getTicketTotals'({ tickets } = {}) {
    const { userId } = await requireIdentity(this);
    if (!Array.isArray(tickets) || tickets.length > TICKET_TOTALS_LIMIT) {
      throw new Meteor.Error('bad-request', `Up to ${TICKET_TOTALS_LIMIT} tickets are required`);
    }
    const idsBySource = new Map();
    for (const ticket of tickets) {
      const { source, ticketId } = ticket ?? {};
      if (typeof ticketId !== 'string' || !ticketId || ![HUDDLE, REDMINE].includes(source)) continue;
      idsBySource.set(source, [...(idsBySource.get(source) ?? []), ticketId]);
    }
    if (!idsBySource.size) return { totals: {} };

    const items = await WorkItems.find(
      {
        userId,
        $or: [...idsBySource].map(([source, ids]) => ({
          ticketId: { $in: ids },
          ...sourceSelector(source),
        })),
      },
      { fields: { ticketId: 1, source: 1 } }
    ).fetchAsync();
    const keyByItem = new Map(
      items.map((e) => [e._id.toHexString(), refKey(normalizeSource(e.source), e.ticketId)])
    );
    const totals = {};
    const add = (key, seconds) => {
      if (seconds > 0) totals[key] = (totals[key] ?? 0) + seconds;
    };
    const timers = rawDb().collection('timers');
    if (keyByItem.size) {
      const perItem = await timers.aggregate([
        { $match: { userId, workItemId: { $in: [...keyByItem.keys()] }, endTime: { $ne: null } } },
        { $group: { _id: '$workItemId', total: { $sum: '$durationSeconds' } } },
      ]).toArray();
      for (const { _id, total } of perItem) add(keyByItem.get(_id), total);
    }

    // As `callerSessionSelector`: a link names an issue on the default Redmine.
    const issueIds = idsBySource.get(REDMINE) ?? [];
    const account = issueIds.length ? await findRedmineAccount(userId) : null;
    if (issueIds.length && (!account || onDefaultRedmine(account))) {
      const issueItems = [...keyByItem].filter(([, key]) => key.startsWith(`${REDMINE}:`));
      const linked = await timers.aggregate([
        {
          $match: {
            userId,
            redmineIssueId: { $in: issueIds },
            workItemId: { $nin: issueItems.map(([id]) => id) },
            endTime: { $ne: null },
          },
        },
        { $group: { _id: '$redmineIssueId', total: { $sum: '$durationSeconds' } } },
      ]).toArray();
      for (const { _id, total } of linked) add(refKey(REDMINE, _id), total);
    }
    // Rounded as a send rounds each day, so the row shows what goes to Redmine.
    for (const [issueId, seconds] of await roundedIssueSeconds(userId, issueIds)) {
      totals[refKey(REDMINE, issueId)] = seconds;
    }
    const huddleIds = (idsBySource.get(HUDDLE) ?? []).filter((id) => totals[refKey(HUDDLE, id)]);
    // Negative where time was marked "Never send", so applied as it is.
    for (const [ticketId, seconds] of await linkedSendAdjustment(userId, huddleIds)) {
      const key = refKey(HUDDLE, ticketId);
      totals[key] = Math.max(0, totals[key] + seconds);
    }

    // Your own time in Redmine that this TimeHuddle didn't send, on each issue
    // or on the issue a ticket is linked to, as the ticket page counts it.
    const own = await ownRedmineOnlyByIssue(userId);
    if (own.byIssue.size) {
      for (const issueId of issueIds) add(refKey(REDMINE, issueId), own.byIssue.get(issueId) ?? 0);
      const huddle = (idsBySource.get(HUDDLE) ?? []).filter(isValidId);
      const linked = huddle.length
        ? await Tickets.find(
            {
              _id: { $in: huddle.map((id) => new Mongo.ObjectID(id)) },
              'linkedIssue.source': REDMINE,
            },
            { fields: { linkedIssue: 1 } }
          ).fetchAsync()
        : [];
      for (const ticket of linked) {
        const { id, host } = ticket.linkedIssue;
        if (host && host !== own.host) continue;
        add(refKey(HUDDLE, ticket._id.toHexString()), own.byIssue.get(String(id)) ?? 0);
      }
    }
    // A ticket whose time was all kept from Redmine has none to show.
    return { totals: Object.fromEntries(Object.entries(totals).filter(([, s]) => s > 0)) };
  },

  /**
   * Get or create a WorkItem for a ticket on a given date. Optionally start a timer.
   *
   * `source` defaults to Huddle so existing callers are unchanged; My Board
   * passes the row's own source. The uniqueness key is
   * `{userId, source, ticketId, date}` — without `source`, Redmine issue #42
   * and a Huddle ticket would share a row.
   */
  async 'timers.createEntry'({
    ticketId,
    source,
    date,
    note,
    startNow = false,
    notifyAdmins = true,
    tz,
    discardSessionId,
  } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticketSource = normalizeSource(source);
    if (typeof ticketId !== 'string' || !ticketId) {
      throw new Meteor.Error('not-found', 'Ticket not found');
    }
    const display = await resolveTicketRef(userId, ticketSource, ticketId);

    // Check if a work item already exists for this user+source+ticket+date
    let entry = await WorkItems.findOneAsync({
      userId,
      ticketId,
      date,
      ...sourceSelector(ticketSource),
    });
    let isNewEntry = false;

    if (!entry) {
      // Create new work item only if one doesn't exist
      const entryId = await WorkItems.insertAsync({
        userId,
        source: ticketSource,
        ticketId,
        date,
        ...(note ? { note } : {}),
        createdAt: new Date(),
      });
      entry = await WorkItems.findOneAsync(entryId);
      isNewEntry = true;
    } else if (note && !entry.note) {
      // Update note if provided and entry doesn't have one yet
      await WorkItems.updateAsync(entry._id, { $set: { note, updatedAt: new Date() } });
      entry = await WorkItems.findOneAsync(entry._id);
    }

    let session = null;
    let update = null;
    if (startNow) {
      if (isPreviousDate(date, tz)) throw new Meteor.Error('invalid-date', 'Cannot start a timer on a previous day');
      // One time for the session closed, the one started and their updates (#959).
      const result = await startTimer(userId, entry, Date.now(), discardSessionId);
      session = toPublicSession(result.started);
      update = result.update;
    }

    // Only notify admins if we actually created a new entry (not when reusing existing)
    if (notifyAdmins && isNewEntry && ticketSource === HUDDLE) {
      notifyTimesheetAdmins(userId, ticketId, date, 'added').catch(() => {});
    }

    return { entry: toPublicEntry(entry, display), session, update };
  },

  /**
   * Start a timer for a WorkItem (see `startTimer`). The time is the
   * server's (#959), one for the session closed, the one started and their
   * updates; a `now` older apps still send is ignored.
   */
  async 'timers.startSession'({ entryId, tz, discardSessionId } = {}) {
    const now = Date.now();
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(entryId)) throw new Meteor.Error('not-found', 'WorkItem not found');
    const entry = await WorkItems.findOneAsync(new Mongo.ObjectID(entryId));
    if (!entry) throw new Meteor.Error('not-found', 'WorkItem not found');
    if (entry.userId !== userId) throw new Meteor.Error('forbidden', 'Forbidden');
    if (isPreviousDate(entry.date, tz)) throw new Meteor.Error('invalid-date', 'Cannot start a timer on a previous day');

    const { started, previous, update } = await startTimer(userId, entry, now, discardSessionId);
    return {
      session: toPublicSession(started),
      closedSessionId: previous?._id.toHexString() ?? null,
      update,
    };
  },

  /**
   * Stop a running timer session, and say so in Huddle. `discardUpdate` is for
   * a stint its owner chose not to keep: the session's own "Started" update is
   * removed instead, and nothing is posted. The time is the server's (#959),
   * shared with the update; a `now` older apps still send is ignored.
   */
  async 'timers.stopSession'({ sessionId, discardUpdate = false } = {}) {
    const now = Date.now();
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(sessionId)) throw new Meteor.Error('not-found', 'Session not found');
    const session = await Timers.findOneAsync(new Mongo.ObjectID(sessionId));
    if (!session) throw new Meteor.Error('not-found', 'Session not found');
    if (session.userId !== userId) throw new Meteor.Error('forbidden', 'Forbidden');
    if (session.endTime !== null) throw new Meteor.Error('already-stopped', 'Session already stopped');
    const durationSeconds = Math.max(0, Math.floor((now - session.startTime) / 1000));
    // Claimed in the write itself, so of two stops at once only one goes on.
    const closed = await Timers.updateAsync(
      { _id: session._id, endTime: null },
      { $set: { endTime: now, durationSeconds } },
    );
    if (!closed) throw new Meteor.Error('already-stopped', 'Session already stopped');
    const updated = await Timers.findOneAsync(session._id);
    let update = null;
    if (discardUpdate === true) await discardTimerUpdate(userId, session);
    else update = await postTimerUpdate(TimerUpdate.STOPPED, session, { at: now });
    return { session: toPublicSession(updated), update };
  },

  /** Update a WorkItem's note, duration, and/or ticket. */
  async 'timers.updateEntry'({
    entryId,
    note,
    durationSeconds,
    ticketId,
    description,
    videoUrl,
  } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(entryId)) throw new Meteor.Error('not-found', 'WorkItem not found');
    const entry = await WorkItems.findOneAsync(new Mongo.ObjectID(entryId));
    if (!entry) throw new Meteor.Error('not-found', 'WorkItem not found');
    if (entry.userId !== userId) throw new Meteor.Error('forbidden', 'Forbidden');

    // Retargeting is Huddle-only: the Work page's ticket picker lists Huddle
    // tickets, and moving logged time onto a *different* Redmine issue is a
    // sync concern, not an edit.
    const retargeting = Boolean(ticketId) && ticketId !== entry.ticketId;
    if (retargeting) {
      try {
        await resolveTicketRef(userId, HUDDLE, ticketId);
      } catch (err) {
        if (err?.error === 'not-found') throw new Meteor.Error('ticket-not-found', 'Ticket not found');
        throw err;
      }
    }

    // Only a change to logged time is a payroll claim. Re-labelling an entry —
    // a note tweak or moving it to the right ticket — stays direct.
    if (durationSeconds !== undefined) {
      const sourceTeam = await teamForEntry(entry);
      // A move lands the time on the destination team's timesheet, so that
      // team's admins are entitled to review it too — gating on the source
      // alone would let a solo-admin team be used to stage the claim.
      const destinationTeam =
        ticketId && ticketId !== entry.ticketId ? await teamForTicket(ticketId) : sourceTeam;
      const reviewingTeam = [destinationTeam, sourceTeam].find((t) =>
        requiresApproval(t, userId)
      );
      if (reviewingTeam) {
        const ticket = await Tickets.findOneAsync(new Mongo.ObjectID(entry.ticketId));
        const request = await submitChangeRequest({
          requesterId: userId,
          team: reviewingTeam,
          kind: 'timer',
          action: 'update',
          targetId: entryId,
          payload: { note, durationSeconds, ticketId },
          baseline: {
            note: entry.note ?? null,
            ticketId: entry.ticketId,
            durationSeconds: await loggedSeconds(entryId),
          },
          label: `${ticket?.title ?? 'a ticket'} — ${entry.date}`,
          description,
          videoUrl,
        });
        return { pending: true, request };
      }
    }

    return applyTimerUpdate(entry, { note, durationSeconds, ticketId }, userId);
  },

  /** Delete a WorkItem and all its timers. */
  async 'timers.deleteEntry'({ entryId, notifyAdmins = true, description, videoUrl } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(entryId)) throw new Meteor.Error('not-found', 'WorkItem not found');
    const entry = await WorkItems.findOneAsync(new Mongo.ObjectID(entryId));
    if (!entry) throw new Meteor.Error('not-found', 'WorkItem not found');
    if (entry.userId !== userId) throw new Meteor.Error('forbidden', 'Forbidden');

    const team = await teamForEntry(entry);
    if (requiresApproval(team, userId)) {
      // A Redmine entry has no Huddle ticket to name, so fall back to its ref.
      const ticket =
        normalizeSource(entry.source) === HUDDLE
          ? await Tickets.findOneAsync(new Mongo.ObjectID(entry.ticketId))
          : null;
      const request = await submitChangeRequest({
        requesterId: userId,
        team,
        kind: 'timer',
        action: 'delete',
        targetId: entryId,
        // The ticket is named so its label can be redacted after the entry is gone (#939).
        payload: { notifyAdmins, ...(ticket ? { ticketId: entry.ticketId } : {}) },
        label: `${ticket?.title ?? `#${entry.ticketId}`} — ${entry.date}`,
        description,
        videoUrl,
      });
      return { pending: true, request };
    }

    return applyTimerDelete(entry, userId, notifyAdmins);
  },

  /** Copy entries from the most recent previous day into toDate. */
  async 'timers.copyPrevious'({ toDate } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const prev = await WorkItems.findOneAsync(
      { userId, date: { $lt: toDate } },
      { sort: { date: -1 } }
    );
    if (!prev) return { created: 0 };
    const prevEntries = await WorkItems.find({ userId, date: prev.date }).fetchAsync();
    if (!prevEntries.length) return { created: 0 };

    const sig = (e) => `${normalizeSource(e.source)}::${e.ticketId}::${e.note ?? ''}::${e.sortOrder ?? ''}`;
    const existing = await WorkItems.find({ userId, date: toDate }).fetchAsync();
    const existingCounts = new Map();
    for (const e of existing) {
      const k = sig(e);
      existingCounts.set(k, (existingCounts.get(k) ?? 0) + 1);
    }

    let created = 0;
    for (const e of prevEntries) {
      const k = sig(e);
      const rem = existingCounts.get(k) ?? 0;
      if (rem > 0) { existingCounts.set(k, rem - 1); continue; }
      await WorkItems.insertAsync({
        userId,
        source: normalizeSource(e.source),
        ticketId: e.ticketId,
        date: toDate,
        ...(e.note ? { note: e.note } : {}),
        ...(e.sortOrder !== undefined ? { sortOrder: e.sortOrder } : {}),
        createdAt: new Date(),
      });
      created++;
    }
    return { created };
  },

  /** Get tickets worked on by user in last 48 hours (for work summary tags). */
  async 'timers.getUserWorkSummary'({ userId } = {}) {
    const identity = await requireIdentity(this);
    const requesterId = identity.userId;

    // Permission check: can view own summary, or teammate can view
    if (userId !== requesterId) {
      // Check if they share a non-personal team
      const sharedTeam = await Teams.findOneAsync({
        isPersonal: { $ne: true },
        $or: [
          { members: requesterId, $or: [{ members: userId }, { admins: userId }] },
          { admins: requesterId, $or: [{ members: userId }, { admins: userId }] },
        ],
      });
      if (!sharedTeam) throw new Meteor.Error('forbidden', 'Forbidden');
    }

    // Query timers from last 48 hours
    const fortyEightHoursAgo = Date.now() - (48 * 60 * 60 * 1000);
    const recentTimers = await Timers.find({
      userId,
      $or: [
        { startTime: { $gte: fortyEightHoursAgo } },
        { endTime: { $gte: fortyEightHoursAgo } },
      ],
    }).fetchAsync();

    if (!recentTimers.length) return { items: [] };

    // Get unique WorkItem IDs
    const workItemIds = [...new Set(recentTimers.map((t) => t.workItemId))];
    
    // Fetch WorkItems to get ticket IDs. Huddle-sourced only: this summary is
    // shown to teammates, and a Redmine issue is private to its owner's key.
    const workItems = await WorkItems.find({
      _id: { $in: workItemIds.filter(isValidId).map((id) => new Mongo.ObjectID(id)) },
      ...sourceSelector(HUDDLE),
    }).fetchAsync();

    const ticketIds = [...new Set(workItems.map((wi) => wi.ticketId).filter(isValidId))];
    if (!ticketIds.length) return { items: [] };

    // Fetch tickets (excluding deleted)
    const tickets = await Tickets.find({
      _id: { $in: ticketIds.map((id) => new Mongo.ObjectID(id)) },
      deleted: { $ne: true },
    }, { fields: { title: 1, teamId: 1 } }).fetchAsync();

    // Only tickets of teams the viewer can read, the person themselves
    // included: sharing one team doesn't show another's titles, and a member
    // removed from a team stops seeing its titles change (#939).
    const readable = await readableTeamIds(requesterId, tickets.map((t) => t.teamId));

    return {
      items: tickets.filter((t) => readable.has(t.teamId)).map((t) => ({
        id: t._id.toHexString(),
        title: t.title,
      })),
    };
  },
});

/** Live timer pub for the current user — replaces /v1/timers/ws */
Meteor.publish('timers.liveForUser', async function () {
  if (!this.userId) return this.ready();
  return Timers.find({ userId: this.userId, endTime: null });
});
