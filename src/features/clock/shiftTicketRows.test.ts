import { describe, expect, it } from 'vitest';

import type { RedmineReceipt, ShiftTicketSession } from '../../lib/api';

import { shiftTicketRows } from './shiftTicketRows';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-02T09:00:00Z');

const session = (
  id: string,
  ticketId: string,
  startHour: number,
  hours: number | null,
  redmine: RedmineReceipt | null = null,
): ShiftTicketSession => ({
  id,
  workItemId: `wi-${ticketId}`,
  source: 'huddle',
  ticketId,
  title: `Ticket ${ticketId}`,
  url: null,
  startTime: T0 + startHour * HOUR,
  endTime: hours === null ? null : T0 + (startHour + hours) * HOUR,
  durationSeconds: hours === null ? null : hours * 3600,
  redmine,
});

const receipt: RedmineReceipt = {
  issueId: '42',
  date: '2026-12-02',
  url: 'https://rm.example/issues/42/time_entries',
  entries: [],
  discarded: false,
  unsentSeconds: 3600,
};

describe('shiftTicketRows', () => {
  it('gives each ticket one row with its total, first start and last end', () => {
    const rows = shiftTicketRows([
      session('b', 'B', 1, 1),
      session('a1', 'A', 0, 1),
      session('a2', 'A', 2, 0.5),
    ]);
    expect(rows.map((row) => row.key)).toEqual(['huddle:A', 'huddle:B']);
    expect(rows[0]).toMatchObject({
      startTime: T0,
      endTime: T0 + 2.5 * HOUR,
      durationSeconds: 5400,
    });
  });

  it('uses saved minutes, keeps timer time and never invents an interval for a missed ticket', () => {
    const tickets = [session('1', 'A', 0, 1), session('2', 'B', 0, 1)];
    const rows = shiftTicketRows(tickets, [
      { ...tickets[0], allocatedSeconds: 2700 },
      { ...tickets[1], allocatedSeconds: 600 },
      { source: 'huddle', ticketId: 'C', title: 'Review', url: null, allocatedSeconds: 300 },
    ]);
    expect(rows.map((row) => [row.durationSeconds, row.timerSeconds])).toEqual([
      [2700, 3600],
      [600, 3600],
      [300, 0],
    ]);
    expect(rows[2]).toMatchObject({ startTime: null, endTime: null, receipts: [] });
    expect(tickets[0].durationSeconds).toBe(3600);
  });

  it('has no end while a session on the ticket still runs', () => {
    const [row] = shiftTicketRows([session('a1', 'A', 0, 1), session('a2', 'A', 2, null)]);
    expect(row.endTime).toBeNull();
    expect(row.durationSeconds).toBe(3600);
  });

  it('keeps one receipt per Redmine issue-day', () => {
    const [row] = shiftTicketRows([
      session('a1', 'A', 0, 1, receipt),
      session('a2', 'A', 2, 1, receipt),
    ]);
    expect(row.receipts).toEqual([receipt]);
  });
});
