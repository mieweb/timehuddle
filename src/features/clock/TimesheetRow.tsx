/**
 * TimesheetRow — Renders one or more <TableRow>s for a single clock session.
 *
 * A session that spans midnight is split into per-calendar-day segments.
 * Continuation segments show "---" for clock-in (on all but the first day)
 * and "---" for clock-out (on all but the last day), making it clear the
 * session carried over from / into an adjacent day.
 *
 * A shift that had ticket timers running inside it also gets an expandable
 * sub-list of its tickets, one row each with the time on it and, on your own
 * sheet, what of that time reached Redmine (#916). Because a ticket timer can
 * only run while a shift is running, every such session is contained by the
 * shift it is nested under.
 */
import {
  faChevronDown,
  faChevronRight,
  faEllipsisVertical,
  faVideo,
} from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { Badge, Button, cn, TableCell, TableRow, Text, useMediaQuery } from '@mieweb/ui';
import React, { useEffect, useState } from 'react';

import { formatDate, formatDuration, formatTime } from '../../lib/timeUtils';
import {
  type ClockEvent,
  type ShiftTicketAllocation,
  type ShiftTicketSession,
} from '../../lib/api';
import { LinkifiedText } from '../../ui/LinkifiedText';
import { useRouter } from '../../ui/router';
import { ticketDetailPath } from '../tickets/sources/types';
import { receiptLine } from '../timers/redmineReceipt';
import { RedmineReceiptNote } from '../timers/RedmineReceiptNote';
import { timeLogText } from '../timers/timeLogStrings';
import { shiftTicketRows } from './shiftTicketRows';
import {
  roundDurationSecondsForDisplay,
  STICKY_ACTIONS_CELL,
  TIMESHEET_SCROLLS_QUERY,
} from './timesheetUtils';

// ─── Types ────────────────────────────────────────────────────────────────────

interface Team {
  id: string;
  name: string;
}

interface Props {
  session: ClockEvent;
  teams: Team[];
  onEdit: (session: ClockEvent) => void;
  /**
   * Opens the session's videos (Pulse and Upload, and what landed). Only on
   * the viewer's own sessions: the server takes a session video from its
   * owner alone.
   */
  onVideos?: (session: ClockEvent) => void;
  /** State of the latest change the viewer requested against this session. */
  changeStatus?: 'pending' | 'rejected';
  /** The reviewer's reason, shown on a declined change. */
  changeNote?: string;
  /** Shown before "Pending approval" on the session's first row: the walkthrough's Pulse and Upload. */
  pendingAction?: React.ReactNode;
  /** The identifier of a ticket's source (`TH`, `RM0`), shown on its row. */
  ticketSourceLabel?: (ticket: ShiftTicketSession | ShiftTicketAllocation) => string;
  /** Opens the ticket list, as when the sheet is narrowed to some sources. */
  expandTickets?: boolean;
}

type TimelineRow = {
  kind: 'work' | 'break';
  start: number;
  end: number | null;
  durationSeconds: number | null;
  status: 'Completed' | 'Active' | 'Break Period' | 'On Break';
  /** Segment is a continuation from the previous calendar day — show "---" for clock-in */
  isContinuation?: boolean;
  /** Segment continues into the next calendar day — show "---" for clock-out */
  isContinued?: boolean;
};

