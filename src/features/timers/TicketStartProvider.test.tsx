import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, timerApi } from '../../lib/api';
import { useClockToggle } from '../../lib/useClockToggle';
import { useRunningTickets, type RunningTicket } from '../../lib/useRunningTickets';
import { startTicketTimer } from '../tickets/startTicketTimer';

import {
  TicketStartProvider,
  useTicketStart,
  type TicketStartRequest,
} from './TicketStartProvider';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const toast = { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() };
vi.mock('@mieweb/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mieweb/ui')>()),
  useToast: () => toast,
}));

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ApiError: actual.ApiError,
    timerApi: { startSession: vi.fn(), stopSession: vi.fn() },
  };
});

vi.mock('../tickets/startTicketTimer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tickets/startTicketTimer')>()),
  startTicketTimer: vi.fn(),
}));

vi.mock('../tickets/sources', () => ({ invalidateRedmineCache: vi.fn() }));
vi.mock('../../lib/useClockToggle', () => ({ useClockToggle: vi.fn() }));
vi.mock('../../lib/useRunningTickets', () => ({ useRunningTickets: vi.fn() }));
// The active session, as far as a waiting start cares: whether its plan has landed (#959).
const team = { activeClockEvent: null as { planPending: boolean } | null };
vi.mock('../../lib/TeamContext', () => ({
  useTeam: () => ({ memberTeamId: 'team1', activeClockEvent: team.activeClockEvent }),
}));

const navigate = vi.fn();
vi.mock('../../ui/router', () => ({
  useRouter: () => ({ pathname: '/app/tickets', navigate }),
}));

const mockStart = vi.mocked(startTicketTimer);
const mockClockToggle = vi.mocked(useClockToggle);
const mockRunning = vi.mocked(useRunningTickets);

// ─── Helpers ──────────────────────────────────────────────────────────────────

const clock = { isClockedIn: true, planMissing: false, clockIn: vi.fn() };
const UPDATE = { postId: 'p1', teamId: 't1' };

/** A ticket that has been running for `ageMs`. */
const runningFor = (ageMs: number): RunningTicket => ({
  key: 'huddle:abc',
  source: 'huddle',
  id: 'abc',
  title: 'Fix login',
  url: null,
  sessionId: 's0',
  startTime: Date.now() - ageMs,
});
const MINUTE = 60 * 1000;
let running: RunningTicket | null = null;
let parallel = false;

function applyMocks() {
  mockClockToggle.mockReturnValue({
    isClockedIn: clock.isClockedIn,
    clockIn: clock.clockIn,
    clockInLoading: false,
    planGate: { planMissing: clock.planMissing },
  } as unknown as ReturnType<typeof useClockToggle>);
  mockRunning.mockReturnValue({ tickets: running ? [running] : [], parallel });
}

const redmineStart: TicketStartRequest = {
  kind: 'ticket',
  ticket: { sourceId: 'redmine', id: '15' },
  label: '#15',
  onBoard: false,
};

function renderProvider() {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <TicketStartProvider>{children}</TicketStartProvider>
  );
  return renderHook(() => useTicketStart(), { wrapper });
}

