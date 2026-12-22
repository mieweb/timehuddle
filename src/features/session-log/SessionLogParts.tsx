/**
 * The pieces of a session time log shared by the GitHub card and, from
 * Milestone 3, the Send time to Redmine prompt (#981).
 */
import { Alert, AlertDescription, Input, Progress, Slider, Text, Tooltip } from '@mieweb/ui';
import React from 'react';

import { sessionLogText as text } from './sessionLogStrings';
import type { SessionLog, SessionLogRow } from './useSessionLog';

/** The session's earlier sends to Redmine, oldest first. */
export const EarlierSends: React.FC<{
  sends: { cutAt: number; sentAt: number; minutes: number }[];
}> = ({ sends }) =>
  sends.length === 0 ? null : (
    <ul
      aria-label={text.earlierSendsLabel}
      className="session-log-earlier-sends flex flex-col gap-1"
    >
      {sends.map((send) => (
        <li key={send.cutAt}>
          <Text variant="muted" size="sm" className="tabular-nums">
            {text.earlierSend(send.minutes, send.sentAt)}
          </Text>
        </li>
      ))}
    </ul>
  );

/** Earlier sends, "nothing left", the logged progress, the split bar and how to use them. */
export const LogSummary: React.FC<{ log: SessionLog }> = ({ log }) => (
  <div className="session-log-summary flex flex-col gap-3">
    <EarlierSends sends={log.period?.earlierSends ?? []} />
    {log.budget === 0 && (
      <Alert variant="default">
        <AlertDescription>{text.nothingLeft}</AlertDescription>
      </Alert>
    )}
    <Progress
      value={Math.min(log.total, log.budget)}
      max={Math.max(log.budget, 1)}
      label={text.logged(log.total, log.budget)}
      valueText={text.logged(log.total, log.budget)}
      variant={log.over > 0 ? 'danger' : 'default'}
    />
    <SplitBar log={log} />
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
    {log.rows.map((row) => {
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
export const ShareControls: React.FC<{ log: SessionLog; row: SessionLogRow }> = ({ log, row }) => (
  <div className="session-log-share flex items-center gap-3">
    <Slider
      className="min-w-0 flex-1"
      size="sm"
      min={0}
      max={Math.max(log.budget, 1)}
      step={5}
      value={Math.min(row.minutes, log.budget)}
      disabled={log.locked || log.rows.length < 2}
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
        disabled={log.locked}
        error={row.invalid ? text.badTime : undefined}
        onChange={(e) => log.setTyped(row.key, e.target.value)}
        onBlur={(e) => log.commitTyped(row.index, e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && log.commitTyped(row.index, e.currentTarget.value)}
        className="text-end tabular-nums"
      />
    </div>
  </div>
);

export const OverAlert: React.FC<{ log: SessionLog }> = ({ log }) =>
  log.over > 0 ? (
    <Alert variant="danger" role="alert">
      <AlertDescription>{text.overSession(log.over)}</AlertDescription>
    </Alert>
  ) : null;
