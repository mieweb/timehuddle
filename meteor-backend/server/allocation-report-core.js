/**
 * Attribute an approved day split to its sessions. Keep each session's
 * proposed minutes where possible. Distribute changes (including missed
 * tickets) over the remaining budgets, so independently rounding several
 * tickets never puts more than the available minutes on the same shift.
 */
import { coveredSeconds } from '@timehuddle/time-spans';

import { ticketDayKey } from './redmine-net-hours';
import { dayTicketSplit, ledgerSecondsIn, ranIn, splitByWeights } from './time-log-core';

const keyOf = (entry) => entry.baseKey ?? entry.key;

export function dayAllocations(periods, worked, entries) {
  const byKey = new Map(worked.map((ticket, i) => [ticket.key, i]));
  const defaults = periods.map((period) => dayTicketSplit([period], worked));
  const left = periods.map((period) => period.budget);
  const allocations = periods.map(({ clockEventId }) => ({ clockEventId, entries: [] }));
  const parts = entries.map((entry) => {
    const index = byKey.get(entry.key);
    const proposed = defaults.map((row) => row[index] ?? 0);
    const available = proposed.reduce((a, b) => a + b, 0);
    const keep = Math.min(available, entry.minutes);
    const amounts = splitByWeights(keep, proposed);
    amounts.forEach((amount, i) => {
      left[i] -= amount;
    });
    return { entry, amounts, remaining: entry.minutes - keep, ticket: worked[index] };
  });
  for (const { entry, amounts, remaining, ticket } of parts) {
    const extra = splitByWeights(remaining, left);
    periods.forEach((period, i) => {
      const minutes = amounts[i] + extra[i];
      left[i] -= extra[i];
      const timed = period.worked.some(
        (run) => keyOf(run) === keyOf(ticket) && run.redmineIssueId === ticket.redmineIssueId,
      );
      if (minutes || timed || !period.worked.length)
        allocations[i].entries.push({ key: entry.key, minutes });
    });
  }
  return allocations;
}

/** Before the per-session breakdown was stored, only the combined split
 * survived. Use the relative lengths of the final periods for older days. */
export function legacyDayAllocations(day, events, starts) {
  const durations = day.clockEventIds.map((id) => {
    const event = events.get(id);
    return event ? Math.max(0, event.endTime - (starts.get(id) ?? event.startTime)) : 0;
  });
  const minutes = day.entries.reduce((sum, e) => sum + e.minutes, 0);
  const budgets = splitByWeights(minutes, durations);
  const periods = day.clockEventIds.map((clockEventId, i) => ({
    clockEventId,
    budget: budgets[i],
    worked: [],
  }));
  return dayAllocations(periods, day.entries, day.entries);
}

/** A ticket may have both local minutes and time on one or more Redmine
 * issues. Keep those sources separate even on an unfiltered, single row. */
function sourcePart(row, redmineIssueId) {
  const issue = redmineIssueId ?? null;
  if (!row.parts.has(issue)) {
    row.parts.set(issue, { redmineIssueId: issue, reviewedSeconds: 0, unreviewed: [] });
  }
  return row.parts.get(issue);
}

/** Keep the actual intervals outside reviewed periods. The timesheet needs
 * their union across tickets, including those with no allocation at all. */
