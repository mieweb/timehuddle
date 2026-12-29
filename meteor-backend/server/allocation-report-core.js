/**
 * Attribute an approved day split to its sessions. Keep each session's
 * proposed minutes where possible. Distribute changes (including missed
 * tickets) over the remaining budgets, so independently rounding several
 * tickets never puts more than the available minutes on the same shift.
 */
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

/**
 * Merge editor rows by the real ticket only after identifying the rows paid
 * through the Redmine ledger. The timesheet displays the reviewed amount for
 * every ticket. Ticket totals adjust only the locally retained portion.
 */
export function reportForShift(periods, runs) {
  const report = new Map();
  for (const { log, entries, start, end } of periods) {
    const ledger = new Map((log.shares ?? []).map((share) => [share.key, share]));
    const original = new Map(log.entries.map((entry) => [entry.key, entry]));
    const grouped = new Map();
    // Older callers may omit zero-minute issues. Their frozen shares still
    // cover the corresponding timers, just like an explicit zero in the editor.
    const omitted = [...ledger.values()].filter(
      (share) =>
        !original.has(share.key) &&
        runs.get(keyOf(share))?.some((timer) => ranIn(timer, start, end)),
    );
    for (const entry of [...entries, ...omitted.map((share) => ({ ...share, minutes: 0 }))]) {
      const key = keyOf(original.get(entry.key) ?? entry);
      const row = grouped.get(key) ?? { minutes: 0, local: 0, hasLocal: false, issues: new Set() };
      row.minutes += entry.minutes;
      if (ledger.has(entry.key)) row.issues.add(ledger.get(entry.key).issueId);
      else {
        row.hasLocal = true;
        row.local += entry.minutes;
      }
      grouped.set(key, row);
    }
    for (const [key, part] of grouped) {
      const timers = runs.get(key) ?? [];
      const row = report.get(key) ?? {
        key,
        allocatedSeconds: timers.reduce((sum, t) => sum + (t.durationSeconds ?? 0), 0),
        localDelta: 0,
      };
      row.allocatedSeconds += part.minutes * 60;
      row.localDelta += part.local * 60;
      for (const timer of timers) {
        // An edited duration may be shorter than the wall time before a cut.
        // Never subtract more than the raw seconds included above.
        const upTo = (at) =>
          Math.min(timer.durationSeconds ?? 0, ledgerSecondsIn(timer, timer.startTime, at));
        const seconds = upTo(end) - upTo(start);
        row.allocatedSeconds -= seconds;
        if (part.hasLocal && !part.issues.has(timer.redmineIssueId)) row.localDelta -= seconds;
      }
      report.set(key, row);
    }
  }
  return [...report.values()];
}
