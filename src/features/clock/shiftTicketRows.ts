/**
 * A shift's ticket timers, one row per ticket (#916): when work on it began
 * and ended in the shift, the time on it, and what of that time reached Redmine.
 */
import type { RedmineReceipt, ShiftTicketAllocation, ShiftTicketSession } from '../../lib/api';
import { distinctReceipts } from '../timers/redmineReceipt';

export interface ShiftTicketRow {
  key: string;
  /** The first session names the ticket. An allocation supplies its recorded destinations. */
  ticket: ShiftTicketSession | ShiftTicketAllocation;
  startTime: number | null;
  /** Reference only when a reviewed allocation replaces timer time. */
  timerSeconds?: number;
  /** Null while one of its sessions is still running. */
  endTime: number | null;
  /** Closed sessions only; a running one has no duration yet. */
  durationSeconds: number;
  /** One per Redmine issue-day its sessions fall on. */
  receipts: RedmineReceipt[];
}

/** One row per ticket, in the order the shift first worked on each. */
export function shiftTicketRows(
  sessions: ShiftTicketSession[],
  allocations: ShiftTicketAllocation[] = [],
): ShiftTicketRow[] {
  const byTicket = new Map<string, ShiftTicketSession[]>();
  for (const session of [...sessions].sort((a, b) => a.startTime - b.startTime)) {
    const key = `${session.source}:${session.ticketId}`;
    byTicket.set(key, [...(byTicket.get(key) ?? []), session]);
  }
  const rows: ShiftTicketRow[] = [...byTicket].map(([key, ticketSessions]) => {
    const running = ticketSessions.some((s) => s.endTime === null);
    return {
      key,
      ticket: ticketSessions[0],
      startTime: ticketSessions[0].startTime,
      endTime: running ? null : Math.max(...ticketSessions.map((s) => s.endTime as number)),
      durationSeconds: ticketSessions.reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0),
      receipts: distinctReceipts(ticketSessions.map((s) => s.redmine)),
    };
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const ticket of allocations) {
    const key = `${ticket.source}:${ticket.ticketId}`;
    const row = byKey.get(key);
    if (row) {
      row.ticket = {
        ...row.ticket,
        ...ticket,
        title: row.ticket.title ?? ticket.title,
        url: row.ticket.url ?? ticket.url,
      };
      row.timerSeconds = row.durationSeconds;
      row.durationSeconds = ticket.allocatedSeconds;
    } else {
      rows.push({
        key,
        ticket,
        startTime: null,
        endTime: null,
        timerSeconds: 0,
        durationSeconds: ticket.allocatedSeconds,
        receipts: [],
      });
    }
  }
  return rows;
}
