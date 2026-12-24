/**
 * Unit tests for time-log-core (server/time-log-core.js): periods, the
 * running-total budget, the default split and save validation (#981).
 */
import { describe, it, expect } from 'vitest';

import {
  earlierSends,
  entriesProblem,
  evenSplit,
  handledOutsideLogs,
  handledSpans,
  ledgerSecondsIn,
  mergeTickets,
  periodBounds,
  periodDay,
  periodBudget,
  periodTickets,
  sentMinutesBefore,
  splitByDays,
  workedSeconds,
} from '../server/time-log-core';

const at = (h: number, m: number) => Date.UTC(2026, 11, 21, h, m);
const lunch = { startTime: at(12, 0), endTime: at(12, 30), type: 'meal' };
const sentCut = (h: number, m: number, minutes: number[]) => ({
  cutAt: at(h, m),
  sendStartedAt: at(h, m),
  sentToRedmineAt: at(h, m),
  entries: minutes.map((n, i) => ({ key: `t${i}`, minutes: n })),
});

describe('workedSeconds', () => {
  it('takes meal breaks off the span and keeps rest breaks', () => {
    expect(workedSeconds(at(8, 12), at(16, 47), [lunch]) / 60).toBe(8 * 60 + 5);
    const rest = { startTime: at(10, 0), endTime: at(10, 10), type: 'rest' };
    expect(workedSeconds(at(8, 0), at(11, 0), [rest]) / 60).toBe(180);
  });

  it('only counts the part of a break inside the span', () => {
    expect(workedSeconds(at(12, 15), at(13, 0), [lunch]) / 60).toBe(30);
    expect(workedSeconds(at(8, 0), at(12, 0), [lunch]) / 60).toBe(240);
  });
});

describe('periodBounds', () => {
  const open = { startTime: at(8, 12), endTime: null };
  const ended = { startTime: at(8, 12), endTime: at(16, 47) };

  it('has no final period until the session ends', () => {
    expect(periodBounds(open, [], null)).toBeNull();
    expect(periodBounds(ended, [], null)).toEqual({
      start: at(8, 12),
      end: at(16, 47),
      final: true,
    });
  });

  it('starts after the last mid-session send, not after an unsent cut', () => {
    const unsent = { cutAt: at(10, 0), sentToRedmineAt: null, entries: [] };
    expect(periodBounds(ended, [sentCut(12, 0, [240]), unsent], null)?.start).toBe(at(12, 0));
    expect(periodBounds(open, [unsent], at(10, 0))).toEqual({
      start: at(8, 12),
      end: at(10, 0),
      final: false,
    });
  });
});

describe('periodBudget', () => {
  it('rounds the session up once', () => {
    expect(
      periodBudget({ sessionWorkedSeconds: (8 * 60 + 5) * 60, step: 15, sentMinutes: 0 }),
    ).toBe(495);
  });

  it('rounds the running total and takes off what was sent', () => {
    // Sent 3:15 at noon after 3h 5m; clocked out at 8h 5m → 8:15 − 3:15 = 5:00.
    expect(
      periodBudget({ sessionWorkedSeconds: (8 * 60 + 5) * 60, step: 15, sentMinutes: 195 }),
    ).toBe(300);
  });

  it('keeps exact minutes without a step and never goes below zero', () => {
    expect(periodBudget({ sessionWorkedSeconds: 481 * 60, step: undefined, sentMinutes: 0 })).toBe(
      481,
    );
    expect(periodBudget({ sessionWorkedSeconds: 190 * 60, step: 15, sentMinutes: 195 })).toBe(0);
  });
});

describe('sends before a period', () => {
  const logs = [
    sentCut(10, 0, [60, 30]),
    sentCut(12, 0, [90]),
    { cutAt: null, sentToRedmineAt: null, entries: [] },
  ];

  it('sums and lists the sends up to the period start', () => {
    expect(sentMinutesBefore(logs, at(12, 0))).toBe(180);
    expect(sentMinutesBefore(logs, at(11, 0))).toBe(90);
    expect(earlierSends(logs, at(12, 0)).map((s: { minutes: number }) => s.minutes)).toEqual([
      90, 90,
    ]);
  });

  it('flags a send that started and did not finish, to send again', () => {
    const unfinished = { ...sentCut(10, 0, [30]), sentToRedmineAt: null };
    expect(
      earlierSends([unfinished, sentCut(11, 0, [30])], at(12, 0)).map(
        (s: { unfinished: boolean }) => s.unfinished,
      ),
    ).toEqual([true, false]);
  });
});

