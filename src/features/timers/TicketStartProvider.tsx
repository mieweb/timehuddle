/**
 * TicketStartProvider — one way to start a ticket timer, from anywhere (#586).
 *
 * Every ticket timer needs an open shift, for Huddle tickets and Redmine issues
 * alike (the server refuses with `no-active-shift`). Every start point — My
 * Board rows, the Redmine suggestions, Work page entries, the Redmine issue
 * page — goes through `useTicketStart().start`, so being clocked out is handled
 * the same way everywhere:
 *
 * - Clocked in: the timer starts, and a toast confirms it, with a way to open
 *   the update the start posted to Huddle (#681).
 * - Leaving a ticket after under two minutes (a switch, or a stop) first asks
 *   whether to keep that ticket's update in Huddle or discard it.
 * - Leaving a Redmine issue with time to send then asks for a comment and sends
 *   it (`RedmineSendPrompt`, #688). That comes after the stop or the switch and
 *   never holds it up.
 * - Clocked out: one "Clock In Required" prompt, owned here. **Clock In Now**
 *   clocks in, then starts the timer.
 * - Clocked out on a plan-required team: the prompt sends the user to the Clock
 *   page to write today's plan, and remembers the start. The moment they are
 *   clocked in, the timer starts and they are taken back where they were.
 *
 * A start is plain data (`TicketStartRequest`), not a callback, so it can wait
 * out that trip to the Clock page. It lives in memory only: a reload drops it.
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
  useToast,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

import { timerApi, type TimerUpdateRef, type UnsentRedmineTime } from '../../lib/api';
import { requestHuddleRefresh } from '../../lib/huddleRefresh';
import { useTeam } from '../../lib/TeamContext';
import { useClockToggle } from '../../lib/useClockToggle';
import { useRunningTicket, type RunningTicket } from '../../lib/useRunningTicket';
import { useRouter } from '../../ui/router';
import { invalidateRedmineCache } from '../tickets/sources';
import {
  SHORT_STINT_MS,
  startTicketTimer,
  timerErrorMessage,
  toastTimerOutcome,
  type TicketTimerOutcome,
  type TimerTicket,
} from '../tickets/startTicketTimer';

import { RedmineSendPrompt } from './RedmineSendPrompt';
import { ticketTimerText as text, timerLabel } from './ticketTimerStrings';

/** What to start. `label` names the ticket in messages; see `timerLabel`. */
export type TicketStartRequest =
  /** A ticket: a new work entry is created and timed (`startTicketTimer`). */
  | {
      kind: 'ticket';
      ticket: TimerTicket;
      label: string;
      onBoard: boolean;
    }
  /** An existing work entry on the Work page (`timers.startSession`). */
  | { kind: 'entry'; entryId: string; ticketKey: string; label: string };

export interface TicketStopRequest {
  sessionId: string;
  ticketKey: string;
  label: string;
}

/** A plan waiting for the user to write it and clock in, maybe with a timer to start then. */
export interface PendingTicketStart {
  /** The timer the user asked to start; null for Start session, which starts none. */
  request: TicketStartRequest | null;
  /** Where the user asked for it, to go back to once clocked in. */
  returnTo: string;
  /** More tickets for the plan, after the one being started: My Board's pins (#884). */
  alsoPlanned?: TimerTicket[];
  /** The plan's first ticket, started because auto-start is on (#915), not asked for by hand. */
  auto?: boolean;
}

interface TicketStartContextValue {
  /** Start a timer, or open the clock-in prompt (`'clock-in'`) when clocked out. */
  start: (request: TicketStartRequest) => Promise<TicketTimerOutcome>;
  stop: (request: TicketStopRequest) => Promise<TicketTimerOutcome>;
  /**
   * Start the day from My Board's pins: open the plan composer with them
   * written in. Clocking in starts a timer only with auto-start on (#915).
   */
  startSession: (planned: TimerTicket[]) => void;
  /**
   * Auto-start (#915): start `request` once the clock-in under way lands,
   * unless a start asked for by hand is already waiting. Returns an undo for
   * a clock-in that fails.
   */
  startOnClockIn: (request: TicketStartRequest) => () => void;
  /**
   * Hold a waiting start while a clock-in's plan is still being posted (#959):
   * the Clock page clocks in first, and the start (and its trip back) waits
   * until the plan has landed. Released with `false`.
   */
  holdPending: (held: boolean) => void;
  /** The ticket key being started or stopped right now, for a row's spinner. */
  busyKey: string | null;
  pending: PendingTicketStart | null;
  cancelPending: () => void;
}

