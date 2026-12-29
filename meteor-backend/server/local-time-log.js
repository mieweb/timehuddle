/** Report reviewed time without changing a timer or creating a receipt. */
import { MongoInternals } from 'meteor/mongo';

import { legacyDayAllocations, reportForShift } from './allocation-report-core';
import { isObjectIdHex, rawDb } from './collections';
import { readableTeamIds } from './permissions';
import { findRedmineAccount } from './redmine-account';
import { onDefaultRedmine } from './redmine-client';
import { HUDDLE, REDMINE, huddleDisplay, refKey } from './ticket-refs';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const objectIds = (ids) => [...new Set(ids)].filter(isObjectIdHex).map((id) => new ObjectId(id));
const projected = {
  'entries.key': 1,
  'entries.baseKey': 1,
  'entries.minutes': 1,
  'entries.redmineIssueId': 1,
  'entries.manual.issueId': 1,
  'shares.key': 1,
  'shares.baseKey': 1,
  'shares.issueId': 1,
};

/** Find every affected shift, even if the only matching row is a relinked
 * destination or a missed ticket with no work item. */
async function affectedShifts(db, userId, ticketIds, timedShifts) {
  const keys = ticketIds.map((id) => refKey(HUDDLE, id));
  const filter = {
    userId,
    savedAt: { $ne: null },
    $or: [{ 'entries.key': { $in: keys } }, { 'entries.baseKey': { $in: keys } }],
  };
  const [periods, days] = await Promise.all([
    // The new ticket of a moved work item isn't in the saved split. Only
    // load its timed shifts if they have an editable final review.
    db.collection('timelogs').distinct('clockEventId', {
      ...filter,
      $or: [
        ...filter.$or,
        { clockEventId: { $in: timedShifts }, cutAt: null, sendStartedAt: null },
      ],
    }),
    db.collection('timelogdays').distinct('clockEventIds', filter),
  ]);
  return [...new Set([...periods, ...days])];
}

/**
 * Mark each ended run the older push dialog already handled (sent, or marked
 * "Never send") with the time of the action that took it: the first one after
 * the run ended, as `loadPeriod` counts it. A log leaves those runs out of its
 * split, so a report must not treat them as covered by it. Linked tickets use
 * the same rule as the log: only on the deployment's own Redmine.
 */
async function markDialogHandled(db, userId, timers, keyOf) {
  const account = await findRedmineAccount(userId).catch(() => null);
  const linked = Boolean(account && onDefaultRedmine(account));
  const issueOf = (timer) => {
    const key = keyOf(timer);
    if (!key || timer.endTime == null) return null;
    if (key.startsWith(`${REDMINE}:`)) return key.slice(REDMINE.length + 1);
    return linked ? (timer.redmineIssueId ?? null) : null;
  };
  const days = new Map();
  for (const timer of timers) {
    const issue = issueOf(timer);
    if (issue) days.set(`${issue}|${timer.date}`, { ticketId: String(issue), date: timer.date });
  }
  if (!days.size) return;
  const rows = await db
    .collection('redmine_time_syncs')
    .find(
      {
        userId,
        timeLogId: { $exists: false },
        $and: [
          { $or: [{ redmineTimeEntryId: { $type: 'number' } }, { discardedAt: { $type: 'date' } }] },
          { $or: [...days.values()] },
        ],
      },
      { projection: { ticketId: 1, date: 1, lastAttemptAt: 1, discardedAt: 1 } },
    )
    .toArray();
  // A row with no time recorded (from before times were kept) counts as the latest.
  const actions = new Map();
  for (const row of rows) {
    const day = `${row.ticketId}|${row.date}`;
    const at = (row.discardedAt ?? row.lastAttemptAt)?.getTime() ?? Infinity;
    actions.set(day, [...(actions.get(day) ?? []), at]);
  }
  for (const timer of timers) {
    const at = (actions.get(`${issueOf(timer)}|${timer.date}`) ?? [])
      .sort((a, b) => a - b)
      .find((each) => each >= timer.endTime);
    if (at !== undefined) timer.handledAt = at;
  }
}

