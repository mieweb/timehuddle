/** The Clock page, laid out as ClockPage: status line, big session timer, actions. */
import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
  useToast,
} from '@mieweb/ui';
import { Coffee, Play, Square, Ticket } from 'lucide-react';
import React, { useState } from 'react';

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
  periodWorked,
  resume,
  sendPeriod,
  startDraft,
  runningTimers,
  shortLabel,
  takeBreak,
  TEAMS,
  ticketOf,
  ticketTime,
} from './model';
import { fmt, text } from './strings';
import { RedmineSendDialog, type SendEntry } from './RedmineSendDialog';
import { TimeLogCard } from './TimeLogCard';
import type { Period } from './model';

const COMPACT_PILL = 'gap-2 rounded-full px-6 font-semibold';

export const ClockView: React.FC<ViewProps> = (props) => {
  const { team, t, now, act, goTo } = props;
  const toast = useToast();
  const [confirmOut, setConfirmOut] = useState(false);
  // The send the Redmine dialog is showing. Kept here, not in the card: a
  // mid-session card goes once its time is sent, and the dialog stays to say so.
  const [pending, setPending] = useState<{ period: Period; entries: SendEntry[] } | null>(null);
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
      </div>

      {clock && running.length > 0 && (
        <Text variant="muted" size="sm" className="clock-out-stops-timers">
          {text.clockOutStops(runningLabels)}
        </Text>
      )}

      {/* Mid-session: the app's "Redmine time ready to send" panel, open while clocked in. */}
      {clock && isRedmine && !draft && open && (
        <Card padding="lg" className="redmine-push-panel shrink-0">
          <CardContent className="flex flex-col gap-2">
            <div className="redmine-push-summary flex flex-wrap items-center justify-between gap-3">
              <div className="redmine-push-copy">
                <Text weight="medium">{text.readyTitle}</Text>
                <Text variant="muted" size="xs" aria-live="polite">
                  {periodTickets(t, open).length
                    ? text.readySummary(
                        periodTickets(t, open).length,
                        periodWorked(open),
                        fmt.clock(open.start),
                      )
                    : text.readyNoTickets}
                </Text>
              </div>
              <Button
                variant="primary"
                disabled={onBreak || periodTickets(t, open).length === 0}
                title={onBreak ? text.resumeToSend : undefined}
                onClick={() => act(startDraft)}
              >
                {text.sendSoFar}
              </Button>
            </div>
            {earlierSends(t, open).map((c) => (
              <Text key={c.id} variant="muted" size="xs" className="tabular-nums">
                {text.earlierSend(
                  Object.values(c.entries).reduce((a, m) => a + m, 0),
                  fmt.clock(c.sentAt),
                )}
              </Text>
            ))}
          </CardContent>
        </Card>
      )}
      {draft && (
        <TimeLogCard
          {...props}
          period={draft}
          onCancel={() => act(cancelDraft)}
          onSend={(entries) => setPending({ period: draft, entries })}
        />
      )}
      {finalPeriod && (
        <TimeLogCard
          {...props}
          period={finalPeriod}
          onSend={(entries) => setPending({ period: finalPeriod, entries })}
        />
      )}

      <RedmineSendDialog
        open={!!pending}
        entries={pending?.entries ?? []}
        day={pending?.period.start ?? now}
        onClose={() => setPending(null)}
        onSend={() => {
          if (!pending) return;
          const minutes = Object.fromEntries(pending.entries.map((e) => [e.key, e.minutes]));
          act((x, at) => sendPeriod(x, pending.period, minutes, at));
          toast.info(text.sentToast);
        }}
      />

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
