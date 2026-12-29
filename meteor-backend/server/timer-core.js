/**
 * Timer helpers the clock domain needs: pause/resume/stop close or restart the
 * user's running work-timer, and the timesheet nests each shift's ticket
 * sessions under it.
 *
 * Writes go through the native driver on the shared `timers` collection, so they
 * land in the oplog and the `timers.liveForUser` publication stays reactive —
 * no explicit broadcast needed (the Fastify version pinged a WebSocket here).
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { rawDb, isValidId, isObjectIdHex } from './collections';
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
 * A start, switch, pause or resume writes the open shift first, even when no
 * timer exists yet. Concurrent transitions on that shift then conflict, and
 * Mongo retries the whole transaction with a fresh view of breaks and timers.
 * A clock-out writes the same document. A stalled transaction cannot lose a
 * lease and later commit a stale insert. Keep Huddle and other side effects
 * outside the retryable callback.
 */
export function withTimerTransition(userId, clockEventId, work) {
  const db = rawDb();
  return db.client.withSession((session) =>
    session.withTransaction(async () => {
      const shift = await db.collection('clockevents').updateOne(
        { _id: new ObjectId(clockEventId), userId, endTime: null },
        { $inc: { timerRevision: 1 } },
        { session },
      );
      if (!shift.matchedCount) throw new Meteor.Error('no-active-shift', 'Clock in to start a ticket timer');
      return work(session, Date.now());
    }),
  );
}

/**
 * Close running sessions, newest first. When finishing a clock-out late, use
 * the event id even if a timer started after the close time was calculated.
 * Only legacy sessions without an event id need the timestamp cutoff.
 */
export async function closeAllForUser(userId, now, { clockEventId, session } = {}) {
  const filter = { userId, endTime: null };
  if (clockEventId) {
    filter.$or = [{ clockEventId }, { clockEventId: null, startTime: { $lte: now } }];
  }
  const running = await timers().find(filter, { session }).sort({ startTime: -1 }).toArray();
  const closed = [];
  for (const timer of running) {
    const result = await timers().updateOne(
      { _id: timer._id, endTime: null },
      {
        $set: {
          endTime: Math.max(now, timer.startTime),
          durationSeconds: Math.max(0, Math.floor((now - timer.startTime) / 1000)),
        },
      },
      { session },
    );
    if (result.modifiedCount) closed.push(timer);
  }
  return closed;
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
export async function redmineStampFor(workItem, session) {
  if (normalizeSource(workItem?.source) !== 'huddle') return {};
  if (!ObjectId.isValid(workItem.ticketId)) return {};
  const ticket = await rawDb()
    .collection('tickets')
    .findOne({ _id: new ObjectId(workItem.ticketId) }, { session, projection: { linkedIssue: 1 } });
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
export async function runningOnTicket(userId, entry, session) {
  const sourceOf = (item) => item.source || 'huddle';
  const items = await workItems()
    .find({ userId, ticketId: entry.ticketId }, { session, projection: { source: 1 } })
    .toArray();
  const ids = items
    .filter((item) => sourceOf(item) === sourceOf(entry))
    .map((item) => item._id.toHexString());
  return timers().findOne({ userId, workItemId: { $in: ids }, endTime: null }, { session });
}

/** A named zone lets an overnight run keep its local midnights across DST.
 * Intl also accepts numeric offsets, which don't identify a time zone. */
function isTimerZone(tz) {
  if (typeof tz !== 'string' || !/^[A-Za-z]/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export async function insertTicketTimer(userId, workItem, clockEventId, now, session, tz) {
  const timer = {
    _id: new ObjectId(),
    workItemId: workItem._id.toHexString(),
    userId,
    clockEventId,
    date: workItem.date,
    ...(isTimerZone(tz) && { tz }),
    startTime: now,
    endTime: null,
    createdAt: new Date(now),
    ...(await redmineStampFor(workItem, session)),
  };
  await timers().insertOne(timer, { session });
  return timer;
}

/** Restart every timer the break stopped, in the same transaction as closing the break. */
export async function restartBreakTimers(userId, clockEventId, breakStart, now, session) {
  const stopped = await timers()
    .find({ userId, endTime: breakStart }, { session, projection: { workItemId: 1, tz: 1 } })
    .sort({ startTime: 1 })
    .toArray();
  const ids = stopped.map((timer) => timer.workItemId).filter(isObjectIdHex);
  if (!ids.length) return [];
  const found = await workItems()
    .find({ userId, _id: { $in: ids.map((id) => new ObjectId(id)) } }, { session })
    .toArray();
  const items = new Map(found.map((item) => [item._id.toHexString(), item]));
  const started = [];
  for (const { workItemId, tz } of stopped) {
    const item = items.get(workItemId);
    if (!item || (await runningOnTicket(userId, item, session))) continue;
    started.push(await insertTicketTimer(userId, item, clockEventId, now, session, tz));
  }
  return started;
}

/** GitHub lookups can take seconds. Announce only after the entire break change commits. */
export async function announceBreakTimers(timers, now, paused) {
  for (const timer of timers) {
    if (paused) await postTimerUpdate(TimerUpdate.STOPPED, timer, { at: justBefore(now) });
    else await postTimerUpdate(TimerUpdate.RESUMED, timer, { remember: true, at: now });
  }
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