async function shiftRuns(db, userId, ids) {
  const timers = await db
    .collection('timers')
    .find(
      { userId, clockEventId: { $in: ids }, endTime: { $ne: null } },
      {
        projection: {
          workItemId: 1,
          clockEventId: 1,
          startTime: 1,
          endTime: 1,
          durationSeconds: 1,
          date: 1,
          redmineIssueId: 1,
        },
      },
    )
    .toArray();
  const items = await db
    .collection('workitems')
    .find(
      { userId, _id: { $in: objectIds(timers.map((timer) => timer.workItemId)) } },
      { projection: { source: 1, ticketId: 1 } },
    )
    .toArray();
  const byItem = new Map(
    items.map((item) => [String(item._id), refKey(item.source ?? HUDDLE, item.ticketId)]),
  );
  await markDialogHandled(db, userId, timers, (timer) => byItem.get(timer.workItemId));
  const byShift = new Map();
  for (const timer of timers) {
    const key = byItem.get(timer.workItemId);
    if (!key) continue;
    const shift = byShift.get(timer.clockEventId) ?? new Map();
    const runs = shift.get(key) ?? [];
    runs.push(timer);
    shift.set(key, runs);
    byShift.set(timer.clockEventId, shift);
  }
  return byShift;
}

/** A day replaces only the final periods of its sessions. Each earlier
 * frozen cut retains its own split, including while a retry is pending. */
async function reviewedShifts(db, userId, ids, { localOnly = false } = {}) {
  if (!ids.length) return new Map();
  const days = await db
    .collection('timelogdays')
    .find(
      { userId, clockEventIds: { $in: ids } },
      { projection: { ...projected, clockEventIds: 1, sessionAllocations: 1 } },
    )
    .toArray();
  // Older days have no frozen breakdown. Read the complete group even if
  // this page of the timesheet contains just one of its sessions.
  const all = [
    ...new Set([
      ...ids,
      ...days.filter((day) => !day.sessionAllocations).flatMap((day) => day.clockEventIds),
    ]),
  ];
  const periods = await db
    .collection('timelogs')
    .find(
      {
        userId,
        clockEventId: { $in: all },
        savedAt: { $ne: null },
        $or: [{ cutAt: null }, { sendStartedAt: { $ne: null } }],
      },
      { projection: { ...projected, clockEventId: 1, cutAt: 1, sendStartedAt: 1, localReview: 1 } },
    )
    .sort({ cutAt: 1 })
    .toArray();
  if (!days.length && !periods.length) return new Map();
  const [events, runs] = await Promise.all([
    db
      .collection('clockevents')
      .find({ userId, _id: { $in: objectIds(all) } }, { projection: { startTime: 1, endTime: 1 } })
      .toArray(),
    shiftRuns(db, userId, ids),
  ]);
  const byId = new Map(events.map((event) => [String(event._id), event]));
  const ranges = new Map();
  const starts = new Map();
  const append = (id, log, entries, end, local = false) => {
    const event = byId.get(id);
    if (!event || end == null) return;
    const parts = ranges.get(id) ?? [];
    parts.push({ log, entries, start: starts.get(id) ?? event.startTime, end, local });
    ranges.set(id, parts);
    starts.set(id, end);
  };
  const byDay = new Set(days.flatMap((day) => day.clockEventIds));
  for (const row of periods) {
    if (row.cutAt != null) append(row.clockEventId, row, row.entries, row.cutAt);
  }
  for (const row of periods) {
    if (row.cutAt != null || byDay.has(row.clockEventId)) continue;
    // Only legacy saves lack an explicit decision. Preserve their old rule.
    const approved =
      row.localReview === undefined
        ? row.entries.every((e) => e.key.startsWith(HUDDLE + ':'))
        : row.localReview != null;
    if (row.sendStartedAt == null && !approved) continue;
    append(
      row.clockEventId,
      row,
      row.entries,
      byId.get(row.clockEventId)?.endTime,
      row.sendStartedAt == null,
    );
  }
  for (const day of days) {
    const allocations = day.sessionAllocations ?? legacyDayAllocations(day, byId, starts);
    for (const { clockEventId, entries } of allocations) {
      append(clockEventId, day, entries, byId.get(clockEventId)?.endTime);
    }
  }
  const reports = new Map();
  for (const id of ids) {
    if (!ranges.has(id)) continue;
    // Compute the final period's start from earlier cuts first. Their own
    // minutes are already accounted for in the Redmine ledger.
    const periods = localOnly ? ranges.get(id).filter((p) => p.local) : ranges.get(id);
    if (periods.length) reports.set(id, reportForShift(periods, runs.get(id) ?? new Map()));
  }
  return reports;
}

