import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { timerApi } from './api';
import { getDdpClient } from './ddp';
import { useRunningTickets } from './useRunningTickets';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('./api', () => ({
  timerApi: {
    getRunning: vi.fn(),
    getDay: vi.fn(),
    getToday: vi.fn(),
  },
}));

vi.mock('./ddp', () => ({
  getDdpClient: vi.fn(),
}));

const mockGetRunning = vi.mocked(timerApi.getRunning);
const mockGetDay = vi.mocked(timerApi.getDay);
const mockGetToday = vi.mocked(timerApi.getToday);
const mockGetDdpClient = vi.mocked(getDdpClient);

const mockOffChange = vi.fn();
const mockUnsubscribe = vi.fn();

function setupDdp() {
  mockGetDdpClient.mockReturnValue({
    onCollectionChange: vi.fn(() => mockOffChange),
    subscribe: vi.fn(() => mockUnsubscribe),
  } as unknown as ReturnType<typeof getDdpClient>);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('useRunningTickets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    setupDdp();
  });

  const session = (id: string, workItemId: string, date: string, startTime: number) => ({
    id,
    workItemId,
    userId: 'u1',
    clockEventId: 'ce1',
    date,
    startTime,
    endTime: null,
    createdAt: `${date}T20:00:00.000Z`,
  });
  const dayEntry = (id: string, ticketId: string, title: string, date: string) => ({
    entry: {
      id,
      userId: 'u1',
      source: 'huddle' as const,
      ticketId,
      displayTitle: title,
      displayUrl: `/app/tickets/${ticketId}`,
      date,
      createdAt: `${date}T20:00:00.000Z`,
    },
    sessions: [],
  });
  const ticket = (id: string, title: string, sessionId: string, startTime: number) => ({
    key: `huddle:${id}`,
    source: 'huddle',
    id,
    title,
    url: `/app/tickets/${id}`,
    sessionId,
    startTime,
  });

  it('returns none when there is no resume token', async () => {
    const { result } = renderHook(() => useRunningTickets(true));
    await waitFor(() => {
      expect(result.current).toEqual({ tickets: [], parallel: false });
    });
    expect(mockGetRunning).not.toHaveBeenCalled();
  });

  it('returns none when getRunning finds no open session', async () => {
    localStorage.setItem('meteor_resume_token', 'tok');
    mockGetRunning.mockResolvedValue({ sessions: [], parallel: false });

    const { result } = renderHook(() => useRunningTickets(true));
    await waitFor(() => {
      expect(mockGetRunning).toHaveBeenCalledOnce();
    });
    expect(result.current.tickets).toEqual([]);
    expect(mockGetDay).not.toHaveBeenCalled();
  });

  it('loads the work-item day from the session date (overnight timers)', async () => {
    const STARTED_AT = Date.now() - 3_600_000;
    localStorage.setItem('meteor_resume_token', 'tok');
    mockGetRunning.mockResolvedValue({
      sessions: [session('sess1', 'wi1', '2026-09-03', STARTED_AT)],
      parallel: false,
    });
    mockGetDay.mockResolvedValue([dayEntry('wi1', 'tkt1', 'Overnight ticket', '2026-09-03')]);

    const { result } = renderHook(() => useRunningTickets(true));
    await waitFor(() => {
      expect(result.current).toEqual({
        tickets: [ticket('tkt1', 'Overnight ticket', 'sess1', STARTED_AT)],
        parallel: false,
      });
    });
    expect(mockGetDay).toHaveBeenCalledWith('2026-09-03');
    expect(mockGetToday).not.toHaveBeenCalled();
  });

  it('lists every running timer, newest first, reading each day once (#981)', async () => {
    localStorage.setItem('meteor_resume_token', 'tok');
    mockGetRunning.mockResolvedValue({
      sessions: [
        session('s2', 'wi2', '2026-09-04', 2_000),
        session('s1', 'wi1', '2026-09-04', 1_000),
      ],
      parallel: true,
    });
    mockGetDay.mockResolvedValue([
      dayEntry('wi1', 't1', 'Alpha', '2026-09-04'),
      dayEntry('wi2', 't2', 'Beta', '2026-09-04'),
    ]);

    const { result } = renderHook(() => useRunningTickets(true));
    await waitFor(() => {
      expect(result.current).toEqual({
        tickets: [ticket('t2', 'Beta', 's2', 2_000), ticket('t1', 'Alpha', 's1', 1_000)],
        parallel: true,
      });
    });
    expect(mockGetDay).toHaveBeenCalledOnce();
  });

  it('clears state when the API throws', async () => {
    localStorage.setItem('meteor_resume_token', 'tok');
    mockGetRunning.mockRejectedValue(new Error('network'));

    const { result } = renderHook(() => useRunningTickets(true));
    await waitFor(() => {
      expect(mockGetRunning).toHaveBeenCalled();
    });
    expect(result.current).toEqual({ tickets: [], parallel: false });
  });

  it('skips fetch and returns none when enabled is false', async () => {
    localStorage.setItem('meteor_resume_token', 'tok');
    const { result } = renderHook(() => useRunningTickets(false));

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toEqual({ tickets: [], parallel: false });
    expect(mockGetRunning).not.toHaveBeenCalled();
    expect(mockGetDdpClient).not.toHaveBeenCalled();
  });
});
