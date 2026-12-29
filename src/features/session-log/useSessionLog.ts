/**
 * One log as the views need it (#981), a session period's or, for Send time to
 * Redmine after clock-out, a day's: loads it from the server, keeps the typed shares, and works out each ticket's minutes, the
 * total and what blocks saving. Sliding a share rebalances the others so the
 * tickets always add up to the budget. The server checks every save again.
 */
import { github, githubWorkKey, matchIssueUrl } from '@timehuddle/ticket-sources';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  timeLogApi,
  type GithubWorkItem,
  type TimeLogEntry,
  type TimeLogPeriod,
  type TimeLogSendChoice,
} from '../../lib/api';
import { distribute, formatHmm, parseDuration, rebalance } from './durations';
import { sessionLogText as text } from './sessionLogStrings';

/** Which log: one period of a clock session, or a day's clocked-out sessions. */
export type LogRef = { clockEventId: string; cutAt: number | null } | { date: string };

// A saved allocation can outlive a link or access to the ticket. Keep the
// first saved URL and its order, adding up older allocations for aliases of
// the same issue or pull request. Each destination has its own split.
function githubItems(saved: TimeLogEntry['github'], live: GithubWorkItem[]) {
  const items = new Map<string, GithubWorkItem>();
  const minutesByUrl = new Map<string, number>();
  for (const { url, minutes } of saved) {
    const key = githubWorkKey(url);
    if (!key) continue;
    const first = items.get(key)?.url ?? url;
    minutesByUrl.set(first, (minutesByUrl.get(first) ?? 0) + minutes);
    if (items.has(key)) continue;
    const ref = matchIssueUrl(github, url);
    if (!ref?.container) continue;
    items.set(key, {
      url,
      label: `${ref.container}#${ref.key}`,
      isPR: url.startsWith(`https://github.com/${ref.container}/pull/`),
    });
  }
  for (const item of live) {
    const key = githubWorkKey(item.url);
    if (!key) continue;
    // Prefer live metadata while keeping the saved URL used by the time input.
    items.set(key, { ...item, url: items.get(key)?.url ?? item.url });
  }
  return {
    items: [...items.values()],
    typed: Object.fromEntries([...minutesByUrl].map(([url, minutes]) => [url, formatHmm(minutes)])),
  };
}

async function load(ref: LogRef) {
  const period = await ('date' in ref ? timeLogApi.forDay(ref.date) : timeLogApi.forPeriod(ref));
  const saved = new Map(period.entries.map((entry) => [entry.key, entry.github]));
  const githubTyped: GithubTyped = {};
  const tickets = period.tickets.map((ticket) => {
    const { items, typed } = githubItems(saved.get(ticket.key) ?? [], ticket.github);
    githubTyped[ticket.key] = typed;
    return { ...ticket, github: items };
  });
  return { period: { ...period, tickets }, githubTyped };
}

/** A date can have another unsent log by the time a failed response is checked. */
function sameLog(before: TimeLogPeriod, after: TimeLogPeriod) {
  if (!before.date) {
    return after.clockEventId === before.clockEventId && after.cutAt === before.cutAt;
  }
  const ids = before.clockEventIds ?? [];
  return (
    before.date === after.date &&
    ids.length === after.clockEventIds?.length &&
    ids.every((id) => after.clockEventIds?.includes(id))
  );
}

/** Each ticket's typed share, by ticket key. */
type Typed = Record<string, string>;
/** Each ticket's typed time per linked GitHub item: ticket key → url → typed. */
type GithubTyped = Record<string, Typed>;

const typedFrom = (entries: { key: string; minutes: number }[]): Typed =>
  Object.fromEntries(entries.map((entry) => [entry.key, formatHmm(entry.minutes)]));

/** A typed time as minutes: empty is 0, unreadable is flagged. */
function readTyped(typed: string) {
  const parsed = parseDuration(typed);
  const invalid = parsed !== null && Number.isNaN(parsed);
  return { invalid, minutes: invalid || parsed === null ? 0 : parsed };
}

