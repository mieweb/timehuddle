/**
 * TimesheetChangeDetails — what a timesheet change request asks for, as a reviewer needs it
 * before ruling on it: the entry before and after, the paid time when it moves, and the
 * requester's explanation. Shared by the approvals panel and the Requests topic in Huddle, so
 * a decision is never made on a bare "wants to change a timesheet entry".
 */
import { Text } from '@mieweb/ui';
import { LinkifiedText } from '@ui/LinkifiedText';
import React from 'react';

import type { TimesheetChangeRequest } from '../../lib/api';
import { formatDuration } from '../../lib/timeUtils';

export const ACTION_LABEL: Record<TimesheetChangeRequest['action'], string> = {
  create: 'Add time',
  update: 'Change time',
  delete: 'Delete entry',
};

function asEpoch(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const dayFormat: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
const clockFormat: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/** "9:04am" — Intl gives "9:04 AM", which reads heavier than it needs to here. */
function shortTime(date: Date): string {
  return date
    .toLocaleTimeString(undefined, clockFormat)
    .replace(/\s*([AP])M/i, (_, p) => p.toLowerCase() + 'm');
}

/** "Sep 7, 9:04am – 4:04pm", naming the second date only when it differs. */
function formatRange(startMs: number | null, endMs: number | null): string | null {
  if (startMs === null) return null;
  const start = new Date(startMs);
  const startDay = start.toLocaleDateString(undefined, dayFormat);
  if (endMs === null) return `${startDay}, ${shortTime(start)} – still open`;

  const end = new Date(endMs);
  const sameDay = start.toDateString() === end.toDateString();
  return sameDay
    ? `${startDay}, ${shortTime(start)} – ${shortTime(end)}`
    : `${startDay}, ${shortTime(start)} – ${end.toLocaleDateString(undefined, dayFormat)}, ${shortTime(end)}`;
}

function formatDurationBetween(startMs: number | null, endMs: number | null): string | null {
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  return formatDuration(Math.round((endMs - startMs) / 1000));
}

/**
 * Paid time before and after, when the two differ.
 *
 * A break-only edit leaves the clock range identical while moving what the
 * entry is worth, so without this the reviewer would be shown two lines that
 * read the same and asked to rule on a change they cannot see.
 */
function describePaidTime(
  request: TimesheetChangeRequest,
): { before: string; after: string } | null {
  if (request.action !== 'update') return null;
  const currentPaid = asEpoch(request.current?.accumulatedTime);
  if (currentPaid === null) return null;

  const start = asEpoch(request.payload.startTime) ?? asEpoch(request.current?.startTime);
  const end =
    request.payload.endTime === null
      ? null
      : (asEpoch(request.payload.endTime) ?? asEpoch(request.current?.endTime));
  if (start === null || end === null) return null;

  const breaks = Array.isArray(request.payload.breaks) ? request.payload.breaks : null;
  if (!breaks) return null;
  const breakSeconds = breaks.reduce((sum, b) => {
    const bs = asEpoch((b as { startTime?: unknown }).startTime);
    const be = asEpoch((b as { endTime?: unknown }).endTime);
    return bs === null || be === null || be <= bs ? sum : sum + Math.floor((be - bs) / 1000);
  }, 0);

  const nextPaid = Math.max(0, Math.floor((end - start) / 1000) - breakSeconds);
  if (Math.round(nextPaid / 60) === Math.round(currentPaid / 60)) return null;
  return { before: formatDuration(currentPaid), after: formatDuration(nextPaid) };
}

/**
 * Before/after in the reviewer's own locale, built from the entry's live state
 * plus the proposed payload. The server deliberately stores neither — a
 * formatted snapshot would be stale and in the wrong timezone for whoever ends
 * up reading it.
 */
export function describeChange(request: TimesheetChangeRequest): {
  before?: string;
  after?: string;
} {
  const currentStart = asEpoch(request.current?.startTime);
  const currentEnd = request.current?.endTime === null ? null : asEpoch(request.current?.endTime);
  const before = formatRange(currentStart, currentEnd) ?? undefined;

  if (request.action === 'delete') return { before };

  const nextStart = asEpoch(request.payload.startTime) ?? currentStart;
  const nextEnd =
    request.payload.endTime === null ? null : (asEpoch(request.payload.endTime) ?? currentEnd);
  const after = formatRange(nextStart, nextEnd) ?? undefined;

  return request.action === 'create' ? { after } : { before, after };
}

export const TimesheetChangeDetails: React.FC<{ request: TimesheetChangeRequest }> = ({
  request,
}) => {
  const { before, after } = describeChange(request);
  const duration =
    request.action === 'delete'
      ? null
      : formatDurationBetween(
          asEpoch(request.payload.startTime) ?? asEpoch(request.current?.startTime),
          request.payload.endTime === null
            ? null
            : (asEpoch(request.payload.endTime) ?? asEpoch(request.current?.endTime)),
        );
  const paid = describePaidTime(request);
  return (
    <div className="timesheet-change-details space-y-3">
      {before || after ? (
        <>
          {before && (
            <div>
              <Text size="xs" variant="muted">
                {request.action === 'delete' ? 'Entry to remove' : 'Currently'}
              </Text>
              <Text size="sm" className={after ? 'line-through opacity-70' : undefined}>
                {before}
              </Text>
            </div>
          )}
          {after && (
            <div>
              <Text size="xs" variant="muted">
                {before ? 'Changing to' : 'Adding'}
              </Text>
              <Text size="sm" weight="medium">
                {after}
                {duration ? ` (${duration})` : ''}
              </Text>
            </div>
          )}
        </>
      ) : (
        // A timer entry, or a target that has since been deleted: no clock range to lay out,
        // so name what it refers to instead.
        request.label && (
          <div>
            <Text size="xs" variant="muted">
              Entry
            </Text>
            <Text size="sm">{request.label}</Text>
          </div>
        )
      )}

      {paid && (
        <div>
          <Text size="xs" variant="muted">
            Paid time
          </Text>
          <Text size="sm" weight="medium">
            {paid.before} → {paid.after}
          </Text>
        </div>
      )}

      <div>
        <Text size="xs" variant="muted">
          Their explanation
        </Text>
        <Text size="sm" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          <LinkifiedText text={request.description} />
        </Text>
      </div>
    </div>
  );
};