beforeEach(() => {
  vi.clearAllMocks();
  clock.isClockedIn = true;
  clock.planMissing = false;
  clock.clockIn.mockResolvedValue(true);
  running = null;
  parallel = false;
  mockStart.mockResolvedValue({ outcome: 'started-and-added', update: UPDATE });
  vi.mocked(timerApi.startSession).mockResolvedValue({} as never);
  vi.mocked(timerApi.stopSession).mockResolvedValue({} as never);
  applyMocks();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('TicketStartProvider', () => {
  it('starts right away when clocked in, and confirms it', async () => {
    const { result } = renderProvider();

    let outcome;
    await act(async () => {
      outcome = await result.current.start(redmineStart);
    });

    expect(outcome).toBe('started-and-added');
    expect(mockStart).toHaveBeenCalledWith(
      { sourceId: 'redmine', id: '15' },
      { ...redmineStart, teamId: 'team1', discardSessionId: undefined },
    );
    expect(toast.success).toHaveBeenCalledWith('Started #15', expect.anything());
  });

  it('offers the update it posted, and opens it in that team’s Huddle', async () => {
    const { result } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });

    const { action } = toast.success.mock.calls[0][1];
    expect(action.label).toBe('View post');
    action.onClick();
    expect(navigate).toHaveBeenCalledWith('/app/huddle?team=t1&post=p1');
  });

  it('says only what started when it took over from a ticket worked on for a while', async () => {
    running = runningFor(10 * MINUTE);
    applyMocks();
    const { result } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });

    expect(screen.queryByText('Keep this update?')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Started #15', expect.anything());
  });

  it('switching away after under two minutes asks, and Discard starts with the update discarded', async () => {
    running = runningFor(MINUTE / 2);
    applyMocks();
    const { result } = renderProvider();

    let started!: Promise<unknown>;
    act(() => {
      started = result.current.start(redmineStart);
    });
    expect(await screen.findByText(/switching away from Fix login/)).toBeTruthy();
    expect(mockStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard update' }));
    await act(async () => {
      await started;
    });

    expect(mockStart).toHaveBeenCalledWith(
      { sourceId: 'redmine', id: '15' },
      // By id: the session the question was about.
      { ...redmineStart, teamId: 'team1', discardSessionId: 's0' },
    );
  });

  it('with parallel timers, starting another ticket after a short stint asks nothing (#981)', async () => {
    running = runningFor(MINUTE / 2);
    parallel = true;
    applyMocks();
    const { result } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });

    expect(screen.queryByText(/switching away/)).toBeNull();
    expect(mockStart).toHaveBeenCalledWith(
      { sourceId: 'redmine', id: '15' },
      { ...redmineStart, teamId: 'team1', discardSessionId: undefined },
    );
  });

  it('Keep starts as usual, and closing the question leaves the timer alone', async () => {
    running = runningFor(MINUTE / 2);
    applyMocks();
    const { result } = renderProvider();

    let first!: Promise<unknown>;
    act(() => {
      first = result.current.start(redmineStart);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Keep update' }));
    await act(async () => {
      await first;
    });
    expect(mockStart).toHaveBeenCalledWith(
      { sourceId: 'redmine', id: '15' },
      { ...redmineStart, teamId: 'team1', discardSessionId: undefined },
    );

    mockStart.mockClear();
    let second!: Promise<unknown>;
    act(() => {
      second = result.current.start(redmineStart);
    });
    fireEvent.click(await screen.findByRole('button', { name: /close/i }));
    let outcome;
    await act(async () => {
      outcome = await second;
    });
    expect(outcome).toBe('cancelled');
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('stopping after under two minutes asks, in its own words', async () => {
    running = runningFor(MINUTE / 2);
    applyMocks();
    const { result } = renderProvider();

    let stopped!: Promise<unknown>;
    act(() => {
      stopped = result.current.stop({
        sessionId: 's0',
        ticketKey: 'huddle:abc',
        label: 'Fix login',
      });
    });
    expect(await screen.findByText(/stopping Fix login/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Discard update' }));
    await act(async () => {
      await stopped;
    });

    expect(timerApi.stopSession).toHaveBeenCalledWith('s0', true);
    expect(toast.info).toHaveBeenCalledWith('Stopped Fix login', expect.anything());
  });

  it('stops a longer stint without asking', async () => {
    running = runningFor(10 * MINUTE);
    applyMocks();
    const { result } = renderProvider();

    await act(async () => {
      await result.current.stop({ sessionId: 's0', ticketKey: 'huddle:abc', label: 'Fix login' });
    });

    expect(timerApi.stopSession).toHaveBeenCalledWith('s0', false);
  });

  it('starts a Work page entry by its session', async () => {
    const { result } = renderProvider();

    await act(async () => {
      await result.current.start({
        kind: 'entry',
        entryId: 'w1',
        ticketKey: 'huddle:abc',
        label: 'Fix login',
      });
    });

    expect(timerApi.startSession).toHaveBeenCalledWith('w1', undefined);
    expect(toast.success).toHaveBeenCalledWith('Started Fix login', expect.anything());
  });

  it('shows why a start was refused', async () => {
    mockStart.mockRejectedValue(new ApiError('no shift', 400, 'no-active-shift'));
    const { result } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });

    expect(toast.error).toHaveBeenCalledWith('Clock in to start a ticket timer.');
  });

  it('clocked out: prompts, clocks in, then starts', async () => {
    clock.isClockedIn = false;
    applyMocks();
    const { result } = renderProvider();

    let outcome;
    await act(async () => {
      outcome = await result.current.start(redmineStart);
    });
    expect(outcome).toBe('clock-in');
    expect(mockStart).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: 'Clock In Now' }));

    await waitFor(() => expect(mockStart).toHaveBeenCalled());
    expect(clock.clockIn).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Started #15', expect.anything());
  });

  it('plan required: sends the user to plan, then starts and returns once clocked in', async () => {
    clock.isClockedIn = false;
    clock.planMissing = true;
    applyMocks();
    const { result, rerender } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });
    expect(
      await screen.findByText(/Your team asks for today's plan before you clock in/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: "Write today's plan" }));
    expect(navigate).toHaveBeenCalledWith('/app/clock');
    expect(result.current.pending?.request).toEqual(redmineStart);
    expect(mockStart).not.toHaveBeenCalled();

    // The user posts the plan and clocks in on the Clock page.
    clock.isClockedIn = true;
    clock.planMissing = false;
    applyMocks();
    rerender();

    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/app/tickets'));
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toBeNull();
  });

  it('a cancelled pending start does not run on clock-in', async () => {
    clock.isClockedIn = false;
    clock.planMissing = true;
    applyMocks();
    const { result, rerender } = renderProvider();

    await act(async () => {
      await result.current.start(redmineStart);
    });
    fireEvent.click(await screen.findByRole('button', { name: "Write today's plan" }));
    act(() => result.current.cancelPending());

    clock.isClockedIn = true;
    applyMocks();
    rerender();

    expect(result.current.pending).toBeNull();
    expect(mockStart).not.toHaveBeenCalled();
  });

  describe('starting the day (#884, #915)', () => {
    const pins = [
      { sourceId: 'huddle' as const, id: 't1' },
      { sourceId: 'huddle' as const, id: 't2' },
    ];
    const firstPin: TicketStartRequest = {
      kind: 'ticket',
      ticket: pins[0],
      label: 'TH-1: First',
      onBoard: false,
    };
    const clockInNow = (rerender: () => void) => {
      clock.isClockedIn = true;
      applyMocks();
      rerender();
    };

    it('Start session plans the pins and clocks in with no timer running', async () => {
      clock.isClockedIn = false;
      applyMocks();
      const { result, rerender } = renderProvider();

      act(() => result.current.startSession(pins));
      expect(navigate).toHaveBeenCalledWith('/app/clock');
      expect(result.current.pending).toEqual(
        expect.objectContaining({ request: null, alsoPlanned: pins }),
      );

      clockInNow(rerender);
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/app/tickets'));
      expect(result.current.pending).toBeNull();
      expect(mockStart).not.toHaveBeenCalled();
    });

    it('auto-start starts the plan’s first ticket once clocked in, then goes back', async () => {
      clock.isClockedIn = false;
      applyMocks();
      const { result, rerender } = renderProvider();

      act(() => result.current.startSession(pins));
      act(() => {
        result.current.startOnClockIn(firstPin);
      });
      expect(result.current.pending).toEqual(
        expect.objectContaining({ request: firstPin, auto: true, alsoPlanned: pins }),
      );

      clockInNow(rerender);
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/app/tickets'));
      expect(mockStart).toHaveBeenCalledTimes(1);
      expect(mockStart).toHaveBeenCalledWith(pins[0], expect.anything());
    });

    it('a start asked for by hand wins over auto-start', async () => {
      clock.isClockedIn = false;
      clock.planMissing = true;
      applyMocks();
      const { result, rerender } = renderProvider();
      await act(async () => {
        await result.current.start(redmineStart);
      });
      fireEvent.click(await screen.findByRole('button', { name: "Write today's plan" }));

      act(() => {
        result.current.startOnClockIn(firstPin);
      });
      expect(result.current.pending?.request).toEqual(redmineStart);

      clock.planMissing = false;
      clockInNow(rerender);
      await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
      expect(mockStart).toHaveBeenCalledWith(redmineStart.ticket, expect.anything());
    });

    it('a clock-in that fails takes the auto-start back', () => {
      clock.isClockedIn = false;
      applyMocks();
      const { result } = renderProvider();

      act(() => result.current.startSession(pins));
      let undo = () => {};
      act(() => {
        undo = result.current.startOnClockIn(firstPin);
      });
      act(() => undo());
      expect(result.current.pending).toEqual(
        expect.objectContaining({ request: null, alsoPlanned: pins }),
      );
    });

    it('a waiting start holds while the session still waits for its plan (#959)', async () => {
      clock.isClockedIn = false;
      applyMocks();
      const { result, rerender } = renderProvider();
      act(() => result.current.startSession(pins));
      act(() => {
        result.current.startOnClockIn(firstPin);
      });

      // The Clock page clocks in first, then posts the plan.
      team.activeClockEvent = { planPending: true };
      clockInNow(rerender);
      expect(mockStart).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenLastCalledWith('/app/clock');

      // The plan lands, from this page or any other.
      team.activeClockEvent = { planPending: false };
      rerender();
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/app/tickets'));
      expect(mockStart).toHaveBeenCalledWith(pins[0], expect.anything());
      team.activeClockEvent = null;
    });
  });
});
