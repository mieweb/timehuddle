/**
 * One row per time entry TimeHuddle has created in Redmine.
 *
 * Row shape:
 *   userId              TimeHuddle user id
 *   ticketId            Redmine issue id, as a string (a number in the Redmine
 *                       API, a string in our WorkItem rows)
 *   date                "YYYY-MM-DD" — the entry's `spent_on`
 *   source              always 'redmine'; stored for legibility
 *   redmineTimeEntryId  the remote entry's id
 *   syncedSeconds       the raw seconds this entry covered — what later pushes
 *                       subtract to find the unsent remainder
 *   coverage            optional [{date, seconds}] for an overnight entry whose
 *                       original work-item dates differ from its spent_on date
 *   syncedHours         the rounded hours actually sent
 *   lastAttemptAt       when it was pushed
 *   failureReason       set if the read-back disagreed ('hours-mismatch') or could not be made ('unconfirmed'),
 *                       otherwise null. The entry still exists either way.
 *   discardedAt         set instead of `redmineTimeEntryId` when the user chose
 *                       never to send this time ("Never send" in the push
 *                       dialog). `syncedSeconds` is the time discarded, which
 *                       counts as handled so it is never offered again; no
 *                       entry exists in Redmine.
 *   timeLogId           set when the entry was sent from a session's time log
 *                       (#981): the `timelogs` row it came from (hex id), and `ticketKey`
 *                       the ticket (`source:ticketId`) it was sent for. Its
 *                       `syncedSeconds` are that ticket's timer seconds in the
 *                       period, so every reader of the ledger counts them as sent.
 *   coveredAt           instead of `redmineTimeEntryId`, on a session ticket's
 *                       time its log gave no minutes (a zero share, or a day of
 *                       it that rounds to none): handled, with no entry and no
 *                       hours, so the push dialog never offers it again.
 *   coveredByEntryId    the same, written by earlier builds for a session's
 *                       time on another day; still read, no longer written.
 *
 * **Why one row per entry, not per ticket-day.** Entries are create-only, so
 * with one entry per ticket-day any work done after a mid-day push could never
 * reach Redmine. A ticket-day may carry several entries; each push sends only
 * the seconds not already covered, and Redmine's per-issue total stays correct.
 *
 * `redmineTimeEntryId` and `syncedSeconds` are canonical business data: losing
 * either would resend time already in Redmine. Titles and urls stay out.
 */
import { Meteor } from 'meteor/meteor';
import { ObjectId } from 'mongodb';

import { RedmineTimeSyncs, isObjectIdHex, rawDb } from './collections';
import { normalizeSource, refKey } from './ticket-refs';
import { ticketDayKey } from './redmine-net-hours';
import { openCutCoverage, splitByDays } from './time-log-core';
import { redmineClosedSecondsUntil } from './timer-core';

Meteor.startup(async () => {
  // An older unique index made a second entry for the same ticket-day impossible.
  try {
    await RedmineTimeSyncs.rawCollection().dropIndex('unique_redmine_time_sync_day');
  } catch {
    /* already dropped, or never created */
  }

  try {
    await RedmineTimeSyncs.createIndexAsync(
      { userId: 1, ticketId: 1, date: 1 },
      { name: 'redmine_time_sync_lookup' },
    );
    // Each remote entry is recorded once, however the push is retried.
    await RedmineTimeSyncs.createIndexAsync(
      { redmineTimeEntryId: 1 },
      {
        unique: true,
        name: 'unique_redmine_time_entry',
        partialFilterExpression: { redmineTimeEntryId: { $type: 'number' } },
      },
    );
  } catch (error) {
    console.error('[redmine] failed to create time-sync indexes:', error);
  }

  await backfillSyncedSeconds();
});

/**
 * One-time backfill for older rows, which recorded rounded hours but not the
 * seconds they covered.
 *
 * Deriving seconds from `syncedHours` would be up to 18 seconds out per row, and
 * that error would resurface as phantom unsent time. The exact figure is
 * recoverable instead: those rows were pushed with the ticket-day's whole total
 * at the time, i.e. every session that had closed by `lastAttemptAt`.
 * Idempotent — only rows still missing `syncedSeconds` are touched.
 */
