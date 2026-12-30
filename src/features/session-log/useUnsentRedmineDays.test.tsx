import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { type ComponentProps, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimeLogPeriod } from '../../lib/api';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { sessionLogText as text } from './sessionLogStrings';
import { useUnsentRedmineDays } from './useUnsentRedmineDays';

const api = vi.hoisted(() => ({ days: vi.fn(), forDay: vi.fn(), forPeriod: vi.fn() }));
let userId = 'user-a';
vi.mock('../../lib/api', () => ({ timeLogApi: api }));
vi.mock('../../lib/useSession', () => ({ useSession: () => ({ user: { id: userId } }) }));
vi.mock('../../lib/useRedmineStatus', () => ({ useRedmineStatus: () => ({ connected: true }) }));
vi.mock('./RedmineSendPrompt', () => ({ RedmineSendPrompt: () => null }));

const overnight = '2026-12-21';
const latest = '2026-12-22';
const unsent = {
  days: [
    { date: overnight, sessions: 1, clockEventIds: ['night'] },
    { date: latest, sessions: 1, clockEventIds: ['day'] },
  ],
  cuts: [],
  reservedEntries: [{ ticketId: '101', date: overnight }],
};

function period(date: string, clockEventIds: string[]): TimeLogPeriod {
  return {
    date,
    clockEventIds,
    clockEventId: null,
    cutAt: null,
    final: true,
    interface: 'redmine',
    start: 0,
    end: 3600000,
    budget: 60,
    workedMinutes: 60,
    sessionWorkedMinutes: 60,
    sentMinutes: 0,
    step: 15,
    earlierSends: [],
    tickets: [],
    entries: [],
    sendStartedAt: null,
    sentToRedmineAt: null,
    savedAt: null,
  };
}

function review({ prompt }: ReturnType<typeof useUnsentRedmineDays>) {
  if (!prompt || prompt.type !== RedmineSendPrompt) return null;
  return (prompt as ReactElement<ComponentProps<typeof RedmineSendPrompt>>).props;
}