describe('ledgerSecondsIn', () => {
  it('splits a timer across a cut into parts that add up to its recorded seconds', () => {
    // 7,201.8 s run, cut at 3,600.9 s: flooring each part on its own loses a second.
    const timer = { startTime: 0, endTime: 7_201_800, durationSeconds: 7201 };
    const before = ledgerSecondsIn(timer, 0, 3_600_900);
    const after = ledgerSecondsIn(timer, 3_600_900, 8_000_000);
    expect(before + after).toBe(7201);
  });

  it('counts a timer wholly inside as its recorded seconds', () => {
    const timer = { startTime: 1000, endTime: 61_900, durationSeconds: 61 };
    expect(ledgerSecondsIn(timer, 0, 100_000)).toBe(61);
  });
});

describe('splitByDays', () => {
  it('shares a ticket’s minutes across its days by the time on each', () => {
    // 23:00–01:00, two hours logged: one on each day.
    expect(
      splitByDays(120, [
        { date: '2026-12-21', seconds: 3600 },
        { date: '2026-12-22', seconds: 3600 },
      ]),
    ).toEqual([60, 60]);
  });

  it('gives the leftover minutes to the largest remainders and keeps the total', () => {
    const shares = splitByDays(10, [
      { date: 'a', seconds: 100 },
      { date: 'b', seconds: 200 },
    ]);
    expect(shares).toEqual([3, 7]);
    expect(splitByDays(0, [{ date: 'a', seconds: 100 }])).toEqual([0]);
  });

  it('puts everything on the first day when no day has time', () => {
    expect(
      splitByDays(15, [
        { date: 'a', seconds: 0 },
        { date: 'b', seconds: 0 },
      ]),
    ).toEqual([15, 0]);
  });
});

describe('evenSplit', () => {
  it('gives the leftover minutes to the first tickets', () => {
    expect(evenSplit(495, 3)).toEqual([165, 165, 165]);
    expect(evenSplit(100, 3)).toEqual([34, 33, 33]);
    expect(evenSplit(10, 0)).toEqual([]);
  });
});

describe('periodTickets', () => {
  const keyOf = (t: object) => (t as { key: string }).key;
  const timers = [
    {
      key: 'b',
      date: '2026-12-21',
      startTime: at(9, 0),
      endTime: at(10, 0),
      durationSeconds: 3590,
    },
    { key: 'a', date: '2026-12-21', startTime: at(8, 30), endTime: null, redmineIssueId: '42' },
    { key: 'b', date: '2026-12-21', startTime: at(11, 0), endTime: at(11, 30) },
    { key: 'c', date: '2026-12-21', startTime: at(7, 0), endTime: at(8, 0) },
  ];

  it('lists tickets in the order first worked with their time inside the period', () => {
    const tickets = periodTickets(timers, at(8, 0), at(11, 15), keyOf);
    expect(tickets.map((t) => [t.key, t.timerSeconds, t.redmineIssueId])).toEqual([
      ['a', (2 * 60 + 45) * 60, '42'],
      ['b', 75 * 60, null],
    ]);
  });

  it('counts a timer wholly inside at its recorded seconds, the ledger’s figure', () => {
    const [, b] = periodTickets(timers, at(8, 0), at(11, 15), keyOf);
    expect(b.days).toEqual([{ date: '2026-12-21', seconds: 3590 + 15 * 60 }]);
  });

  it('keeps a ticket’s time on each day apart', () => {
    const late = [
      {
        key: 'a',
        date: '2026-12-21',
        startTime: at(23, 0),
        endTime: at(23, 59),
        durationSeconds: 3540,
      },
      {
        key: 'a',
        date: '2026-12-22',
        startTime: at(24, 0),
        endTime: at(25, 0),
        durationSeconds: 3600,
      },
    ];
    expect(periodTickets(late, at(22, 0), at(26, 0), keyOf)[0].days).toEqual([
      { date: '2026-12-21', seconds: 3540 },
      { date: '2026-12-22', seconds: 3600 },
    ]);
  });
});

