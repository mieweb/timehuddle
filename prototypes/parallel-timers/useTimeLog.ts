/**
 * One period's time log as the views need it: each ticket's share, the
 * budget, what blocks saving, and the actions that change the split. Shared
 * by the Redmine "Send time to Redmine" modal and the GitHub time log card.
 */
import type { Act } from './App';
import {
  budgetMinutes,
  defaultLog,
  earlierSends,
  githubWork,
  parseDuration,
  periodTickets,
  periodWorked,
  rebalance,
  roundUp,
  sentBefore,
  sessionWorked,
  TEAMS,
  ticketOf,
  type Period,
  type TeamId,
  type TeamState,
  type TimeLog,
} from './model';
import { fmt, text } from './strings';

export function useTimeLog(team: TeamId, t: TeamState, act: Act, period: Period) {
  const config = TEAMS[team];
  const isRedmine = config.iface === 'redmine';
  const log: TimeLog = t.logs[period.id] ?? defaultLog(t, team, period);
  const budget = budgetMinutes(team, t, period);
  const sent = sentBefore(t, period);

  const rows = periodTickets(t, period).map((key, index) => {
    const ticket = ticketOf(team, key);
    const typed = log.entries[key] ?? '';
    const parsed = parseDuration(typed);
    const invalid = parsed === null || Number.isNaN(parsed);
    const minutes = invalid ? 0 : parsed;
    const github = isRedmine
      ? githubWork(ticket).map((item) => {
          const g = log.github[key]?.[item.url] ?? '';
          const p = parseDuration(g);
          const bad = p !== null && Number.isNaN(p);
          return { item, typed: g, invalid: bad, minutes: bad || p === null ? 0 : p };
        })
      : [];
    const githubSum = github.reduce((a, g) => a + g.minutes, 0);
    const percent = budget ? Math.round((minutes / budget) * 100) : 0;
    return {
      key,
      index,
      percent,
      ticket,
      typed,
      invalid,
      minutes,
      github,
      githubSum,
      githubOver: !invalid && githubSum > minutes,
      /** The GitHub split as an entry comment: `mieweb/timehuddle#981 1:30, …`. */
      githubComment: github
        .filter((g) => g.minutes > 0)
        .map((g) => `${g.item.label} ${fmt.hmm(g.minutes)}`)
        .join(', '),
    };
  });

  const total = rows.reduce((a, r) => a + r.minutes, 0);
  const over = total - budget;
  // Typed lower and not yet rebalanced (Enter or leaving the box): not sendable.
  const blocked =
    over > 0 ||
    total < budget ||
    rows.some((r) => r.invalid || r.githubOver || r.github.some((g) => g.invalid));

  const edit = (fn: (draft: TimeLog) => void) =>
    act((x) => {
      const draft = x.logs[period.id] ?? defaultLog(x, team, period);
      fn(draft);
      x.logs[period.id] = draft;
    });

  // A slider sets its ticket and shares the rest across the others, so the
  // tickets always add up to the budget.
  const slide = (index: number, value: number) => {
    const next = rebalance(
      rows.map((r) => r.minutes),
      index,
      value,
      budget,
    );
    edit((d) => rows.forEach((r, i) => void (d.entries[r.key] = fmt.hmm(next[i]))));
  };

  // A typed time applies once it's finished (Enter or leaving the box).
  const commitTyped = (index: number, typed: string) => {
    const minutes = parseDuration(typed);
    if (minutes === null || Number.isNaN(minutes)) return;
    slide(index, Math.min(minutes, budget));
  };

  const sessionTotal = sessionWorked(period);
  const rounding =
    isRedmine && config.roundStep
      ? sent
        ? text.roundedRunning(
            sessionTotal,
            roundUp(team, sessionTotal),
            sent,
            budget,
            config.roundStep,
          )
        : text.roundedOnce(sessionTotal, budget, config.roundStep)
      : null;

  return {
    log,
    locked: log.sentToRedmineAt !== null,
    budget,
    rows,
    total,
    over,
    blocked,
    entries: rows.filter((r) => r.minutes > 0),
    earlier: earlierSends(t, period),
    header: text.logHeader(
      fmt.day(period.start),
      fmt.clock(period.start),
      fmt.clock(period.end),
      periodWorked(period),
    ),
    rounding,
    edit,
    slide,
    commitTyped,
    resetSplit: () =>
      edit((d) => Object.assign(d, { entries: defaultLog(t, team, period).entries })),
    save: () => edit((d) => void (d.savedAt = Date.now() + t.offset)),
  };
}

export type TimeLogState = ReturnType<typeof useTimeLog>;
export type TimeLogRow = TimeLogState['rows'][number];