const TicketStartContext = createContext<TicketStartContextValue | null>(null);

export function useTicketStart(): TicketStartContextValue {
  const ctx = useContext(TicketStartContext);
  if (!ctx) throw new Error('useTicketStart must be used inside TicketStartProvider');
  return ctx;
}

/** `${source}:${id}`, matching `UnifiedTicket.key` and `RunningTicket.key`. */
function requestKey(request: TicketStartRequest): string {
  return request.kind === 'ticket'
    ? `${request.ticket.sourceId}:${request.ticket.id}`
    : request.ticketKey;
}

/** A ticket left after a very short stint, and what the user is asked about its update. */
interface ShortStintQuestion {
  kind: 'switch' | 'stop';
  label: string;
  answer: (choice: 'keep' | 'discard' | 'cancel') => void;
}

const isShortStint = (running: RunningTicket) => Date.now() - running.startTime < SHORT_STINT_MS;

const sameTicketDay = (a: UnsentRedmineTime, b: UnsentRedmineTime) =>
  a.ticketId === b.ticketId && a.date === b.date;

function refreshTimerViews() {
  window.dispatchEvent(new CustomEvent('tickets:refetch'));
  window.dispatchEvent(new CustomEvent('work:refetch'));
  // The start or stop posted an update (and may have checked off a plan item).
  requestHuddleRefresh();
}

