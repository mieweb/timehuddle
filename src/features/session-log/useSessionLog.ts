/**
 * One period's time log as the views need it (#981): loads the period from the
 * server, keeps the typed shares, and works out each ticket's minutes, the
 * total and what blocks saving. Sliding a share rebalances the others so the
 * tickets always add up to the budget. The server checks every save again.
 */
import { useCallback, useEffect, useState } from 'react';

import { timeLogApi, type TimeLogEntry, type TimeLogPeriod } from '../../lib/api';
import { formatHmm, parseDuration, rebalance } from './durations';

/** Each ticket's typed share, by ticket key. */
type Typed = Record<string, string>;

const typedFrom = (entries: { key: string; minutes: number }[]): Typed =>
  Object.fromEntries(entries.map((entry) => [entry.key, formatHmm(entry.minutes)]));

export function useSessionLog(clockEventId: string | null, cutAt: number | null = null) {
  const [period, setPeriod] = useState<TimeLogPeriod | null>(null);
  const [typed, setTyped] = useState<Typed>({});
  const [saving, setSaving] = useState(false);
  // Bumped to read the period again, after a send or a refused one.
  const [reads, setReads] = useState(0);
  const reload = useCallback(() => setReads((n) => n + 1), []);

  useEffect(() => {
    if (!clockEventId) return setPeriod(null);
    let cancelled = false;
    timeLogApi
      .forPeriod({ clockEventId, cutAt })
      .then((loaded) => {
        if (cancelled) return;
        setPeriod(loaded);
        setTyped(typedFrom(loaded.entries));
      })
      // No period (another team's session, a cancelled cut): nothing to show.
      .catch(() => !cancelled && setPeriod(null));
    return () => {
      cancelled = true;
    };
  }, [clockEventId, cutAt, reads]);

  const budget = period?.budget ?? 0;
  const rows = (period?.tickets ?? []).map((ticket, index) => {
    const parsed = parseDuration(typed[ticket.key] ?? '');
    const invalid = parsed === null || Number.isNaN(parsed);
    const minutes = invalid ? 0 : parsed;
    return {
      ...ticket,
      index,
      label: ticket.title ?? ticket.key,
      typed: typed[ticket.key] ?? '',
      invalid,
      minutes,
      percent: budget ? Math.round((minutes / budget) * 100) : 0,
    };
  });
  const total = rows.reduce((sum, row) => sum + row.minutes, 0);
  const over = total - budget;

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
    if (minutes === null || Number.isNaN(minutes) || rows.length < 2) return;
    slide(index, Math.min(minutes, budget));
  };

  const entries: TimeLogEntry[] = rows.map((row) => ({
    key: row.key,
    minutes: row.minutes,
    github: [],
  }));

  const save = async () => {
    if (!period) return;
    setSaving(true);
    try {
      const { savedAt } = await timeLogApi.save(
        { clockEventId: period.clockEventId, cutAt },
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
    blocked: over > 0 || rows.some((row) => row.invalid),
    entries,
    // Once a send has started the split is what Redmine was told.
    locked: period?.sendStartedAt != null,
    saving,
    setTyped: (key: string, value: string) => setTyped((t) => ({ ...t, [key]: value })),
    slide,
    commitTyped,
    splitEvenly: () => setShares(rows.map((row) => row.evenMinutes)),
    save,
    reload,
  };
}

export type SessionLog = ReturnType<typeof useSessionLog>;
export type SessionLogRow = SessionLog['rows'][number];