/** For issue totals only. Never turn a local review into a push receipt. */
export async function localIssueAllocations(userId, wanted, includeLinked) {
  const db = rawDb();
  const ids = await db.collection('timelogs').distinct('clockEventId', {
    userId,
    cutAt: null,
    sendStartedAt: null,
    'localReview.issueIds': { $in: [...wanted] },
  });
  const reviewed = new Map();
  const coverage = new Map();
  const shifts = await reviewedShifts(db, userId, ids, { localOnly: true });
  for (const rows of shifts.values()) {
    for (const { key, parts, localCoverage } of rows) {
      const [source, id] = key.split(':');
      if (source !== REDMINE && !includeLinked) continue;
      for (const part of parts) {
        const issue = source === REDMINE ? id : part.redmineIssueId;
        if (wanted.has(issue))
          reviewed.set(issue, (reviewed.get(issue) ?? 0) + part.reviewedSeconds);
      }
      for (const [day, seconds] of localCoverage ?? []) {
        coverage.set(day, (coverage.get(day) ?? 0) + seconds);
      }
    }
  }
  return { reviewed, coverage };
}

/** Include covered seconds even if the locally reviewed time equals the timer. */
export async function localSendAdjustment(userId, ticketIds, timedShifts) {
  const adjustments = new Map();
  const coverage = new Map();
  if (!ticketIds.length) return { adjustments, coverage };
  const db = rawDb();
  const ids = await affectedShifts(db, userId, ticketIds, timedShifts);
  const wanted = new Set(ticketIds);
  for (const rows of (await reviewedShifts(db, userId, ids)).values()) {
    for (const { key, localDelta, localCoverage } of rows) {
      const [source, id] = key.split(':');
      if (source !== HUDDLE || !wanted.has(id)) continue;
      if (localDelta) adjustments.set(id, (adjustments.get(id) ?? 0) + localDelta);
      for (const [issueDay, seconds] of localCoverage ?? []) {
        const ticketDay = `${id}|${issueDay}`;
        coverage.set(ticketDay, (coverage.get(ticketDay) ?? 0) + seconds);
      }
    }
  }
  return { adjustments, coverage };
}

/** Preserve raw runs as a separate reference. No synthetic start or end is
 * created for a missed ticket. Only show titles the viewer can read. */
export async function localAllocationsFor(userId, clockEventIds, viewerId) {
  const db = rawDb();
  const reports = await reviewedShifts(db, userId, clockEventIds);
  if (!reports.size) return new Map();
  const tickets = await db
    .collection('tickets')
    .find(
      {
        _id: {
          $in: objectIds(
            [...reports.values()]
              .flat()
              .filter((entry) => entry.key.startsWith(HUDDLE + ':'))
              .map((entry) => entry.key.split(':')[1]),
          ),
        },
      },
      { projection: { teamId: 1, title: 1 } },
    )
    .toArray();
  const teams = await readableTeamIds(
    viewerId,
    tickets.map((ticket) => ticket.teamId),
  );
  const display = new Map(
    tickets
      .filter((ticket) => teams.has(ticket.teamId))
      .map((ticket) => [String(ticket._id), huddleDisplay(ticket.title, String(ticket._id))]),
  );
  return new Map(
    [...reports].map(([id, rows]) => [
      id,
      rows.map(({ key, allocatedSeconds, parts }) => {
        const [source, ticketId] = key.split(':');
        const shown = source === HUDDLE ? display.get(ticketId) : null;
        return {
          source,
          ticketId,
          title: shown?.title ?? null,
          url: shown?.url ?? null,
          allocatedSeconds,
          redmineIssueId: parts.every((part) => part.redmineIssueId)
            ? parts[0].redmineIssueId
            : null,
          parts,
        };
      }),
    ]),
  );
}
