/**
 * One log as the views need it (#981), a session period's or, for Send time to
 * Redmine after clock-out, a day's: loads it from the server, keeps the typed shares, and works out each ticket's minutes, the
 * total and what blocks saving. Sliding a share rebalances the others so the
 * tickets always add up to the budget. The server checks every save again.
 */
import { useCallback, useEffect, useState } from 'react';

import {
  timeLogApi,
  type TimeLogEntry,
  type TimeLogPeriod,
  type TimeLogSendChoice,
} from '../../lib/api';
import { formatHmm, parseDuration, rebalance } from './durations';

/** Which log: one period of a clock session, or a day's clocked-out sessions. */
export type LogRef = { clockEventId: string; cutAt: number | null } | { date: string };

const load = (ref: LogRef) =>
  'date' in ref ? timeLogApi.forDay(ref.date) : timeLogApi.forPeriod(ref);

/** Each ticket's typed share, by ticket key. */
type Typed = Record<string, string>;
/** Each ticket's typed time per linked GitHub item: ticket key → url → typed. */
type GithubTyped = Record<string, Typed>;

const typedFrom = (entries: { key: string; minutes: number }[]): Typed =>
  Object.fromEntries(entries.map((entry) => [entry.key, formatHmm(entry.minutes)]));

const githubTypedFrom = (entries: TimeLogEntry[]): GithubTyped =>
  Object.fromEntries(
    entries.map((entry) => [
      entry.key,
      Object.fromEntries(entry.github.map((item) => [item.url, formatHmm(item.minutes)])),
    ]),
  );

/** A typed time as minutes: empty is 0, unreadable is flagged. */
function readTyped(typed: string) {
  const parsed = parseDuration(typed);
  const invalid = parsed !== null && Number.isNaN(parsed);
  return { invalid, minutes: invalid || parsed === null ? 0 : parsed };
}

