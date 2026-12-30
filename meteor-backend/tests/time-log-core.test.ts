/**
 * Unit tests for time-log-core (server/time-log-core.js): periods, the
 * running-total budget, the default split and save validation (#981).
 */
import { describe, it, expect } from 'vitest';

import {
  datedGithubComments,
  dayTicketSplit,
  earlierSends,
  entriesProblem,
  evenSplit,
  evenTicketSplit,
  handledOutsideLogs,
  handledSpans,
  ledgerSecondsIn,
  mergeTickets,
  openCutCoverage,
  periodBounds,
  periodDay,
  periodBudget,
  periodTickets,
  sentMinutesBefore,
  shareKey,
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
    const unsent = { cutAt: at(10, 0), sendStartedAt: null, sentToRedmineAt: null, entries: [] };
    expect(periodBounds(ended, [sentCut(12, 0, [240]), unsent], null)?.start).toBe(at(12, 0));
    expect(periodBounds(open, [unsent], at(10, 0))).toEqual({
      start: at(8, 12),
      end: at(10, 0),
      final: false,
    });
  });

  it.each([at(9, 30), at(10, 0)])(
    'counts all frozen cuts after shortening a session to %i',
    (end) => {
      const logs = [sentCut(9, 0, [60]), { ...sentCut(10, 0, [60]), sentToRedmineAt: null }];
      const session = { startTime: at(8, 0), endTime: end };
      expect(periodBounds(session, logs, null)).toEqual({ start: end, end, final: true });
      const sentMinutes = sentMinutesBefore(logs, null);
      expect(sentMinutes).toBe(120);
      expect(
        periodBudget({
          sessionWorkedSeconds: workedSeconds(session.startTime, end, []),
          step: 15,
          sentMinutes,
        }),
      ).toBe(0);
      expect(earlierSends(logs, null)).toMatchObject([{ unfinished: false }, { unfinished: true }]);
      expect(
        periodTickets([{ startTime: at(8, 0), endTime: at(11, 0) }], end, end, () => 't0'),
      ).toEqual([]);

      // Retrying the second cut still accounts only for the first.
      expect(periodBounds(session, logs, at(10, 0))).toEqual({
        start: at(9, 0),
        end: at(10, 0),
        final: false,
      });
      expect(sentMinutesBefore(logs, at(10, 0))).toBe(60);
      expect(earlierSends(logs, at(9, 0))).toEqual([]);
    },
  );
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

  it('sums and lists sends strictly before the requested cut', () => {
    expect(sentMinutesBefore(logs, at(12, 0))).toBe(90);
    expect(sentMinutesBefore(logs, null)).toBe(180);
    expect(earlierSends(logs, null).map((s: { minutes: number }) => s.minutes)).toEqual([90, 90]);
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

describe('datedGithubComments', () => {
  const pr = 'https://github.com/o/r/pull/7';
  const issue = 'https://github.com/o/r/issues/8';

  it('combines previously saved aliases within each dated comment without moving minutes', () => {
    const github = [
      { url: pr, minutes: 20 },
      { url: issue, minutes: 30 },
      { url: 'https://github.com/O/R/issues/7', minutes: 10 },
    ];
    expect(datedGithubComments(github, [{ minutes: 30 }, { minutes: 30 }])).toEqual([
      'o/r#7 0:15, o/r#8 0:15',
      'o/r#7 0:15, o/r#8 0:15',
    ]);
  });

  it('describes only the linked minutes on each date, including zero and single-day shares', () => {
    const github = [{ url: pr, minutes: 120 }];
    expect(datedGithubComments(github, [{ minutes: 60 }, { minutes: 60 }])).toEqual([
      'o/r#7 1:00',
      'o/r#7 1:00',
    ]);
    expect(datedGithubComments(github, [{ minutes: 0 }, { minutes: 120 }])).toEqual([
      '',
      'o/r#7 2:00',
    ]);
    expect(datedGithubComments(github, [{ minutes: 180 }])).toEqual(['o/r#7 2:00']);
  });

  it('conserves each link without rounding both links up on the same date', () => {
    const github = [
      { url: pr, minutes: 61 },
      { url: issue, minutes: 59 },
    ];
    expect(datedGithubComments(github, [{ minutes: 60 }, { minutes: 60 }])).toEqual([
      'o/r#7 0:31, o/r#8 0:29',
      'o/r#7 0:30, o/r#8 0:30',
    ]);
  });

  it('keeps partially linked work within every day’s budget, even for one-minute links', () => {
    const github = [
      { url: pr, minutes: 1 },
      { url: issue, minutes: 3 },
    ];
    expect(
      datedGithubComments(github, [{ minutes: 0 }, { minutes: 1 }, { minutes: 2 }, { minutes: 4 }]),
    ).toEqual(['', 'o/r#8 0:01', 'o/r#8 0:01', 'o/r#7 0:01, o/r#8 0:01']);
  });
});

describe('evenSplit', () => {
  it('gives the leftover minutes to the first tickets', () => {
    expect(evenSplit(495, 3)).toEqual([165, 165, 165]);
    expect(evenSplit(100, 3)).toEqual([34, 33, 33]);
    expect(evenSplit(10, 0)).toEqual([]);
  });
});

describe('openCutCoverage', () => {
  const date = '2026-12-21';
  const timer = { clockEventId: 'shift', date, startTime: at(23, 0), endTime: null, tz: 'UTC' };
  const cuts = [
    { _id: 'a', clockEventId: 'shift', cutAt: at(23, 30) },
    { _id: 'b', clockEventId: 'shift', cutAt: at(25, 0) },
  ];
  const receipt = { timeLogId: 'b', ticketKey: 'redmine:41', ticketId: '41', date };

  it('matches the original work date across midnight and clips each cut only once', () => {
    const running = openCutCoverage([timer], cuts, () => receipt.ticketKey);
    expect(running({ ...receipt, timeLogId: 'a' }, date)).toBe(1800);
    expect(running(receipt, date)).toBe(1800);
    const next = { ...receipt, date: '2026-12-22' };
    expect(running(next, date)).toBe(3600);
    expect(running(next, next.date)).toBe(0);
  });

  it('leaves other shifts, issues and tickets on the same day alone', () => {
    const running = openCutCoverage([{ ...timer, redmineIssueId: '41' }], cuts, () => 'huddle:a');
    const linked = { ...receipt, ticketKey: 'huddle:a' };
    expect(running(linked, date)).toBe(1800);
    expect(running({ ...linked, timeLogId: 'other' }, date)).toBe(0);
    expect(running({ ...linked, ticketId: '42' }, date)).toBe(0);
    expect(running({ ...linked, ticketKey: 'huddle:b' }, date)).toBe(0);
    expect(running(receipt, date)).toBe(0);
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

  it('shares one ticket’s default across its recorded destinations, including unlinked runs', () => {
    const run = (key: string, from: number, to: number, redmineIssueId?: string) => ({
      key,
      date: '2026-12-21',
      startTime: at(8, from),
      endTime: at(8, to),
      redmineIssueId,
    });
    const rows = periodTickets(
      [run('a', 0, 10), run('b', 0, 60), run('a', 10, 30, '7'), run('a', 30, 60, '8')],
      at(8, 0),
      at(9, 0),
      keyOf,
    );
    expect(rows.map((t) => [t.key, t.baseKey, t.redmineIssueId, t.timerSeconds])).toEqual([
      ['a', 'a', null, 600],
      ['b', undefined, null, 3600],
      ['a|redmine:7', 'a', '7', 1200],
      ['a|redmine:8', 'a', '8', 1800],
    ]);
    expect(evenTicketSplit(60, rows)).toEqual([5, 30, 10, 15]);
  });

  it('keeps a legacy overnight run without a zone on its recorded work date', () => {
    const overnight = {
      key: 'a',
      date: '2026-12-21',
      startTime: at(23, 0),
      endTime: at(25, 0),
      durationSeconds: 7200,
    };
    const [ticket] = periodTickets([overnight], at(22, 0), at(26, 0), keyOf);
    expect(ticket.days).toEqual([{ date: '2026-12-21', seconds: 7200 }]);
    expect(ticket.timerSeconds).toBe(7200);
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

describe('local calendar days for a single timer', () => {
  const keyOf = () => 'huddle:a';
  const night = {
    date: '2026-12-21',
    tz: 'America/New_York',
    startTime: Date.parse('2026-12-21T23:00:00-05:00'),
    endTime: Date.parse('2026-12-22T01:00:00-05:00'),
    redmineIssueId: '42',
    durationSeconds: 7200,
  };
  const midnight = Date.parse('2026-12-22T00:00:00-05:00');

  it('splits 23:00–01:00 at local midnight and keeps the original work date for coverage', () => {
    const [ticket] = periodTickets([night], night.startTime, night.endTime, keyOf);
    expect(ticket.days).toEqual([
      { date: '2026-12-21', seconds: 3600 },
      { date: '2026-12-22', seconds: 3600, coverage: [{ date: '2026-12-21', seconds: 3600 }] },
    ]);
    expect(ticket.timerSeconds).toBe(7200);
    expect(splitByDays(120, ticket.days)).toEqual([60, 60]);
  });

  it('uses only the dates inside a cut, including a running timer and an exact midnight end', () => {
    const running = { ...night, endTime: null };
    const [early] = periodTickets([running], night.startTime, midnight, keyOf);
    expect(early.days).toEqual([{ date: '2026-12-21', seconds: 3600 }]);
    const late = periodTickets([night], midnight + 30 * 60_000, night.endTime, keyOf);
    expect(periodDay(late)).toBe('2026-12-22');
    expect(late[0].days).toEqual([
      { date: '2026-12-22', seconds: 1800, coverage: [{ date: '2026-12-21', seconds: 1800 }] },
    ]);
  });

  it('preserves the period’s exact edited ledger seconds across midnight and fractional cuts', () => {
    const edited = { ...night, startTime: night.startTime + 250, durationSeconds: 1801 };
    const from = edited.startTime + 1300;
    const [ticket] = periodTickets([edited], from, edited.endTime, keyOf);
    expect(ticket.days).toEqual([
      { date: '2026-12-21', seconds: 900 },
      { date: '2026-12-22', seconds: 900, coverage: [{ date: '2026-12-21', seconds: 900 }] },
    ]);
    expect(ticket.days[0].seconds + ticket.days[1].seconds).toBe(
      ledgerSecondsIn(edited, from, edited.endTime),
    );
  });

  it.each([
    ['2026-03-07T23:00:00-05:00', '2026-03-08', '2026-03-09T01:00:00-04:00', 23],
    ['2026-10-31T23:00:00-04:00', '2026-11-01', '2026-11-02T01:00:00-05:00', 25],
  ] as const)(
    'uses elapsed time across the DST transition starting %s',
    (start, date, end, hours) => {
      const timer = {
        tz: night.tz,
        date: start.slice(0, 10),
        startTime: Date.parse(start),
        endTime: Date.parse(end),
      };
      const [ticket] = periodTickets([timer], timer.startTime, timer.endTime, keyOf);
      expect(ticket.days).toEqual([
        { date: timer.date, seconds: 3600 },
        { date, seconds: hours * 3600, coverage: [{ date: timer.date, seconds: hours * 3600 }] },
        { date: end.slice(0, 10), seconds: 3600, coverage: [{ date: timer.date, seconds: 3600 }] },
      ]);
    },
  );

  it('combines shifted and same-day coverage by source without mutating the input periods', () => {
    const first = periodTickets([night], night.startTime, midnight + 20 * 60_000, keyOf);
    const second = periodTickets([night], midnight + 20 * 60_000, midnight + 35 * 60_000, keyOf);
    const third = periodTickets(
      [{ ...night, date: '2026-12-22', startTime: midnight + 35 * 60_000, durationSeconds: 1500 }],
      midnight,
      night.endTime,
      keyOf,
    );
    const periods = [first, second, third];
    const original = structuredClone(periods);
    const [ticket] = mergeTickets(periods);
    expect(ticket.days).toEqual([
      { date: '2026-12-21', seconds: 3600 },
      {
        date: '2026-12-22',
        seconds: 3600,
        coverage: [
          { date: '2026-12-21', seconds: 2100 },
          { date: '2026-12-22', seconds: 1500 },
        ],
      },
    ]);
    expect(mergeTickets([third, second, first])[0].days).toEqual(ticket.days);
    expect(periods).toEqual(original);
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
      [ticket('a', [['2026-12-21', 600]], '7'), ticket('b', [['2026-12-21', 300]])],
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

  it('matches destinations across sessions even if their first-worked order changes', () => {
    const date = '2026-12-21';
    const first = mergeTickets([
      [
        ticket('a', [[date, 600]], '7'),
        ticket('a', [[date, 1200]], '8'),
        ticket('b', [[date, 1800]]),
      ],
    ]);
    const second = mergeTickets([
      [ticket('a', [[date, 1800]], '8'), ticket('a', [[date, 600]], '7')],
    ]);
    const worked = mergeTickets([first, second]);
    expect(worked.map((t) => [t.key, t.days[0].seconds])).toEqual([
      ['a', 1200],
      ['a|redmine:8', 3000],
      ['b', 1800],
    ]);
    expect(
      dayTicketSplit(
        [
          { worked: first, budget: 30 },
          { worked: second, budget: 40 },
        ],
        worked,
      ),
    ).toEqual([15, 40, 15]);
  });
});

describe('shareKey', () => {
  it('matches issue aliases to the original ledger key without merging two relinks on a day', () => {
    const baseKey = 'huddle:abc';
    const date = '2026-12-21';
    const original = shareKey({ key: baseKey, date, issueId: '7' });
    const relinked = shareKey({ key: baseKey, date, issueId: '8' });
    const again = shareKey({ key: baseKey, date, issueId: '9' });
    expect(new Set([original, relinked, again]).size).toBe(3);
    expect(shareKey({ key: 'huddle:abc|redmine:8', baseKey, issueId: '8', date })).toBe(relinked);
    expect(shareKey({ key: 'huddle:abc|redmine:7', baseKey, issueId: '7', date })).toBe(original);
    expect(shareKey({ key: 'redmine:7', issueId: '7', date })).not.toBe(original);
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
      (timer) => (timer as typeof early).issue,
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
  const period = { sessionStart: at(9, 0), cutAt: null, end: at(12, 0), logs: [cut] };

  it('clips handled time to an edited session even when the cut is later', () => {
    const shortened = { ...period, end: at(9, 30) };
    expect(handledSpans([run], () => at(9, 45), shortened)).toEqual([
      { start: at(9, 0), end: at(9, 30) },
    ]);
    expect(handledSpans([run], () => at(12, 30), shortened)).toEqual([]);
  });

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
