/**
 * Timer helpers the clock domain needs: pause/resume/stop close or restart the
 * user's running work-timer, and the timesheet nests each shift's ticket
 * sessions under it. Port of the timer-session helpers in
 * backend/src/services/timer.service.ts (closeRunningForUser, closeAllForUser,
 * findClosedAtTime, restartTimersForWorkItems).
 *
 * Writes go through the native driver on the shared `timers` collection, so they
 * land in the oplog and the `timers.liveForUser` publication stays reactive —
 * no explicit broadcast needed (the Fastify version pinged a WebSocket here).
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { rawDb, isValidId } from './collections';
import { normalizeSource, refKey, resolveTicketRefs, sourceSelector } from './ticket-refs';
import { sumClosedSessions, ticketDayKey, ticketDayTotals } from './redmine-net-hours';
import { linkedIssueIdOf } from './ticket-link-core';
import { postTimerUpdate } from './timer-updates';
import { TimerUpdate } from './timer-updates-core';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

/**
 * When a "Stopped" update says a timer stopped, for one closed by the clock (a
 * break, a clock-out): a moment before `now`. The Huddle feed orders by time,
 * and "Clocked out at…" is stamped at `now` itself, so the timer reads as
 * stopping first, which is the order it happened in.
 */
const justBefore = (now) => now - 1;

function timers() {
  return rawDb().collection('timers');
}
function workItems() {
  return rawDb().collection('workitems');
}

/**
 * Close every running timer session of the user at a break, and say so in
 * Huddle for each (#681). Several run at once when the org allows it (#981).
 */
export async function closeRunningForUser(userId, now) {
  for (const session of await closeAllForUser(userId, now)) {
    await postTimerUpdate(TimerUpdate.STOPPED, session, { at: justBefore(now) });
  }
}

/**
 * Close every running timer session for the user, at clock-out. Nothing is
 * posted for it: the session's "Working on …" update shows its time, stopped,
 * and the clock-out says the rest. With `startedBy`, only those that began at
 * or before it: finishing a clock-out late must not close a timer of the shift
 * the person has started since. Returns the sessions it closed, as they were,
 * newest first; one another caller closed first is left out.
 */
export async function closeAllForUser(userId, now, { startedBy } = {}) {
  const running = await timers()
    .find({ userId, endTime: null, ...(startedBy == null ? {} : { startTime: { $lte: startedBy } }) })
    .sort({ startTime: -1 })
    .toArray();
  const closed = [];
  for (const session of running) {
    const result = await timers().updateOne(
      { _id: session._id, endTime: null },
      {
        $set: {
          endTime: now,
          durationSeconds: Math.max(0, Math.floor((now - session.startTime) / 1000)),
        },
      }
    );
    if (result.modifiedCount) closed.push(session);
  }
  return closed;
}

/** The timer sessions of the user that closed exactly at `endTime`: those a break stopped. */
export function findClosedAtTime(userId, endTime) {
  return timers().find({ userId, endTime }).sort({ startTime: 1 }).toArray();
}

/**
 * Every Redmine ticket-day this user has tracked time against, with its net
 * seconds — the full candidate set the manual push draws from.
 *
 * One query for all of a user's Redmine work, so the confirmation dialog needs
 * one round trip rather than one per ticket-day. Sibling WorkItems for the same
 * ticket-day collapse into a single total: `timers.copyPrevious` dedupes on a
 * signature including `note` and `sortOrder`, so several rows for one user +
 * ticket + date legitimately exist and all of them count.
 *
 * Days with no closed session are dropped: a still-running timer has no final
 * duration, and a pushed entry can never be corrected, so partial time must not
 * reach Redmine.
 *
 * `includeLinked: false` leaves out time logged on linked TimeHuddle tickets —
 * for an account that is not on the deployment's own Redmine, where the issue
 * number a link stores would mean a different issue.
 *
 * `only` narrows it to one ticket-day, `{ ticketId, date }`: the same rows and
 * the same total for that day, read without the rest of the user's history.
 * For the paths that act on one issue's day (a timer just ended, one entry
 * being sent), which would otherwise slow down as that history grows.
 *
 * @returns {Promise<Array<{ticketId: string, date: string, seconds: number, clockEventId: string|null, runSeconds: number[]}>>}
 */