async function backfillSyncedSeconds() {
  const rows = await RedmineTimeSyncs.find(
    { redmineTimeEntryId: { $type: 'number' }, syncedSeconds: { $exists: false } },
    { fields: { userId: 1, ticketId: 1, date: 1, lastAttemptAt: 1 } },
  ).fetchAsync();

  for (const row of rows) {
    const cutoff = row.lastAttemptAt instanceof Date ? row.lastAttemptAt.getTime() : Date.now();
    const seconds = await redmineClosedSecondsUntil(row.userId, row.ticketId, row.date, cutoff);
    await RedmineTimeSyncs.updateAsync(row._id, { $set: { syncedSeconds: seconds } });
  }
  if (rows.length) console.log(`[redmine] backfilled syncedSeconds on ${rows.length} sync row(s)`);
}

/**
 * Every consumer compares coverage with closed runs. A cut may already have
 * sent time on a timer that is still running, even on the same issue as a
 * closed run. Reconstruct only those open portions from their shift's cuts.
 */
async function runningCoverage(userId) {
  const db = rawDb();
  const timers = await db
    .collection('timers')
    .find(
      { userId, endTime: null, clockEventId: { $ne: null } },
      {
        projection: {
          clockEventId: 1,
          workItemId: 1,
          startTime: 1,
          redmineIssueId: 1,
          date: 1,
          tz: 1,
        },
      },
    )
    .toArray();
  if (!timers.length) return null;
  const shifts = [...new Set(timers.map((timer) => timer.clockEventId))];
  const cuts = await db
    .collection('timelogs')
    .find(
      { userId, clockEventId: { $in: shifts }, cutAt: { $ne: null }, sendStartedAt: { $ne: null } },
      { projection: { clockEventId: 1, cutAt: 1 } },
    )
    .sort({ cutAt: 1 })
    .toArray();
  if (!cuts.length) return null;
  const ids = timers
    .map((timer) => timer.workItemId)
    .filter(isObjectIdHex)
    .map((id) => new ObjectId(id));
  const items = await db
    .collection('workitems')
    .find({ userId, _id: { $in: ids } }, { projection: { source: 1, ticketId: 1 } })
    .toArray();
  const keys = new Map(
    items.map((item) => [String(item._id), refKey(normalizeSource(item.source), item.ticketId)]),
  );
  return openCutCoverage(timers, cuts, (timer) => keys.get(timer.workItemId));
}

/**
 * What has already been handled per ticket-day, for one user: the raw seconds
 * covered (sent or discarded), how many of those were discarded, and the whole
 * minutes Redmine holds from the entries sent. `sessions` is the part sent from
 * session time logs (#981), by the ticket it was logged on (`ticketKey`): its
 * raw seconds and the minutes it logged.
 *
 * `only` narrows it to one ticket-day, `{ ticketId, date }`, as in
 * `redmineTicketDaysFor`.
 * @returns {Promise<Map<string, {seconds: number, discardedSeconds: number, minutes: number, sessions: Map<string, {seconds: number, minutes: number}>}>>}
 *   keyed by `ticketDayKey`
 */
export async function pushLedgerFor(userId, only) {
  // Discarded time counts too: "handled" is what keeps it out of the dialog.
  const rows = await RedmineTimeSyncs.find(
    {
      userId,
      ...(only
        ? {
            ticketId: String(only.ticketId),
            $and: [{ $or: [{ date: only.date }, { 'coverage.date': only.date }] }],
          }
        : {}),
      $or: [
        { redmineTimeEntryId: { $type: 'number' } },
        { discardedAt: { $type: 'date' } },
        { coveredAt: { $type: 'date' } },
        { coveredByEntryId: { $type: 'number' } },
      ],
    },
    {
      fields: {
        ticketId: 1,
        date: 1,
        syncedSeconds: 1,
        syncedHours: 1,
        coverage: 1,
        redmineTimeEntryId: 1,
        discardedAt: 1,
        timeLogId: 1,
        ticketKey: 1,
      },
    },
  ).fetchAsync();

  const running = rows.some((row) => row.timeLogId) ? await runningCoverage(userId) : null;
  const byKey = new Map();
  for (const row of rows) {
    // Keep receipts on the actual Redmine date. The older push dialog and
    // ticket totals subtract seconds under the original work-item dates.
    const total = row.syncedSeconds ?? 0;
    const sentMinutes =
      row.redmineTimeEntryId != null ? Math.round((row.syncedHours ?? total / 3600) * 60) : 0;
    const coverage = row.coverage ?? [{ date: row.date, seconds: total }];
    const parts = row.coverage ? splitByDays(sentMinutes, coverage) : [sentMinutes];
    for (const [i, { date, seconds: covered }] of coverage.entries()) {
      if (only && date !== only.date) continue;
      // Keep every approved minute, but deduct raw seconds only after that
      // particular run is in the closed total. Never change the receipt.
      const seconds = Math.max(0, covered - (running?.(row, date) ?? 0));
      const key = ticketDayKey(row.ticketId, date);
      const held = byKey.get(key) ?? {
        seconds: 0,
        discardedSeconds: 0,
        minutes: 0,
        sessions: new Map(),
      };
      const minutes = parts[i];
      held.seconds += seconds;
      held.minutes += minutes;
      if (row.discardedAt) held.discardedSeconds += seconds;
      if (row.ticketKey) {
        const sent = held.sessions.get(row.ticketKey) ?? { seconds: 0, minutes: 0 };
        held.sessions.set(row.ticketKey, {
          seconds: sent.seconds + seconds,
          minutes: sent.minutes + minutes,
        });
      }
      byKey.set(key, held);
    }
  }
  return byKey;
}