function buildTimelineRows(session: ClockEvent, now: number): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const sessionStart = session.originalStartTime ?? session.startTime;
  const sessionEnd = session.endTime ?? now;
  const rawBreaks = Array.isArray(session.breaks) ? session.breaks : [];
  const breaks = rawBreaks
    .filter((b) => typeof b.startTime === 'number')
    .map((b) => ({
      startTime: b.startTime,
      endTime: typeof b.endTime === 'number' ? b.endTime : null,
    }))
    .sort((a, b) => a.startTime - b.startTime);

  let cursor = sessionStart;
  for (const brk of breaks) {
    const breakStart = Math.max(cursor, brk.startTime);
    if (breakStart > cursor) {
      const durationSeconds = Math.max(0, Math.floor((breakStart - cursor) / 1000));
      rows.push({
        kind: 'work',
        start: cursor,
        end: breakStart,
        durationSeconds,
        status: 'Completed',
      });
    }

    const breakEnd = brk.endTime ?? (session.endTime === null ? null : sessionEnd);
    const breakDuration =
      breakEnd === null
        ? Math.max(0, Math.floor((now - breakStart) / 1000))
        : Math.max(0, Math.floor((breakEnd - breakStart) / 1000));

    rows.push({
      kind: 'break',
      start: breakStart,
      end: breakEnd,
      durationSeconds: breakDuration,
      status: breakEnd === null ? 'On Break' : 'Break Period',
    });

    if (breakEnd !== null) {
      cursor = breakEnd;
    }
  }

  if (session.endTime === null && session.isPaused && !rows.some((row) => row.kind === 'break')) {
    const breakStart = typeof session.pausedAt === 'number' ? session.pausedAt : session.startTime;
    rows.push({
      kind: 'break',
      start: breakStart,
      end: null,
      durationSeconds: Math.max(0, Math.floor((now - breakStart) / 1000)),
      status: 'On Break',
    });
  }

  const shouldAddTrailingWork =
    session.endTime === null ? !session.isPaused && cursor <= sessionEnd : cursor < sessionEnd;

  if (shouldAddTrailingWork) {
    const end = session.endTime === null ? null : sessionEnd;
    const durationSeconds =
      end === null
        ? Math.max(0, Math.floor((now - cursor) / 1000))
        : Math.max(0, Math.floor((end - cursor) / 1000));
    rows.push({
      kind: 'work',
      start: cursor,
      end,
      durationSeconds,
      status: end === null ? 'Active' : 'Completed',
    });
  }

  return rows.sort((a, b) => b.start - a.start);
}

/** Returns the next midnight (start of tomorrow, local time) as a ms timestamp. */
function nextMidnight(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/**
 * Splits timeline rows that cross a calendar-day boundary into per-day segments.
 * The first segment gets `isContinued = true` (no clock-out shown).
 * Subsequent segments get `isContinuation = true` (no clock-in shown).
 * Result is re-sorted descending by start so newest rows appear first.
 */
function splitAtMidnight(rows: TimelineRow[]): TimelineRow[] {
  const result: TimelineRow[] = [];
  for (const row of rows) {
    if (row.end === null) {
      result.push(row);
      continue;
    }
    const startDate = new Date(row.start);
    const endDate = new Date(row.end);
    const sameDay =
      startDate.getFullYear() === endDate.getFullYear() &&
      startDate.getMonth() === endDate.getMonth() &&
      startDate.getDate() === endDate.getDate();
    if (sameDay) {
      result.push(row);
      continue;
    }
    // Spans at least one midnight — split into per-calendar-day segments.
    let cursor = row.start;
    while (true) {
      const midnight = nextMidnight(cursor);
      if (midnight >= row.end) {
        // Final segment
        result.push({
          ...row,
          start: cursor,
          end: row.end,
          durationSeconds: Math.max(0, Math.floor((row.end - cursor) / 1000)),
          isContinuation: cursor !== row.start,
          isContinued: false,
        });
        break;
      } else {
        // Non-final segment — clip at midnight
        result.push({
          ...row,
          start: cursor,
          end: midnight,
          durationSeconds: Math.max(0, Math.floor((midnight - cursor) / 1000)),
          isContinuation: cursor !== row.start,
          isContinued: true,
        });
        cursor = midnight;
      }
    }
  }
  return result.sort((a, b) => b.start - a.start);
}

// ─── Component ────────────────────────────────────────────────────────────────

/**
 * Open a ticket session's ticket page in TimeHuddle — the Huddle ticket page, or
 * the Redmine issue page (which links on to Redmine itself). A real `href`, so
 * Cmd/Ctrl-click and middle-click still open it in a new tab.
 */
function TicketSessionLink({ ticket }: { ticket: ShiftTicketSession | ShiftTicketAllocation }) {
  const { navigate } = useRouter();
  const label = ticket.title ?? `#${ticket.ticketId}`;
  const path = ticketDetailPath({ sourceId: ticket.source, id: ticket.ticketId });
  return (
    <a
      href={path}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(path);
      }}
      className="text-xs text-neutral-700 hover:text-primary hover:underline dark:text-neutral-300"
      title={label}
    >
      {label}
    </a>
  );
}