function addTimer(row, timer) {
  const duration = timer.durationSeconds ?? 0;
  // An edit can make the recorded duration shorter than the time before a cut.
  const upTo = (at) => Math.min(duration, ledgerSecondsIn(timer, timer.startTime, at));
  const addSpan = (from, to) => {
    if (to <= from) return;
    sourcePart(row, timer.redmineIssueId).unreviewed.push({
      start: timer.startTime + from * 1000,
      end: timer.startTime + to * 1000,
    });
  };
  let cursor = 0;
  // Periods are in cut order, followed by the final split if it was reviewed.
  for (const { start, end, hasLocal, issues, frozenAt, excluded } of row.periods) {
    // Even an empty saved exclusion list is authoritative after reconnecting.
    const handled = excluded
      ? excluded.has(String(timer._id))
      : timer.handledAt != null && timer.handledAt <= (frozenAt ?? Infinity);
    if (handled) continue;
    // Editing clock-out to before a frozen cut leaves no final interval.
    if (end <= start) continue;
    const from = upTo(start);
    const to = upTo(end);
    addSpan(cursor, from);
    cursor = to;
    if (hasLocal && !issues.has(timer.redmineIssueId)) {
      const seconds = to - from;
      row.localDelta -= seconds;
      // A local save has no Redmine receipt. Keep its raw coverage on the
      // original work-item date so reconnecting cannot round it a second time.
      const issue = row.key.startsWith('redmine:') ? row.key.slice(8) : timer.redmineIssueId;
      if (issue && seconds > 0) {
        const day = ticketDayKey(issue, timer.date);
        row.localCoverage ??= new Map();
        row.localCoverage.set(day, (row.localCoverage.get(day) ?? 0) + seconds);
      }
    }
  }
  addSpan(cursor, duration);
}

function recordedIssue(saved, timers, start, end) {
  if (saved.manual) return saved.manual.issueId;
  if (saved.redmineIssueId !== undefined) return saved.redmineIssueId;
  return timers?.find((timer) => ranIn(timer, start, end))?.redmineIssueId;
}

/**
 * Merge editor rows only after identifying which ones the Redmine ledger
 * covers. Ticket totals adjust only the locally retained portion.
 */
export function reportForShift(periods, runs) {
  const report = new Map();
  for (const { log, entries, start, end, local } of periods) {
    const excludedIds = log.localReview?.excludedTimerIds;
    const excluded = excludedIds && new Set(excludedIds);
    const ledger = new Map((log.shares ?? []).map((share) => [share.key, share]));
    const original = new Map(log.entries.map((entry) => [entry.key, entry]));
    const grouped = new Map();
    // Older callers may omit zero-minute issues. Their frozen shares still
    // cover the corresponding timers, just like an explicit zero in the editor.
    const omitted = [...ledger.values()].filter(
      (share) =>
        !original.has(share.key) && runs.get(keyOf(share))?.some((t) => ranIn(t, start, end)),
    );
    // A local review remains editable when a work item moves. Its new
    // Huddle ticket has zero minutes until the user revises the split.
    if (local) {
      const savedKeys = new Set(entries.map(keyOf));
      for (const [key, timers] of runs) {
        if (
          key.startsWith('huddle:') &&
          !savedKeys.has(key) &&
          timers.some((t) => ranIn(t, start, end))
        ) {
          omitted.push({ key });
        }
      }
    }
    for (const entry of [...entries, ...omitted.map((share) => ({ ...share, minutes: 0 }))]) {
      const saved = original.get(entry.key) ?? entry;
      const key = keyOf(saved);
      const row = report.get(key) ?? { key, localDelta: 0, parts: new Map(), periods: [] };
      const period = grouped.get(key) ?? {
        start,
        end,
        hasLocal: false,
        issues: new Set(),
        frozenAt: log.sendStartedAt ?? null,
        excluded,
      };
      const share = ledger.get(entry.key);
      // Single-destination local saves have no stored issue. Use the timer
      // stamp in that case, preserving explicitly unlinked and manual rows.
      const issue = share?.issueId ?? recordedIssue(saved, runs.get(key), start, end);
      sourcePart(row, issue).reviewedSeconds += entry.minutes * 60;
      if (share) period.issues.add(share.issueId);
      else {
        period.hasLocal = true;
        row.localDelta += entry.minutes * 60;
      }
      grouped.set(key, period);
      report.set(key, row);
    }
    for (const [key, period] of grouped) report.get(key).periods.push(period);
  }
  return [...report.values()].map((row) => {
    for (const timer of runs.get(row.key) ?? []) addTimer(row, timer);
    const parts = [...row.parts.values()];
    const allocatedSeconds = parts.reduce(
      (sum, part) => sum + part.reviewedSeconds + coveredSeconds(part.unreviewed),
      0,
    );
    return {
      key: row.key,
      allocatedSeconds,
      localDelta: row.localDelta,
      localCoverage: row.localCoverage,
      parts,
    };
  });
}
