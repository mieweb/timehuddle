import { describe, expect, it } from 'vitest';

import {
  dayAllocations,
  legacyDayAllocations,
  reportForShift,
} from '../server/allocation-report-core';

const minute = 60_000;
const key = 'huddle:a';
const missed = 'huddle:b';
const issue = 'redmine:202';
const ticket = { key, redmineIssueId: null, days: [{ seconds: 1800 }] };
const other = { key: issue, redmineIssueId: null, days: [{ seconds: 3600 }] };
const timer = { startTime: 0, endTime: 60 * minute, durationSeconds: 3600 };

describe('reviewed allocations in reports', () => {
  it('retains the session defaults and distributes only the changed minutes across remaining time', () => {
    const periods = [
      { clockEventId: 'first', budget: 60, worked: [ticket, other] },
      { clockEventId: 'second', budget: 30, worked: [ticket] },
    ];
    const entries = [
      { key, minutes: 40 },
      { key: issue, minutes: 30 },
      { key: missed, minutes: 20 },
    ];
    expect(dayAllocations(periods, [ticket, other, { key: missed }], entries)).toEqual([
      {
        clockEventId: 'first',
        entries: [
          { key, minutes: 20 },
          { key: issue, minutes: 30 },
          { key: missed, minutes: 10 },
        ],
      },
      {
        clockEventId: 'second',
        entries: [
          { key, minutes: 20 },
          { key: missed, minutes: 10 },
        ],
      },
    ]);
  });

  it('keeps rounding several small additions from overfilling the same shift', () => {
    const periods = ['a', 'b', 'c'].map((clockEventId) => ({
      clockEventId,
      budget: 1,
      worked: [other],
    }));
    const entries = [
      { key: issue, minutes: 0 },
      ...['huddle:a', 'huddle:b', 'huddle:c'].map((id) => ({ key: id, minutes: 1 })),
    ];
    expect(dayAllocations(periods, [other, ...entries.slice(1)], entries)).toEqual(
      periods.map(({ clockEventId }, i) => ({
        clockEventId,
        entries: [entries[0], entries[i + 1]],
      })),
    );
  });

  it('uses just the final periods of older days with no stored breakdown', () => {
    const day = {
      clockEventIds: ['a', 'b'],
      entries: [
        { key, minutes: 90 },
        { key: issue, minutes: 0 },
      ],
    };
    const events = new Map([
      ['a', { startTime: 0, endTime: 90 * minute }],
      ['b', { startTime: 100 * minute, endTime: 130 * minute }],
    ]);
    expect(legacyDayAllocations(day, events, new Map([['a', 30 * minute]]))).toEqual([
      {
        clockEventId: 'a',
        entries: [
          { key, minutes: 60 },
          { key: issue, minutes: 0 },
        ],
      },
      {
        clockEventId: 'b',
        entries: [
          { key, minutes: 30 },
          { key: issue, minutes: 0 },
        ],
      },
    ]);
  });

  it('leaves the unreviewed part of a timer in the total after an early send', () => {
    const entries = [{ key, minutes: 15 }];
    const cut = { start: 0, end: 30 * minute, log: { entries }, entries };
    expect(reportForShift([cut], new Map([[key, [timer]]]))).toEqual([
      {
        key,
        allocatedSeconds: 2700,
        localDelta: -900,
        parts: [
          {
            redmineIssueId: null,
            reviewedSeconds: 900,
            unreviewed: [{ start: 30 * minute, end: 60 * minute }],
          },
        ],
      },
    ]);
    const edited = { ...timer, durationSeconds: 600 };
    expect(reportForShift([cut], new Map([[key, [edited]]]))).toEqual([
      {
        key,
        allocatedSeconds: 900,
        localDelta: 300,
        parts: [{ redmineIssueId: null, reviewedSeconds: 900, unreviewed: [] }],
      },
    ]);
  });

  it('covers a timer moved to another ticket only inside the locally reviewed period', () => {
    const entries = [{ key, minutes: 30 }];
    const period = {
      start: 30 * minute,
      end: timer.endTime,
      entries,
      log: { entries },
      local: true,
    };
    const runs = new Map([[missed, [timer]]]);
    expect(reportForShift([period], runs)).toMatchObject([
      { key, allocatedSeconds: 1800, localDelta: 1800 },
      {
        key: missed,
        allocatedSeconds: 1800,
        localDelta: -1800,
        parts: [
          {
            redmineIssueId: null,
            reviewedSeconds: 0,
            unreviewed: [{ start: 0, end: 30 * minute }],
          },
        ],
      },
    ]);
    // Sends can intentionally omit time already handled by the push dialog.
    expect(reportForShift([{ ...period, local: false }], runs)).toHaveLength(1);
  });

  it('does not reintroduce sent time if clock-out was moved before the cut', () => {
    const entries = [{ key, minutes: 60 }];
    const cut = { start: 0, end: timer.endTime, entries, log: { entries } };
    const final = {
      start: timer.endTime,
      end: 30 * minute,
      entries: [{ key, minutes: 0 }],
      log: { entries },
    };
    expect(reportForShift([cut, final], new Map([[key, [timer]]]))).toMatchObject([
      { key, allocatedSeconds: 3600, localDelta: 0 },
    ]);
  });

  it('combines destinations by real ticket and adjusts only the locally kept portion', () => {
    const linked = key + '|redmine:202';
    const entries = [
      { key, minutes: 20 },
      { key: linked, baseKey: key, minutes: 40 },
    ];
    const log = { entries, shares: [{ key: linked, baseKey: key, issueId: '202' }] };
    const runs = new Map([
      [
        key,
        [
          { ...timer, endTime: 30 * minute, durationSeconds: 1800 },
          { ...timer, startTime: 30 * minute, durationSeconds: 1800, redmineIssueId: '202' },
        ],
      ],
    ]);
    expect(reportForShift([{ log, entries, start: 0, end: timer.endTime }], runs)).toEqual([
      {
        key,
        allocatedSeconds: 3600,
        localDelta: -600,
        parts: [
          { redmineIssueId: null, reviewedSeconds: 1200, unreviewed: [] },
          { redmineIssueId: '202', reviewedSeconds: 2400, unreviewed: [] },
        ],
      },
    ]);
  });

  it('keeps a linked cut separate from the local remainder of the same ticket', () => {
    const entries = [{ key, minutes: 20 }];
    const log = { entries, shares: [{ key, issueId: '101' }] };
    const periods = [{ start: 0, end: 30 * minute, entries, log }];
    const timers = [
      { ...timer, endTime: 30 * minute, durationSeconds: 1800, redmineIssueId: '101' },
      { ...timer, startTime: 30 * minute, durationSeconds: 1800 },
    ];
    expect(reportForShift(periods, new Map([[key, timers]]))).toEqual([
      {
        key,
        allocatedSeconds: 3000,
        localDelta: 0,
        parts: [
          { redmineIssueId: '101', reviewedSeconds: 1200, unreviewed: [] },
          {
            redmineIssueId: null,
            reviewedSeconds: 0,
            unreviewed: [{ start: 30 * minute, end: 60 * minute }],
          },
        ],
      },
    ]);
  });

  it('uses the recorded issue on a single-destination local save', () => {
    const entries = [{ key, minutes: 45 }];
    const periods = [{ start: 0, end: timer.endTime, entries, log: { entries } }];
    const timers = [{ ...timer, redmineIssueId: '202', date: '2026-12-21' }];
    expect(reportForShift(periods, new Map([[key, timers]]))).toMatchObject([
      {
        localCoverage: new Map([['202|2026-12-21', 3600]]),
        parts: [{ redmineIssueId: '202', reviewedSeconds: 2700, unreviewed: [] }],
      },
    ]);
  });

  it('shows zero when a worked issue was omitted from the approved split', () => {
    const entries = [{ key, minutes: 60 }];
    const log = { entries, shares: [{ key: issue, issueId: '202' }] };
    expect(
      reportForShift([{ log, entries, start: 0, end: timer.endTime }], new Map([[issue, [timer]]])),
    ).toMatchObject([
      { key, allocatedSeconds: 3600, localDelta: 3600 },
      { key: issue, allocatedSeconds: 0, localDelta: 0 },
    ]);
  });

  it('leaves a run the older dialog handled out of the log’s coverage', () => {
    // 30 minutes on one ticket. The dialog sent the first 15 before the log
    // was saved, and the log shares only the other 15.
    const handled = { startTime: 0, endTime: 15 * minute, durationSeconds: 900, handledAt: 20 * minute };
    const own = { startTime: 15 * minute, endTime: 30 * minute, durationSeconds: 900 };
    const entries = [{ key, minutes: 15 }];
    const periods = [{ start: 0, end: 30 * minute, entries, log: { entries }, local: true }];
    const [row] = reportForShift(periods, new Map([[key, [handled, own]]]));
    expect(row.allocatedSeconds).toBe(1800);
    expect(row.parts).toMatchObject([
      { reviewedSeconds: 900, unreviewed: [{ start: 0, end: 15 * minute }] },
    ]);
  });

  it('keeps a handled run in a cut that froze before the dialog acted', () => {
    // The cut was sent at minute 10 and already included the first minutes of
    // the run. The dialog handled the run at minute 20, so only what came after
    // the cut is the dialog's.
    const run = { startTime: 0, endTime: 15 * minute, durationSeconds: 900, handledAt: 20 * minute };
    const entries = [{ key, minutes: 10 }];
    const cut = {
      start: 0,
      end: 10 * minute,
      entries,
      log: { entries, sendStartedAt: 10 * minute },
    };
    const [row] = reportForShift([cut], new Map([[key, [run]]]));
    expect(row.allocatedSeconds).toBe(900);
    expect(row.parts).toMatchObject([
      { reviewedSeconds: 600, unreviewed: [{ start: 10 * minute, end: 15 * minute }] },
    ]);
  });
});
