import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TimeLogPeriod } from '../../lib/api';
import { useSessionLog } from './useSessionLog';

const forPeriod = vi.fn<() => Promise<TimeLogPeriod>>();
const forDay = vi.fn<(date: string) => Promise<TimeLogPeriod>>();
const sendDay = vi.fn();
vi.mock('../../lib/api', () => ({
  timeLogApi: {
    forPeriod: () => forPeriod(),
    forDay: (date: string) => forDay(date),
    sendDay: (...args: unknown[]) => sendDay(...args),
  },
}));

afterEach(() => {
  cleanup();
  forPeriod.mockReset();
  forDay.mockReset();
  sendDay.mockReset();
});

const PR = { url: 'https://github.com/o/r/pull/7', label: 'o/r#7', isPR: true };
const ISSUE = { url: 'https://github.com/o/r/issues/3', label: 'o/r#3', isPR: false };

function period(github: TimeLogPeriod['entries'][number]['github'] = []): TimeLogPeriod {
  return {
    clockEventId: 'clock-1',
    cutAt: null,
    start: 0,
    end: 0,
    final: true,
    interface: 'redmine',
    step: 15,
    workedMinutes: 90,
    sessionWorkedMinutes: 90,
    sentMinutes: 0,
    budget: 90,
    earlierSends: [],
    tickets: [
      {
        key: 'huddle:a',
        title: 'Ticket A',
        url: null,
        timerSeconds: 5400,
        evenMinutes: 90,
        github: [PR, ISSUE],
        redmine: null,
        sent: false,
      },
    ],
    entries: [{ key: 'huddle:a', minutes: 90, github }],
    savedAt: null,
    sendStartedAt: null,
    sentToRedmineAt: null,
  };
}

async function load(github?: TimeLogPeriod['entries'][number]['github']) {
  forPeriod.mockResolvedValue(period(github));
  const hook = renderHook(() => useSessionLog({ clockEventId: 'clock-1', cutAt: null }));
  await waitFor(() => expect(hook.result.current.rows).toHaveLength(1));
  return hook;
}

describe('useSessionLog linked GitHub work', () => {
  it('starts from the saved GitHub split and turns it into the entry comment', async () => {
    const { result } = await load([{ url: PR.url, minutes: 60 }]);

    const [row] = result.current.rows;
    expect(row.github.map((item) => item.typed)).toEqual(['1:00', '']);
    expect(row.githubMinutes).toBe(60);
    expect(row.githubComment).toBe('o/r#7 1:00');
    expect(result.current.entries[0].github).toEqual([{ url: PR.url, minutes: 60 }]);
  });

  it('saves only the items given time, and lists them all in the comment', async () => {
    const { result } = await load();

    act(() => {
      result.current.setGithubTyped('huddle:a', PR.url, '1:00');
      result.current.setGithubTyped('huddle:a', ISSUE.url, '25m');
    });

    expect(result.current.rows[0].githubComment).toBe('o/r#7 1:00, o/r#3 0:25');
    expect(result.current.entries[0].github).toEqual([
      { url: PR.url, minutes: 60 },
      { url: ISSUE.url, minutes: 25 },
    ]);
    expect(result.current.blocked).toBe(false);
  });

  it('blocks when the GitHub items add up to more than the ticket', async () => {
    const { result } = await load();

    act(() => result.current.setGithubTyped('huddle:a', PR.url, '2:00'));

    expect(result.current.rows[0].githubOver).toBe(true);
    expect(result.current.blocked).toBe(true);
  });

  it('blocks on a GitHub time it cannot read', async () => {
    const { result } = await load();

    act(() => result.current.setGithubTyped('huddle:a', ISSUE.url, 'soon'));

    expect(result.current.rows[0].githubInvalid).toBe(true);
    expect(result.current.blocked).toBe(true);
  });
});

describe('useSessionLog for a day', () => {
  it('loads the day and sends it as a day', async () => {
    forDay.mockResolvedValue({
      ...period(),
      clockEventId: null,
      date: '2026-12-21',
      sessions: 2,
      clockEventIds: ['clock-1', 'clock-2'],
    });
    sendDay.mockResolvedValue({ results: [], sentToRedmineAt: 1 });
    const { result } = renderHook(() => useSessionLog({ date: '2026-12-21' }));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(forDay).toHaveBeenCalledWith('2026-12-21');

    await act(() => result.current.sendToRedmine([{ key: 'huddle:a' }]));
    expect(sendDay).toHaveBeenCalledWith(
      '2026-12-21',
      [{ key: 'huddle:a', minutes: 90, github: [] }],
      [{ key: 'huddle:a' }],
      { clockEventIds: ['clock-1', 'clock-2'], budget: 90 },
    );
  });

  it('sends nothing for another day picked until that day has loaded', async () => {
    const day = (date: string): TimeLogPeriod => ({ ...period(), clockEventId: null, date });
    let finishSecond: (value: TimeLogPeriod) => void = () => {};
    forDay.mockImplementation((date) =>
      date === '2026-12-21'
        ? Promise.resolve(day(date))
        : new Promise((resolve) => (finishSecond = resolve)),
    );
    sendDay.mockResolvedValue({ results: [], sentToRedmineAt: 1 });
    const { result, rerender } = renderHook(({ date }) => useSessionLog({ date }), {
      initialProps: { date: '2026-12-21' },
    });
    await waitFor(() => expect(result.current.ready).toBe(true));

    rerender({ date: '2026-12-22' });
    // The last day stays on screen, but it can't be sent as the new one.
    expect(result.current.period?.date).toBe('2026-12-21');
    expect(result.current.ready).toBe(false);
    expect(result.current.blocked).toBe(true);
    await expect(result.current.sendToRedmine([])).rejects.toThrow();
    expect(sendDay).not.toHaveBeenCalled();

    await act(async () => finishSecond(day('2026-12-22')));
    expect(result.current.ready).toBe(true);
    await act(() => result.current.sendToRedmine([]));
    expect(sendDay).toHaveBeenCalledWith('2026-12-22', expect.any(Array), [], expect.anything());
  });
});

describe('useSessionLog under the budget', () => {
  it('blocks a split typed lower until it is rebalanced', async () => {
    const { result } = await load();
    act(() => result.current.setTyped('huddle:a', '0:30'));
    expect(result.current.blocked).toBe(true);
    act(() => result.current.commitTyped(0, '0:30'));
    expect(result.current.blocked).toBe(false);
  });
});

describe('useSessionLog for a frozen split', () => {
  it('sends it as frozen even when the budget reads differently now', async () => {
    // Sent once at 90 minutes; the organization's step changed since.
    forPeriod.mockResolvedValue({ ...period(), budget: 105, sendStartedAt: 1 });
    const { result } = renderHook(() => useSessionLog({ clockEventId: 'clock-1', cutAt: null }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.locked).toBe(true);
    expect(result.current.total).toBe(90);
    expect(result.current.blocked).toBe(false);
  });
});

describe('useSessionLog with one ticket', () => {
  it('puts a typed time back to the whole budget', async () => {
    const { result } = await load();
    act(() => result.current.commitTyped(0, '0:30'));
    expect(result.current.rows[0].minutes).toBe(90);
  });
});