export const TimesheetRow: React.FC<Props> = ({
  session,
  teams,
  onEdit,
  onVideos,
  changeStatus,
  changeNote,
  pendingAction,
  ticketSourceLabel,
  expandTickets = false,
}) => {
  const teamName = teams.find((t) => t.id === session.teamId)?.name ?? session.teamId;
  const timelineRows = splitAtMidnight(buildTimelineRows(session, Date.now()));
  const ticketRows = shiftTicketRows(session.ticketSessions ?? [], session.ticketAllocations);
  const [ticketsOpen, setTicketsOpen] = useState(expandTickets);
  useEffect(() => {
    if (expandTickets) setTicketsOpen(true);
  }, [expandTickets]);
  const ticketListId = `shift-tickets-${session.id}`;
  // While the table scrolls sideways, the Status column starts off-screen and
  // squeezes the walkthrough's chips: there it gets a full-width line of its
  // own under the session instead of sitting beside "Pending approval".
  const scrolls = useMediaQuery(TIMESHEET_SCROLLS_QUERY);
  const walkthroughOwnLine = scrolls && changeStatus === 'pending' && Boolean(pendingAction);

  return (
    <>
      {timelineRows.map((row, idx) => {
        const showActions = idx === 0;
        // The disclosure belongs on the chronologically-first segment, next to
        // the date the shift actually started on.
        const showTicketToggle = ticketRows.length > 0 && idx === timelineRows.length - 1;
        // Team name belongs on the chronologically-first segment (last in desc-sorted array)
        const showTeam = idx === timelineRows.length - 1;
        return (
          <React.Fragment key={`${session.id}-${row.kind}-${idx}`}>
            <TableRow>
              <TableCell>
                <div className="flex items-center gap-1">
                  {showTicketToggle && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5 shrink-0"
                      aria-expanded={ticketsOpen}
                      aria-controls={ticketListId}
                      aria-label={timeLogText.shiftTicketsToggle(ticketsOpen, ticketRows.length)}
                      onClick={() => setTicketsOpen((open) => !open)}
                    >
                      <FontAwesomeIcon
                        icon={ticketsOpen ? faChevronDown : faChevronRight}
                        className="text-[10px]"
                      />
                    </Button>
                  )}
                  <span>{formatDate(new Date(row.start), true)}</span>
                </div>
              </TableCell>
              <TableCell>
                {row.isContinuation ? (
                  <Text variant="muted" size="xs">
                    ---
                  </Text>
                ) : (
                  formatTime(new Date(row.start))
                )}
              </TableCell>
              <TableCell>
                {row.isContinued ? (
                  <Text variant="muted" size="xs">
                    ---
                  </Text>
                ) : row.end === null ? (
                  <Text variant="muted" size="xs">
                    —
                  </Text>
                ) : (
                  formatTime(new Date(row.end))
                )}
              </TableCell>
              <TableCell className="font-mono">
                {row.durationSeconds !== null
                  ? formatDuration(roundDurationSecondsForDisplay(row.durationSeconds))
                  : '—'}
              </TableCell>
              <TableCell>{showTeam ? teamName : ''}</TableCell>
              <TableCell>
                {row.isContinued ? null : changeStatus === 'pending' ? (
                  <div className="pending-approval-status flex flex-wrap items-center gap-2 lg:flex-nowrap">
                    {showActions && !walkthroughOwnLine && pendingAction}
                    <Badge
                      variant="warning"
                      className="shrink-0 whitespace-nowrap"
                      size="sm"
                      title="Waiting for an admin to approve your change"
                    >
                      Pending approval
                    </Badge>
                  </div>
                ) : changeStatus === 'rejected' ? (
                  // The reviewer's note is shown, not hidden in a tooltip: a
                  // tooltip can't be read on a phone, and its links can't be clicked.
                  <div className="change-declined-status max-w-xs space-y-1">
                    <Badge variant="danger" size="sm">
                      Change declined
                    </Badge>
                    {changeNote && (
                      <Text
                        size="xs"
                        variant="muted"
                        className="whitespace-pre-wrap [overflow-wrap:anywhere]"
                      >
                        <LinkifiedText text={changeNote} />
                      </Text>
                    )}
                  </div>
                ) : row.status === 'Active' ? (
                  <Badge variant="success" size="sm">
                    <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                    Active
                  </Badge>
                ) : row.status === 'On Break' ? (
                  <Badge variant="warning" size="sm">
                    On Break
                  </Badge>
                ) : (
                  // Completed / Break Period: a state like any other, so it gets a
                  // Badge too rather than falling through to bare text.
                  <Badge variant="default" size="sm">
                    {row.status}
                  </Badge>
                )}
              </TableCell>
              <TableCell className={cn('text-right', STICKY_ACTIONS_CELL)}>
                {showActions && (
                  <div className="session-actions inline-flex items-center justify-end gap-1">
                    {onVideos && (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Videos for this session"
                        title="Videos for this session"
                        onClick={() => onVideos(session)}
                      >
                        <FontAwesomeIcon icon={faVideo} className="text-sm" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Edit session"
                      onClick={() => onEdit(session)}
                    >
                      <FontAwesomeIcon icon={faEllipsisVertical} className="text-sm" />
                    </Button>
                  </div>
                )}
              </TableCell>
            </TableRow>
            {showActions && walkthroughOwnLine && (
              <TableRow className="pending-walkthrough-row">
                <TableCell colSpan={7} className="pt-0">
                  {/* Pinned to the card's left edge, so it stays in view
                    however far the table is scrolled. The badge comes too:
                    the Status column it sits in starts off-screen here. */}
                  {/* Capped at the visible width of the card (the screen less
                      its padding, and less the sidebar from md up) so it wraps
                      there instead of running past the edge. */}
                  <div className="sticky start-0 flex w-fit max-w-[calc(100vw-3.5rem)] flex-wrap items-center gap-2 md:max-w-[calc(100vw-18.5rem)]">
                    {pendingAction}
                    <Badge
                      variant="warning"
                      className="shrink-0 whitespace-nowrap"
                      size="sm"
                      title="Waiting for an admin to approve your change"
                    >
                      Pending approval
                    </Badge>
                  </div>
                </TableCell>
              </TableRow>
            )}
          </React.Fragment>
        );
      })}

      {ticketsOpen &&
        ticketRows.map((row, idx) => (
          <TableRow
            key={row.key}
            // `aria-controls` needs one target: the first row anchors the group.
            {...(idx === 0 ? { id: ticketListId } : {})}
            className="timesheet-ticket-row bg-neutral-50 dark:bg-neutral-900/40"
          >
            <TableCell className="pl-10">
              <TicketSessionLink ticket={row.ticket} />
            </TableCell>
            <TableCell>
              <Text size="xs" variant="muted">
                {row.startTime == null ? '—' : formatTime(new Date(row.startTime))}
              </Text>
            </TableCell>
            <TableCell>
              <Text size="xs" variant="muted">
                {row.endTime === null ? '—' : formatTime(new Date(row.endTime))}
              </Text>
            </TableCell>
            <TableCell className="timesheet-ticket-duration font-mono">
              <Text size="xs" variant="muted">
                {row.timerSeconds != null
                  ? timeLogText.allocated(formatDuration(row.durationSeconds))
                  : row.endTime === null && row.durationSeconds === 0
                    ? '—'
                    : formatDuration(roundDurationSecondsForDisplay(row.durationSeconds))}
              </Text>
              {row.timerSeconds != null && (
                <Text size="xs" variant="muted" className="whitespace-nowrap">
                  {timeLogText.timerReference(formatDuration(row.timerSeconds))}
                </Text>
              )}
            </TableCell>
            <TableCell />
            <TableCell>
              <div className="timesheet-ticket-status flex flex-col items-start gap-1">
                <Badge variant="outline" size="sm" className="font-mono">
                  {ticketSourceLabel?.(row.ticket) ??
                    (row.ticket.source === 'redmine' ? 'Redmine' : 'Ticket')}
                </Badge>
                {row.receipts.map((receipt) => (
                  <RedmineReceiptNote
                    key={`${receipt.issueId}|${receipt.date}`}
                    line={receiptLine(receipt)}
                  />
                ))}
              </div>
            </TableCell>
            <TableCell />
          </TableRow>
        ))}
    </>
  );
};