export async function redmineTicketDaysFor(userId, { includeLinked = true, only } = {}) {
  const day = only ? { ticketId: String(only.ticketId), date: only.date } : null;
  const rows = await workItems()
    .find(
      { userId, ...sourceSelector('redmine'), ...(day ?? {}) },
      { projection: { _id: 1, ticketId: 1, date: 1 } },
    )
    .toArray();

  // `timers.workItemId` is stored as a hex string, not an ObjectId.
  const keyByWorkItem = new Map(
    rows.map((row) => [row._id.toHexString(), ticketDayKey(row.ticketId, row.date)]),
  );

  const closed = { endTime: { $ne: null } };
  const [direct, linked] = await Promise.all([
    rows.length
      ? timers()
          .find(
            { workItemId: { $in: [...keyByWorkItem.keys()] }, ...closed },
            { projection: { workItemId: 1, endTime: 1, durationSeconds: 1, clockEventId: 1 } },
          )
          .toArray()
      : [],
    // Time on a TimeHuddle ticket that was linked to a Redmine issue when the
    // session started (`redmineStampFor`). It belongs to that issue's day.
    includeLinked
      ? timers()
          .find(
            day
              ? { userId, redmineIssueId: day.ticketId, date: day.date, ...closed }
              : { userId, redmineIssueId: { $type: 'string' }, ...closed },
            {
              projection: { redmineIssueId: 1, date: 1, endTime: 1, durationSeconds: 1, clockEventId: 1 },
            },
          )
          .toArray()
      : [],
  ]);

  return ticketDayTotals([...direct, ...linked], (session) =>
    session.redmineIssueId
      ? ticketDayKey(session.redmineIssueId, session.date)
      : (keyByWorkItem.get(session.workItemId) ?? null),
  );
}

/**
 * The Redmine issue a new session on this work item is logged under: the issue
 * its TimeHuddle ticket is linked to at this moment, as `{ redmineIssueId }`, or
 * `{}` when there is none.
 *
 * Read at every session start and stored on the session, so time remembers the
 * issue it was logged under: if the ticket is linked to a different issue
 * later, hours already logged still belong to the one they were logged for.
 * On the session, not the work item, because one work item spans a whole day
 * and is reused after a break, and the link may change in between.
 */
export async function redmineStampFor(workItem) {
  if (normalizeSource(workItem?.source) !== 'huddle') return {};
  if (!ObjectId.isValid(workItem.ticketId)) return {};
  const ticket = await rawDb()
    .collection('tickets')
    .findOne({ _id: new ObjectId(workItem.ticketId) }, { projection: { linkedIssue: 1 } });
  const redmineIssueId = linkedIssueIdOf(ticket);
  return redmineIssueId ? { redmineIssueId } : {};
}

/**
 * Net Redmine seconds for one user + ticket + day, counting only sessions that
 * had closed by `cutoffMs`.
 *
 * Used once, to backfill how much time each older sync row actually covered:
 * those rows recorded rounded hours, not seconds, but the sessions that fed them
 * are still here and closed before the push, so the exact figure is recoverable.
 */
export async function redmineClosedSecondsUntil(userId, ticketId, date, cutoffMs) {
  const rows = await workItems()
    .find({ userId, ticketId, date, ...sourceSelector('redmine') }, { projection: { _id: 1 } })
    .toArray();
  if (!rows.length) return 0;

  const sessions = await timers()
    .find(
      {
        workItemId: { $in: rows.map((row) => row._id.toHexString()) },
        endTime: { $ne: null, $lte: cutoffMs },
      },
      { projection: { endTime: 1, durationSeconds: 1 } },
    )
    .toArray();
  return sumClosedSessions(sessions);
}

/**
 * The caller's timer running on `entry`'s ticket, whichever day's work item it
 * runs under (a timer started yesterday runs on yesterday's), or null.
 */
export async function runningOnTicket(userId, entry) {
  const sourceOf = (item) => item.source || 'huddle';
  const items = await workItems()
    .find({ userId, ticketId: entry.ticketId }, { projection: { source: 1 } })
    .toArray();
  const ids = items
    .filter((item) => sourceOf(item) === sourceOf(entry))
    .map((item) => item._id.toHexString());
  return timers().findOne({ userId, workItemId: { $in: ids }, endTime: null });
}

const timerStartLocks = () => rawDb().collection('timerstartlocks');
/** A start lock older than this was left by a crash, and is taken over. */
const START_LOCK_STALE_MS = 10_000;
const START_LOCK_WAIT_MS = 100;
const START_LOCK_TRIES = 50;

/**
 * Runs `work` holding the caller's lock on `entry`'s ticket (any day's work
 * item for it), across server instances: a row in `timerstartlocks` whose
 * unique `_id` is the user and ticket. A second start, or a resume, waits for
 * the first.
 */
