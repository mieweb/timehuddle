import { describe, expect, it } from 'vitest';

import type { ClockEvent, ShiftTicketAllocation, ShiftTicketSession } from '../../lib/api';

import { shiftTicketRows } from './shiftTicketRows';
import {
  filterShiftsBySource,
  pickedAmong,
  sourceOfTicket,
  ticketSeconds,
  ticketSourceLabels,
  timesheetSources,
} from './timesheetSources';

const team = {
  id: 't1',
  ticketPrefix: 'TH',
  sourcePrefixes: [{ host: 'redmine0.example.org', prefix: 'RM0' }],
};
const otherOrg = { id: 't2', ticketPrefix: 'THX', sourcePrefixes: [] };
const account = { baseUrl: 'https://redmine0.example.org' };

const ticket = (over: Partial<ShiftTicketSession> = {}): ShiftTicketSession => ({
  id: 's',
  workItemId: 'w',
  source: 'huddle',
  ticketId: 'k',
  title: null,
  url: null,
  startTime: 0,
  endTime: 1,
  durationSeconds: 600,
  ...over,
});
const shift = (id: string, teamId: string, tickets: ShiftTicketSession[]) =>
  ({ id, teamId, ticketSessions: tickets }) as unknown as ClockEvent;

describe('timesheetSources', () => {
  it("names each org's own tickets and the viewer's Redmine by their identifiers", () => {
    expect(timesheetSources([team, otherOrg], account).map((s) => s.label)).toEqual([
      'TH',
      'THX',
      'RM0',
    ]);
  });

  it('offers no Redmine without an account, and calls an unnamed server Redmine', () => {
    expect(timesheetSources([team], null).map((s) => s.label)).toEqual(['TH']);
    expect(timesheetSources([otherOrg], account).map((s) => s.label)).toEqual(['THX', 'Redmine']);
  });
});

describe('sourceOfTicket', () => {
  const sources = timesheetSources([team], account);
  it('puts a Redmine issue and a ticket linked to one under Redmine', () => {
    expect(sourceOfTicket(ticket({ source: 'redmine' }), team, sources).label).toBe('RM0');
    expect(sourceOfTicket(ticket({ redmineIssueId: '217' }), team, sources).label).toBe('RM0');
    expect(sourceOfTicket(ticket(), team, sources).label).toBe('TH');
  });
});

