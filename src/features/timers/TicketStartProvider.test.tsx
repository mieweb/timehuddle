import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, redmineApi, timerApi } from '../../lib/api';
import { useClockToggle } from '../../lib/useClockToggle';
import { useRunningTicket, type RunningTicket } from '../../lib/useRunningTicket';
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
    redmineApi: { timeEntries: { sendTicketDay: vi.fn(), preview: vi.fn() } },
  };
});

vi.mock('../tickets/startTicketTimer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tickets/startTicketTimer')>()),
  startTicketTimer: vi.fn(),
}));

vi.mock('../tickets/sources', () => ({ invalidateRedmineCache: vi.fn() }));
vi.mock('../../lib/useClockToggle', () => ({ useClockToggle: vi.fn() }));
vi.mock('../../lib/useRunningTicket', () => ({ useRunningTicket: vi.fn() }));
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
const mockSend = vi.mocked(redmineApi.timeEntries.sendTicketDay);
const mockPreview = vi.mocked(redmineApi.timeEntries.preview);
const mockClockToggle = vi.mocked(useClockToggle);
const mockRunning = vi.mocked(useRunningTicket);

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
/** What a closed session on Redmine issue #15 left to send: 31 minutes. */
const UNSENT = { ticketId: '15', date: '2026-10-09', hours: 0.52 };
let running: RunningTicket | null = null;

