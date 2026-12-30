/** The Clock page, laid out as ClockPage: status line, big session timer, actions. */
import {
  Badge,
  Button,
  cn,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
  useToast,
} from '@mieweb/ui';
import { Coffee, Play, Send, Square, Ticket } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

import type { ViewProps } from './App';
import { ButtonPair } from './ButtonPair';
import {
  cancelDraft,
  clockIn,
  clockOut,
  draftPeriod,
  earlierSends,
  logPeriod,
  openPeriod,
  periodTickets,
  resume,
  startDraft,
  runningTimers,
  shortLabel,
  takeBreak,
  TEAMS,
  ticketOf,
  ticketTime,
} from './model';
import { fmt, text } from './strings';
import { SessionSendModal } from './SessionSendModal';
import { TimeLogCard } from './TimeLogCard';

const COMPACT_PILL = 'gap-2 rounded-full px-6 font-semibold';

export const ClockView: React.FC<ViewProps> = (props) => {
  const { team, t, now, act, goTo } = props;
  const toast = useToast();
  const [confirmOut, setConfirmOut] = useState(false);
  const isRedmine = TEAMS[team].iface === 'redmine';
  const draft = draftPeriod(t);
  const open = openPeriod(t, now);
  const clock = t.clock;
  const finalPeriod = !clock ? logPeriod(t) : null;
  const onBreak = !!clock && clock.breakStart !== null;
  const running = runningTimers(t);
  const runningLabels = running.map((x) => shortLabel(ticketOf(team, x.key)));
  const teamName = TEAMS[team].name;
  const eyebrow = !clock ? text.clockedOut : onBreak ? text.onBreak : text.clockedIn;
  const finalSentAt = finalPeriod ? (t.logs[finalPeriod.id]?.sentToRedmineAt ?? null) : null;
  const canSendSoFar = !!open && !onBreak && periodTickets(t, open).length > 0;

  // Redmine: the "Send time to Redmine" prompt opens by itself once a session
  // ends with time to log, as it opens today when a timer on an issue stops.
  const [finalOpen, setFinalOpen] = useState(false);
  const prompted = useRef<string | null>(null);
  useEffect(() => {
    if (!isRedmine || !finalPeriod || finalSentAt !== null) return;
    if (prompted.current === finalPeriod.id) return;
    prompted.current = finalPeriod.id;
    setFinalOpen(true);
  }, [isRedmine, finalPeriod?.id, finalSentAt]);

  const doClockOut = () => {
    act(clockOut);
    setConfirmOut(false);
    toast.success(text.clockedOutToast);
  };

  return (
    <div className="clock-screen flex flex-col gap-6">
      <div className="clock-status flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] uppercase tracking-[0.2em] text-neutral-500 dark:text-neutral-400">
        <span
          aria-hidden
          className={cn(
            'h-2 w-2 shrink-0 rounded-full',
            clock ? (onBreak ? 'bg-amber-500' : 'animate-pulse bg-green-500') : 'bg-neutral-400',
          )}
        />
        <span role="status">{eyebrow}</span>
        <span aria-hidden className="opacity-50">
          ·
        </span>
        <span>{teamName}</span>
      </div>

      <div className="clock-timer shrink-0">
        <div className="font-mono text-4xl font-bold tabular-nums md:text-5xl">
          {fmt.hms(clock ? now - clock.start : 0)}
        </div>
        {clock && (
          <Text variant="muted" size="sm" className="mt-1">
            {text.since(fmt.clock(clock.start))}
          </Text>
        )}
        <Text size="sm" weight="medium" className="clock-team mt-1">
          {text.team(!!clock, teamName)}
        </Text>

        {clock && (
          <div className="mt-4">
            <Button
              variant="primary"
              onClick={() => act(onBreak ? resume : takeBreak)}
              leftIcon={onBreak ? <Play className="h-4 w-4" /> : <Coffee className="h-4 w-4" />}
              className={cn(COMPACT_PILL, 'shadow-md')}
            >
              {onBreak ? text.resume : text.takeBreak}
            </Button>
          </div>
        )}

        {/* One badge per running ticket; their times tick, so none is a live region. */}
        {clock && running.length > 0 && (
          <ul
            className="running-ticket-badges mt-3 flex flex-wrap gap-2"
            aria-label={text.tabTickets}
          >
            {running.map((x) => {
              const ticket = ticketOf(team, x.key);
              return (
                <li key={x.id}>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => goTo('tickets')}
                    aria-label={text.openTicketLabel(ticket.title)}
                    className="h-auto max-w-full rounded-full p-0"
                  >
                    <Badge
                      variant="default"
                      size="sm"
                      className="inline-flex items-center gap-1.5 tabular-nums"
                    >
                      <Ticket className="h-3 w-3 shrink-0" aria-hidden />
                      {text.runningTicket(
                        ticket.title,
                        fmt.hms(ticketTime(t, clock.id, x.key, now)),
                      )}
                    </Badge>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {clock && running.length === 0 && (
          <Text variant="muted" size="sm" className="clock-no-timers mt-3">
            {onBreak && clock.pausedKeys.length
              ? text.pausedForBreak(clock.pausedKeys.map((k) => shortLabel(ticketOf(team, k))))
              : text.noTimers}{' '}
            {!onBreak && (
              <Button
                variant="link"
                size="sm"
                className="h-auto p-0"
                onClick={() => goTo('tickets')}
              >
                {text.openBoard}
              </Button>
            )}
          </Text>
        )}
      </div>

      <div className="clock-actions flex flex-col gap-3 sm:flex-row sm:items-center">
        {!clock ? (
          <Button
            variant="primary"
            onClick={() => act(clockIn)}
            leftIcon={<Play className="h-4 w-4" />}
            className={COMPACT_PILL}
          >
            {text.clockIn}
          </Button>
        ) : (
          <Button
            variant="danger"
            onClick={() => (running.length ? setConfirmOut(true) : doClockOut())}
            leftIcon={<Square className="h-4 w-4" />}
            className={COMPACT_PILL}
          >
            {text.clockOut}
          </Button>
        )}
        {/* Redmine, mid-session: freeze the time so far and send it in the prompt. */}
        {clock && isRedmine && (
          <Button
            variant="outline"
            onClick={() => act(startDraft)}
            disabled={!canSendSoFar}
            title={onBreak ? text.resumeToSend : undefined}
            leftIcon={<Send className="h-4 w-4" />}
            className={COMPACT_PILL}
          >
            {text.sendSoFar}
          </Button>
        )}
      </div>

      {clock && running.length > 0 && (
        <Text variant="muted" size="sm" className="clock-out-stops-timers">
          {text.clockOutStops(runningLabels)}
        </Text>
      )}

      {clock && isRedmine && open && (
        <div className="clock-earlier-sends flex flex-col gap-1">
          {earlierSends(t, open).map((c) => (
            <Text key={c.id} variant="muted" size="sm" className="tabular-nums">
              {text.earlierSend(
                Object.values(c.entries).reduce((a, m) => a + m, 0),
                fmt.clock(c.sentAt),
              )}
            </Text>
          ))}
        </div>
      )}

      {/* Redmine, after clock-out: where the prompt can be opened again after Later. */}
      {finalPeriod && isRedmine && (
        <div className="clock-session-log flex flex-wrap items-center gap-3" aria-live="polite">
          <Text size="sm" variant={finalSentAt ? 'muted' : undefined}>
            {finalSentAt ? text.sentAt(finalSentAt) : text.sessionNotSent}
          </Text>
          {!finalSentAt && (
            <Button variant="primary" size="sm" onClick={() => setFinalOpen(true)}>
              {text.redmineSendTitle}
            </Button>
          )}
        </div>
      )}
      {finalPeriod && !isRedmine && <TimeLogCard {...props} period={finalPeriod} />}

      {draft && (
        <SessionSendModal
          key={draft.id}
          {...props}
          period={draft}
          open
          onLater={() => act(cancelDraft)}
        />
      )}
      {finalPeriod && isRedmine && finalSentAt === null && (
        <SessionSendModal
          key={finalPeriod.id}
          {...props}
          period={finalPeriod}
          open={finalOpen}
          onLater={() => setFinalOpen(false)}
        />
      )}

      <Modal
        open={confirmOut}
        onOpenChange={setConfirmOut}
        size="sm"
        aria-labelledby="clock-out-title"
      >
        <ModalHeader>
          <ModalTitle id="clock-out-title">{text.clockOutTitle}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Text>{text.clockOutStops(runningLabels)}</Text>
        </ModalBody>
        <ModalFooter>
          <ButtonPair
            onCancel={() => setConfirmOut(false)}
            onConfirm={doClockOut}
            confirm={text.clockOut}
          />
        </ModalFooter>
      </Modal>
    </div>
  );
};
