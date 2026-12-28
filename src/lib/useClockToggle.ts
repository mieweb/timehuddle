/**
 * useClockToggle — Shared clock-in / clock-out logic.
 *
 * Encapsulates the API calls, loading states, the teamId guard (always
 * prefer the active event's teamId over the currently selected team, since
 * the user may have switched teams after clocking in), and the plan-first
 * gates — so every clock surface (clock page, bottom-nav FAB, work/tickets
 * clock-in prompts) enforces them consistently.
 */
import { useCallback, useState } from 'react';

import { ApiError, clockApi, type ClockEvent } from './api';
import { toDateString } from './timeUtils';
import { useClockBreak } from './useClockBreak';
import { useSessionPost } from './useSessionPost';
import { useTeam } from './TeamContext';

export function useClockToggle() {
  const {
    teams,
    activeClockEvent,
    selectedTeamId,
    selectedTeam,
    isSelectedTeamMember,
    refetchClock,
  } = useTeam();

  const [clockInLoading, setClockInLoading] = useState(false);
  const [clockOutLoading, setClockOutLoading] = useState(false);
  // Break handling lives in its own hook so lighter surfaces can use it alone.
  const { pauseClock, resumeClock, clockPauseLoading } = useClockBreak();
  // Set when the plan-first gate refuses a clock action: clock-out without a
  // wrap-up ('plan-required'), or clock-in while the last session's wrap-up
  // hasn't landed ('wrap-up-pending', #959). Pages render it inline.
  const [clockBlockedReason, setClockBlockedReason] = useState<string | null>(null);

  const isClockedIn = !!activeClockEvent;

  // ── Plan-first gates (resolved team setting) — per session ──
  // Clock In targets the selected team; Clock Out targets the team of the
  // active session (which may differ if the user switched teams after
  // clocking in). Gate against whichever applies.
  const gateTeamId = activeClockEvent?.teamId ?? selectedTeamId;
  const gateTeam = activeClockEvent
    ? (teams.find((t) => t.id === activeClockEvent.teamId) ?? null)
    : selectedTeam;
  const requirePlan = !!gateTeam && gateTeam.resolvedSettings.requirePlanForClock.value;
  // The published post linked to THIS clock session (one post per session).
  const { sessionPost } = useSessionPost(
    requirePlan ? gateTeamId : null,
    activeClockEvent?.id ?? null,
  );
  // Every session needs a fresh plan: Clock In is gated whenever the setting
  // is on and no session is active (the plan composer is always shown).
  const planMissing = !activeClockEvent && requirePlan;
  // Clock Out requires this session's post to have a wrap-up.
  const wrapUpMissing =
    !!activeClockEvent && requirePlan && (!sessionPost || !sessionPost.wrapUpAt);

  /**
   * Clock in; the new session, or null when refused. `planComing`: the plan is
   * posted right after, with the session's id (#959) — which is what lets a
   * team that requires a plan clock in first.
   */
  const clockIn = useCallback(
    async (opts?: { planComing?: boolean }): Promise<ClockEvent | null> => {
      // planMissing: the per-session gate refuses a bare clock-in until a plan
      // is posted for this session.
      if (!selectedTeamId || !isSelectedTeamMember || (planMissing && !opts?.planComing)) {
        return null;
      }
      setClockInLoading(true);
      setClockBlockedReason(null);
      try {
        const event = await clockApi.start(selectedTeamId, {
          planComing: opts?.planComing,
          dateKey: toDateString(new Date()),
        });
        await refetchClock();
        return event;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'wrap-up-pending') {
          setClockBlockedReason(err.message);
          return null;
        }
        throw err;
      } finally {
        setClockInLoading(false);
      }
    },
    [selectedTeamId, isSelectedTeamMember, planMissing, refetchClock],
  );

  // `wrapUpComing`: the wrap-up is posted right after and takes this
  // clock-out's time (#959), so a team that requires one lets it go first.
  const clockOut = useCallback(
    async (opts?: { wrapUpComing?: boolean }) => {
      const teamId = activeClockEvent?.teamId ?? selectedTeamId;
      if (!teamId) return false;
      setClockOutLoading(true);
      setClockBlockedReason(null);
      try {
        await clockApi.stop(teamId, { wrapUpComing: opts?.wrapUpComing });
        await refetchClock();
        // Notify all timer-displaying pages to refetch immediately
        window.dispatchEvent(new CustomEvent('work:refetch'));
        window.dispatchEvent(new CustomEvent('tickets:refetch'));
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'plan-required') {
          setClockBlockedReason(err.message);
        } else {
          window.alert(
            err instanceof Error ? err.message : 'Failed to clock out. Please try again.',
          );
        }
        return false;
      } finally {
        setClockOutLoading(false);
      }
    },
    [activeClockEvent, selectedTeamId, refetchClock],
  );

  return {
    isClockedIn,
    clockIn,
    clockOut,
    pauseClock,
    resumeClock,
    clockInLoading,
    clockOutLoading,
    clockPauseLoading,
    clockBlockedReason,
    /** Plan-first gate state for the team the next clock action targets. */
    planGate: {
      teamId: gateTeamId,
      teamName: gateTeam?.name ?? null,
      requirePlan,
      /** The published post for the active clock session (per-session gate). */
      sessionPost,
      planMissing,
      wrapUpMissing,
    },
  };
}
