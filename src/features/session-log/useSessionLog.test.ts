import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TimeLogPeriod } from '../../lib/api';
import { useSessionLog } from './useSessionLog';

const forPeriod = vi.fn<() => Promise<TimeLogPeriod>>();
const forDay = vi.fn<(date: string) => Promise<TimeLogPeriod>>();
const sendDay = vi.fn();
const sendStatus = vi.fn();
const previewTicket = vi.fn();
const save = vi.fn();
vi.mock('../../lib/api', () => ({
  timeLogApi: {
    forPeriod: () => forPeriod(),
    forDay: (date: string) => forDay(date),
    sendDay: (...args: unknown[]) => sendDay(...args),
    sendStatus: (...args: unknown[]) => sendStatus(...args),
    previewTicket: (...args: unknown[]) => previewTicket(...args),
    save: (...args: unknown[]) => save(...args),
  },
}));

afterEach(() => {
  cleanup();
  forPeriod.mockReset();
  forDay.mockReset();
  sendDay.mockReset();
  sendStatus.mockReset();
  previewTicket.mockReset();
  save.mockReset();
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

  it('combines saved aliases in one editable field without losing minutes', async () => {
    const alias = 'https://github.com/O/R/issues/007';
    const { result } = await load([
      { url: alias, minutes: 25 },
      { url: ISSUE.url, minutes: 10 },
      { url: PR.url, minutes: 15 },
    ]);
    const [row] = result.current.rows;
    expect(row.github).toMatchObject([
      { ...PR, url: alias, typed: '0:40' },
      { ...ISSUE, typed: '0:10' },
    ]);
    expect(row.githubComment).toBe('o/r#7 0:40, o/r#3 0:10');
    expect(row.githubMinutes).toBe(50);
    expect(result.current.entries[0].github).toEqual([
      { url: alias, minutes: 40 },
      { url: ISSUE.url, minutes: 10 },
    ]);
    act(() => result.current.setGithubTyped(row.key, row.github[0].url, '0:30'));
    expect(result.current.rows[0].githubComment).toBe('o/r#7 0:30, o/r#3 0:10');
  });

  it('merges live and saved aliases separately for each Redmine destination', async () => {
    const baseKey = 'huddle:a';
    const alias = { ...PR, url: 'https://github.com/o/r/issues/7' };
    const tickets = ['101', '202'].map((redmineIssueId, i) => ({
      ...period().tickets[0],
      key: i ? `${baseKey}|redmine:${redmineIssueId}` : baseKey,
      baseKey,
      redmineIssueId,
      github: i ? [PR, alias] : [alias],
    }));
    const entries = tickets.map(({ key }, i) => ({
      key,
      minutes: 45,
      github: i ? [] : [{ url: PR.url, minutes: 20 }],
    }));
    forDay.mockResolvedValue({
      ...period(),
      date: '2026-12-21',
      clockEventId: null,
      tickets,
      entries,
    });
    const { result } = renderHook(() => useSessionLog({ date: '2026-12-21' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.rows.map((row) => row.github.length)).toEqual([1, 1]);
    act(() => result.current.setGithubTyped(tickets[1].key, PR.url, '0:15'));
    expect(result.current.rows.map((row) => row.githubComment)).toEqual([
      'o/r#7 0:20',
      'o/r#7 0:15',
    ]);
    expect(result.current.total).toBe(90);
    expect(result.current.blocked).toBe(false);
  });

  it('restores an editable saved link without live ticket metadata and saves the correction', async () => {
    const draft = period([{ url: PR.url, minutes: 35 }]);
    draft.savedAt = 1;
    draft.tickets[0] = { ...draft.tickets[0], title: null, url: null, github: [] };
    forPeriod.mockResolvedValue(draft);
    save.mockResolvedValue({ savedAt: 2 });
    const { result } = renderHook(() => useSessionLog({ clockEventId: 'clock-1', cutAt: null }));
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(result.current.rows[0]).toMatchObject({
      title: null,
      url: null,
      github: [{ ...PR, minutes: 35 }],
      githubComment: 'o/r#7 0:35',
    });
    act(() => result.current.setGithubTyped('huddle:a', PR.url, '0:25'));
    await act(() => result.current.save());
    expect(save).toHaveBeenCalledWith({ clockEventId: 'clock-1', cutAt: null }, [
      { key: 'huddle:a', minutes: 90, github: [{ url: PR.url, minutes: 25 }] },
    ]);
  });

  it('keeps the frozen comment in saved order when a link closes and another appears', async () => {
    const github = [
      { url: ISSUE.url, minutes: 15 },
      { url: PR.url, minutes: 60 },
    ];
    const draft = { ...period(), date: '2026-12-21', clockEventId: null, clockEventIds: ['a'] };
    const frozen = { ...draft, entries: period(github).entries, sendStartedAt: 1 };
    const extra = { ...ISSUE, url: 'https://github.com/o/r/issues/4', label: 'o/r#4' };
    frozen.tickets = [{ ...draft.tickets[0], github: [extra, PR] }];
    forDay.mockResolvedValueOnce(draft).mockResolvedValue(frozen);
    const { result } = renderHook(() => useSessionLog({ date: draft.date }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(() => result.current.checkSendStatus(true));
    expect(result.current.locked).toBe(true);
    const [row] = result.current.rows;
    expect(row.github).toMatchObject([
      { ...ISSUE, minutes: 15 },
      { ...PR, minutes: 60 },
      { ...extra, minutes: 0 },
    ]);
    expect(row.githubComment).toBe('o/r#3 0:15, o/r#7 1:00');
    expect(result.current.entries[0].github).toEqual(github);

    act(() => result.current.reload());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.rows[0].githubComment).toBe(row.githubComment);
  });

  it('does not turn arbitrary saved text containing a GitHub URL into a link', async () => {
    const { result } = await load([{ url: `not-a-link ${PR.url}`, minutes: 30 }]);
    expect(result.current.rows[0].github.map((item) => item.url)).toEqual([PR.url, ISSUE.url]);
    expect(result.current.rows[0].githubComment).toBe('');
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
  it('echoes the reviewed destinations when a Huddle ticket was relinked', async () => {
    const baseKey = 'huddle:a';
    const tickets = ['101', '202'].map((redmineIssueId) => ({
      ...period().tickets[0],
      baseKey,
      key: `${baseKey}:${redmineIssueId}`,
      redmineIssueId,
    }));
    const entries = tickets.map(({ key }) => ({ key, minutes: 45, github: [] }));
    forDay.mockResolvedValue({
      ...period(),
      date: '2026-12-21',
      clockEventId: null,
      tickets,
      entries,
    });
    const { result } = renderHook(() => useSessionLog({ date: '2026-12-21' }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.entries).toEqual([
      { ...entries[0], redmineIssueId: '101' },
      { ...entries[1], redmineIssueId: '202' },
    ]);
  });

  it('rejects an unfrozen or different log when reconciling a partial send', async () => {
    const date = '2026-12-21';
    const draft = { ...period(), date, clockEventId: null, clockEventIds: ['a', 'b'] };
    const frozen = { ...draft, sendStartedAt: 1 };
    forDay
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ ...frozen, clockEventIds: ['a', 'c'] })
      .mockResolvedValueOnce(draft)
      .mockResolvedValue(frozen);
    sendStatus
      .mockResolvedValueOnce({ state: 'not-started' })
      .mockResolvedValue({ state: 'partial' });
    const { result } = renderHook(() => useSessionLog({ date }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(() => result.current.checkSendStatus(true));
    expect(sendStatus).not.toHaveBeenCalled();
    expect(result.current.blocked).toBe(true);
    await act(() => result.current.checkSendStatus());
    expect(result.current.blocked).toBe(true);
    await act(() => result.current.checkSendStatus());
    expect(result.current.blocked).toBe(true);
    await expect(result.current.sendToRedmine([])).rejects.toThrow();
    expect(sendDay).not.toHaveBeenCalled();
    await act(() => result.current.checkSendStatus());
    expect(result.current.locked).toBe(true);
    expect(result.current.needsSendCheck).toBe(false);
  });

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

const session = { clockEventId: 'clock-1', cutAt: null };
const manual = { date: '2026-12-21', issueId: null };
const missed = { ...period().tickets[0], key: 'huddle:b', timerSeconds: 0, manual };

describe('missed tickets in a session log', () => {
  it('starts an empty session at the full budget and saves the reviewed destination', async () => {
    forPeriod.mockResolvedValue({ ...period(), tickets: [], entries: [], interface: 'github' });
    previewTicket.mockResolvedValue(missed);
    save.mockResolvedValue({ savedAt: 42 });
    const { result } = renderHook(() => useSessionLog(session));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.blocked).toBe(true);
    await act(() => result.current.addTicket(missed.key));
    expect(previewTicket).toHaveBeenCalledWith(session, missed.key);
    expect(result.current.blocked).toBe(false);
    await act(() => result.current.save());
    expect(save).toHaveBeenCalledWith(session, [
      { key: missed.key, minutes: 90, github: [], manual },
    ]);
    expect(result.current.period?.savedAt).toBe(42);
    act(() => result.current.removeTicket(missed.key));
    expect(result.current.rows).toEqual([]);
    expect(result.current.blocked).toBe(true);
  });

  it('preserves typed edits, prevents duplicates, and forgets GitHub edits on removal', async () => {
    const { result } = await load();
    previewTicket.mockResolvedValue(missed);
    act(() => result.current.setTyped('huddle:a', '1:'));
    await act(() => result.current.addTicket(missed.key));
    expect(result.current.rows.map((row) => row.typed)).toEqual(['1:', '0:00']);
    await act(() => result.current.addTicket(missed.key));
    expect(previewTicket).toHaveBeenCalledTimes(1);
    act(() => result.current.removeTicket('huddle:a'));
    expect(result.current.rows).toHaveLength(2);
    act(() => {
      result.current.slide(1, 45);
      result.current.setGithubTyped(missed.key, PR.url, '10m');
    });
    expect(result.current.entries[1].github).toEqual([{ url: PR.url, minutes: 10 }]);
    act(() => result.current.removeTicket(missed.key));
    expect(result.current.entries).toEqual(period().entries);
    await act(() => result.current.addTicket(missed.key));
    expect(result.current.entries[1].github).toEqual([]);
  });

  it.each([
    { budget: 120, seconds: [5400, 1800], expected: [45, 15, 60] },
    { budget: 121, seconds: [1800, 1800], expected: [31, 30, 60] },
    { budget: 122, seconds: [0, 0], expected: [61, 0, 61] },
  ])(
    'splits $budget minutes by ticket before dividing a relinked ticket among its destinations',
    async ({ budget, seconds, expected }) => {
      const ticket = period().tickets[0];
      const tickets = ['101', '202'].map((redmineIssueId, i) => ({
        ...ticket,
        key: i ? ticket.key + '|redmine:202' : ticket.key,
        baseKey: ticket.key,
        redmineIssueId,
        // Recorded seconds can differ from elapsed timer time after an edit.
        destinationSeconds: seconds[i],
        evenMinutes: i ? 30 : budget - 30,
      }));
      const entries = tickets.map(({ key }, i) => ({
        key,
        minutes: i ? 30 : budget - 30,
        github: [],
      }));
      forPeriod.mockResolvedValue({ ...period(), budget, tickets, entries });
      previewTicket.mockResolvedValue(missed);
      const { result } = renderHook(() => useSessionLog(session));
      await waitFor(() => expect(result.current.ready).toBe(true));
      await act(() => result.current.addTicket(missed.key));
      act(() => result.current.splitEvenly());
      expect(result.current.entries.map((entry) => entry.minutes)).toEqual(expected);
      expect(result.current.blocked).toBe(false);
    },
  );

  it('recalculates the whole split after removing a previously saved manual ticket', async () => {
    const initial = period();
    forPeriod.mockResolvedValue({
      ...initial,
      savedAt: 10,
      tickets: [initial.tickets[0], missed].map((ticket) => ({ ...ticket, evenMinutes: 45 })),
      entries: [
        { key: 'huddle:a', minutes: 60, github: [] },
        { key: missed.key, minutes: 30, github: [], manual },
      ],
    });
    const { result } = renderHook(() => useSessionLog(session));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.entries[1].manual).toEqual(manual);
    act(() => result.current.removeTicket(missed.key));
    act(() => result.current.splitEvenly());
    expect(result.current.entries).toEqual(initial.entries);
    expect(result.current.blocked).toBe(false);
  });

  it('does not apply a late save response to a reloaded session', async () => {
    const { result } = await load();
    let finish!: (value: { savedAt: number }) => void;
    save.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.save();
    });
    expect(result.current.saving).toBe(true);
    forPeriod.mockResolvedValue({ ...period(), savedAt: 999 });
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.period?.savedAt).toBe(999));
    await act(async () => {
      finish({ savedAt: 123 });
      await pending;
    });
    expect(result.current.period?.savedAt).toBe(999);
    expect(result.current.saving).toBe(false);
  });

  it('keeps prefilled shares distinct from the even split and rebalances on removal', async () => {
    const date = '2026-12-21';
    const first = { ...period().tickets[0], evenMinutes: 70 };
    const second = { ...first, key: 'huddle:c', evenMinutes: 21 };
    forDay.mockResolvedValue({
      ...period(),
      date,
      clockEventId: null,
      budget: 91,
      tickets: [first, second],
      entries: [
        { key: first.key, minutes: 80, github: [] },
        { key: second.key, minutes: 11, github: [] },
      ],
    });
    previewTicket.mockResolvedValue(missed);
    const { result } = renderHook(() => useSessionLog({ date }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const minutes = () => result.current.rows.map((row) => row.minutes);
    expect(minutes()).toEqual([80, 11]);
    await act(() => result.current.addTicket(missed.key));
    expect(previewTicket).toHaveBeenCalledWith({ date }, missed.key);
    expect(minutes()).toEqual([80, 11, 0]);
    act(() => result.current.splitEvenly());
    expect(minutes()).toEqual([31, 30, 30]);
    act(() => result.current.removeTicket(missed.key));
    expect(minutes()).toEqual([46, 45]);
    act(() => result.current.splitEvenly());
    expect(minutes()).toEqual([70, 21]);
  });

  it.each([{ sendStartedAt: 1 }, { canAddTickets: false }, { budget: 0 }])(
    'does not preview tickets when the log disallows additions (%o)',
    async (limits) => {
      forPeriod.mockResolvedValue({ ...period(), ...limits });
      const { result } = renderHook(() => useSessionLog(session));
      await waitFor(() => expect(result.current.ready).toBe(true));
      await act(() => result.current.addTicket(missed.key));
      expect(previewTicket).not.toHaveBeenCalled();
    },
  );

  it.each(['day change', 'reload'])('drops a pending preview after a %s', async (change) => {
    let finish!: (ticket: typeof missed) => void;
    previewTicket.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    forDay.mockImplementation(async (date) => ({ ...period(), clockEventId: null, date }));
    const { result, rerender } = renderHook(({ date }) => useSessionLog({ date }), {
      initialProps: { date: '2026-12-21' },
    });
    await waitFor(() => expect(result.current.ready).toBe(true));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.addTicket(missed.key);
    });
    expect(result.current.adding).toBe(true);
    expect(result.current.blocked).toBe(true);
    await expect(result.current.sendToRedmine([])).rejects.toThrow();
    expect(sendDay).not.toHaveBeenCalled();
    if (change === 'reload') act(() => result.current.reload());
    else rerender({ date: '2026-12-22' });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.adding).toBe(false);
    await act(async () => {
      finish(missed);
      await pending;
    });
    expect(result.current.entries).toEqual(period().entries);
  });

  it('blocks edits and repeat sends until a failed request is confirmed not to have started', async () => {
    const date = '2026-12-21';
    forDay.mockResolvedValue({ ...period(), clockEventId: null, date });
    const { result } = renderHook(() => useSessionLog({ date }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    let reject!: (reason: Error) => void;
    sendDay.mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.sendToRedmine([]);
    });
    expect(result.current.saving).toBe(true);
    expect(result.current.blocked).toBe(true);
    await act(() => result.current.addTicket(missed.key));
    act(() => result.current.setTyped('huddle:a', '5m'));
    expect(previewTicket).not.toHaveBeenCalled();
    expect(result.current.entries).toEqual(period().entries);
    await act(async () => {
      reject(new Error('Try again'));
      await expect(pending).rejects.toThrow('Try again');
    });
    expect(result.current.saving).toBe(false);
    expect(result.current.blocked).toBe(true);
    await expect(result.current.sendToRedmine([])).rejects.toThrow();
    expect(sendDay).toHaveBeenCalledTimes(1);
    sendStatus.mockResolvedValue({ state: 'not-started' });
    await act(() => result.current.checkSendStatus());
    expect(result.current.blocked).toBe(false);
  });
});