describe('filterShiftsBySource', () => {
  const sources = timesheetSources([team], account);
  const shifts = [
    shift('a', 't1', [ticket({ id: '1' }), ticket({ id: '2', redmineIssueId: '217' })]),
    shift('b', 't1', [ticket({ id: '3' })]),
  ];

  it('keeps every shift as it is with every source picked', () => {
    expect(filterShiftsBySource(shifts, null, [team], sources)).toBe(shifts);
  });

  it('keeps only the shifts and tickets of the picked sources', () => {
    const shown = filterShiftsBySource(shifts, new Set(['redmine']), [team], sources);
    expect(shown.map((s) => s.id)).toEqual(['a']);
    expect(shown[0].ticketSessions?.map((t) => t.id)).toEqual(['2']);
    expect(ticketSeconds(shown)).toBe(600);
  });

  it('filters and counts locally allocated time once, including a missed ticket', () => {
    const a = ticket({ ticketId: 'a' });
    const withLog = {
      ...shift('saved', 't1', [a]),
      ticketAllocations: [
        { ...a, allocatedSeconds: 450 },
        { ...a, ticketId: 'b', allocatedSeconds: 150 },
      ],
    };
    const missed = { ...withLog, ticketSessions: [] };
    const chosen = new Set([sources[0].key]);
    expect(ticketSeconds(filterShiftsBySource([withLog], chosen, [team], sources))).toBe(600);
    expect(ticketSeconds(filterShiftsBySource([missed], chosen, [team], sources))).toBe(600);
    expect(filterShiftsBySource([missed], new Set(['redmine']), [team], sources)).toEqual([]);
  });

  it('counts the time of timers that ran side by side once (#981)', () => {
    const sideBySide = [
      shift('a', 't1', [
        ticket({ id: '1', startTime: 0, durationSeconds: 600 }),
        ticket({ id: '2', startTime: 300_000, durationSeconds: 600 }),
        ticket({ id: '3', startTime: 0, durationSeconds: null }),
      ]),
    ];
    expect(ticketSeconds(sideBySide)).toBe(900);
  });

  it('filters a reviewed ticket by destination, preserving one row and the raw timer reference', () => {
    const linked = ticket({ id: 'linked', redmineIssueId: '217', durationSeconds: 3600 });
    const local = ticket({ id: 'local', durationSeconds: 1200 });
    const allocation: ShiftTicketAllocation = {
      ...linked,
      redmineIssueId: null,
      allocatedSeconds: 3600,
      parts: [
        { redmineIssueId: '217', reviewedSeconds: 1800, unreviewed: [] },
        { redmineIssueId: '218', reviewedSeconds: 900, unreviewed: [] },
        { redmineIssueId: null, reviewedSeconds: 600, unreviewed: [{ start: 0, end: 300_000 }] },
      ],
    };
    const work = { ...shift('mixed', team.id, [linked, local]), ticketAllocations: [allocation] };
    const check = (key: string | null, label: string, seconds: number, raw: number) => {
      const shown = filterShiftsBySource([work], key ? new Set([key]) : null, [team], sources);
      expect(ticketSeconds(shown)).toBe(seconds);
      const rows = shiftTicketRows(shown[0].ticketSessions!, shown[0].ticketAllocations);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ durationSeconds: seconds, timerSeconds: raw });
      expect(
        ticketSourceLabels(rows[0].ticket, (row) => sourceOfTicket(row, team, sources).label),
      ).toBe(label);
    };
    check('redmine', 'RM0', 2700, 3600);
    check('huddle:TH', 'TH', 900, 1200);
    check(null, 'RM0 / TH', 3600, 4800);
    expect(allocation.parts).toHaveLength(3);
  });

  it('keeps a reviewed zero under Redmine even with a positive timer or no timer', () => {
    const linked = ticket({ redmineIssueId: '217' });
    const allocation = {
      ...linked,
      allocatedSeconds: 0,
      parts: [{ redmineIssueId: '217', reviewedSeconds: 0, unreviewed: [] }],
    };
    const direct = {
      ...allocation,
      source: 'redmine' as const,
      ticketId: '218',
      redmineIssueId: null,
      parts: [{ redmineIssueId: null, reviewedSeconds: 0, unreviewed: [] }],
    };
    const work = { ...shift('zero', team.id, [linked]), ticketAllocations: [allocation, direct] };
    const [shown] = filterShiftsBySource([work], new Set(['redmine']), [team], sources);
    expect(shown.ticketAllocations?.map((t) => t.allocatedSeconds)).toEqual([0, 0]);
    expect(ticketSeconds([shown])).toBe(0);
    expect(filterShiftsBySource([work], new Set(['huddle:TH']), [team], sources)).toEqual([]);
  });

  it('keeps an older linked allocation without parts in the Redmine subtotal', () => {
    const linked = ticket({ redmineIssueId: '217', durationSeconds: 3600 });
    const work = {
      ...shift('old', team.id, [linked]),
      ticketAllocations: [{ ...linked, allocatedSeconds: 2700 }],
    };
    const shown = filterShiftsBySource([work], new Set(['redmine']), [team], sources);
    expect(ticketSeconds(shown)).toBe(2700);
    expect(filterShiftsBySource([work], new Set(['huddle:TH']), [team], sources)).toEqual([]);
  });

  it('counts the second hour once across a partially reviewed ticket and other timers', () => {
    const a = ticket({ ticketId: 'a', durationSeconds: 7200 });
    const b = ticket({ ticketId: 'b', startTime: 3_600_000, durationSeconds: 3600 });
    const work = {
      ...shift('overlap', team.id, [a, b]),
      ticketAllocations: [
        {
          ...a,
          allocatedSeconds: 7200,
          parts: [
            {
              redmineIssueId: null,
              reviewedSeconds: 3600,
              unreviewed: [{ start: 3_600_000, end: 7_200_000 }],
            },
          ],
        },
      ],
    };
    expect(ticketSeconds([work])).toBe(7200);
    expect(
      ticketSeconds(filterShiftsBySource([work], new Set(['huddle:TH']), [team], sources)),
    ).toBe(7200);
    work.ticketAllocations.push({
      ...b,
      allocatedSeconds: 3600,
      parts: [
        {
          redmineIssueId: null,
          reviewedSeconds: 0,
          unreviewed: [{ start: 3_600_000, end: 7_200_000 }],
        },
      ],
    });
    expect(ticketSeconds([work])).toBe(7200);
  });
});

describe('pickedAmong', () => {
  const sources = timesheetSources([team], account);
  const keys = sources.map((s) => s.key);
  it('keeps the picks still on offer', () => {
    expect(pickedAmong(new Set([keys[0]]), sources)).toEqual(new Set([keys[0]]));
  });
  it('goes back to every source when no pick is left after a team change (#916)', () => {
    const elsewhere = timesheetSources([otherOrg], null);
    expect(pickedAmong(new Set([keys[0]]), elsewhere)).toBeNull();
  });
  it('goes back to every source when all of them are picked', () => {
    expect(pickedAmong(new Set(keys), sources)).toBeNull();
    expect(pickedAmong(null, sources)).toBeNull();
  });
});