export function useSessionLog(ref: LogRef | null) {
  // The ref by value, so a new object for the same log doesn't read it again.
  const refKey = ref && JSON.stringify(ref);
  const [reads, setReads] = useState(0);
  const reload = useCallback(() => setReads((n) => n + 1), []);
  // Even two reads of the same day are distinct. Keep the old split visible while
  // loading, but a late preview or save must never overwrite a newer read.
  const request = useMemo(() => ({ refKey, reads }), [refKey, reads]);
  const activeRequest = useRef<typeof request | null>(null);
  const [loaded, setLoaded] = useState<{
    request: typeof request;
    period: TimeLogPeriod | null;
  } | null>(null);
  const period = refKey ? (loaded?.period ?? null) : null;
  const [sendCheck, setSendCheck] = useState<'unknown' | 'partial' | null>(null);
  const needsSendCheck = sendCheck != null;
  const ready = period != null && loaded?.request === request && !needsSendCheck;
  const setPeriod = (next: TimeLogPeriod) => setLoaded({ request, period: next });
  const [typed, setTyped] = useState<Typed>({});
  const [githubTyped, setGithubTyped] = useState<GithubTyped>({});
  const [busy, setBusy] = useState<'adding' | 'saving' | 'checking' | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    busyRef.current = false;
    setBusy(null);
    setSendCheck(null);
    if (!refKey) return setLoaded(null);
    activeRequest.current = request;
    let cancelled = false;
    load(JSON.parse(refKey) as LogRef)
      .then(({ period, githubTyped }) => {
        if (cancelled) return;
        setLoaded({ request, period });
        setTyped(typedFrom(period.entries));
        setGithubTyped(githubTyped);
      })
      // Remember which read failed so a retry can distinguish it from a pending preview.
      .catch(() => !cancelled && setLoaded({ request, period: null }));
    return () => {
      cancelled = true;
      activeRequest.current = null;
    };
  }, [refKey, request]);

  // Acquire synchronously so two actions before the next render cannot both start.
  const run = async <T>(action: NonNullable<typeof busy>, work: () => Promise<T>) => {
    if ((!ready && action !== 'checking') || activeRequest.current !== request || busyRef.current) {
      throw new Error(action === 'adding' ? text.missedAddFailed : text.saveFailed);
    }
    busyRef.current = true;
    setBusy(action);
    try {
      return await work();
    } finally {
      if (activeRequest.current === request) {
        busyRef.current = false;
        setBusy(null);
      }
    }
  };

  const budget = period?.budget ?? 0;
  const rows = (period?.tickets ?? []).map((ticket, index) => {
    const parsed = parseDuration(typed[ticket.key] ?? '');
    const invalid = parsed === null || Number.isNaN(parsed);
    const minutes = invalid ? 0 : parsed;
    const days = ticket.redmineDays;
    const amounts =
      days && period?.sendStartedAt == null
        ? distribute(
            minutes,
            days.map((day) => day.seconds),
          )
        : null;
    const redmineDays = days?.map((day, i) => ({ ...day, minutes: amounts?.[i] ?? day.minutes }));
    // The ticket's linked GitHub work, each with the time typed against it.
    const github = ticket.github.map((item) => {
      const itemTyped = githubTyped[ticket.key]?.[item.url] ?? '';
      return { ...item, typed: itemTyped, ...readTyped(itemTyped) };
    });
    const githubMinutes = github.reduce((sum, item) => sum + item.minutes, 0);
    return {
      ...ticket,
      redmineDays,
      index,
      label: ticket.baseKey
        ? text.destination(ticket.title ?? ticket.baseKey, ticket.redmineIssueId ?? null)
        : (ticket.title ?? ticket.key),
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
  const editable = ready && !locked && !busy;
  // A share typed lower is rebalanced once it's finished (Enter or leaving the
  // box); until then the split doesn't add up and can't be sent or saved.
  const unbalanced = !locked && total !== budget;

  const setShares = (minutes: number[]) => {
    if (editable)
      setTyped(typedFrom(rows.map((row, i) => ({ key: row.key, minutes: minutes[i] }))));
  };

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
    ...(row.manual ? { manual: row.manual } : {}),
    ...(row.baseKey && { redmineIssueId: row.redmineIssueId }),
    github: row.github
      .filter((item) => item.minutes > 0)
      .map((item) => ({ url: item.url, minutes: item.minutes })),
  }));

  const blocked =
    !ready ||
    !!busy ||
    !rows.length ||
    unbalanced ||
    rows.some((row) => row.invalid || row.githubOver || row.githubInvalid);

  const addTicket = async (key: string) => {
    if (
      !editable ||
      !ref ||
      !budget ||
      period.canAddTickets === false ||
      rows.some((row) => row.key === key)
    )
      return;
    await run('adding', async () => {
      const ticket = await timeLogApi.previewTicket(ref, key);
      if (activeRequest.current !== request) return;
      if (ticket.key !== key || !ticket.manual) throw new Error(text.missedAddFailed);
      const { items } = githubItems([], ticket.github);
      setPeriod({ ...period, tickets: [...period.tickets, { ...ticket, github: items }] });
      // Preserve existing edits, including incomplete durations. Only an empty
      // log has no split to preserve, so the first ticket takes its budget.
      setTyped((previous) => ({ ...previous, [key]: formatHmm(rows.length ? 0 : budget) }));
    });
  };

  const removeTicket = (key: string) => {
    if (
      !editable ||
      activeRequest.current !== request ||
      busyRef.current ||
      period.canAddTickets === false
    )
      return;
    const removed = rows.find((row) => row.key === key);
    if (!removed?.manual) return;
    const minutes = rebalance(
      rows.map((row) => row.minutes),
      removed.index,
      0,
      budget,
    );
    setPeriod({ ...period, tickets: period.tickets.filter((ticket) => ticket.key !== key) });
    setTyped(
      typedFrom(
        rows
          .filter((row) => row.key !== key)
          .map((row) => ({
            key: row.key,
            minutes: minutes[row.index],
          })),
      ),
    );
    setGithubTyped((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const splitEvenly = () => {
    if (!rows.length) return;
    // A day's defaults keep each session's own even split. Recalculate for
    // added tickets, including when a saved manual row has since been removed.
    const defaults = rows.map((row) => row.evenMinutes);
    if (!rows.some((row) => row.manual) && defaults.reduce((a, b) => a + b, 0) === budget) {
      return setShares(defaults);
    }
    // Match the server's evenTicketSplit. A ticket gets one share even
    // when it has separate editor rows for several recorded destinations.
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = row.baseKey ?? row.key;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    const even = distribute(budget, Array(groups.size).fill(1));
    const minutes = rows.map(() => 0);
    [...groups.values()].forEach((group, i) => {
      const weights = group.map(
        (row) => row.destinationSeconds ?? row.redmine?.seconds ?? row.timerSeconds,
      );
      const shares = distribute(even[i], weights);
      group.forEach((row, j) => {
        minutes[row.index] = shares[j];
      });
    });
    setShares(minutes);
  };

  /** Saves a period's split (the GitHub card); a day is only ever sent. */
  const save = async () => {
    if (blocked || locked || !period?.clockEventId) throw new Error(text.saveFailed);
    const target = { clockEventId: period.clockEventId, cutAt: period.cutAt };
    await run('saving', async () => {
      const { savedAt } = await timeLogApi.save(target, entries);
      if (activeRequest.current === request) setPeriod({ ...period, entries, savedAt });
    });
  };

  // A lost response can hide a persisted split or even a completed send. Keep
  // the draft visible and read-only until the exact attempt is accounted for.
  const checkSendStatus = async (knownPartial = false) => {
    if (!period || !ref || loaded?.request !== request || busyRef.current) return;
    return run('checking', async () => {
      setSendCheck(knownPartial || locked || sendCheck === 'partial' ? 'partial' : 'unknown');
      try {
        const state = knownPartial
          ? 'partial'
          : (
              await timeLogApi.sendStatus(
                'date' in ref ? { date: ref.date, clockEventIds: period.clockEventIds ?? [] } : ref,
              )
            ).state;
        if (activeRequest.current !== request) return;
        if (state === 'complete') return state;
        if (state === 'partial') {
          setSendCheck('partial');
          const { period: frozen, githubTyped } = await load(ref);
          if (
            activeRequest.current !== request ||
            !sameLog(period, frozen) ||
            frozen.sendStartedAt == null
          )
            return;
          if (frozen.sentToRedmineAt != null) return 'complete';
          setPeriod(frozen);
          setTyped(typedFrom(frozen.entries));
          setGithubTyped(githubTyped);
        } else if (state !== 'not-started' || locked || sendCheck === 'partial') {
          return;
        }
        // A confirmed non-send keeps every local edit, including manual tickets.
        setSendCheck(null);
        return state;
      } catch {
        // Stay read-only. The prompt offers another status check, never a blind retry.
        return;
      }
    });
  };

  return {
    period,
    budget,
    rows,
    total,
    over,
    ready,
    loadFailed: loaded?.request === request && loaded.period === null,
    blocked,
    entries,
    locked,
    saving: busy === 'saving',
    adding: busy === 'adding',
    needsSendCheck,
    checkingSend: busy === 'checking',
    checkSendStatus,
    addTicket,
    removeTicket,
    setTyped: (key: string, value: string) => {
      if (editable) setTyped((t) => ({ ...t, [key]: value }));
    },
    setGithubTyped: (key: string, url: string, value: string) => {
      if (editable) setGithubTyped((t) => ({ ...t, [key]: { ...t[key], [url]: value } }));
    },
    slide,
    commitTyped,
    splitEvenly,
    save,
    /** Irreversible: sends the split to Redmine, with what was chosen per entry. */
    sendToRedmine: async (sends: TimeLogSendChoice[], localOnly = false) => {
      if (blocked || !period) throw new Error(text.sendFailed);
      return run('saving', async () => {
        try {
          const intent = localOnly ? { localOnly: true as const } : {};
          return await (period.date
            ? timeLogApi.sendDay(period.date, entries, sends, {
                clockEventIds: period.clockEventIds ?? [],
                budget: period.budget,
                ...intent,
              })
            : timeLogApi.send(
                { clockEventId: period.clockEventId!, cutAt: period.cutAt, ...intent },
                entries,
                sends,
              ));
        } catch (error) {
          if (activeRequest.current === request) setSendCheck(locked ? 'partial' : 'unknown');
          throw error;
        }
      });
    },
    reload,
  };
}

export type SessionLog = ReturnType<typeof useSessionLog>;
export type SessionLogRow = SessionLog['rows'][number];