export const TicketStartProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const toast = useToast();
  const { pathname, navigate } = useRouter();
  const { memberTeamId } = useTeam();
  const { isClockedIn, clockIn, clockInLoading, planGate } = useClockToggle();
  const runningTicket = useRunningTicket(isClockedIn);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  // One start or stop at a time, app-wide. The state above lands a render late,
  // so this ref is the guard: two overlapping starts could each find no open
  // session on the server and both insert one.
  const busyRef = useRef(false);

  /** Run `op` unless another start or stop is in flight; `'failed'` (silently) if one is. */
  const exclusive = useCallback(
    async (key: string, op: () => Promise<TicketTimerOutcome>): Promise<TicketTimerOutcome> => {
      if (busyRef.current) return 'failed';
      busyRef.current = true;
      setBusyKey(key);
      try {
        return await op();
      } finally {
        busyRef.current = false;
        setBusyKey(null);
      }
    },
    [],
  );
  const [prompt, setPrompt] = useState<TicketStartRequest | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingTicketStart | null>(null);
  const [pendingHeld, holdPending] = useState(false);
  const [stintQuestion, setStintQuestion] = useState<ShortStintQuestion | null>(null);
  // Redmine time waiting for its comment prompt, one prompt at a time. A second
  // ticket left while the first prompt is open waits behind it.
  const [sendQueue, setSendQueue] = useState<UnsentRedmineTime[]>([]);

  /** Ask for a comment on what a closed session left to send to Redmine, if anything. */
  const offerRedmineSend = useCallback((unsent: UnsentRedmineTime | null | undefined) => {
    if (!unsent) return;
    // The same issue-day again carries its newer total; it is still one prompt.
    setSendQueue((queue) =>
      queue.some((waiting) => sameTicketDay(waiting, unsent))
        ? queue.map((waiting) => (sameTicketDay(waiting, unsent) ? unsent : waiting))
        : [...queue, unsent],
    );
  }, []);

  // Read inside the callbacks below without re-creating them on every change.
  const runningRef = useRef<RunningTicket | null>(runningTicket);
  runningRef.current = runningTicket;
  const pendingRef = useRef<PendingTicketStart | null>(null);

  const setPendingStart = useCallback((next: PendingTicketStart | null) => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  /**
   * Ask what to do with the update of a ticket being left after a short stint.
   * Resolves to whether to discard it, or null when the user backed out.
   */
  const askShortStint = useCallback(
    (kind: ShortStintQuestion['kind'], running: RunningTicket): Promise<boolean | null> =>
      new Promise((resolve) => {
        setStintQuestion({
          kind,
          label: timerLabel(running.source, running.id, running.title),
          answer: (choice) => {
            setStintQuestion(null);
            resolve(choice === 'cancel' ? null : choice === 'discard');
          },
        });
      }),
    [],
  );

  /** The toast's "View post": the update, in its team's Huddle. */
  const viewPostAction = useCallback(
    (update: TimerUpdateRef | null | undefined) =>
      update ? () => navigate(`/app/huddle?team=${update.teamId}&post=${update.postId}`) : null,
    [navigate],
  );

  /** Start now: the user is (or has just been) clocked in. */
  const runStart = useCallback(
    async (request: TicketStartRequest): Promise<TicketTimerOutcome> => {
      const key = requestKey(request);
      // Starting one timer stops any other (`closeRunningSession`).
      const running = runningRef.current;
      // The session the question was about, so that one's update is discarded
      // and no other, whatever is running by the time the start lands.
      let discardSessionId: string | undefined;
      if (running && running.key !== key && isShortStint(running)) {
        const discard = await askShortStint('switch', running);
        if (discard === null) return 'cancelled';
        if (discard) discardSessionId = running.sessionId;
      }

      return exclusive(key, async () => {
        let outcome: TicketTimerOutcome;
        let update: TimerUpdateRef | null | undefined;
        let unsentRedmine: UnsentRedmineTime | null | undefined;
        try {
          if (request.kind === 'ticket') {
            ({ outcome, update, unsentRedmine } = await startTicketTimer(request.ticket, {
              ...request,
              teamId: memberTeamId,
              discardSessionId,
            }));
            // A pinned issue joins the Redmine rows, which are cached per session.
            // A carried issue's ticket is new to the Redmine list's linked issues.
            if (request.ticket.sourceId === 'redmine') invalidateRedmineCache();
          } else {
            const started = await timerApi.startSession(request.entryId, discardSessionId);
            update = started?.update;
            unsentRedmine = started?.unsentRedmine;
            outcome = 'started';
          }
        } catch (err) {
          toast.error(timerErrorMessage(err));
          return 'failed';
        }
        if (outcome === 'failed') {
          toast.error(timerErrorMessage(null));
          return outcome;
        }
        toastTimerOutcome(toast, outcome, request.label, viewPostAction(update));
        refreshTimerViews();
        offerRedmineSend(unsentRedmine);
        return outcome;
      });
    },
    [toast, exclusive, askShortStint, viewPostAction, offerRedmineSend, memberTeamId],
  );

  const start = useCallback(
    async (request: TicketStartRequest): Promise<TicketTimerOutcome> => {
      // `isClockedIn` can be stale (another tab clocked out); the server's
      // `no-active-shift` is then shown as an error by `runStart`.
      if (isClockedIn) return runStart(request);
      setPromptError(null);
      setPrompt(request);
      return 'clock-in';
    },
    [isClockedIn, runStart],
  );

  const stop = useCallback(
    async ({ sessionId, ticketKey, label }: TicketStopRequest): Promise<TicketTimerOutcome> => {
      const running = runningRef.current;
      let discardUpdate = false;
      if (running?.sessionId === sessionId && isShortStint(running)) {
        const discard = await askShortStint('stop', running);
        if (discard === null) return 'cancelled';
        discardUpdate = discard;
      }

      return exclusive(ticketKey, async () => {
        let stopped: Awaited<ReturnType<typeof timerApi.stopSession>> | undefined;
        try {
          stopped = await timerApi.stopSession(sessionId, discardUpdate);
        } catch {
          toast.error(text.errorStop);
          return 'failed';
        }
        toastTimerOutcome(toast, 'stopped', label, viewPostAction(stopped?.update));
        refreshTimerViews();
        offerRedmineSend(stopped?.unsentRedmine);
        return 'stopped';
      });
    },
    [toast, exclusive, askShortStint, viewPostAction, offerRedmineSend],
  );

  const closePrompt = () => {
    setPrompt(null);
    setPromptError(null);
  };

  const clockInAndStart = async () => {
    if (!prompt) return;
    if (!memberTeamId) {
      setPromptError(text.selectTeamFirst);
      return;
    }
    setPromptError(null);
    let clockedIn = false;
    try {
      clockedIn = !!(await clockIn());
    } catch {
      clockedIn = false;
    }
    if (!clockedIn) {
      setPromptError(text.clockInFailed);
      return;
    }
    const request = prompt;
    closePrompt();
    await runStart(request);
  };

  /** Plan-required: remember the start and send the user to write the plan. */
  const goWritePlan = () => {
    if (!prompt) return;
    setPendingStart({ request: prompt, returnTo: pathname });
    closePrompt();
    navigate('/app/clock');
  };

  // A pending start runs the moment the user is clocked in, however they got
  // there (the Clock page's "Post plan and clock in", or any other clock-in).
  // Start session has none to run, and just goes back.
  useEffect(() => {
    const waiting = pendingRef.current;
    if (!isClockedIn || !waiting || pendingHeld) return;
    setPendingStart(null);
    const started = waiting.request ? runStart(waiting.request) : Promise.resolve();
    void started.then(() => navigate(waiting.returnTo));
  }, [isClockedIn, pendingHeld, runStart, navigate, setPendingStart]);

  const cancelPending = useCallback(() => setPendingStart(null), [setPendingStart]);

  const startSession = useCallback(
    (planned: TimerTicket[]) => {
      setPendingStart({ request: null, returnTo: pathname, alsoPlanned: planned });
      navigate('/app/clock');
    },
    [pathname, navigate, setPendingStart],
  );

  const startOnClockIn = useCallback(
    (request: TicketStartRequest) => {
      const before = pendingRef.current;
      if (before?.request) return () => {};
      setPendingStart({ returnTo: pathname, ...before, request, auto: true });
      return () => {
        if (pendingRef.current?.auto) setPendingStart(before);
      };
    },
    [pathname, setPendingStart],
  );

  const planFirst = planGate.planMissing;

  return (
    <TicketStartContext.Provider
      value={{
        start,
        stop,
        startSession,
        startOnClockIn,
        holdPending,
        busyKey,
        pending,
        cancelPending,
      }}
    >
      {children}

      <AppModal
        open={prompt !== null}
        onOpenChange={(open) => {
          if (!open) closePrompt();
        }}
        size="sm"
        aria-labelledby="clock-in-prompt-title"
      >
        <ModalHeader>
          <ModalTitle id="clock-in-prompt-title">{text.promptTitle}</ModalTitle>
          <ModalClose />
        </ModalHeader>
        <ModalBody>
          <div className="clock-in-prompt-body space-y-2">
            <Text size="sm">
              {planFirst && prompt ? text.promptPlanBody(prompt.label) : text.promptBody}
            </Text>
            {promptError && (
              <Text size="xs" className="text-danger" role="alert">
                {promptError}
              </Text>
            )}
          </div>
        </ModalBody>
        <ModalFooter>
          <ButtonGroup>
            <Button variant="outline" onClick={closePrompt}>
              {text.cancel}
            </Button>
            {planFirst ? (
              <Button variant="primary" onClick={goWritePlan}>
                {text.writePlan}
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={() => void clockInAndStart()}
                isLoading={clockInLoading}
              >
                {text.clockInNow}
              </Button>
            )}
          </ButtonGroup>
        </ModalFooter>
      </AppModal>

      <AppModal
        open={stintQuestion !== null}
        onOpenChange={(open) => {
          // Closing it any other way backs out: the timer stays as it was.
          if (!open) stintQuestion?.answer('cancel');
        }}
        size="sm"
        aria-labelledby="short-stint-title"
      >
        <ModalHeader>
          <ModalTitle id="short-stint-title">{text.shortStintTitle}</ModalTitle>
          <ModalClose />
        </ModalHeader>
        <ModalBody>
          <Text size="sm" className="short-stint-body">
            {stintQuestion &&
              (stintQuestion.kind === 'switch'
                ? text.shortStintSwitch(stintQuestion.label)
                : text.shortStintStop(stintQuestion.label))}
          </Text>
        </ModalBody>
        <ModalFooter>
          <ButtonGroup>
            <Button variant="outline" onClick={() => stintQuestion?.answer('discard')}>
              {text.discardUpdate}
            </Button>
            <Button variant="primary" onClick={() => stintQuestion?.answer('keep')}>
              {text.keepUpdate}
            </Button>
          </ButtonGroup>
        </ModalFooter>
      </AppModal>

      {sendQueue[0] && (
        <RedmineSendPrompt
          key={`${sendQueue[0].ticketId}|${sendQueue[0].date}`}
          time={sendQueue[0]}
          onDone={() => setSendQueue((queue) => queue.slice(1))}
        />
      )}
    </TicketStartContext.Provider>
  );
};