export function useSessionLog(ref: LogRef | null) {
  // The ref by value, so a new object for the same log doesn't read it again.
  const refKey = ref && JSON.stringify(ref);
  // The log as loaded, with the ref it was loaded for. Another day picked keeps
  // the last one on screen until it loads, but nothing is saved or sent from
  // a log that isn't the one asked for (`ready`).
  const [loaded, setLoaded] = useState<{ key: string; period: TimeLogPeriod } | null>(null);
  const period = refKey ? (loaded?.period ?? null) : null;
  const ready = period != null && loaded?.key === refKey;
  const setPeriod = (next: TimeLogPeriod) => refKey && setLoaded({ key: refKey, period: next });
  const [typed, setTyped] = useState<Typed>({});
  const [githubTyped, setGithubTyped] = useState<GithubTyped>({});
  const [saving, setSaving] = useState(false);
  // Bumped to read the period again, after a send or a refused one.
  const [reads, setReads] = useState(0);
  const reload = useCallback(() => setReads((n) => n + 1), []);

  useEffect(() => {
    if (!refKey) return setLoaded(null);
    let cancelled = false;
    load(JSON.parse(refKey) as LogRef)
      .then((next) => {
        if (cancelled) return;
        setLoaded({ key: refKey, period: next });
        setTyped(typedFrom(next.entries));
        setGithubTyped(githubTypedFrom(next.entries));
      })
      // No period (another team's session, a cancelled cut): nothing to show.
      .catch(() => !cancelled && setLoaded(null));
    return () => {
      cancelled = true;
    };
  }, [refKey, reads]);

  const budget = period?.budget ?? 0;
  const rows = (period?.tickets ?? []).map((ticket, index) => {
    const parsed = parseDuration(typed[ticket.key] ?? '');
    const invalid = parsed === null || Number.isNaN(parsed);
    const minutes = invalid ? 0 : parsed;
    // The ticket's linked GitHub work, each with the time typed against it.
    const github = ticket.github.map((item) => {
      const itemTyped = githubTyped[ticket.key]?.[item.url] ?? '';
      return { ...item, typed: itemTyped, ...readTyped(itemTyped) };
    });
    const githubMinutes = github.reduce((sum, item) => sum + item.minutes, 0);
    return {
      ...ticket,
      index,
      label: ticket.title ?? ticket.key,
      typed: typed[ticket.key] ?? '',
      invalid,
      minutes,
      percent: budget ? Math.round((minutes / budget) * 100) : 0,
      github,
      githubMinutes,
      githubOver: !invalid && githubMinutes > minutes,
      githubInvalid: github.some((item) => item.invalid),
      /** The GitHub split as an entry comment: `mieweb/timehuddle#981 1:00, …`. */
      githubComment: github
        .filter((item) => item.minutes > 0)
        .map((item) => `${item.label} ${formatHmm(item.minutes)}`)
        .join(', '),
    };
  });
  const total = rows.reduce((sum, row) => sum + row.minutes, 0);
  const over = total - budget;
  // Once a send has started the split is what Redmine was told: a retry sends
  // it as frozen, whatever the budget reads now (a rounding step changed).
  const locked = period?.sendStartedAt != null;
  // A share typed lower is rebalanced once it's finished (Enter or leaving the
  // box); until then the split doesn't add up and can't be sent or saved.
  const unbalanced = !locked && total !== budget;

  const setShares = (minutes: number[]) =>
    setTyped(typedFrom(rows.map((row, i) => ({ key: row.key, minutes: minutes[i] }))));

  /** A slider sets its ticket and shares the rest across the others. */
  const slide = (index: number, value: number) =>
    setShares(
      rebalance(
        rows.map((row) => row.minutes),
        index,
        value,
        budget,
      ),
    );

  /** A typed time applies once it's finished (Enter or leaving the box). */
  const commitTyped = (index: number, value: string) => {
    const minutes = parseDuration(value);
    if (minutes === null || Number.isNaN(minutes)) return;
    slide(index, Math.min(minutes, budget));
  };

  const entries: TimeLogEntry[] = rows.map((row) => ({
    key: row.key,
    minutes: row.minutes,
    github: row.github
      .filter((item) => item.minutes > 0)
      .map((item) => ({ url: item.url, minutes: item.minutes })),
  }));

  /** Saves a period's split (the GitHub card); a day is only ever sent. */
  const save = async () => {
    if (!ready || !period.clockEventId) return;
    setSaving(true);
    try {
      const { savedAt } = await timeLogApi.save(
        { clockEventId: period.clockEventId, cutAt: period.cutAt },
        entries,
      );
      setPeriod({ ...period, entries, savedAt });
    } finally {
      setSaving(false);
    }
  };

  return {
    period,
    budget,
    rows,
    total,
    over,
    ready,
    blocked:
      !ready ||
      unbalanced ||
      rows.some((row) => row.invalid || row.githubOver || row.githubInvalid),
    entries,
    locked,
    saving,
    setTyped: (key: string, value: string) => setTyped((t) => ({ ...t, [key]: value })),
    setGithubTyped: (key: string, url: string, value: string) =>
      setGithubTyped((t) => ({ ...t, [key]: { ...t[key], [url]: value } })),
    slide,
    commitTyped,
    splitEvenly: () => setShares(rows.map((row) => row.evenMinutes)),
    save,
    /** Irreversible: sends the split to Redmine, with what was chosen per entry. */
    sendToRedmine: (sends: TimeLogSendChoice[]) => {
      if (!ready) return Promise.reject(new Error('The log is still loading'));
      return period.date
        ? timeLogApi.sendDay(period.date, entries, sends, {
            clockEventIds: period.clockEventIds ?? [],
            budget: period.budget,
          })
        : timeLogApi.send(
            { clockEventId: period.clockEventId!, cutAt: period.cutAt },
            entries,
            sends,
          );
    },
    reload,
  };
}

export type SessionLog = ReturnType<typeof useSessionLog>;
export type SessionLogRow = SessionLog['rows'][number];
