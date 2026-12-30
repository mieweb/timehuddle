/**
 * useRunningTickets — which tickets (if any) have an open timer for the current
 * user, newest first. Several run at once when the organization allows it
 * (#981); otherwise there is at most one.
 *
 * Shared by ClockPage, TicketsPage and the rest so there is one fetch path,
 * one DDP subscription, and one clear-on-error/token-missing behavior.
 * Source-aware: a running ticket may be a Redmine issue.
 *
 * Uses timers.getRunning + getDay(session.date) rather than getToday(): an open
 * timer keeps its original work-item date and can still be running after
 * midnight (or after break resume recreates it).
 */
import { useCallback, useEffect, useState } from 'react';

import { timerApi, type DayEntry, type TicketSourceId } from './api';
import { getDdpClient } from './ddp';

export type RunningTicket = {
  /** `${source}:${id}` — row identity, matching a unified ticket's `key`. */
  key: string;
  source: TicketSourceId;
  id: string;
  title: string;
  /** In-app route for a Huddle ticket, the instance URL for a Redmine issue. */
  url: string | null;
  sessionId: string;
  /** When this session started, epoch ms. */
  startTime: number;
};

export interface RunningTimers {
  /** Newest first. */
  tickets: RunningTicket[];
  /** Whether starting a ticket keeps the others running (the org's setting). */
  parallel: boolean;
}

export const NO_RUNNING_TIMERS: RunningTimers = { tickets: [], parallel: false };

/** The running timer on the ticket with this key, if any. */
export function runningOn(
  tickets: readonly RunningTicket[],
  key: string,
): RunningTicket | undefined {
  return tickets.find((ticket) => ticket.key === key);
}

export function useRunningTickets(enabled: boolean): RunningTimers {
  const [running, setRunning] = useState<RunningTimers>(NO_RUNNING_TIMERS);

  const refetch = useCallback(async () => {
    if (!localStorage.getItem('meteor_resume_token')) {
      setRunning(NO_RUNNING_TIMERS);
      return;
    }
    try {
      const { sessions, parallel } = await timerApi.getRunning();
      // One read per work-item day: timers running past midnight keep theirs.
      const dates = [...new Set(sessions.map((session) => session.date))];
      const days = await Promise.all(dates.map((date) => timerApi.getDay(date)));
      const entries = new Map<string, DayEntry['entry']>(
        days.flat().map((dayEntry) => [dayEntry.entry.id, dayEntry.entry]),
      );
      const tickets = sessions.flatMap((session): RunningTicket[] => {
        const entry = entries.get(session.workItemId);
        if (!entry?.ticketId) return [];
        const { source, ticketId, displayTitle, displayUrl } = entry;
        return [
          {
            key: `${source}:${ticketId}`,
            source,
            id: ticketId,
            title: displayTitle || ticketId,
            url: displayUrl,
            sessionId: session.id,
            startTime: session.startTime,
          },
        ];
      });
      setRunning({ tickets, parallel });
    } catch {
      setRunning(NO_RUNNING_TIMERS);
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setRunning(NO_RUNNING_TIMERS);
      return;
    }
    void refetch();
    const ddp = getDdpClient();
    const offChange = ddp.onCollectionChange('timers', () => void refetch());
    const unsubscribe = ddp.subscribe('timers.liveForUser', []);
    const onRefetch = () => void refetch();
    window.addEventListener('work:refetch', onRefetch);
    window.addEventListener('tickets:refetch', onRefetch);
    return () => {
      offChange();
      unsubscribe();
      window.removeEventListener('work:refetch', onRefetch);
      window.removeEventListener('tickets:refetch', onRefetch);
    };
  }, [enabled, refetch]);

  return running;
}
