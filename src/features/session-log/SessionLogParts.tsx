/**
 * The pieces of a session time log shared by the GitHub card and, from
 * Milestone 3, the Send time to Redmine prompt (#981).
 */
import {
  Accordion,
  Alert,
  AlertDescription,
  Button,
  Input,
  Progress,
  Slider,
  Text,
  Tooltip,
} from '@mieweb/ui';
import { GithubWorkIcon } from '@ui/GithubWorkIcon';
import React from 'react';

import type { TimeLogPeriod } from '../../lib/api';
import { MissedTicketPicker } from './MissedTicketPicker';
import { sessionLogText as text } from './sessionLogStrings';
import type { SessionLog, SessionLogRow } from './useSessionLog';

type EarlierSend = TimeLogPeriod['earlierSends'][number];
/** Reopens an unfinished mid-session send, to retry what didn't go. */
export type RetrySend = (send: EarlierSend) => void;

/** The session's earlier sends to Redmine, oldest first. */
export const EarlierSends: React.FC<{ sends: EarlierSend[]; onRetry?: RetrySend }> = ({
  sends,
  onRetry,
}) =>
  sends.length === 0 ? null : (
    <ul
      aria-label={text.earlierSendsLabel}
      className="session-log-earlier-sends flex flex-col gap-1"
    >
      {sends.map((send) => (
        <li key={send.cutAt} className="session-log-earlier-send flex items-center gap-2">
          <Text variant="muted" size="sm" className="tabular-nums">
            {send.unfinished
              ? text.unfinishedSend(send.minutes, send.sentAt)
              : text.earlierSend(send.minutes, send.sentAt)}
          </Text>
          {send.unfinished && onRetry && (
            <Button
              variant="link"
              size="sm"
              className="shrink-0"
              onClick={() => onRetry(send)}
              aria-label={text.retrySendLabel(send.sentAt)}
            >
              {text.retrySend}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );

/** Earlier sends, "nothing left", the logged progress, the split bar and how to use them. */
export const LogSummary: React.FC<{ log: SessionLog; onRetry?: RetrySend }> = ({
  log,
  onRetry,
}) => (
  <div className="session-log-summary flex flex-col gap-3">
    <EarlierSends sends={log.period?.earlierSends ?? []} onRetry={onRetry} />
    {log.budget === 0 && (
      <Alert variant="default">
        <AlertDescription>{text.nothingLeft}</AlertDescription>
      </Alert>
    )}
    {!log.locked && log.budget > 0 && (
      <>
        <Text size="sm" className="max-w-prose">
          {text.estimate}
        </Text>
        {!log.rows.length ? (
          <Text size="sm" variant="muted">
            {text.noTimers}
          </Text>
        ) : (
          !log.period?.savedAt &&
          !log.rows.some((row) => row.manual) && (
            <Text size="xs" variant="muted">
              {log.rows.some((row) => row.baseKey) ? text.relinkedSplit : text.defaultSplit}
            </Text>
          )
        )}
        {log.period?.canAddTickets !== false && (
          <MissedTicketPicker
            key={log.period?.date ?? `${log.period?.clockEventId}|${log.period?.cutAt}`}
            existingKeys={log.rows.map((row) => row.baseKey ?? row.key)}
            includeRedmine={log.period?.interface === 'redmine'}
            onAdd={log.addTicket}
            disabled={!log.ready || log.saving}
          />
        )}
      </>
    )}
    {log.rows.length > 0 && (
      <>
        <Progress
          value={Math.min(log.total, log.budget)}
          max={Math.max(log.budget, 1)}
          label={text.logged(log.total, log.budget)}
          valueText={text.logged(log.total, log.budget)}
          variant={log.over > 0 ? 'danger' : 'default'}
        />
        <SplitBar log={log} />
      </>
    )}
    {!log.locked && log.rows.length > 1 && (
      <Text variant="muted" size="xs">
        {text.sliderHint}
      </Text>
    )}
  </div>
);

/** The split at a glance: neutral segments; hover or focus one for its ticket and share. */
const SplitBar: React.FC<{ log: SessionLog }> = ({ log }) => (
  <div
    className="session-log-split flex h-7 rounded-md bg-muted"
    role="group"
    aria-label={text.splitBarLabel}
  >
    {log.rows
      .filter((row) => row.minutes > 0)
      .map((row) => {
        const description = text.segment(row.label, row.percent, row.minutes);
        return (
          // The width is on this box; Tooltip's own wrapper is stretched to fill it.
          <div
            key={row.key}
            className="session-log-segment-slot h-full min-w-0 overflow-visible first:[&_[role=img]]:rounded-s-md last:[&_[role=img]]:rounded-e-md [&>div]:h-full [&>div]:w-full"
            style={{
              width: `${Math.min(100, (row.minutes / Math.max(log.total, log.budget, 1)) * 100)}%`,
            }}
          >
            <Tooltip content={description} placement="top">
              <div
                tabIndex={0}
                role="img"
                aria-label={description}
                className="session-log-segment flex h-full w-full items-center justify-center overflow-hidden border-e-2 border-card bg-muted-foreground/25 px-1 outline-none hover:bg-muted-foreground/40 focus-visible:ring-2 focus-visible:ring-foreground"
              >
                {/* The ticket's name, where it fits; the tooltip has it all. */}
                <span aria-hidden className="truncate text-xs font-medium">
                  {row.label} · {row.percent}%
                </span>
              </div>
            </Tooltip>
          </div>
        );
      })}
  </div>
);

/** A ticket's share: its slider, its percent and its typed time. */
export const ShareControls: React.FC<{
  log: SessionLog;
  row: SessionLogRow;
  onRemove?: (key: string) => void;
}> = ({ log, row, onRemove = log.removeTicket }) => (
  <>
    {row.manual && (
      <div className="flex items-center justify-between gap-2">
        <Text size="xs" variant="muted" className="min-w-0">
          {text.manualTicket}
        </Text>
        {!log.locked && log.period?.canAddTickets !== false && (
          <Button
            className="shrink-0"
            size="sm"
            variant="link"
            disabled={!log.ready || log.saving || log.adding}
            aria-label={text.removeTicket(row.label)}
            onClick={() => onRemove(row.key)}
          >
            {text.remove}
          </Button>
        )}
      </div>
    )}
    <div className="session-log-share flex items-center gap-3">
      <Slider
        className="min-w-0 flex-1"
        size="sm"
        min={0}
        max={Math.max(log.budget, 1)}
        step={5}
        value={Math.min(row.minutes, log.budget)}
        disabled={!log.ready || log.locked || log.saving || log.adding || log.rows.length < 2}
        onValueChange={(value) => log.slide(row.index, value)}
        aria-label={text.shareFor(row.label)}
      />
      <Text size="sm" variant="muted" className="w-10 shrink-0 text-end tabular-nums">
        {row.percent}%
      </Text>
      <div className="session-log-share-time w-24 shrink-0">
        <Input
          label={text.timeFor(row.label)}
          hideLabel
          size="sm"
          value={row.typed}
          disabled={!log.ready || log.locked || log.saving || log.adding}
          error={row.invalid ? text.badTime : undefined}
          onChange={(e) => log.setTyped(row.key, e.target.value)}
          onBlur={(e) => log.commitTyped(row.index, e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && log.commitTyped(row.index, e.currentTarget.value)}
          className="text-end tabular-nums"
        />
      </div>
    </div>
  </>
);

/**
 * A Redmine ticket's linked GitHub pull requests and issues, in a dropdown
 * closed by default: open it to say how much of the ticket's time went to each.
 */
export const LinkedGithubWork: React.FC<{ log: SessionLog; row: SessionLogRow }> = ({
  log,
  row,
}) =>
  row.github.length === 0 ? null : (
    <Accordion
      className="session-log-github"
      headingLevel="h4"
      items={[
        {
          id: `github-${row.key}`,
          title: (
            <Text as="span" size="xs" variant={row.githubOver ? 'destructive' : 'muted'}>
              {text.linkedGithub(row.github.length, row.githubMinutes, row.minutes)}
            </Text>
          ),
          content: (
            <div className="session-log-github-content flex flex-col gap-2">
              <ul className="session-log-github-items flex flex-col gap-2">
                {row.github.map((item) => (
                  <li key={item.url} className="session-log-github-item flex items-center gap-2">
                    <GithubWorkIcon isPR={item.isPR} />
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      className="min-w-0 flex-1 truncate text-sm text-primary hover:underline"
                    >
                      {item.label}
                    </a>
                    <div className="session-log-github-time w-24 shrink-0">
                      <Input
                        label={text.timeForGithub(item.label, row.label)}
                        hideLabel
                        size="sm"
                        placeholder="0:00"
                        value={item.typed}
                        disabled={!log.ready || log.locked || log.saving || log.adding}
                        error={item.invalid ? text.badTime : undefined}
                        onChange={(e) => log.setGithubTyped(row.key, item.url, e.target.value)}
                        className="text-end tabular-nums"
                      />
                    </div>
                  </li>
                ))}
              </ul>
              {row.githubOver && (
                <Text size="sm" variant="destructive" role="alert">
                  {text.githubOver}
                </Text>
              )}
            </div>
          ),
        },
      ]}
    />
  );

/** Over the budget; a frozen split goes as it is, so it isn't flagged. */
export const OverAlert: React.FC<{ log: SessionLog }> = ({ log }) =>
  log.over > 0 && !log.locked ? (
    <Alert variant="danger" role="alert">
      <AlertDescription>{text.overSession(log.over)}</AlertDescription>
    </Alert>
  ) : null;