/**
 * The ids of the Redmine time entries TimeHuddle pushed for one user on one
 * issue. Their time already shows on the issue page as that user's own timer
 * sessions, so the page leaves these Redmine copies out.
 * @returns {Promise<Set<number>>}
 */
export async function pushedEntryIdsFor(userId, ticketId) {
  const rows = await RedmineTimeSyncs.find(
    {
      userId,
      ...(ticketId == null ? {} : { ticketId: String(ticketId) }),
      redmineTimeEntryId: { $type: 'number' },
    },
    { fields: { redmineTimeEntryId: 1 } },
  ).fetchAsync();
  return new Set(rows.map((row) => row.redmineTimeEntryId));
}

/**
 * Record an entry Redmine has just created. A session send (#981) adds its
 * `timeLogId` and `ticketKey`.
 */
export async function recordEntry(
  userId,
  ticketId,
  date,
  { redmineTimeEntryId, seconds, hours, timeLogId, ticketKey, coverage },
) {
  await RedmineTimeSyncs.insertAsync({
    userId,
    ticketId,
    date,
    source: 'redmine',
    redmineTimeEntryId,
    syncedSeconds: seconds,
    ...(coverage && { coverage }),
    syncedHours: hours,
    lastAttemptAt: new Date(),
    failureReason: null,
    ...(timeLogId ? { timeLogId, ticketKey } : {}),
  });
}

/**
 * Record a session ticket-day its log (#981) gave no minutes as handled: its
 * `seconds` count as covered, with no entry in Redmine.
 */
export function recordCovered(
  userId,
  ticketId,
  date,
  { seconds, timeLogId, ticketKey, at, coverage, session },
) {
  const row = {
    userId,
    ticketId,
    date,
    source: 'redmine',
    redmineTimeEntryId: null,
    coveredAt: at,
    ...(coverage && { coverage }),
    syncedSeconds: seconds,
    syncedHours: 0,
    lastAttemptAt: null,
    failureReason: null,
    timeLogId,
    ticketKey,
  };
  return session
    ? RedmineTimeSyncs.rawCollection().insertOne(row, { session })
    : RedmineTimeSyncs.insertAsync(row);
}

/**
 * Record that the user chose never to send `seconds` of a ticket-day's time to
 * Redmine. Nothing is written to Redmine; the time stays in TimeHuddle, and
 * only time tracked on that day later is offered again.
 */
export function recordDiscard(userId, ticketId, date, seconds) {
  return RedmineTimeSyncs.insertAsync({
    userId,
    ticketId,
    date,
    source: 'redmine',
    redmineTimeEntryId: null,
    syncedSeconds: seconds,
    syncedHours: 0,
    discardedAt: new Date(),
    lastAttemptAt: null,
    failureReason: null,
  });
}

/**
 * Flag an entry whose read-back disagreed with what was sent. The entry exists
 * in Redmine regardless, so it keeps counting as sent — clearing it would resend
 * the same time as a duplicate.
 */
export function flagEntry(redmineTimeEntryId, failureReason) {
  return RedmineTimeSyncs.updateAsync({ redmineTimeEntryId }, { $set: { failureReason } });
}
