import { describe, expect, it } from 'vitest';

import { workWeekBounds, workWeekTotals } from '../server/work-week-core';

const tz = 'America/Indiana/Indianapolis';
const hour = 3_600_000;

describe('My Week in the requested time zone', () => {
  it.each([
    ['2026-03-02', 23],
    ['2026-10-26', 25],
  ] as const)('uses actual Sunday hours in the week of %s', (date, hours) => {
    const days = workWeekBounds(date, tz);
    const sunday = days[6];
    const timers = [{ startTime: sunday.start, endTime: null }];
    expect(workWeekTotals(days, timers, sunday.end + hour)[6].totalSeconds).toBe(hours * 3600);
  });

  it('counts an open overnight run only up to now and merges overlapping time by day', () => {
    const days = workWeekBounds('2026-12-21', tz);
    const midnight = Date.parse('2026-12-22T00:00:00-05:00');
    const timers = [
      { startTime: midnight - hour, endTime: null },
      { startTime: midnight, endTime: midnight + hour, durationSeconds: 3600 },
    ];
    expect(workWeekTotals(days, timers, midnight + hour).slice(0, 2)).toEqual([
      { date: '2026-12-21', totalSeconds: 3600 },
      { date: '2026-12-22', totalSeconds: 3600 },
    ]);
  });

  it('handles non-hour offsets and falls back to UTC for an unknown zone', () => {
    const date = '2026-12-21';
    expect(workWeekBounds(date, 'Asia/Kathmandu')[0].start).toBe(Date.parse('2026-12-20T18:15Z'));
    expect(workWeekBounds(date, 'invalid')).toEqual(workWeekBounds(date, 'UTC'));
    expect(workWeekBounds('2026-02-30', tz)).toEqual([]);
  });
});
