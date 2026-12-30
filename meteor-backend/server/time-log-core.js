/**
 * The rules of the session time log (#981), pure so they are unit-tested
 * without Meteor. The Mongo work lives in time-log.js.
 *
 * A **period** is the stretch of one clock session logged in one go: from the
 * session's start, or from its last time sent mid-session, to clock-out (the
 * final period) or to the moment "Send time so far" was pressed (a cut).
 *
 * Its **budget** is the session's worked time up to the period's end, rounded
 * up once to the organization's Redmine step, less the minutes already sent
 * from the session. However often time is sent, the session never logs more
 * than one step above what was worked.
 */
import { computeDeductedBreakSeconds } from './break-time-core';
import { githubWork } from './github-work-core';
import { githubWorkKey } from '@timehuddle/ticket-sources';
import { roundUpMinutes, wholeMinutes } from './redmine-time-entries';

/**
 * Worked seconds from `from` to `to`: the span less the meal breaks inside it.
 * A break is clipped to the span and keeps its classification.
 */
export function workedSeconds(from, to, breaks) {
  const inside = breaks
    .filter((b) => b.startTime < to && (b.endTime ?? Infinity) > from)
    .map((b) => ({
      ...b,
      startTime: Math.max(b.startTime, from),
      endTime: b.endTime == null ? null : Math.min(b.endTime, to),
    }));
  const span = Math.max(0, Math.floor((to - from) / 1000));
  return Math.max(0, span - computeDeductedBreakSeconds(inside, to));
}

/**
 * A log row is a mid-session send once it has a cut and its send has started:
 * its entries are frozen then, and whatever didn't go yet is retried from it,
 * so the next period starts at its cut either way. The final period follows
 * every frozen cut, even if a clock edit moved the end back across one. A
 * retry only follows cuts strictly before the one being retried.
 */
const previousCuts = (logs, cutAt) =>
  logs.filter(
    (log) => log.cutAt != null && log.sendStartedAt != null && (cutAt == null || log.cutAt < cutAt),
  );

const logMinutes = (log) => (log.entries ?? []).reduce((sum, e) => sum + e.minutes, 0);

/**
 * Where a period starts and ends. `cutAt` null is the final period, which needs
 * the session to have ended; otherwise it is the cut being sent.
 *
 * @param {{startTime: number, endTime: number|null}} session
 * @param {Array<{cutAt: number|null, sendStartedAt: number|null}>} logs the session's log rows
 * @param {number|null} cutAt
 * @returns {{start: number, end: number, final: boolean}|null} null when it cannot exist yet
 */
export function periodBounds(session, logs, cutAt) {
  const end = cutAt ?? session.endTime;
  if (end == null) return null;
  const start = Math.max(session.startTime, ...previousCuts(logs, cutAt).map((log) => log.cutAt));
  return { start: Math.min(start, end), end, final: cutAt == null };
}

/** Minutes frozen before this cut, or across all cuts for the final period. */
export function sentMinutesBefore(logs, cutAt) {
  return previousCuts(logs, cutAt).reduce((sum, log) => sum + logMinutes(log), 0);
}

/** The mid-session sends before this period, oldest first. */
export function earlierSends(logs, cutAt) {
  return previousCuts(logs, cutAt)
    .sort((a, b) => a.cutAt - b.cutAt)
    .map((log) => ({
      clockEventId: log.clockEventId,
      cutAt: log.cutAt,
      sentAt: log.sentToRedmineAt ?? log.sendStartedAt,
      minutes: logMinutes(log),
      // Started but an entry still hasn't gone: sending the cut again retries it.
      unfinished: log.sentToRedmineAt == null,
    }));
}

/**
 * The minutes a period shares out: the session's worked minutes up to its end,
 * rounded up to `step` (none: exact), less what was already sent.
 */
export function periodBudget({ sessionWorkedSeconds, step, sentMinutes }) {
  return Math.max(0, roundUpMinutes(wholeMinutes(sessionWorkedSeconds), step) - sentMinutes);
}

