/**
 * The timesheet's source filter: which source each ticket timer's time belongs
 * to, named by the identifier the team's organization registered for it (`TH`
 * for its own tickets, `RM0` for a Redmine server), and a shift narrowed to the
 * sources picked.
 *
 * A ticket's time belongs to Redmine when it goes there: a Redmine issue, or a
 * Huddle ticket linked to one when its timer ran. Everything else is the
 * team's own tickets.
 */
import { coveredSeconds, type TimeSpan } from '@timehuddle/time-spans';
import { timeLogText } from '../timers/timeLogStrings';
import type {
  ClockEvent,
  ShiftTicketAllocation,
  ShiftTicketSession,
  SourcePrefix,
} from '../../lib/api';

export interface TimesheetSource {
  key: string;
  /** The identifier the source is registered under, like `TH` or `RM0`. */
  label: string;
}

/** What the filter needs from a team. */
export interface SourceTeam {
  id: string;
  ticketPrefix?: string;
  sourcePrefixes?: SourcePrefix[];
}

/** The viewer's Redmine account, when they have one. */
export interface RedmineAccount {
  baseUrl: string;
}

const REDMINE_KEY = 'redmine';
const FALLBACK_HUDDLE_LABEL = 'TH';
const FALLBACK_REDMINE_LABEL = 'Redmine';

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** The identifier a team's organization gave the viewer's Redmine server. */
function redmineLabel(account: RedmineAccount, teams: SourceTeam[]): string {
  const host = hostOf(account.baseUrl);
  for (const team of teams) {
    const named = team.sourcePrefixes?.find(
      (server) => (server.type ?? 'redmine') === 'redmine' && server.host === host,
    );
    if (named) return named.prefix;
  }
  return FALLBACK_REDMINE_LABEL;
}

function huddleSource(team: SourceTeam | undefined): TimesheetSource {
  const prefix = team?.ticketPrefix || FALLBACK_HUDDLE_LABEL;
  return { key: `huddle:${prefix}`, label: prefix };
}

export function goesToRedmine(ticket: ShiftTicketSession | ShiftTicketAllocation): boolean {
  return ticket.source === 'redmine' || Boolean(ticket.redmineIssueId);
}

type Ticket = ShiftTicketSession | ShiftTicketAllocation;
const ticketKey = (ticket: Ticket) => `${ticket.source}:${ticket.ticketId}`;

/** One ticket can include both local work and time linked to one or more issues. */
export function ticketSourceLabels(
  ticket: Ticket,
  label: (ticket: Ticket) => string = (source) =>
    goesToRedmine(source) ? FALLBACK_REDMINE_LABEL : timeLogText.ticketSource,
): string {
  if (!('parts' in ticket) || !ticket.parts?.length) return label(ticket);
  const labels = ticket.parts.map(({ redmineIssueId }) => label({ ...ticket, redmineIssueId }));
  return [...new Set(labels)].join(' / ');
}

/**
 * The sources the viewer can filter by, in a stable order: each team's own
 * tickets (one entry per distinct prefix), then their Redmine server.
 */
export function timesheetSources(
  teams: SourceTeam[],
  redmine: RedmineAccount | null,
): TimesheetSource[] {
  const byKey = new Map<string, TimesheetSource>();
  for (const team of teams) {
    const source = huddleSource(team);
    byKey.set(source.key, source);
  }
  if (!byKey.size) byKey.set(huddleSource(undefined).key, huddleSource(undefined));
  const sources = [...byKey.values()];
  if (redmine) sources.push({ key: REDMINE_KEY, label: redmineLabel(redmine, teams) });
  return sources;
}

/** The source a ticket timer's time belongs to, on a shift of `team`. */
export function sourceOfTicket(
  ticket: ShiftTicketSession | ShiftTicketAllocation,
  team: SourceTeam | undefined,
  sources: TimesheetSource[],
): TimesheetSource {
  if (goesToRedmine(ticket)) {
    return (
      sources.find((source) => source.key === REDMINE_KEY) ?? {
        key: REDMINE_KEY,
        label: FALLBACK_REDMINE_LABEL,
      }
    );
  }
  return huddleSource(team);
}

/**
 * The picks still among `sources`, or null (every source) when none or all of
 * them are: a source that left with a team change never keeps filtering.
 */
export function pickedAmong(
  chosen: ReadonlySet<string> | null,
  sources: TimesheetSource[],
): Set<string> | null {
  if (!chosen) return null;
  const kept = new Set(sources.filter((s) => chosen.has(s.key)).map((s) => s.key));
  return kept.size === 0 || kept.size === sources.length ? null : kept;
}

/**
 * The shifts with time on the picked sources, each keeping only those tickets.
 * `picked` null is every source: the shifts come back as they are.
 */
export function filterShiftsBySource(
  shifts: ClockEvent[],
  picked: ReadonlySet<string> | null,
  teams: SourceTeam[],
  sources: TimesheetSource[],
): ClockEvent[] {
  if (!picked) return shifts;
  const teamById = new Map(teams.map((team) => [team.id, team]));
  return shifts.flatMap((shift) => {
    const team = teamById.get(shift.teamId);
    const selected = (ticket: Ticket) => picked.has(sourceOfTicket(ticket, team, sources).key);
    const excluded = new Set<string>();
    const allocations = shift.ticketAllocations?.flatMap((ticket) => {
      if (!ticket.parts?.length) return selected(ticket) ? [ticket] : [];
      const parts = ticket.parts.filter(({ redmineIssueId }) =>
        selected({ ...ticket, redmineIssueId }),
      );
      if (!parts.length) {
        // The allocation accounts for the entire ticket. A raw reference
        // timer must not reappear as unreviewed time under another source.
        excluded.add(ticketKey(ticket));
        return [];
      }
      const redmineIssueId = parts.every((part) => part.redmineIssueId)
        ? parts[0].redmineIssueId
        : null;
      const allocatedSeconds = parts.reduce(
        (total, part) => total + part.reviewedSeconds + coveredSeconds(part.unreviewed),
        0,
      );
      return [{ ...ticket, parts, redmineIssueId, allocatedSeconds }];
    });
    const tickets = (shift.ticketSessions ?? []).filter(
      (ticket) => !excluded.has(ticketKey(ticket)) && selected(ticket),
    );
    return tickets.length || allocations?.length
      ? [{ ...shift, ticketSessions: tickets, ticketAllocations: allocations }]
      : [];
  });
}

/**
 * Reviewed minutes are already split. Merge the remaining intervals across
 * every ticket, including timers with no allocation, to count overlap once.
 */
export function ticketSeconds(shifts: ClockEvent[]): number {
  let reviewed = 0;
  const runs: TimeSpan[] = [];
  for (const shift of shifts) {
    const saved = new Set<string>();
    for (const share of shift.ticketAllocations ?? []) {
      saved.add(ticketKey(share));
      if (!share.parts?.length) {
        reviewed += share.allocatedSeconds;
        continue;
      }
      for (const part of share.parts) {
        reviewed += part.reviewedSeconds;
        runs.push(...part.unreviewed);
      }
    }
    for (const ticket of shift.ticketSessions ?? []) {
      if (ticket.durationSeconds == null || saved.has(ticketKey(ticket))) continue;
      runs.push({ start: ticket.startTime, end: ticket.startTime + ticket.durationSeconds * 1000 });
    }
  }
  return reviewed + coveredSeconds(runs);
}