beforeEach(() => {
  userId = 'user-a';
  api.days.mockResolvedValue(unsent);
  api.forDay.mockImplementation(async (date: string) =>
    period(date, date === overnight ? ['night'] : ['day']),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});

describe('Clock page Redmine reviews', () => {
  it('recovers a completed session on a fresh visit and remembers Later per person and session', async () => {
    const first = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(review(first.result.current)?.log.period?.date).toBe(overnight));
    expect(api.forDay).toHaveBeenCalledWith(overnight);
    expect(first.result.current.reservedEntries).toEqual(unsent.reservedEntries);
    act(() => review(first.result.current)!.onDone(false));
    await waitFor(() => expect(first.result.current.ready).toBe(true));
    expect(first.result.current.prompt).toBeNull();
    first.unmount();

    const again = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(again.result.current.ready).toBe(true));
    expect(again.result.current.prompt).toBeNull();
    expect(api.forDay).toHaveBeenCalledTimes(1);
    // Later still leaves the card available, with the ordinary newest-first order.
    act(() => again.result.current.open());
    await waitFor(() => expect(review(again.result.current)?.log.period?.date).toBe(latest));
    again.unmount();

    userId = 'user-b';
    const other = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(review(other.result.current)?.log.period?.date).toBe(overnight));
  });

  it('waits for initial clock history before requesting the day list', async () => {
    const hook = renderHook(({ id }: { id: string | undefined }) => useUnsentRedmineDays(id), {
      initialProps: { id: undefined as string | undefined },
    });
    expect(api.days).not.toHaveBeenCalled();
    expect(hook.result.current.ready).toBe(false);
    hook.rerender({ id: 'night' });
    await waitFor(() => expect(review(hook.result.current)?.log.period?.date).toBe(overnight));
    expect(api.days).toHaveBeenCalledTimes(1);
  });

  it('waits for the actual clock-out and prompts for a newly ended session on a reviewed day', async () => {
    const hook = renderHook((id: string | null) => useUnsentRedmineDays(id), {
      initialProps: null as string | null,
    });
    await waitFor(() => expect(hook.result.current.ready).toBe(true));
    expect(api.forDay).not.toHaveBeenCalled();
    hook.rerender('night');
    await waitFor(() => expect(review(hook.result.current)).not.toBeNull());
    act(() => review(hook.result.current)!.onDone(false));
    hook.rerender(null);
    await waitFor(() => expect(hook.result.current.ready).toBe(true));

    const clockEventIds = ['night', 'second'];
    api.days.mockResolvedValue({ days: [{ date: overnight, sessions: 2, clockEventIds }] });
    api.forDay.mockResolvedValue(period(overnight, clockEventIds));
    hook.rerender('second');
    await waitFor(() =>
      expect(review(hook.result.current)?.log.period?.clockEventIds).toEqual(clockEventIds),
    );
    expect(api.forDay).toHaveBeenCalledTimes(2);
  });

  it('does not open another unsent day for a completed session with nothing to send', async () => {
    const { result } = renderHook(() => useUnsentRedmineDays('unrelated'));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.prompt).toBeNull();
    expect(api.forDay).not.toHaveBeenCalled();
    expect(result.current.dates).toEqual([overnight, latest]);
  });

  it('does not show or remember a day whose matching session went elsewhere before it loaded', async () => {
    api.forDay.mockResolvedValueOnce(period(overnight, ['other']));
    const { result, unmount } = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(api.forDay).toHaveBeenCalledTimes(1));
    expect(result.current.prompt).toBeNull();
    unmount();
    const next = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(review(next.result.current)?.log.period?.date).toBe(overnight));
  });

  it('retries the same day after an outage even if a newer day is also pending', async () => {
    api.forDay.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(api.forDay).toHaveBeenCalledTimes(1));
    expect(result.current.prompt).toBeNull();
    act(() => result.current.open());
    await waitFor(() => expect(review(result.current)?.log.period?.date).toBe(overnight));
    expect(api.forDay.mock.calls).toEqual([[overnight], [overnight]]);
    expect(api.days).toHaveBeenCalledTimes(2);
  });

  it('opens the remaining day only on request if another device sent the clock-out day', async () => {
    api.forDay.mockRejectedValueOnce(new Error('not-found'));
    api.days.mockResolvedValueOnce(unsent).mockResolvedValue({ ...unsent, days: [unsent.days[0]] });
    const { result } = renderHook(() => useUnsentRedmineDays('day'));
    await waitFor(() => expect(api.forDay).toHaveBeenCalledTimes(1));
    expect(result.current.prompt).toBeNull();
    expect(api.days).toHaveBeenCalledTimes(1);
    expect(api.forDay.mock.calls).toEqual([[latest]]);

    act(() => {
      result.current.open();
      result.current.open();
    });
    await waitFor(() => expect(review(result.current)?.log.period?.date).toBe(overnight));
    expect(result.current.dates).toEqual([overnight]);
    expect(api.days).toHaveBeenCalledTimes(2);
    expect(api.forDay.mock.calls).toEqual([[latest], [overnight]]);
  });

  it('checks the queue before the first manual open and skips a day already sent elsewhere', async () => {
    const { result } = renderHook(() => useUnsentRedmineDays(null));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.dates).toEqual([overnight, latest]);
    api.days.mockResolvedValue({ days: [unsent.days[0]], cuts: [], reservedEntries: [] });
    act(() => result.current.open());
    await waitFor(() => expect(review(result.current)?.log.period?.date).toBe(overnight));
    expect(result.current.reservedEntries).toEqual([]);
    expect(api.forDay.mock.calls).toEqual([[overnight]]);
  });

  it('drops the stale queue without retrying a day if nothing remains', async () => {
    const { result } = renderHook(() => useUnsentRedmineDays(null));
    await waitFor(() => expect(result.current.ready).toBe(true));
    api.days.mockResolvedValue({ days: [], cuts: [], reservedEntries: [] });
    act(() => result.current.open());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.dates).toEqual([]);
    expect(result.current.prompt).toBeNull();
    expect(api.days).toHaveBeenCalledTimes(2);
    expect(api.forDay).not.toHaveBeenCalled();
    expect(api.forPeriod).not.toHaveBeenCalled();
  });

  it('opens the unfinished cut if the last queued day was sent elsewhere', async () => {
    const { result } = renderHook(() => useUnsentRedmineDays(null));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const cut = { clockEventId: 'night', cutAt: 123 };
    api.days.mockResolvedValue({ days: [], cuts: [{ ...cut, date: overnight }] });
    api.forPeriod.mockResolvedValue({ ...period(overnight, []), ...cut, date: undefined });
    act(() => result.current.open());
    await waitFor(() => expect(review(result.current)?.log.period?.cutAt).toBe(cut.cutAt));
    expect(api.forDay).not.toHaveBeenCalled();
    expect(api.forPeriod.mock.calls).toEqual([[cut]]);
  });

  it('keeps a manual open pending through a queue outage and retry', async () => {
    const { result } = renderHook(() => useUnsentRedmineDays(null));
    await waitFor(() => expect(result.current.ready).toBe(true));
    api.days.mockRejectedValueOnce(new Error('offline'));
    act(() => result.current.open());
    await waitFor(() => expect(result.current.prompt).not.toBeNull());
    expect(result.current.ready).toBe(false);
    expect(api.forDay).not.toHaveBeenCalled();
    render(result.current.prompt);
    fireEvent.click(screen.getByRole('button', { name: text.retryDays }));
    await waitFor(() => expect(review(result.current)?.log.period?.date).toBe(latest));
    expect(api.days).toHaveBeenCalledTimes(3);
    expect(api.forDay.mock.calls).toEqual([[latest]]);
  });

  it('keeps the push panel gated and offers a retry when reservations failed to load', async () => {
    api.days.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useUnsentRedmineDays('night'));
    await waitFor(() => expect(result.current.prompt).not.toBeNull());
    expect(result.current.ready).toBe(false);
    expect(api.forDay).not.toHaveBeenCalled();
    render(result.current.prompt);
    fireEvent.click(screen.getByRole('button', { name: text.retryDays }));
    await waitFor(() => expect(review(result.current)?.log.period?.date).toBe(overnight));
    expect(result.current.ready).toBe(true);
    expect(result.current.reservedEntries).toEqual(unsent.reservedEntries);
    expect(api.days).toHaveBeenCalledTimes(2);
  });
});