export async function withTicketStartLock(userId, entry, work) {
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
 * Restart a timer on each of `workItemIds` at `now` (a break's resume), in the
 * shift `clockEventId`, then tell Huddle. Every timer is started before any
 * post (a post can wait seconds on GitHub), and the shift is read again
 * after: one that ended meanwhile (clock-out on another device, auto
 * clock-out) gets its timers closed at its end, as its clock-out would have,
 * and nothing is posted.
 * @returns the timers started and still running
 */
export async function restartTimersForWorkItems(userId, workItemIds, now, clockEventId) {
  const ids = workItemIds.filter(isValidId);
  if (!ids.length) return [];
  const found = await workItems()
    .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } })
    .toArray();
  // In the order given, so Huddle reads them as they were stopped.
  const items = ids
    .map((id) => found.find((item) => item._id.toHexString() === id))
    .filter(Boolean);
  const sessions = [];
  for (const workItem of items) {
    // As an ordinary start would: under the ticket's lock, and not when another
    // device already started it again since the break.
    const session = await withTicketStartLock(userId, workItem, async () => {
      if (await runningOnTicket(userId, workItem)) return null;
      const fresh = {
        _id: new ObjectId(),
        workItemId: workItem._id.toHexString(),
        userId,
        clockEventId,
        date: workItem.date,
        startTime: now,
        endTime: null,
        createdAt: new Date(),
        ...(await redmineStampFor(workItem)),
      };
      await timers().insertOne(fresh);
      return fresh;
    });
    if (session) sessions.push(session);
  }
  if (!sessions.length) return [];

  const shift = await rawDb()
    .collection('clockevents')
    .findOne({ _id: new ObjectId(clockEventId) }, { projection: { endTime: 1 } });
  if (shift?.endTime != null) {
    const endTime = Math.max(now, shift.endTime);
    await timers().updateMany(
      { _id: { $in: sessions.map((session) => session._id) }, endTime: null },
      { $set: { endTime, durationSeconds: Math.floor((endTime - now) / 1000) } },
    );
    return [];
  }
  for (const session of sessions) {
    // The resume's own time: looking up the ticket's GitHub work must not make it read later.
    await postTimerUpdate(TimerUpdate.RESUMED, session, { remember: true, at: now });
  }
  return sessions;
}

/**
 * Ticket-timer sessions that happened during each of `clockEventIds`, as
 * `Map<clockEventId, session[]>` sorted oldest-first, joined to their WorkItem
 * for the ticket ref and resolved to a display title + link.
 *
 * Not every session carries a `clockEventId`; older ones without it are simply
 * absent from the result, which renders as a shift with no ticket rows.
 *
 * `viewerId` is who will read the result. Titles are resolved under that
 * viewer's access, not `userId`'s (see `resolveTicketRefs`).
 */
export async function ticketSessionsForClockEvents(userId, clockEventIds, viewerId = userId) {
  const byEvent = new Map();
  if (!clockEventIds.length) return byEvent;

  const sessions = await timers()
    .find({ userId, clockEventId: { $in: clockEventIds } })
    .sort({ startTime: 1 })
    .toArray();
  if (!sessions.length) return byEvent;

  const workItemIds = [...new Set(sessions.map((s) => s.workItemId))].filter(isValidId);
  const items = await workItems()
    .find({ _id: { $in: workItemIds.map((id) => new ObjectId(id)) } })
    .toArray();
  const itemById = new Map(items.map((item) => [item._id.toHexString(), item]));
  const display = await resolveTicketRefs(userId, items, viewerId);

  for (const session of sessions) {
    const item = itemById.get(session.workItemId);
    if (!item) continue; // work item deleted out from under its sessions
    const source = normalizeSource(item.source);
    const shown = display.get(refKey(source, item.ticketId));
    const rows = byEvent.get(session.clockEventId) ?? [];
    rows.push({
      id: session._id.toHexString(),
      workItemId: session.workItemId,
      source,
      ticketId: item.ticketId,
      date: session.date,
      // The issue its ticket was linked to when it ran, which its time went to.
      redmineIssueId: session.redmineIssueId ?? null,
      title: shown?.title ?? null,
      url: shown?.url ?? null,
      startTime: session.startTime,
      endTime: session.endTime ?? null,
      durationSeconds: session.durationSeconds ?? null,
    });
    byEvent.set(session.clockEventId, rows);
  }
  return byEvent;
}
