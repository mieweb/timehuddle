/**
 * Clocking out while a ticket of today's plan is still running (M5, #887):
 * ask whether it's done, one ticket after another when several run (#981). Checked off, it leaves My Board's Pinned at clock-out
 * like every checked item; kept unchecked, it stays pinned for the next
 * session. The answer is saved to the session plan before clock-out goes on,
 * since clock-out's carry-over reads it there.
 */
import {
  Button,
  ButtonGroup,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { clockApi, type SessionPlanItem } from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import type { RunningTicket } from '../../lib/useRunningTickets';
import { clockText } from './clockStrings';
import type { SessionPlanState } from './useSessionPlan';

type TicketItem = Extract<SessionPlanItem, { ticketId: string }>;

/** Go on with clock-out, and the running tickets' checks if any were asked about. */
export type RunningTicketAnswer =
  { proceed: false } | { proceed: true; tickets?: { ticketId: string; checked: boolean }[] };

/** The plan's ticket items running now. */
function runningItemsOf(
  items: readonly SessionPlanItem[],
  running: readonly RunningTicket[],
): TicketItem[] {
  const tickets = items.filter((item): item is TicketItem => 'ticketId' in item);
  // Not read yet: the plan's own record of what runs.
  if (running.length === 0) return tickets.filter((item) => item.runningSince !== null);
  return tickets.filter((item) =>
    running.some((timer) => timer.source === 'huddle' && timer.id === item.ticketId),
  );
}

export function useRunningPlanTicketCheck(
  sessionPlan: Pick<SessionPlanState, 'teamId' | 'plan' | 'setChecked'>,
  running: readonly RunningTicket[],
) {
  const { teamId, plan, setChecked } = sessionPlan;
  const sessionId = useTeam().activeClockEvent?.id ?? null;
  const [asking, setAsking] = useState<TicketItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // Resolves the question asked: checked or not, null when backed out of.
  const resolveRef = useRef<((checked: boolean | null) => void) | null>(null);
  // The session the question is about. One ended or replaced meanwhile (on
  // another device) closes it without clocking out: that clock-out would stop
  // the new session.
  const askedForRef = useRef<string | null>(null);

  const finish = useCallback((checked: boolean | null) => {
    const resolve = resolveRef.current;
    resolveRef.current = null;
    setAsking(null);
    resolve?.(checked);
  }, []);

  // A page left mid-question doesn't clock out.
  useEffect(() => () => resolveRef.current?.(null), []);
  useEffect(() => {
    if (asking && askedForRef.current !== sessionId) finish(null);
  }, [asking, sessionId, finish]);

  /** Ask about one item; resolves once answered and saved, or null when backed out of. */
  const ask = useCallback(
    (item: TicketItem) => {
      resolveRef.current?.(null);
      askedForRef.current = sessionId;
      setFailed(false);
      setAsking(item);
      return new Promise<boolean | null>((resolve) => {
        resolveRef.current = resolve;
      });
    },
    [sessionId],
  );

  /** Ask about each running plan ticket in turn; resolves once all are answered and saved. */
  const confirmClockOut = useCallback(async (): Promise<RunningTicketAnswer> => {
    // Not read yet (or the first read failed): read it now, so an early
    // clock-out still asks.
    const current = plan ?? (teamId ? await clockApi.getPlan(teamId).catch(() => null) : null);
    const items = runningItemsOf(current?.items ?? [], running);
    if (items.length === 0) return { proceed: true };
    const tickets: { ticketId: string; checked: boolean }[] = [];
    for (const item of items) {
      const checked = await ask(item);
      if (checked === null) return { proceed: false };
      tickets.push({ ticketId: item.ticketId, checked });
    }
    return { proceed: true, tickets };
  }, [teamId, plan, running, ask]);

  const answer = async (checked: boolean) => {
    const item = asking;
    if (!item) return;
    // Saved even when it looks unchanged: the check read when asking may be
    // stale, and the server says nothing for a check that didn't change.
    setSaving(true);
    setFailed(false);
    try {
      await setChecked(item.id, checked);
    } catch {
      setFailed(true);
      return;
    } finally {
      setSaving(false);
    }
    finish(checked);
  };

  const prompt = (
    <AppModal
      open={asking !== null}
      onOpenChange={(open) => {
        if (!open && !saving) finish(null);
      }}
      size="sm"
      aria-labelledby="running-at-clock-out-title"
    >
      <ModalHeader>
        <ModalTitle id="running-at-clock-out-title">{clockText.runningAtClockOutTitle}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <ModalBody>
        <div className="running-at-clock-out-body space-y-2">
          <Text size="sm">{asking && clockText.runningAtClockOutBody(asking.title)}</Text>
          {failed && (
            <Text size="xs" className="text-danger" role="alert">
              {clockText.planCheckFailed}
            </Text>
          )}
        </div>
      </ModalBody>
      <ModalFooter>
        <ButtonGroup>
          <Button variant="outline" onClick={() => void answer(false)} disabled={saving}>
            {clockText.keepRunningPinned}
          </Button>
          <Button variant="primary" onClick={() => void answer(true)} isLoading={saving}>
            {clockText.checkOffRunning}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );

  return {
    confirmClockOut,
    /** Render once: the question asked by `confirmClockOut`. */
    prompt,
  };
}
