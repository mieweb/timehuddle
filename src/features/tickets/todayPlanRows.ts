/**
 * Today's plan as My Board rows see it (M4, #886): each plan ticket's time
 * in the session you're clocked in to, and which are running since when. TicketsPage provides it; a row reads its
 * own entry, so the list between them needs no extra props.
 */
import { createContext, useContext } from 'react';

import type { SessionPlan } from '../../lib/api';
import type { RunningTicket } from '../../lib/useRunningTickets';
import { ticketKey } from './sources';

export interface TodayPlanRow {
  /** When its time this session would have started had it run unbroken, epoch ms; null when it isn't running. */
  runningSince: number | null;
  /** In today's plan: its time this session before any current stint. Null when it isn't in the plan. */
  seconds: number | null;
}

export interface TodayPlanRows {
  /** Each plan ticket's time this session, stints already ended, by `${sourceId}:${id}`. */
  seconds: ReadonlyMap<string, number>;
  /** When each running ticket's time this session would have started had it run unbroken, by key. */
  runningSince: ReadonlyMap<string, number>;
}

/**
 * The rows' view of today's plan and the running timers. A plan ticket's timer
 * counts from its earlier stints this session too, as the Clock page's does:
 * coming back to a ticket resumes its time.
 */
export function todayPlanRows(
  plan: SessionPlan | null,
  running: readonly RunningTicket[],
): TodayPlanRows {
  const earlierSeconds = new Map<string, number>();
  for (const item of plan?.items ?? []) {
    if (!('ticketId' in item)) continue;
    const key = ticketKey('huddle', item.ticketId);
    earlierSeconds.set(key, item.seconds);
  }
  const runningSince = new Map(
    running.map((ticket) => [
      ticket.key,
      ticket.startTime - (earlierSeconds.get(ticket.key) ?? 0) * 1000,
    ]),
  );
  return { seconds: earlierSeconds, runningSince };
}

const TodayPlanRowsContext = createContext<TodayPlanRows | null>(null);

export const TodayPlanRowsProvider = TodayPlanRowsContext.Provider;

export function useTodayPlanRow(key: string): TodayPlanRow {
  const rows = useContext(TodayPlanRowsContext);
  return {
    runningSince: rows?.runningSince.get(key) ?? null,
    seconds: rows?.seconds.get(key) ?? null,
  };
}
