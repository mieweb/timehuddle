/** My Board: the app's RowList rows, each with its own timer button and TimePill. */
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
  useToast,
} from '@mieweb/ui';
import { CircleDot, GitPullRequest } from 'lucide-react';
import React, { useState } from 'react';

import { RowList, RowListItem } from '../../src/ui/RowList';
import { TimePill } from '../../src/ui/TimePill';
import { TimerToggleButton } from '../../src/ui/TimerToggleButton';
import type { ViewProps } from './App';
import { ButtonPair } from './ButtonPair';
import {
  clockIn,
  discardStint,
  githubWork,
  longLabel,
  runningTimers,
  shortLabel,
  startTimers,
  stopTimer,
  TEAMS,
  TICKETS,
  ticketOf,
  ticketTime,
  ticketUrl,
  type Ticket,
} from './model';
import { text } from './strings';

export const BoardView: React.FC<ViewProps> = ({ team, t, now, act }) => {
  const toast = useToast();
  const [shortStint, setShortStint] = useState<{ timerId: string; key: string } | null>(null);
  const clock = t.clock;
  const onBreak = !!clock && clock.breakStart !== null;
  const running = runningTimers(t);

  const toggle = (ticket: Ticket) => {
    if (running.some((x) => x.key === ticket.key)) {
      const short = act((x, n) => stopTimer(x, ticket.key, n));
      if (short) setShortStint({ timerId: short.id, key: ticket.key });
    } else {
      act((x, n) => startTimers(x, [ticket.key], n));
    }
  };

  const renderRow = (ticket: Ticket) => {
    const isRunning = running.some((x) => x.key === ticket.key);
    const spent = clock ? ticketTime(t, clock.id, ticket.key, now) : 0;
    const label = longLabel(ticket);
    const work = githubWork(ticket);
    return (
      <RowListItem
        key={ticket.key}
        data-ticket-key={ticket.key}
        leading={
          <TimerToggleButton
            isRunning={isRunning}
            disabled={!clock || onBreak}
            onClick={() => toggle(ticket)}
            ariaLabel={isRunning ? text.stopTimer(label) : text.startTimer(label)}
          />
        }
        meta={
          <span className="ticket-row-meta contents">
            <span>{TEAMS[team].name}</span>
            {ticket.github ? (
              <span className="inline-flex items-center gap-1">
                {ticket.github.isPR ? (
                  <GitPullRequest
                    className="h-3.5 w-3.5 text-purple-400"
                    role="img"
                    aria-label={text.pr}
                  />
                ) : (
                  <CircleDot
                    className="h-3.5 w-3.5 text-green-400"
                    role="img"
                    aria-label={text.issue}
                  />
                )}
                {ticket.github.label}
              </span>
            ) : (
              <span>{shortLabel(ticket)}</span>
            )}
          </span>
        }
        title={
          <a
            href={ticketUrl(ticket)}
            target="_blank"
            rel="noreferrer"
            className="ticket-row-title font-medium hover:underline"
          >
            {ticket.title}
          </a>
        }
        properties={
          ticket.redmineId ? (
            <Badge variant="default" size="sm">
              {text.redmineIssue(ticket.redmineId)}
            </Badge>
          ) : (
            <Badge variant="secondary" size="sm">
              {text.github}
            </Badge>
          )
        }
        footer={
          (isRunning || spent > 0 || work.length > 0) && (
            <span className="ticket-row-footer flex flex-wrap items-center gap-2">
              {(isRunning || spent > 0) && (
                <TimePill
                  // TimePill counts in real time; the prototype's clock is shifted.
                  runningSince={isRunning ? now - spent - t.offset : null}
                  seconds={spent / 1000}
                  label={isRunning ? text.timerRunning(label) : text.timerStopped(label)}
                />
              )}
              {work.length > 0 && (
                <Text variant="muted" size="xs" className="ticket-row-github">
                  {text.githubInDescription}:{' '}
                  {work.map((g, i) => (
                    <React.Fragment key={g.url}>
                      {i > 0 && ', '}
                      <a href={g.url} target="_blank" rel="noreferrer" className="hover:underline">
                        {g.label}
                      </a>
                    </React.Fragment>
                  ))}
                </Text>
              )}
            </span>
          )
        }
      />
    );
  };

  return (
    <section className="my-board flex flex-col gap-4" aria-labelledby="board-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Text as="h2" id="board-title" size="2xl" weight="semibold" className="tracking-tight">
          {text.boardTitle}
        </Text>
        <Text variant="muted" size="sm">
          {onBreak ? text.boardBreakHint : text.boardHint}
        </Text>
      </div>
      {!clock && (
        <Alert variant="warning">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            {text.clockInFirst}
            <Button size="sm" variant="primary" onClick={() => act(clockIn)}>
              {text.clockIn}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <div className="board-list rounded-xl border border-border">
        <RowList
          label={text.boardTitle}
          items={TICKETS[team]}
          getId={(x) => x.key}
          getTitle={(x) => x.title}
          renderRow={renderRow}
        />
      </div>

      <Modal
        open={!!shortStint}
        onOpenChange={(o) => !o && setShortStint(null)}
        size="sm"
        aria-labelledby="keep-title"
      >
        <ModalHeader>
          <ModalTitle id="keep-title">{text.keepTitle}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Text>{shortStint && text.keepBody(shortLabel(ticketOf(team, shortStint.key)))}</Text>
        </ModalBody>
        <ModalFooter>
          <ButtonPair
            danger
            cancel={text.discard}
            onCancel={() => {
              const s = shortStint!;
              act((x) => discardStint(x, s.timerId));
              setShortStint(null);
              toast.info(text.discarded(shortLabel(ticketOf(team, s.key))));
            }}
            confirm={text.keep}
            onConfirm={() => setShortStint(null)}
          />
        </ModalFooter>
      </Modal>
    </section>
  );
};