/** Equal shares of `total` across `n` tickets, the leftover minutes to the first. */
export function evenSplit(total, n) {
  if (n <= 0) return [];
  const base = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => base + (i < total - base * n ? 1 : 0));
}

/**
 * Share a whole total (recorded seconds or approved minutes) across days in
 * proportion to elapsed time, with leftovers going to the largest remainders.
 * If no day has any time, the first day gets everything.
 *
 * @param {number} total
 * @param {Array<{date: string, seconds: number}>} days in day order
 * @returns {number[]} shares per day adding up to `total`
 */
export function splitByDays(total, days) {
  return splitByWeights(
    total,
    days.map((day) => day.seconds),
  );
}

/** @param {number} total @param {number[]} weights */
export function splitByWeights(total, weights) {
  if (!weights.length) return [];
  const weight = weights.reduce((sum, value) => sum + value, 0);
  if (weight <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const exact = weights.map((value) => (total * value) / weight);
  const shares = exact.map(Math.floor);
  let left = total - shares.reduce((sum, share) => sum + share, 0);
  const byRemainder = exact
    .map((value, i) => ({ i, remainder: value - shares[i] }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (const { i } of byRemainder) {
    if (left <= 0) break;
    shares[i] += 1;
    left -= 1;
  }
  return shares;
}

/**
 * Split a ticket's linked work across its approved minutes on every date.
 * Reserve each day's GitHub total first, then give each link a proportional
 * share of what remains. Rounding links independently can overfill a day.
 * Always include dates already sent so retries get the same comments.
 *
 * @param {Array<{url: string, minutes: number}>} github
 * @param {Array<{minutes: number}>} days
 * @returns {string[]} generated comments in the same order as the days
 */
export function datedGithubComments(github, days) {
  const total = github.reduce((sum, item) => sum + item.minutes, 0);
  const remaining = splitByWeights(
    total,
    days.map((day) => day.minutes),
  );
  // Older logs can hold both /issues/7 and /pull/7. Keep the original
  // distribution on retries and combine aliases only within each date.
  const comments = days.map(() => new Map());
  for (const { url, minutes } of github) {
    if (!minutes) continue;
    const item = githubWork([url])[0];
    const key = githubWorkKey(item.url);
    splitByWeights(minutes, remaining).forEach((amount, i) => {
      if (!amount) return;
      remaining[i] -= amount;
      const part = comments[i].get(key) ?? { label: item.label, minutes: 0 };
      part.minutes += amount;
      comments[i].set(key, part);
    });
  }
  return comments.map((items) =>
    [...items.values()]
      .map(
        ({ label, minutes }) =>
          `${label} ${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`,
      )
      .join(', '),
  );
}

/** Whether a timer ran inside the period. */
export const ranIn = (timer, start, end) =>
  start < end && timer.startTime < end && (timer.endTime ?? Infinity) > start;

/** A timer's seconds inside the period; a running one counts up to `end`. */
export function secondsIn(timer, start, end) {
  const from = Math.max(timer.startTime, start);
  const to = Math.min(timer.endTime ?? end, end);
  return Math.max(0, Math.floor((to - from) / 1000));
}

/**
 * A timer's seconds from its start up to `at` as the ledger counts them: its
 * recorded `durationSeconds` once it has ended by then, else the seconds run.
 */
function ledgerSecondsUpTo(timer, at) {
  const ended = timer.endTime != null && timer.endTime <= at;
  if (ended && timer.durationSeconds != null) return timer.durationSeconds;
  const to = Math.min(timer.endTime ?? at, at);
  return Math.max(0, Math.floor((to - timer.startTime) / 1000));
}

/**
 * A timer's seconds in the period as the Redmine ledger counts them. Counted
 * from the timer's start, so the parts on each side of a cut add up to its
 * recorded `durationSeconds` exactly: recording a sent ticket's time this way
 * zeroes it in every ledger reader.
 */
export function ledgerSecondsIn(timer, start, end) {
  return Math.max(0, ledgerSecondsUpTo(timer, end) - ledgerSecondsUpTo(timer, start));
}

/**
 * The timers whose time the push dialog already handled outside session logs:
 * sent there, or marked "Never send". The dialog takes every closed run of a
 * ticket-day at once, so a run that ended by the dialog's last action on its
 * ticket-day is handled.
 *
 * @param {Array<{startTime: number, endTime: number|null, date?: string}>} timers
 * @param {(timer: object) => string|null} issueOf the Redmine issue a timer's time goes to
 * @param {Map<string, number>} handledAt by `issueId|date`, the dialog's last action on it
 * @returns {Array<object>} the handled timers
 */
export function handledOutsideLogs(timers, issueOf, handledAt) {
  return timers.filter((timer) => {
    const issueId = issueOf(timer);
    if (!issueId || timer.endTime == null) return false;
    const at = handledAt.get(`${issueId}|${timer.date}`);
    return at != null && timer.endTime <= at;
  });
}

/**
 * The stretches of the push dialog's handled runs (`handledOutsideLogs`) that
 * come off a period's budget, as `{start, end}` spans: the part inside the
 * period, and the part inside an earlier sent cut only when the dialog acted
 * before that cut froze (then the cut's budget left it out too). A part the
 * cut froze first was in what the cut sent, already in `sentMinutes`.
 *
 * @param {Array<{startTime: number, endTime: number}>} handled
 * @param {(timer: object) => number} actedAt when the dialog handled a run's ticket-day
 * @param {{sessionStart: number, cutAt: number|null, end: number, logs: object[]}} period
 */
export function handledSpans(handled, actedAt, { sessionStart, cutAt, end, logs }) {
  const cuts = previousCuts(logs, cutAt).sort((a, b) => a.cutAt - b.cutAt);
  return handled.flatMap((timer) => {
    const at = actedAt(timer);
    const stretches = [];
    let from = sessionStart;
    for (const cut of cuts) {
      const through = Math.min(cut.cutAt, end);
      if (through <= from) continue;
      if (at <= cut.sendStartedAt) stretches.push({ start: from, end: through });
      from = through;
    }
    stretches.push({ start: from, end });
    return stretches
      .map((stretch) => ({
        start: Math.max(stretch.start, timer.startTime),
        end: Math.min(stretch.end, timer.endTime),
      }))
      .filter((span) => span.end > span.start);
  });
}

/**
 * Split the clipped span at actual local date changes. Finding the first
 * millisecond on the next date avoids assuming that a day lasts 24 hours or
 * that midnight exists in this time zone. The end of the span is exclusive.
 */
function calendarDays(from, to, format) {
  const days = [];
  const lastDate = format(to - 1);
  while (from < to) {
    const date = format(from);
    let next = to;
    if (date !== lastDate) {
      let low = from;
      while (next - low > 1) {
        const mid = low + Math.floor((next - low) / 2);
        if (format(mid) === date) low = mid;
        else next = mid;
      }
    }
    days.push({ date, seconds: (next - from) / 1000 });
    from = next;
  }
  return days;
}

/**
 * A Redmine entry belongs to the local day worked, but the push dialog counts
 * the run's original work-item date. Keep that date for coverage. Divide the
 * period's ledger seconds only once, including timer edits and fractional cuts.
 */
function timerDays(timer, start, end, formats) {
  const total = ledgerSecondsIn(timer, start, end);
  const from = Math.max(timer.startTime, start);
  const to = Math.min(timer.endTime ?? end, end);
  if (timer.tz && !formats.has(timer.tz)) {
    try {
      formats.set(timer.tz, new Intl.DateTimeFormat('en-CA', { timeZone: timer.tz }).format);
    } catch {
      // A legacy run with no usable zone has only its recorded work date.
      formats.set(timer.tz, null);
    }
  }
  const format = formats.get(timer.tz);
  if (!format || from >= to) return [{ date: timer.date, seconds: total }];
  const days = calendarDays(from, to, format);
  const shares = splitByDays(total, days);
  return days.map(({ date }, i) => {
    const seconds = shares[i];
    return timer.date && timer.date !== date
      ? { date, seconds, coverage: [{ date: timer.date, seconds }] }
      : { date, seconds };
  });
}

/**
 * Runs on the same ticket may have different Redmine destinations. Keep the
 * stamp from each run, including a run made before the ticket had a link.
 * The same grouping is used within a period and across a day's periods.
 *
 * @param {Array<{startTime: number, endTime: number|null, date?: string, tz?: string, durationSeconds?: number, redmineIssueId?: string}>} timers the session's timers
 * @param {(timer: object) => string|null} keyOf the ticket a timer ran on
 */
export function periodTickets(timers, start, end, keyOf) {
  const runs = [];
  const formats = new Map();
  for (const timer of [...timers].sort((a, b) => a.startTime - b.startTime)) {
    const key = keyOf(timer);
    if (!key || !ranIn(timer, start, end)) continue;
    runs.push({
      key,
      timerSeconds: secondsIn(timer, start, end),
      days: timerDays(timer, start, end, formats),
      redmineIssueId: timer.redmineIssueId ?? null,
    });
  }
  return mergeTickets([runs]);
}

/**
 * Look up the running portion of a receipt by cut, ticket, issue and both
 * dates. A run across midnight can produce two receipts for one work date.
 * The cuts are in time order, including ones still awaiting a retry.
 */
export function openCutCoverage(timers, cuts, keyOf) {
  const byShift = new Map();
  for (const timer of timers) {
    const runs = byShift.get(timer.clockEventId) ?? [];
    runs.push(timer);
    byShift.set(timer.clockEventId, runs);
  }
  const starts = new Map();
  const coverage = new Map();
  for (const { _id, clockEventId, cutAt } of cuts) {
    const runs = byShift.get(clockEventId) ?? [];
    const tickets = periodTickets(runs, starts.get(clockEventId) ?? 0, cutAt, keyOf);
    starts.set(clockEventId, cutAt);
    for (const ticket of tickets) {
      const key = ticket.baseKey ?? ticket.key;
      const issueId = ticket.redmineIssueId ?? (key.startsWith('redmine:') ? key.slice(8) : null);
      if (!issueId) continue;
      for (const day of ticket.days) {
        for (const source of day.coverage ?? [day]) {
          coverage.set(`${_id}|${key}|${issueId}|${day.date}|${source.date}`, source.seconds);
        }
      }
    }
  }
  return (row, date) =>
    coverage.get(`${row.timeLogId}|${row.ticketKey}|${row.ticketId}|${row.date}|${date}`) ?? 0;
}

const isMinutes = (value) => Number.isInteger(value) && value >= 0;

/**
 * Why a period's entries can't be saved, or null when they can: every ticket
 * is one worked in the period, minutes are whole and non-negative, the total
 * is within the budget, and a ticket's GitHub split is within its minutes.
 *
 * @param {Array<{key: string, minutes: number, github?: Array<{url: string, minutes: number}>}>} entries
 * @param {{keys: string[], budget: number}} period
 * @returns {string|null} a Meteor error reason
 */
export function entriesProblem(entries, { keys, budget }) {
  if (!Array.isArray(entries)) return 'bad-request';
  const allowed = new Set(keys);
  const seen = new Set();
  let total = 0;
  for (const entry of entries) {
    if (!allowed.has(entry?.key) || seen.has(entry.key)) return 'unknown-ticket';
    seen.add(entry.key);
    if (!isMinutes(entry.minutes)) return 'bad-minutes';
    total += entry.minutes;
    const github = entry.github ?? [];
    if (!Array.isArray(github)) return 'bad-request';
    let githubTotal = 0;
    for (const item of github) {
      if (typeof item?.url !== 'string' || githubWork([item.url]).length !== 1) return 'bad-github';
      if (!isMinutes(item.minutes)) return 'bad-minutes';
      githubTotal += item.minutes;
    }
    if (githubTotal > entry.minutes) return 'github-over';
  }
  return total > budget ? 'over-budget' : null;
}

/** The day a period is logged under: the first date its timers ran on, or null with none. */
export const periodDay = (worked) =>
  worked.flatMap((ticket) => ticket.days.map((each) => each.date)).sort()[0] ?? null;

/**
 * Match a frozen share to its ledger row by the actual ticket, issue and date.
 * An issue can move from the base editor key to a suffixed one between sessions.
 *
 * @param {{ key: string, baseKey?: string, issueId: string, date: string }} share
 */
export const shareKey = ({ key, baseKey, issueId, date }) => `${baseKey ?? key}|${issueId}|${date}`;

/** A stable identity even when a destination is first in one session and second in another. */
const destinationKey = (ticket) =>
  `${ticket.baseKey ?? ticket.key}|redmine:${ticket.redmineIssueId ?? 'none'}`;

// One outgoing day can cover runs from several original work dates. Include
// the same-date portion too whenever coverage is explicit, so it is complete.
function mergedDay(date, sources) {
  if (sources.size === 1 && sources.has(date)) return { date, seconds: sources.get(date) };
  const coverage = [...sources]
    .map(([date, seconds]) => ({ date, seconds }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { date, seconds: coverage.reduce((sum, part) => sum + part.seconds, 0), coverage };
}

/**
 * In first-worked order, one editor row per ticket and recorded destination.
 * The first keeps the ticket key. Only a relinked ticket needs a baseKey to
 * distinguish the actual ticket from the extra rows' editor keys.
 */
export function mergeTickets(workedLists) {
  const destinations = new Map();
  const first = new Map();
  for (const ticket of workedLists.flat()) {
    const key = ticket.baseKey ?? ticket.key;
    const id = destinationKey(ticket);
    let into = destinations.get(id);
    if (!into) {
      into = {
        key,
        timerSeconds: 0,
        days: new Map(),
        redmineIssueId: ticket.redmineIssueId ?? null,
      };
      if (first.has(key)) {
        first.get(key).baseKey = key;
        into.baseKey = key;
        into.key = id;
      } else first.set(key, into);
      destinations.set(id, into);
    }
    into.timerSeconds += ticket.timerSeconds;
    for (const day of ticket.days) {
      const sources = into.days.get(day.date) ?? new Map();
      for (const { date, seconds } of day.coverage ?? [day]) {
        sources.set(date, (sources.get(date) ?? 0) + seconds);
      }
      into.days.set(day.date, sources);
    }
  }
  return [...destinations.values()].map((ticket) => ({
    ...ticket,
    days: [...ticket.days]
      .map(([date, sources]) => mergedDay(date, sources))
      .sort((a, b) => a.date.localeCompare(b.date)),
  }));
}

/**
 * Split equally by actual ticket first. Within a relinked ticket, distribute
 * its minutes in proportion to the recorded seconds at each destination.
 */
export function evenTicketSplit(budget, worked) {
  const groups = new Map();
  worked.forEach((ticket, index) => {
    const key = ticket.baseKey ?? ticket.key;
    if (!groups.has(key)) groups.set(key, []);
    groups
      .get(key)
      .push({ index, seconds: ticket.days.reduce((sum, day) => sum + day.seconds, 0) });
  });
  const even = evenSplit(budget, groups.size);
  const minutes = [];
  [...groups.values()].forEach((group, i) => {
    const shares = splitByDays(even[i], group);
    group.forEach(({ index }, j) => {
      minutes[index] = shares[j];
    });
  });
  return minutes;
}

/** A day's defaults preserve each individual session's ticket split. */
export function dayTicketSplit(periods, worked) {
  const totals = new Map();
  for (const period of periods) {
    const minutes = evenTicketSplit(period.budget, period.worked);
    period.worked.forEach((ticket, i) => {
      const id = destinationKey(ticket);
      totals.set(id, (totals.get(id) ?? 0) + minutes[i]);
    });
  }
  return worked.map((ticket) => totals.get(destinationKey(ticket)) ?? 0);
}