describe('entriesProblem', () => {
  const period = { keys: ['a', 'b'], budget: 120 };
  const url = 'https://github.com/mieweb/timehuddle/pull/981';

  it('accepts entries within the budget', () => {
    expect(
      entriesProblem(
        [
          { key: 'a', minutes: 60, github: [{ url, minutes: 30 }] },
          { key: 'b', minutes: 60 },
        ],
        period,
      ),
    ).toBeNull();
  });

  it('names what is wrong', () => {
    expect(entriesProblem([{ key: 'z', minutes: 1 }], period)).toBe('unknown-ticket');
    expect(
      entriesProblem(
        [
          { key: 'a', minutes: 1 },
          { key: 'a', minutes: 1 },
        ],
        period,
      ),
    ).toBe('unknown-ticket');
    expect(entriesProblem([{ key: 'a', minutes: 1.5 }], period)).toBe('bad-minutes');
    expect(
      entriesProblem(
        [
          { key: 'a', minutes: 100 },
          { key: 'b', minutes: 21 },
        ],
        period,
      ),
    ).toBe('over-budget');
    expect(
      entriesProblem([{ key: 'a', minutes: 10, github: [{ url, minutes: 11 }] }], period),
    ).toBe('github-over');
    expect(
      entriesProblem(
        [{ key: 'a', minutes: 10, github: [{ url: 'https://x.dev', minutes: 1 }] }],
        period,
      ),
    ).toBe('bad-github');
    expect(entriesProblem('nope' as never, period)).toBe('bad-request');
  });
});

describe('a day of periods', () => {
  const ticket = (key: string, days: [string, number][], redmineIssueId: string | null = null) => ({
    key,
    timerSeconds: days.reduce((sum, [, seconds]) => sum + seconds, 0),
    days: days.map(([date, seconds]) => ({ date, seconds })),
    redmineIssueId,
  });

  it('is logged under the first date its timers ran on', () => {
    expect(periodDay([ticket('a', [['2026-12-22', 60]]), ticket('b', [['2026-12-21', 60]])])).toBe(
      '2026-12-21',
    );
    expect(periodDay([])).toBeNull();
  });

  it('adds up a ticket worked in several periods, in the order first worked', () => {
    const merged = mergeTickets([
      [ticket('a', [['2026-12-21', 600]]), ticket('b', [['2026-12-21', 300]])],
      [
        ticket('c', [['2026-12-21', 120]]),
        ticket(
          'a',
          [
            ['2026-12-22', 60],
            ['2026-12-21', 30],
          ],
          '7',
        ),
      ],
    ]);
    expect(merged.map((each) => [each.key, each.timerSeconds])).toEqual([
      ['a', 690],
      ['b', 300],
      ['c', 120],
    ]);
    expect(merged[0].days).toEqual([
      { date: '2026-12-21', seconds: 630 },
      { date: '2026-12-22', seconds: 60 },
    ]);
    expect(merged[0].redmineIssueId).toBe('7');
  });
});

describe('handledOutsideLogs', () => {
  it('takes the runs that ended by the push dialog’s last action on their ticket-day', () => {
    const early = { startTime: at(9, 0), endTime: at(10, 0), date: '2026-12-21', issue: '5' };
    const late = { startTime: at(11, 0), endTime: at(12, 0), date: '2026-12-21', issue: '5' };
    const other = { startTime: at(9, 0), endTime: at(10, 0), date: '2026-12-21', issue: '6' };
    const running = { startTime: at(9, 0), endTime: null, date: '2026-12-21', issue: '5' };
    const handled = handledOutsideLogs(
      [early, late, other, running],
      (timer: { issue: string }) => timer.issue,
      new Map([['5|2026-12-21', at(10, 30)]]),
    );
    expect(handled).toEqual([early]);
  });
});

describe('handledSpans', () => {
  // A 09:00–11:00, its first hour sent by a cut at 10:00; the dialog sent the rest later.
  const run = { startTime: at(9, 0), endTime: at(11, 0) };
  const cut = {
    cutAt: at(10, 0),
    sendStartedAt: at(10, 0),
    sentToRedmineAt: at(10, 0),
    entries: [],
  };
  const period = { sessionStart: at(9, 0), start: at(10, 0), end: at(12, 0), logs: [cut] };

  it('takes off only the part the cut didn’t send', () => {
    expect(handledSpans([run], () => at(12, 30), period)).toEqual([
      { start: at(10, 0), end: at(11, 0) },
    ]);
  });

  it('takes off the part before the cut too when the dialog acted before it froze', () => {
    const early = { startTime: at(9, 0), endTime: at(9, 30) };
    expect(handledSpans([early], () => at(9, 45), period)).toEqual([
      { start: at(9, 0), end: at(9, 30) },
    ]);
  });
});