function applyMocks() {
  mockClockToggle.mockReturnValue({
    isClockedIn: clock.isClockedIn,
    clockIn: clock.clockIn,
    clockInLoading: false,
    planGate: { planMissing: clock.planMissing },
  } as unknown as ReturnType<typeof useClockToggle>);
  mockRunning.mockReturnValue(running);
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

  describe('time left to send to Redmine when a timer ends (#688)', () => {
    const sendButton = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    /**
     * Stop a timer on issue #15, which opens the prompt. Send waits for the
     * issue's activities to be read; `settled: false` leaves that to the test.
     */
    const stopIssue = async ({ settled = true } = {}) => {
      vi.mocked(timerApi.stopSession).mockResolvedValue({ unsentRedmine: UNSENT } as never);
      const { result } = renderProvider();
      await act(async () => {
        await result.current.stop({ sessionId: 's0', ticketKey: 'redmine:15', label: '#15' });
      });
      if (settled) await waitFor(() => expect(sendButton().disabled).toBe(false));
    };
    const comment = () => screen.getByLabelText('Comment (optional)');

    // The prompt reads the issue's activities; none here, so the server picks.
    beforeEach(() => {
      mockPreview.mockResolvedValue({ connected: true, idle: false, rows: [], baseUrl: null });
    });

    // Some of these end with the prompt still open, which the next would find.
    afterEach(cleanup);

    it('a stop asks for a comment, and sends the time with it', async () => {
      mockSend.mockResolvedValue({
        ticketId: '15',
        date: UNSENT.date,
        hours: 0.52,
        ok: true,
        activityName: 'Development',
      });
      const heard = vi.fn();
      window.addEventListener('redmine:time-sent', heard);
      await stopIssue();

      // The entry, as a card: the issue and its hours.
      expect(await screen.findByText('Send time to Redmine')).toBeTruthy();
      expect(screen.getByRole('button', { name: /^0:31 on issue 15/ })).toBeTruthy();
      // Nothing goes until Send is pressed.
      expect(mockSend).not.toHaveBeenCalled();
      expect(mockPreview).toHaveBeenCalledWith({ ticketId: '15', date: UNSENT.date });

      fireEvent.change(comment(), { target: { value: '  Fixed the clock  ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Sent 0:31 on #15 to Redmine as Development'),
      );
      expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
        comment: 'Fixed the clock',
        activityId: undefined,
        billable: null,
        hours: 0.52,
      });
      expect(screen.queryByText('Send time to Redmine')).toBeNull();
      expect(heard).toHaveBeenCalled();
      window.removeEventListener('redmine:time-sent', heard);
    });

    it('sends without a comment when none was written', async () => {
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, hours: 0.52, ok: true });
      await stopIssue();

      // A comment of spaces is no comment.
      fireEvent.change(comment(), { target: { value: '   ' } });
      fireEvent.click(await screen.findByRole('button', { name: 'Send' }));

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Sent 0:31 on #15 to Redmine'),
      );
      expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
        comment: undefined,
        activityId: undefined,
        billable: null,
        hours: 0.52,
      });
    });

    it('plain Enter in the comment does not send; Cmd/Ctrl+Enter does', async () => {
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, hours: 0.52, ok: true });
      await stopIssue();

      // The comment has focus when the prompt opens, and a sent entry is permanent.
      fireEvent.change(comment(), { target: { value: 'Fixed the clock' } });
      fireEvent.keyDown(comment(), { key: 'Enter' });
      fireEvent.keyDown(comment(), { key: 'Enter', shiftKey: true });
      expect(mockSend).not.toHaveBeenCalled();

      fireEvent.keyDown(comment(), { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
      expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
        comment: 'Fixed the clock',
        activityId: undefined,
        billable: null,
        hours: 0.52,
      });
    });

    it('Ctrl+Enter or Cmd+Enter sends from anywhere in the prompt, once', async () => {
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, hours: 0.52, ok: true });
      await stopIssue();

      // From a button, not the comment field.
      fireEvent.keyDown(await screen.findByRole('button', { name: 'Later' }), {
        key: 'Enter',
        metaKey: true,
      });

      await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
      expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
        comment: undefined,
        activityId: undefined,
        billable: null,
        hours: 0.52,
      });
    });

    it('holds Send, and the keys, until the issue\u2019s activities have been read', async () => {
      // A sent entry is permanent: the activity it goes under is shown first.
      let answer!: (value: Awaited<ReturnType<typeof redmineApi.timeEntries.preview>>) => void;
      mockPreview.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, hours: 0.52, ok: true });
      await stopIssue({ settled: false });

      expect(sendButton().disabled).toBe(true);
      fireEvent.keyDown(comment(), { key: 'Enter' });
      fireEvent.keyDown(comment(), { key: 'Enter', metaKey: true });
      expect(mockSend).not.toHaveBeenCalled();

      await act(async () => answer({ connected: true, idle: false, rows: [], baseUrl: null }));
      await waitFor(() => expect(sendButton().disabled).toBe(false));
    });

    it('sends the Billable value it showed, so the server can tell when it has moved', async () => {
      const billable = { id: 7, name: 'Billable status', value: '1' };
      mockPreview.mockResolvedValue({
        connected: true,
        idle: false,
        baseUrl: null,
        rows: [
          {
            ticketId: '15',
            date: UNSENT.date,
            seconds: 1860,
            alreadySentSeconds: 0,
            runSeconds: [],
            hours: 0.52,
            subject: 'Fix the clock',
            trackerName: 'Bug',
            issueMissing: false,
            activityId: 9,
            activityName: 'Development',
            activityReason: 'tracker',
            activityOptions: [{ id: 9, name: 'Development' }],
            billable,
            blockedReason: null,
          },
        ],
      });
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();
      // Without Redmine's choices, the copied value is stated, not picked.
      expect(await screen.findByText('Yes')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() =>
        expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
          comment: undefined,
          activityId: 9,
          billable,
          hours: 0.52,
        }),
      );
    });

    // Redmine's definition, as an administrator's key reads it.
    const billableField = {
      id: 7,
      name: 'Billable status',
      required: true,
      multiple: false,
      options: ['Billable', 'Non-billable', 'Internal Meeting'].map((value) => ({
        value,
        label: value,
      })),
    };
    const billableSelect = () => screen.findByRole('combobox', { name: /Billable status/ });
    const pickBillable = async (label: string) => {
      fireEvent.click(await billableSelect());
      fireEvent.click(screen.getByRole('option', { name: label }));
    };

    it('sends the Billable status picked, beside the default it was shown', async () => {
      const base = previewWith(0.52);
      const billable = { id: 7, name: 'Billable status', value: 'Internal Meeting' };
      mockPreview.mockResolvedValue({
        ...base,
        rows: [{ ...base.rows[0], billable, billableField }],
      });
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();
      expect((await billableSelect()).textContent).toContain('Internal Meeting');
      await pickBillable('Billable');

      fireEvent.click(sendButton());

      await waitFor(() =>
        expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
          comment: undefined,
          activityId: 9,
          billable,
          billableValue: 'Billable',
          hours: 0.52,
        }),
      );
    });

    it('holds Send until a required Billable status is picked', async () => {
      const base = previewWith(0.52);
      mockPreview.mockResolvedValue({
        ...base,
        rows: [{ ...base.rows[0], billable: null, billableField }],
      });
      await stopIssue({ settled: false });
      await billableSelect();
      expect(sendButton().disabled).toBe(true);

      await pickBillable('Non-billable');
      await waitFor(() => expect(sendButton().disabled).toBe(false));
    });

    it('keeps the picked status and comment when Redmine refuses it, so it can be corrected', async () => {
      const base = previewWith(0.52);
      const billable = { id: 7, name: 'Billable status', value: 'Internal Meeting' };
      mockPreview.mockResolvedValue({
        ...base,
        rows: [{ ...base.rows[0], billable, billableField }],
      });
      mockSend
        .mockResolvedValueOnce({
          ticketId: '15',
          date: UNSENT.date,
          ok: false,
          reason: 'invalid-billable',
        })
        .mockResolvedValueOnce({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();
      await pickBillable('Non-billable');
      fireEvent.change(comment(), { target: { value: 'Fixed the clock' } });
      fireEvent.click(sendButton());

      expect(await screen.findByRole('alert')).toBeTruthy();
      expect((await billableSelect()).textContent).toContain('Non-billable');
      expect((comment() as HTMLInputElement).value).toBe('Fixed the clock');
      expect(toast.error).not.toHaveBeenCalled();
      await pickBillable('Billable');
      fireEvent.click(sendButton());

      await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(2));
      expect(mockSend).toHaveBeenLastCalledWith('15', UNSENT.date, {
        comment: 'Fixed the clock',
        activityId: 9,
        billable,
        billableValue: 'Billable',
        hours: 0.52,
      });
    });

    it('says why an entry cannot be sent, and does not offer to send it', async () => {
      mockPreview.mockResolvedValue({
        connected: true,
        idle: false,
        baseUrl: null,
        rows: [
          {
            ticketId: '15',
            date: UNSENT.date,
            seconds: 1860,
            alreadySentSeconds: 0,
            runSeconds: [],
            hours: 0.52,
            subject: 'Fix the clock',
            trackerName: 'Bug',
            issueMissing: false,
            activityId: null,
            activityName: null,
            activityReason: 'none',
            activityOptions: [],
            billable: null,
            blockedReason: 'no-activity',
          },
        ],
      });
      await stopIssue({ settled: false });

      expect(
        await screen.findByText('This issue\u2019s project allows no activity in Redmine'),
      ).toBeTruthy();
      // Not "Chosen automatically": the server would only refuse it.
      expect(screen.queryByText('Chosen automatically')).toBeNull();
      expect(sendButton().disabled).toBe(true);
      fireEvent.keyDown(comment(), { key: 'Enter', metaKey: true });
      expect(mockSend).not.toHaveBeenCalled();
    });

    /** A preview row for #15 with `hours` left to send. */
    const previewWith = (hours: number) => ({
      connected: true,
      idle: false,
      baseUrl: null,
      rows: [
        {
          ticketId: '15',
          date: UNSENT.date,
          seconds: Math.round(hours * 3600),
          alreadySentSeconds: 0,
          runSeconds: [],
          hours,
          subject: 'Fix the clock',
          trackerName: 'Bug',
          issueMissing: false,
          activityId: 9,
          activityName: 'Development',
          activityReason: 'tracker' as const,
          activityOptions: [{ id: 9, name: 'Development' }],
          billable: null,
          blockedReason: null,
        },
      ],
    });

    it('shows the total the server will send, not the one from the stop', async () => {
      // Part of the day was sent elsewhere between the stop and the prompt.
      mockPreview.mockResolvedValue(previewWith(0.27));
      await stopIssue();

      expect(screen.getByRole('button', { name: /^0:16 on issue 15/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^0:31 on issue 15/ })).toBeNull();
    });

    it('reads again, holding Send, when a newer total arrives for the open prompt', async () => {
      mockPreview.mockResolvedValue(previewWith(0.52));
      const { result } = renderProvider();
      vi.mocked(timerApi.stopSession).mockResolvedValue({ unsentRedmine: UNSENT } as never);
      await act(async () => {
        await result.current.stop({ sessionId: 's0', ticketKey: 'redmine:15', label: '#15' });
      });
      await waitFor(() => expect(sendButton().disabled).toBe(false));

      // Another stop on the same issue-day while the prompt is open.
      let answer!: (value: ReturnType<typeof previewWith>) => void;
      mockPreview.mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
      vi.mocked(timerApi.stopSession).mockResolvedValue({
        unsentRedmine: { ...UNSENT, hours: 0.75 },
      } as never);
      await act(async () => {
        await result.current.stop({ sessionId: 's1', ticketKey: 'redmine:15', label: '#15' });
      });

      expect(mockPreview).toHaveBeenCalledTimes(2);
      expect(sendButton().disabled).toBe(true);
      await act(async () => answer(previewWith(0.75)));
      await waitFor(() => expect(sendButton().disabled).toBe(false));
      expect(screen.getByRole('button', { name: /^0:45 on issue 15/ })).toBeTruthy();
    });

    it('says the activity is chosen automatically when the list could not be read', async () => {
      mockPreview.mockRejectedValue(new Error('Redmine is unreachable'));
      await stopIssue();

      // Not "Loading activities…" for ever: the read has answered, and Send still works.
      expect(await screen.findByText('Chosen automatically')).toBeTruthy();
      expect(screen.queryByText('Loading activities…')).toBeNull();
    });

    it('says no Billable was shown when the preview could not be read, so one found later is refused', async () => {
      mockPreview.mockRejectedValue(new Error('Redmine is unreachable'));
      mockSend.mockResolvedValue({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();

      fireEvent.click(await screen.findByRole('button', { name: 'Send' }));

      // `null`, not left out: left out, the server would send a value nobody saw.
      await waitFor(() =>
        expect(mockSend).toHaveBeenCalledWith('15', UNSENT.date, {
          comment: undefined,
          activityId: undefined,
          billable: null,
          // The hours on the card, so a total that moved is refused too.
          hours: UNSENT.hours,
        }),
      );
    });

    it('keeps the prompt and its comment when Billable moved, shows the new value, and sends on a second Send', async () => {
      const billable = { id: 7, name: 'Billable status', value: '1' };
      const base = previewWith(0.52);
      // The first read fails, so nothing was shown; the next one finds Billable.
      mockPreview.mockRejectedValueOnce(new Error('Redmine is unreachable'));
      mockPreview.mockResolvedValue({ ...base, rows: [{ ...base.rows[0], billable }] });
      mockSend
        .mockResolvedValueOnce({
          ticketId: '15',
          date: UNSENT.date,
          ok: false,
          reason: 'billable-changed',
        })
        .mockResolvedValueOnce({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();
      fireEvent.change(comment(), { target: { value: 'Fixed the clock' } });

      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      // Nothing was sent, and nothing was lost: the prompt, the comment, and why.
      expect(await screen.findByText(/Billable status changed in Redmine/)).toBeTruthy();
      expect(screen.getByText('Send time to Redmine')).toBeTruthy();
      expect((comment() as HTMLTextAreaElement).value).toBe('Fixed the clock');
      expect(toast.error).not.toHaveBeenCalled();
      // Read again, so the card now shows the value a second Send will use.
      expect(await screen.findByText('Yes')).toBeTruthy();
      expect(mockPreview).toHaveBeenCalledTimes(2);

      await waitFor(() => expect(sendButton().disabled).toBe(false));
      fireEvent.click(sendButton());

      await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(2));
      expect(mockSend).toHaveBeenLastCalledWith('15', UNSENT.date, {
        comment: 'Fixed the clock',
        activityId: 9,
        billable,
        hours: 0.52,
      });
    });

    it('keeps the prompt when the rounding moved the hours, and sends the new hours on a second Send', async () => {
      // Shown 0:31; the organization then rounds the server up to 15 minutes.
      mockPreview.mockResolvedValueOnce(previewWith(0.52)).mockResolvedValue(previewWith(0.75));
      mockSend
        .mockResolvedValueOnce({
          ticketId: '15',
          date: UNSENT.date,
          ok: false,
          reason: 'hours-changed',
        })
        .mockResolvedValueOnce({ ticketId: '15', date: UNSENT.date, ok: true });
      await stopIssue();
      await waitFor(() => expect(sendButton().disabled).toBe(false));
      fireEvent.click(sendButton());

      expect(await screen.findByText(/rounding for this Redmine server changed/)).toBeTruthy();
      expect(toast.error).not.toHaveBeenCalled();
      // Read again, so the card shows the hours a second Send will use.
      expect(await screen.findByRole('button', { name: /^0:45 on issue 15/ })).toBeTruthy();

      fireEvent.click(sendButton());
      await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(2));
      expect(mockSend.mock.calls[1][2]).toMatchObject({ hours: 0.75 });
    });

    it('does not claim an entry was sent when nothing was left to send', async () => {
      // Sent from another tab, or marked Never send: the server says the same for both.
      mockSend.mockResolvedValue({
        ticketId: '15',
        date: UNSENT.date,
        ok: false,
        reason: 'already-synced-or-gone',
      });
      await stopIssue();

      fireEvent.click(await screen.findByRole('button', { name: 'Send' }));

      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith('There is no time left to send on #15.'),
      );
    });

    it('Later closes the prompt and sends nothing', async () => {
      await stopIssue();

      fireEvent.click(await screen.findByRole('button', { name: 'Later' }));

      await waitFor(() => expect(screen.queryByText('Send time to Redmine')).toBeNull());
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a switch starts the next timer first, then asks about the ticket it left', async () => {
      mockStart.mockResolvedValue({
        outcome: 'started-and-added',
        update: UPDATE,
        unsentRedmine: UNSENT,
      });
      const { result } = renderProvider();

      let outcome;
      await act(async () => {
        outcome = await result.current.start({
          ...redmineStart,
          ticket: { sourceId: 'redmine', id: '16' },
          label: '#16',
        });
      });

      // The start is over and confirmed while the prompt is still open.
      expect(outcome).toBe('started-and-added');
      expect(toast.success).toHaveBeenCalledWith('Started #16', expect.anything());
      // The entry, as a card: the issue and its hours.
      expect(await screen.findByText('Send time to Redmine')).toBeTruthy();
      expect(screen.getByRole('button', { name: /^0:31 on issue 15/ })).toBeTruthy();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('says why Redmine refused, and that the time is still waiting', async () => {
      mockSend.mockResolvedValue({
        ticketId: '15',
        date: UNSENT.date,
        hours: 0.52,
        ok: false,
        reason: 'rejected-by-redmine',
        detail: ['Activity is not included in the list'],
      });
      await stopIssue();

      fireEvent.click(await screen.findByRole('button', { name: 'Send' }));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Time on #15 was not sent to Redmine: Redmine: Activity is not included in the list. It is waiting on the Clock page.',
        ),
      );
      expect(screen.queryByText('Send time to Redmine')).toBeNull();
    });

    it('stays open with the comment when the send could not be made', async () => {
      mockSend.mockRejectedValue(
        new ApiError('A push to Redmine is already running.', 400, 'push-in-progress'),
      );
      await stopIssue();

      fireEvent.change(comment(), { target: { value: 'Fixed the clock' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect((await screen.findByRole('alert')).textContent).toBe(
        'A push to Redmine is already running.',
      );
      expect((comment() as HTMLTextAreaElement).value).toBe('Fixed the clock');
    });

    it('closing the prompt sends nothing', async () => {
      await stopIssue();

      fireEvent.click(await screen.findByRole('button', { name: /close/i }));

      await waitFor(() => expect(screen.queryByText('Send time to Redmine')).toBeNull());
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a ticket with nothing to send is not asked about', async () => {
      vi.mocked(timerApi.stopSession).mockResolvedValue({ unsentRedmine: null } as never);
      const { result } = renderProvider();
      await act(async () => {
        await result.current.stop({ sessionId: 's0', ticketKey: 'huddle:abc', label: 'Fix login' });
      });

      expect(screen.queryByText('Send time to Redmine')).toBeNull();
    });
  });
});
