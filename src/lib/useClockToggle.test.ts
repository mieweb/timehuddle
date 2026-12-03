import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTeam } from './TeamContext';
import { ApiError, clockApi } from './api';
import { useClockToggle } from './useClockToggle';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('./TeamContext', () => ({ useTeam: vi.fn() }));

vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly code?: string,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  }
  return {
    ApiError,
    clockApi: {
      start: vi.fn(),
      stop: vi.fn(),
    },
  };
});

const mockUseTeam = vi.mocked(useTeam);
const mockStart = vi.mocked(clockApi.start);
const mockStop = vi.mocked(clockApi.stop);

// ─── Helpers ──────────────────────────────────────────────────────────────────

const mockRefetchClock = vi.fn();

function setupTeam(
  opts: {
    activeClockEvent?: { id: string; teamId: string } | null;
    selectedTeamId?: string | null;
    requirePlan?: boolean;
    /** Left out, the team has no `ticketTimers`, as from a server before #915. */
    ticketTimers?: boolean;
    isSelectedTeamMember?: boolean;
  } = {},
) {
  mockUseTeam.mockReturnValue({
    teams: [],
    allTeams: [],
    pendingRequests: [],
    enterprises: [],
    organizations: [],
    selectedOrgId: null,
    setSelectedOrgId: vi.fn(),
    teamsReady: true,
    refetchTeams: vi.fn(),
    refreshTeamSettings: vi.fn(),
    refetchEnterprises: vi.fn(),
    refetchOrganizations: vi.fn(),
    selectedEnterpriseId: null,
    setSelectedEnterpriseId: vi.fn(),
    selectedTeamId: 'selectedTeamId' in opts ? (opts.selectedTeamId ?? null) : 'team1',
    selectedTeam: (opts.requirePlan === undefined
      ? null
      : {
          id: 'team1',
          resolvedSettings: {
            requirePlanForClock: {
              value: opts.requirePlan,
              source: 'org',
              sourceId: 'org1',
              locked: false,
            },
            ...(opts.ticketTimers === undefined
              ? {}
              : { ticketTimers: { value: opts.ticketTimers, source: 'team', locked: false } }),
            autoAcceptJoins: { value: false, source: 'system', locked: false },
          },
        }) as any,
    setSelectedTeamId: vi.fn(),
    teamAccess: 'ok',
    orgAccess: 'ok',
    isAdmin: false,
    isSelectedTeamMember: opts.isSelectedTeamMember ?? true,
    memberTeamId: null,
    activeClockEvent: (opts.activeClockEvent ?? null) as any,
    clockReady: true,
    refetchClock: mockRefetchClock,
    currentTime: Date.now(),
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('useClockToggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.alert = vi.fn();
    mockStart.mockResolvedValue({ id: 'evt1', teamId: 'team1' } as any);
    mockStop.mockResolvedValue({ id: 'evt1', teamId: 'team1' } as any);
    mockRefetchClock.mockResolvedValue(undefined);
  });

  // ── isClockedIn ─────────────────────────────────────────────────────────────

  describe('isClockedIn', () => {
    it('is false when there is no active clock event', () => {
      setupTeam({ activeClockEvent: null });
      const { result } = renderHook(() => useClockToggle());
      expect(result.current.isClockedIn).toBe(false);
    });

    it('is true when there is an active clock event', () => {
      setupTeam({ activeClockEvent: { id: 'evt1', teamId: 'team1' } });
      const { result } = renderHook(() => useClockToggle());
      expect(result.current.isClockedIn).toBe(true);
    });
  });

  // ── ticketTimersOn (#915) ───────────────────────────────────────────────────

  describe('ticketTimersOn', () => {
    it("follows the team's resolved setting", () => {
      setupTeam({ requirePlan: false, ticketTimers: false });
      const { result } = renderHook(() => useClockToggle());
      expect(result.current.ticketTimersOn).toBe(false);
    });

    it('is on when the server sends no setting, or there is no team', () => {
      setupTeam({ requirePlan: false });
      expect(renderHook(() => useClockToggle()).result.current.ticketTimersOn).toBe(true);
      setupTeam({});
      expect(renderHook(() => useClockToggle()).result.current.ticketTimersOn).toBe(true);
    });

    it("keeps the session team's setting after switching to another organization", () => {
      setupTeam({ activeClockEvent: { id: 'evt1', teamId: 'team1' } });
      // The selected org's `teams` no longer holds the session's team; `allTeams` does.
      mockUseTeam.mockReturnValue({
        ...mockUseTeam(),
        teams: [],
        allTeams: [
          {
            id: 'team1',
            resolvedSettings: {
              requirePlanForClock: { value: false, source: 'system', locked: false },
              ticketTimers: { value: false, source: 'team', locked: false },
              autoAcceptJoins: { value: false, source: 'system', locked: false },
            },
          },
        ] as any,
      });
      expect(renderHook(() => useClockToggle()).result.current.ticketTimersOn).toBe(false);
    });
  });

  // ── clockIn() ───────────────────────────────────────────────────────────────

  describe('clockIn()', () => {
    it('is gated by a plan requirement inherited from the org', async () => {
      setupTeam({ activeClockEvent: null, requirePlan: true });
      const { result } = renderHook(() => useClockToggle());

      expect(result.current.planGate.planMissing).toBe(true);
      await act(() => result.current.clockIn());

      expect(mockStart).not.toHaveBeenCalled();
    });

    it('is not gated when the resolved setting is off', async () => {
      setupTeam({ activeClockEvent: null, requirePlan: false });
      const { result } = renderHook(() => useClockToggle());

      expect(result.current.planGate.planMissing).toBe(false);
      await act(() => result.current.clockIn());

      expect(mockStart).toHaveBeenCalledOnce();
    });

    it('calls clockApi.start with selectedTeamId then refetchClock', async () => {
      setupTeam({ activeClockEvent: null, selectedTeamId: 'team-abc' });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockIn());

      // The local date goes along, so the first clock-in of a day starts the workday.
      expect(mockStart).toHaveBeenCalledWith(
        'team-abc',
        undefined,
        undefined,
        expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      );
      expect(mockRefetchClock).toHaveBeenCalledOnce();
    });

    it('does nothing for a team the user only manages as an organization owner', async () => {
      setupTeam({ activeClockEvent: null, isSelectedTeamMember: false });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockIn());

      expect(mockStart).not.toHaveBeenCalled();
    });

    it('does nothing if selectedTeamId is null', async () => {
      setupTeam({ activeClockEvent: null, selectedTeamId: null });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockIn());

      expect(mockStart).not.toHaveBeenCalled();
      expect(mockRefetchClock).not.toHaveBeenCalled();
    });

    it('sets clockInLoading=true during the call and false after', async () => {
      setupTeam({ selectedTeamId: 'team1' });
      let resolveStart!: (value?: any) => void;
      mockStart.mockReturnValue(
        new Promise<any>((res) => {
          resolveStart = res;
        }),
      );

      const { result } = renderHook(() => useClockToggle());

      act(() => {
        void result.current.clockIn();
      });
      expect(result.current.clockInLoading).toBe(true);

      await act(async () => {
        resolveStart();
      });
      expect(result.current.clockInLoading).toBe(false);
    });
  });

  // ── clockOut() ──────────────────────────────────────────────────────────────

  describe('clockOut()', () => {
    it("uses the active event's teamId (not selectedTeamId) to stop", async () => {
      setupTeam({
        activeClockEvent: { id: 'evt1', teamId: 'team-from-event' },
        selectedTeamId: 'team-from-ui',
      });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockOut());

      expect(mockStop).toHaveBeenCalledWith('team-from-event', undefined);
      expect(mockRefetchClock).toHaveBeenCalledOnce();
    });

    it('falls back to selectedTeamId when there is no active event', async () => {
      setupTeam({ activeClockEvent: null, selectedTeamId: 'team-fallback' });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockOut());

      expect(mockStop).toHaveBeenCalledWith('team-fallback', undefined);
    });

    it('does nothing when both teamId sources are null', async () => {
      setupTeam({ activeClockEvent: null, selectedTeamId: null });
      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockOut());

      expect(mockStop).not.toHaveBeenCalled();
      expect(mockRefetchClock).not.toHaveBeenCalled();
    });

    it('shows window.alert and does not rethrow on API error', async () => {
      setupTeam({ activeClockEvent: { id: 'evt1', teamId: 'team1' } });
      mockStop.mockRejectedValueOnce(new Error('Network error'));

      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockOut());

      expect(window.alert).toHaveBeenCalledWith('Network error');
      expect(result.current.clockOutLoading).toBe(false);
    });

    it('exposes plan-required errors inline instead of alerting', async () => {
      setupTeam({ activeClockEvent: { id: 'evt1', teamId: 'team1' } });
      mockStop.mockRejectedValueOnce(
        new ApiError("Add a wrap-up to today's post first", 500, 'plan-required'),
      );

      const { result } = renderHook(() => useClockToggle());

      await act(() => result.current.clockOut());

      expect(window.alert).not.toHaveBeenCalled();
      expect(result.current.clockOutBlockedReason).toBe("Add a wrap-up to today's post first");

      // A successful clock-out clears the blocked reason.
      mockStop.mockResolvedValueOnce({} as any);
      await act(() => result.current.clockOut());
      expect(result.current.clockOutBlockedReason).toBeNull();
    });

    it('sets clockOutLoading=true during the call and false after', async () => {
      setupTeam({ activeClockEvent: { id: 'evt1', teamId: 'team1' } });
      let resolveStop!: (value?: any) => void;
      mockStop.mockReturnValue(
        new Promise<any>((res) => {
          resolveStop = res;
        }),
      );

      const { result } = renderHook(() => useClockToggle());

      act(() => {
        void result.current.clockOut();
      });
      expect(result.current.clockOutLoading).toBe(true);

      await act(async () => {
        resolveStop();
      });
      expect(result.current.clockOutLoading).toBe(false);
    });
  });
});
