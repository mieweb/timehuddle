/**
 * TicketQuickActions — the My Board toggle and the timer button in a ticket
 * page's header, the same pair a table row carries.
 *
 * Off the board the timer reads "Add & Start", because starting one puts the
 * ticket there. With time already logged it reads "Resume · 2h 10m" (#916):
 * starting adds a session to that same total.
 */
import { ButtonGroup } from '@mieweb/ui';
import React, { useState } from 'react';

import type { TicketSourceId } from '../../../lib/api';
import { runningOn, useRunningTickets } from '../../../lib/useRunningTickets';
import { formatLoggedTime } from '../../../lib/timeUtils';
import { useSession } from '../../../lib/useSession';
import { TimePill } from '../../../ui/TimePill';
import { TimerToggleButton } from '../../../ui/TimerToggleButton';
import { useSessionPlan } from '../../clock/useSessionPlan';
import { useTicketStart } from '../../timers/TicketStartProvider';
import { ticketTimerText, timerLabel } from '../../timers/ticketTimerStrings';
import { timeLogText } from '../../timers/timeLogStrings';
import { BoardToggleButton } from '../BoardToggleButton';
import { boardText } from '../boardStrings';
import { ticketKey } from '../sources';
import { useBoardActions } from '../useBoardActions';
import { useMyBoardKeys } from '../useMyBoardKeys';
import { todayPlanRows } from '../todayPlanRows';

export interface TicketQuickActionsProps {
  sourceId: TicketSourceId;
  id: string;
  /** A Huddle ticket's title, which is how its timer messages name it. */
  title?: string | null;
  /** `${sourceId}:${id}` of the issue this ticket is linked to, which also puts it on the board. */
  linkedKey?: string | null;
  /** The viewer's own time already on the ticket, in seconds. */
  loggedSeconds?: number;
}

export const TicketQuickActions: React.FC<TicketQuickActionsProps> = ({
  sourceId,
  id,
  title,
  linkedKey = null,
  loggedSeconds = 0,
}) => {
  const { user } = useSession();
  const running = useRunningTickets(true).tickets;
  const { start, stop, busyKey } = useTicketStart();
  const { boardKeys, boardKnown } = useMyBoardKeys(user?.id ?? null);
  const boardActions = useBoardActions();
  const [boardBusy, setBoardBusy] = useState(false);

  const key = ticketKey(sourceId, id);
  const label = timerLabel(sourceId, id, title);
  const entryKeys = [key, linkedKey].filter((k): k is string => !!k && boardKeys.has(k));
  const onBoard = entryKeys.length > 0;
  const runningTicket = runningOn(running, key);
  const isTiming = runningTicket !== undefined;
  // Its time this session, as My Board and the Clock page count it.
  const { plan } = useSessionPlan();
  const runningSince = todayPlanRows(plan, running).runningSince.get(key) ?? null;
  // Until a read of the board has succeeded, "not on it" is not known: say
  // nothing about adding, and offer no toggle.
  const addsToBoard = boardKnown && !onBoard && !isTiming;

  const toggleBoard = () => {
    setBoardBusy(true);
    void (onBoard ? boardActions.remove(entryKeys, label) : boardActions.add([key])).finally(() =>
      setBoardBusy(false),
    );
  };

  const logged = formatLoggedTime(loggedSeconds);
  const [startText, startLabel] = logged
    ? addsToBoard
      ? [timeLogText.addAndResume(logged), timeLogText.addAndResumeLabel(label, logged)]
      : [timeLogText.resume(logged), timeLogText.resumeLabel(label, logged)]
    : addsToBoard
      ? [ticketTimerText.addAndStart, ticketTimerText.addAndStartLabel(label)]
      : [ticketTimerText.start, ticketTimerText.startLabel(label)];

  const toggleTimer = () => {
    if (runningTicket) {
      void stop({ sessionId: runningTicket.sessionId, ticketKey: key, label });
      return;
    }
    void start({ kind: 'ticket', ticket: { sourceId, id }, label, onBoard });
  };

  return (
    <ButtonGroup className="ticket-quick-actions shrink-0 gap-2">
      <BoardToggleButton
        onBoard={onBoard}
        isLoading={boardBusy}
        // Not while the timer is starting: the start decides whether to add the
        // ticket from where the board stood when it was pressed.
        disabled={!boardKnown || busyKey === key}
        onClick={toggleBoard}
        showLabel
        ariaLabel={onBoard ? boardText.removeLabel(label) : boardText.addLabel(label)}
      />
      {/* Running, it reads as a running row on the Tickets list does: a small
          pause button, then the time ticking in a green pill. */}
      <span className="ticket-quick-timer inline-flex shrink-0 items-center gap-1">
        <TimerToggleButton
          isRunning={isTiming}
          isLoading={busyKey === key}
          disabled={boardBusy}
          onClick={toggleTimer}
          label={isTiming ? undefined : startText}
          ariaLabel={isTiming ? ticketTimerText.stopLabel(label) : startLabel}
          className={isTiming ? 'h-8 w-8 shrink-0' : 'shrink-0'}
        />
        {isTiming && runningSince !== null && (
          <TimePill
            runningSince={runningSince}
            label={boardText.timerRunning}
            // As tall as the buttons beside it (the library's `sm` button).
            className="h-8 px-3 text-sm"
          />
        )}
      </span>
    </ButtonGroup>
  );
};
