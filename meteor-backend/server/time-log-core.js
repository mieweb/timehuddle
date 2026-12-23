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
 * so the next period starts at its cut either way.
 */
const isSentCut = (log) => log.cutAt != null && log.sendStartedAt != null;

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
  const start = Math.max(
    session.startTime,
    ...logs.filter((log) => isSentCut(log) && log.cutAt < end).map((log) => log.cutAt),
  );
  return { start, end, final: cutAt == null };
}

/** Minutes already sent from the session before `start`. */
export function sentMinutesBefore(logs, start) {
  return logs
    .filter((log) => isSentCut(log) && log.cutAt <= start)
    .reduce((sum, log) => sum + logMinutes(log), 0);
}

/** The mid-session sends before `start`, oldest first: `{clockEventId, cutAt, sentAt, minutes, unfinished}`. */
export function earlierSends(logs, start) {
  return logs
    .filter((log) => isSentCut(log) && log.cutAt <= start)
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
 * A ticket's minutes shared across the days it ran on (a period across
 * midnight), in proportion to its seconds on each, the leftover minutes to the
 * days with the largest remainders. Days with no seconds get the minutes only
 * when no day has any, all to the first.
 *
 * @param {number} minutes
 * @param {Array<{date: string, seconds: number}>} days in day order
 * @returns {number[]} minutes per day, adding up to `minutes`
 */
export function splitByDays(minutes, days) {
  if (!days.length) return [];
  const totalSeconds = days.reduce((sum, day) => sum + day.seconds, 0);
  if (totalSeconds <= 0) return days.map((_, i) => (i === 0 ? minutes : 0));
  const exact = days.map((day) => (minutes * day.seconds) / totalSeconds);
  const shares = exact.map(Math.floor);
  let left = minutes - shares.reduce((sum, share) => sum + share, 0);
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

/** Whether a timer ran inside the period. */
export const ranIn = (timer, start, end) =>
  timer.startTime < end && (timer.endTime ?? Infinity) > start;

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
 * @param {{sessionStart: number, start: number, end: number, logs: object[]}} period
 */
export function handledSpans(handled, actedAt, { sessionStart, start, end, logs }) {
  const cuts = logs
    .filter((log) => isSentCut(log) && log.cutAt <= start)
    .sort((a, b) => a.cutAt - b.cutAt);
  return handled.flatMap((timer) => {
    const at = actedAt(timer);
    const stretches = [];
    let from = sessionStart;
    for (const cut of cuts) {
      if (at <= cut.sendStartedAt) stretches.push({ start: from, end: cut.cutAt });
      from = cut.cutAt;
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
 * The period's tickets in the order first worked, each with its own timer
 * seconds in the period (overlap and all, for reference), those seconds per
 * day as the ledger counts them (`days`, in day order), and the Redmine issue
 * its first run was logged under, if any (`redmineIssueId`).
 *
 * @param {Array<{startTime: number, endTime: number|null, date?: string, durationSeconds?: number, redmineIssueId?: string}>} timers the session's timers
 * @param {(timer: object) => string|null} keyOf the ticket a timer ran on
 * @returns {Array<{key: string, timerSeconds: number, days: Array<{date: string, seconds: number}>, redmineIssueId: string|null}>}
 */
export function periodTickets(timers, start, end, keyOf) {
  const byKey = new Map();
  for (const timer of [...timers].sort((a, b) => a.startTime - b.startTime)) {
    const key = keyOf(timer);
    if (!key || !ranIn(timer, start, end)) continue;
    const ticket = byKey.get(key) ?? {
      key,
      timerSeconds: 0,
      days: [],
      redmineIssueId: timer.redmineIssueId ?? null,
    };
    ticket.timerSeconds += secondsIn(timer, start, end);
    const day = ticket.days.find((each) => each.date === timer.date);
    if (day) day.seconds += ledgerSecondsIn(timer, start, end);
    else ticket.days.push({ date: timer.date, seconds: ledgerSecondsIn(timer, start, end) });
    byKey.set(key, ticket);
  }
  return [...byKey.values()];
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
 * One day's periods, oldest first, as one list of tickets (`periodTickets`'
 * shape): in the order first worked, a ticket worked in several periods once,
 * with its timer seconds and its seconds per day added up, days in date order.
 */
export function mergeTickets(workedLists) {
  const byKey = new Map();
  for (const ticket of workedLists.flat()) {
    const into = byKey.get(ticket.key);
    if (!into) {
      byKey.set(ticket.key, { ...ticket, days: ticket.days.map((each) => ({ ...each })) });
      continue;
    }
    into.timerSeconds += ticket.timerSeconds;
    into.redmineIssueId ??= ticket.redmineIssueId;
    for (const { date, seconds } of ticket.days) {
      const same = into.days.find((each) => each.date === date);
      if (same) same.seconds += seconds;
      else into.days.push({ date, seconds });
    }
  }
  return [...byKey.values()].map((ticket) => ({
    ...ticket,
    days: ticket.days.sort((a, b) => a.date.localeCompare(b.date)),
  }));
}
