/**
 * TicketsPage — the unified ticket table at /app/tickets.
 *
 * Shows tickets from every registered source (TimeHuddle's own tickets, a
 * connected Redmine instance) in one table. Source is a column and a filter,
 * not a mode: there is no view switcher. See `sources/README.md`.
 *
 * This page owns TimeHuddle-specific mutations (create, edit, delete, status,
 * assignment); rows gate those controls on each source's capabilities.
 */
import {
  Button,
  Badge,
  ButtonGroup,
  useMediaQuery,
  cn,
  Alert,
  AlertDescription,
  Input,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Select,
  Spinner,
  Text,
  Textarea,
  useToast,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import { Binoculars, CheckCheck, Play, Plus, X } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ApiError,
  myBoardApi,
  redmineApi,
  teamApi,
  ticketApi,
  type RedmineIssue,
  type Team,
  type TeamMember,
  type Ticket,
} from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import { getDdpClient, ddpDocToTicket } from '../../lib/ddp';
import { isTeamMember } from '../../lib/organizationAccess';
import { useSession } from '../../lib/useSession';
import { useRunningTickets } from '../../lib/useRunningTickets';
import { useRefresh } from '../../lib/RefreshContext';
import { REDMINE_CHANGED, useRedmineStatus } from '../../lib/useRedmineStatus';
import { useQueryParam, useRouter } from '../../ui/router';
import { AppPage } from '../../ui/AppPage';
import { SegmentedSwitcher, type SegmentedOption } from '../../ui/SegmentedSwitcher';
import { UserRoundArrowLeft } from '../../ui/UserRoundArrowLeft';
import {
  collectAssignedOffBoard,
  STARTER_LIMIT,
  starterText,
  useAssignedNotice,
} from './assignedStarter';
import { boardText } from './boardStrings';
import { mergePinOrder, splitPinned } from './pinnedSections';
import { PRIORITY_OPTIONS } from './huddleTicketOptions';
import { TicketCreateModal } from './TicketCreateModal';
import { TicketListPanel } from './TicketListPanel';
import { ticketLinkText } from './link/ticketLinkStrings';
import { RedmineIssueEditModal } from './redmine/RedmineIssueEditModal';
import { RedmineSuggestions } from './redmine/RedmineSuggestions';
import {
  boardEntryKeys,
  huddleSource,
  invalidateRedmineCache,
  isOnBoard,
  linkedIssueKey,
  redmineSource,
  ticketKey,
  ticketRefOf,
  useUnifiedTickets,
  type UnifiedTicket,
} from './sources';
import { bulkStatusText, setTicketsClosed } from './bulkStatus';
import { removalText } from './ticketRemovalStrings';
import type { TicketTimerOutcome } from './startTicketTimer';
import { useBoardActions } from './useBoardActions';
import { useMeAssigneeKeys } from './useMeAssigneeKeys';
import { useMyBoardKeys } from './useMyBoardKeys';
import { useTicketStart } from '../timers/TicketStartProvider';
import { timerLabel } from '../timers/ticketTimerStrings';
import { useTicketTableView, type TicketTableView } from './useTicketTableView';
import { TodayPlanRowsProvider, todayPlanRows } from './todayPlanRows';
import { useSessionPlan } from '../clock/useSessionPlan';

// ─── Constants ────────────────────────────────────────────────────────────────

const STATUS_OPTIONS = [
  { value: 'open', label: 'Open' },
  { value: 'in-progress', label: 'In Progress' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'closed', label: 'Completed' },
  { value: 'reviewed', label: 'Reviewed' },
];

// The timesheet carries its own week of data and timers; load it when My Week opens.
const WorkWeek = React.lazy(() =>
  import('../timers/WorkWeek').then((m) => ({ default: m.WorkWeek })),
);

/** The two views' names and the empty board's pointer to the other one. */
const viewText = {
  myBoard: 'My Board',
  allSources: 'All Sources',
  myWeek: 'My Week',
  emptyBoardHint: 'Find tickets in All Sources and move them here.',
  emptyTeamNotice: 'Tickets from your other teams are hidden. Clear filters to include them.',
  browseAllSources: 'Browse All Sources',
  switcherLabel: 'Tickets view',
  newTicket: 'New Ticket',
  newTicketPrefix: 'New ',
  ticket: 'Ticket',
  select: 'Select',
  doneSelecting: 'Done',
};

type TicketsView = 'tickets' | 'my-board' | 'week';

/**
 * My Board first: it is the view the page opens on. All Sources is the lookup,
 * and My Week is the timesheet that was the Work page.
 */
const VIEW_OPTIONS: readonly SegmentedOption<TicketsView>[] = [
  { value: 'my-board', label: viewText.myBoard },
  {
    value: 'tickets',
    label: viewText.allSources,
    icon: <Binoculars className="h-4 w-4" aria-hidden="true" />,
    iconOnly: true,
  },
  { value: 'week', label: viewText.myWeek },
];

/**
 * Both views stay mounted once shown, so each keeps its filters, sort, page and selection
 * while the other is showing; the one not showing is only hidden.
 */
const viewPanelClass = (showing: boolean) =>
  `tickets-view-panel min-h-0 flex-1 flex-col gap-3 ${showing ? 'flex' : 'hidden'}`;

/** How long after a session ends its pins are read again, once the server has unpinned. */
const PINS_SETTLE_MS = 3000;

export const TicketsPage: React.FC = () => {
  const { user } = useSession();
  const userId = user?.id ?? null;
  const {
    teams: orgTeams,
    selectedTeam,
    selectedTeamId,
    teamsReady,
    selectedOrgId,
    organizations,
    activeClockEvent,
  } = useTeam();
  // An organization owner also sees the teams they haven't joined; the board is
  // for the teams they work in, so only those load and show tickets here.
  const teams = useMemo(
    () => orgTeams.filter((team) => isTeamMember(team, userId)),
    [orgTeams, userId],
  );

  // Named servers are the selected org's. A team carries its org's live; a viewer
  // in no team of the org still sees Redmine rows, so the org list backs it up.
  const sourcePrefixes =
    teams.find((t) => t.orgId === selectedOrgId)?.sourcePrefixes ??
    organizations.find((org) => org.id === selectedOrgId)?.sourcePrefixes;
  const { navigate, pathname } = useRouter();
  const toast = useToast();

  // Map from teamId → members for cross-team member lookups
  const [membersByTeam, setMembersByTeam] = useState<Map<string, TeamMember[]>>(new Map());

  // Timer state — which ticket has the open timer (shared overnight-safe hook).
  // Keyed by `${sourceId}:${id}`, not id: a Redmine issue #42 and a Huddle
  // ticket are different rows that can share neither state nor identity.
  const runningTickets = useRunningTickets(true).tickets;
  const runningTicketKeys = useMemo(() => runningTickets.map((t) => t.key), [runningTickets]);
  // Today's plan, as the Clock page shows it: each row says where it stands (M4).
  const { plan: sessionPlan, teamId: planTeamId, addTickets: addToPlan } = useSessionPlan();
  const planRows = useMemo(
    () => todayPlanRows(sessionPlan, runningTickets),
    [sessionPlan, runningTickets],
  );
  // Starts and stops (with the clock-in prompt and the toasts) live app-wide.
  const {
    start: startTimer,
    stop: stopTimer,
    startSession,
    busyKey: timerLoadingKey,
  } = useTicketStart();

  // Stable key derived from sorted team IDs — effects below only rerun when the
  // actual set of teams changes, not on every new array reference.
  const teamIdsKey = useMemo(
    () =>
      teams
        .map((t: Team) => t.id)
        .sort()
        .join(','),
    [teams],
  );

  // Rosters are reactive through TeamContext, so members are refetched when any
  // team's member/admin ids change, not on every team-document push.
  const rosterKey = useMemo(
    () =>
      teams
        .map((t: Team) => `${t.id}:${[...t.members, ...t.admins].sort().join(',')}`)
        .sort()
        .join('|'),
    [teams],
  );

  // Fetch members for all teams
  useEffect(() => {
    if (!rosterKey) return;
    void Promise.all(
      rosterKey.split('|').map(async (entry) => {
        const teamId = entry.slice(0, entry.indexOf(':'));
        try {
          const members = await teamApi.getMembers(teamId);
          return [teamId, members] as [string, TeamMember[]];
        } catch {
          return [teamId, []] as [string, TeamMember[]];
        }
      }),
    ).then((entries) => setMembersByTeam(new Map(entries)));
  }, [rosterKey]);

  // Flat deduplicated member list across all teams
  const allMembers = useMemo(() => {
    const seen = new Set<string>();
    const out: TeamMember[] = [];
    for (const members of membersByTeam.values()) {
      for (const m of members) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          out.push(m);
        }
      }
    }
    return out;
  }, [membersByTeam]);

  // Assignee name resolver (searches all members)
  const getAssigneeName = useCallback(
    (assignedTo: string | null) => {
      if (!assignedTo) return null;
      const member = allMembers.find((m) => m.id === assignedTo);
      return member ? member.name || member.email : null;
    },
    [allMembers],
  );

  // ── Unified ticket sources ──

  const sourceCtx = useMemo(
    () => ({
      userId,
      teams: teams.map((t: Team) => ({ id: t.id, name: t.name, ticketPrefix: t.ticketPrefix })),
      sourcePrefixes,
      resolveMemberName: getAssigneeName,
      membersKey: allMembers.map((m) => `${m.id}:${m.name || m.email}`).join('|'),
    }),
    [userId, teams, sourcePrefixes, getAssigneeName, allMembers],
  );

  const {
    tickets: allTickets,
    loading: ticketsLoading,
    errors: sourceErrors,
    refetch,
    setSourceItems,
  } = useUnifiedTickets(sourceCtx);

  // The Redmine list is cached per session, so a refetch after a Redmine write
  // must drop that cache or it would re-serve the pre-write rows.
  const refetchAfterRedmineWrite = useCallback(() => {
    invalidateRedmineCache();
    void refetch();
  }, [refetch]);

  // Pull-to-refresh handler — only while this page is the active route. It
  // stays mounted (hidden) behind other routes, so registering unconditionally
  // would hijack the visible page's refresh handler.
  //
  // Drops the Redmine cache: Redmine is the source most likely to have changed
  // behind the user's back. Announced as `tickets:refetch`, so everything on the
  // page reloads with the tickets, their logged time included (#916).
  const refreshPage = useCallback(() => {
    invalidateRedmineCache();
    window.dispatchEvent(new CustomEvent('tickets:refetch'));
  }, []);
  useRefresh(refreshPage, pathname === '/app/tickets');

  // Redmine issues are edited in their own dialog, under the user's personal
  // Redmine key. A new one is created with a ticket, in the New Ticket dialog.
  const [redmineEditIssueId, setRedmineEditIssueId] = useState<number | null>(null);

  // Links already covered by a Redmine fetch, read by the live feed below.
  const seenLinkKeys = React.useRef(new Set<string>());

  // Real-time updates via Meteor DDP (oplog-backed publication `tickets.byTeam`).
  // Any write to the shared Mongo (Fastify REST, Meteor methods, wormhole REST,
  // MCP agents) is pushed here automatically — no broadcast code on any server.
  //
  // This replaces only the `huddle` partition: other sources have their own
  // update paths and must not be touched by a Huddle push.
  useEffect(() => {
    if (!teamIdsKey || !userId) return;

    const teamIds = teamIdsKey.split(',');
    const ddp = getDdpClient();

    const offChange = ddp.onCollectionChange('tickets', () => {
      const liveDocs = ddp.docs('tickets').map(ddpDocToTicket);
      const items = liveDocs.map((doc) => huddleSource.toUnified(doc, sourceCtxRef.current));
      setSourceItems('huddle', items);

      // A teammate linked a ticket to an issue this page has not fetched: the
      // Redmine list must be read again for its status to show. Each link asks
      // once, so an issue this user cannot see does not refetch on every push.
      const unseen = items
        .map(linkedIssueKey)
        .filter((key): key is string => key !== null && !seenLinkKeys.current.has(key));
      if (unseen.length > 0) {
        unseen.forEach((key) => seenLinkKeys.current.add(key));
        refetchAfterRedmineWrite();
      }
    });
    const unsubscribe = ddp.subscribe('tickets.byTeam', [teamIds]);

    return () => {
      offChange();
      unsubscribe();
    };
  }, [teamIdsKey, userId, setSourceItems, refetchAfterRedmineWrite]);

  // Rebuilt, not added to: a link that was removed must ask again if it returns.
  useEffect(() => {
    seenLinkKeys.current = new Set(
      allTickets.map(linkedIssueKey).filter((key): key is string => key !== null),
    );
  }, [allTickets]);

  // Read inside the DDP callback so live pushes normalize against the current
  // team/member data without resubscribing every time that data changes.
  const sourceCtxRef = React.useRef(sourceCtx);
  sourceCtxRef.current = sourceCtx;

  // ── Real-time timer updates live inside useRunningTicket ──

  // Listen for external refetch requests (e.g., from CommandPalette or clock operations)
  useEffect(() => {
    const onRefetch = () => refetch();
    window.addEventListener('tickets:refetch', onRefetch);
    return () => window.removeEventListener('tickets:refetch', onRefetch);
  }, [refetch]);

  // Linking or unlinking a Redmine account in Settings. This page stays mounted
  // behind that route, so the event is the only thing that tells it to look
  // again — and the cached issue list has to go with it (#562). Bound to the
  // event rather than to the status value: an effect on the value would also
  // fire on first load, costing a wasted fetch and a row flicker at boot.
  useEffect(() => {
    const onRedmineChanged = () => refetchAfterRedmineWrite();
    window.addEventListener(REDMINE_CHANGED, onRedmineChanged);
    return () => window.removeEventListener(REDMINE_CHANGED, onRedmineChanged);
  }, [refetchAfterRedmineWrite]);

  // Mutation loading states
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [editSaving, setEditSaving] = useState(false);

  // Create state
  const [showCreate, setShowCreate] = useState(false);
  const [showNoTeamDialog, setShowNoTeamDialog] = useState(false);

  // My Board vs All Sources — same URL, local state only. My Board is where the
  // day's work is; All Sources is where more of it is looked up. My Week is in
  // the URL (`?view=week`, alongside its `?date=`) so old Work links land on it.
  const [viewParam, setViewParam] = useQueryParam('view', { mode: 'push' });
  const [listView, setListView] = useState<Exclude<TicketsView, 'week'>>('my-board');
  const activeView: TicketsView = viewParam === 'week' ? 'week' : listView;
  const setActiveView = (view: TicketsView) => {
    if (view === 'week') return setViewParam('week');
    setListView(view);
    if (viewParam) setViewParam(null);
  };
  // The All Sources list is a few hundred rows; render it from the first visit on,
  // not while the page is opening on My Board.
  const [allSourcesOpened, setAllSourcesOpened] = useState(false);
  if (activeView === 'tickets' && !allSourcesOpened) setAllSourcesOpened(true);
  // Rows carry no checkbox until Select asks for them, at every width.
  const [selecting, setSelecting] = useState(false);
  const switcherRef = React.useRef<HTMLDivElement>(null);
  // The empty board's button hides itself by switching views. Focus goes to
  // the option it selected, so a keyboard user is not dropped on the page body.
  const browseAllSources = useCallback(() => {
    setActiveView('tickets');
    requestAnimationFrame(() =>
      switcherRef.current
        ?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
        ?.focus(),
    );
  }, []);

  // My Board membership, as identity only. Emptied and reloaded when the
  // signed-in user changes: this page stays mounted, and opens on the board.
  const {
    boardKeys,
    pinnedKeys,
    setPinnedKeys,
    setBoardKeys,
    unavailableHuddleKeys,
    loadBoard,
    boardLoaded,
    boardKnown,
  } = useMyBoardKeys(userId);
  // Clocking out unpins what the plan checked off (M5, #887), wherever it
  // happened — the Clock page, or Pulse on the server — so read the pins again.
  // The session's end is published just before the server unpins, so once
  // more a moment later.
  const clockEventId = activeClockEvent?.id ?? null;
  const lastClockEventId = useRef(clockEventId);
  useEffect(() => {
    const ended = lastClockEventId.current && !clockEventId;
    lastClockEventId.current = clockEventId;
    if (!ended) return;
    loadBoard();
    const again = window.setTimeout(loadBoard, PINS_SETTLE_MS);
    return () => window.clearTimeout(again);
  }, [clockEventId, loadBoard]);
  // The board is the view the page opens on, so it must not say "empty" in
  // the moment before it knows what is on it.
  const boardLoading = ticketsLoading || !boardLoaded;
  // A board entry for a Redmine issue shows as the ticket linked to that issue.
  const boardTickets = useMemo(
    () => allTickets.filter((t) => isOnBoard(t, boardKeys)),
    [allTickets, boardKeys],
  );

  // Whether the user has linked a Redmine account, so the board can say *why*
  // its Redmine rows are missing instead of silently showing a short list.
  // `null` is "not known yet", which shows nothing — only `false` is a
  // confident "not connected".
  const redmineStatus = useRedmineStatus();
  const redmineConnected = redmineStatus === null ? null : redmineStatus.connected;
  const redmineBaseUrl = redmineStatus?.connected ? (redmineStatus.baseUrl ?? null) : null;

  // Superset lookup for resolving a selection key (Tickets or My Board tab)
  // back to its ticket, e.g. to gate the bulk Delete button.
  const ticketByKey = useMemo(() => new Map(allTickets.map((t) => [t.key, t])), [allTickets]);

  // The ticket carrying each Redmine issue in the selected team, the oldest
  // when there are several (#736). Timing or boarding the issue acts on it, so
  // a search suggestion reads as running or on the board when its carrier is.
  const carrierByIssueId = useMemo(() => {
    const carriers = new Map<string, UnifiedTicket>();
    for (const ticket of allTickets) {
      const issueId = ticket.linked?.sourceId === 'redmine' ? ticket.linked.id : null;
      if (!issueId || ticket.container?.id !== selectedTeamId) continue;
      const held = carriers.get(issueId);
      if (!held || (ticket.createdAt ?? '') < (held.createdAt ?? '')) carriers.set(issueId, ticket);
    }
    return carriers;
  }, [allTickets, selectedTeamId]);

  /**
   * Board entries with no ticket behind them. A board row is identity-only, so
   * it outlives the ticket it points at, which may have been deleted. Only
   * entries the server confirmed gone are offered for removal — never one that
   * merely failed to load.
   */
  const [removeUnavailableFailed, setRemoveUnavailableFailed] = useState(false);
  const unresolvedBoard = useMemo(() => {
    const linkedKeys = new Set(allTickets.map(linkedIssueKey));
    const missing = [...boardKeys].filter((key) => !ticketByKey.has(key) && !linkedKeys.has(key));
    if (ticketsLoading || missing.length === 0) return null;
    const removableKeys = missing.filter((key) => unavailableHuddleKeys.has(key));
    return {
      message:
        removableKeys.length > 0
          ? removalText.boardUnavailable(removableKeys.length)
          : removalText.boardNotLoaded(missing.length),
      removableKeys,
    };
  }, [boardKeys, allTickets, ticketByKey, ticketsLoading, unavailableHuddleKeys]);
  const unresolvedBoardNotice = unresolvedBoard?.message ?? null;

  // Filter/sort/paginate/select — one independent pipeline per tab.
  // Resolves the assignee filter's "Me" option across both id namespaces.
  const meKeys = useMeAssigneeKeys(redmineStatus);
  // The Tickets tab opens on the team the user is on; My Board is already theirs.
  const currentTeamContainers = useMemo(
    () => (selectedTeam ? [{ value: `huddle:${selectedTeam.id}`, label: selectedTeam.name }] : []),
    [selectedTeam],
  );
  const ticketsView = useTicketTableView(allTickets, meKeys, currentTeamContainers);
  const boardView = useTicketTableView(boardTickets, meKeys);

  // Leaving selection mode drops the selection: with the checkboxes gone there
  // would be no way to see, or undo, what was still ticked.
  const clearTicketsSelection = ticketsView.clearSelection;
  const clearBoardSelection = boardView.clearSelection;
  // A wide screen shows checkboxes without Select being pressed, so a row can
  // be ticked there with `selecting` off. Anything ticked keeps selection mode
  // on: narrowed to a phone, the checkboxes stay and the button reads Done.
  const hasSelection = ticketsView.selectedKeys.size + boardView.selectedKeys.size > 0;
  const selectionOn = selecting || hasSelection;
  const toggleSelecting = useCallback(() => {
    setSelecting(!selectionOn);
    clearTicketsSelection();
    clearBoardSelection();
  }, [selectionOn, clearTicketsSelection, clearBoardSelection]);

  // A selection belongs to the view it was made in, and to this visit to the
  // page: the page stays mounted while another route shows (`AppLayout`), so
  // leaving it must drop the selection as switching views does. Resizing keeps it.
  const selectionScope = `${activeView}|${pathname === '/app/tickets'}`;
  const lastSelectionScope = React.useRef(selectionScope);
  useEffect(() => {
    if (lastSelectionScope.current === selectionScope) return;
    lastSelectionScope.current = selectionScope;
    setSelecting(false);
    clearTicketsSelection();
    clearBoardSelection();
  }, [selectionScope, clearTicketsSelection, clearBoardSelection]);

  // The search is the exception: one bar sits above both tabs, so its text is
  // one value. It does not filter either table; its results are in its own
  // dropdown (#736c).
  const [searchQuery, setSearchQuery] = useState('');

  // On a phone the view switcher and the list's filter bar fold away while it's
  // scrolled down, so the list has the room; New ticket and the search stay.
  // They're back at the top, and while searching.
  // Fold past 48px, unfold under 8px: the list growing as they fold can't
  // flip it back.
  const phone = useMediaQuery('(max-width: 767px)');
  const [listScrolled, setListScrolled] = useState(false);
  const handleListScroll = useCallback((event: React.UIEvent) => {
    const list = (event.target as Element).closest?.('.row-list-scroll');
    if (!list) return;
    const top = (event.target as Element).scrollTop;
    setListScrolled((was) => (was ? top > 8 : top > 48));
  }, []);
  const headerFolded = phone && listScrolled && !searchQuery;
  // Another tab's list starts at its top.
  const [foldedFor, setFoldedFor] = useState(activeView);
  if (foldedFor !== activeView) {
    setFoldedFor(activeView);
    setListScrolled(false);
  }

  // Delete state — a list so the same confirm modal covers single-row (⋮ menu)
  // and bulk (action bar) delete without two code paths.
  const [deleteRequest, setDeleteRequest] = useState<{ huddleIds: string[] } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Edit modal state (creator only)
  const [editTicket, setEditTicket] = useState<Ticket | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editAssignees, setEditAssignees] = useState<string[]>([]);
  const [editPriority, setEditPriority] = useState('');

  // Change status modal (any team member)
  const [changeStatusTicket, setChangeStatusTicket] = useState<UnifiedTicket | null>(null);
  const [changeStatusValue, setChangeStatusValue] = useState('');
  const [changeStatusSaving, setChangeStatusSaving] = useState(false);

  // Member options for assignee select in the edit modal
  const memberOptions = useMemo(() => {
    const teamId = selectedTeamId ?? teams[0]?.id;
    const members = teamId ? (membersByTeam.get(teamId) ?? []) : [];
    return members.map((m) => ({ value: m.id, label: m.name || m.email }));
  }, [membersByTeam, selectedTeamId, teams]);

  // ── Handlers ──

  // ── Ticket timers (started from either table and Redmine suggestions) ──

  // The pins a session can start from: open, in the team being clocked into
  // (a plan post holds its own team's tickets only), in pin order, whatever
  // the board's filters show.
  const sessionPins = useMemo(
    () =>
      splitPinned(boardTickets, pinnedKeys).pinned.filter(
        (t) => !t.status.isClosed && t.sourceId === 'huddle' && t.container?.id === selectedTeamId,
      ),
    [boardTickets, pinnedKeys, selectedTeamId],
  );
  const beginSession = useCallback(() => {
    if (sessionPins.length === 0) return;
    startSession(sessionPins.map(({ sourceId, id }) => ({ sourceId, id })));
  }, [sessionPins, startSession]);

  const handleToggleTimer = useCallback(
    (ticket: UnifiedTicket): Promise<TicketTimerOutcome> => {
      const label = timerLabel(ticket.sourceId, ticket.id, ticket.title);
      // A bare issue is timed as the ticket carrying it (#736).
      const carrierKey =
        ticket.sourceId === 'redmine' ? (carrierByIssueId.get(ticket.id)?.key ?? null) : null;
      const runningTicket = runningTickets.find(
        (running) => running.key === ticket.key || running.key === carrierKey,
      );
      if (runningTicket) {
        return stopTimer({
          sessionId: runningTicket.sessionId,
          ticketKey: runningTicket.key,
          label,
        });
      }
      // Clocked out, this opens the clock-in prompt; a Redmine suggestion that
      // is not a table row yet is pinned into the table (`startTicketTimer`).
      return startTimer({
        kind: 'ticket',
        ticket,
        label,
        // An issue on the board is a table row for that alone, even before the
        // refetch that lists it: nothing to pin.
        onBoard: isOnBoard(ticket, boardKeys),
      });
    },
    [runningTickets, startTimer, stopTimer, boardKeys, carrierByIssueId],
  );

  // A suggestion is a Redmine issue, not yet a table row: shape it the way the
  // table would, so it goes through the same start/stop and clock-in path.
  const handleSuggestionTimer = useCallback(
    (issue: RedmineIssue) =>
      handleToggleTimer(redmineSource.toUnified({ issue, baseUrl: redmineBaseUrl }, sourceCtx)),
    [handleToggleTimer, redmineBaseUrl, sourceCtx],
  );

  // A ticket a typed ID found may not be loaded here (another team, or past
  // the list), so it is shaped the same way and timed through the same path.
  const handleFoundTicketTimer = useCallback(
    (ticket: Ticket) => handleToggleTimer(huddleSource.toUnified(ticket, sourceCtx)),
    [handleToggleTimer, sourceCtx],
  );

  // A suggestion reads as running only when the ticket running is its carrier
  // in the selected team: that is the ticket its Stop acts on (#736).
  const runningRedmineIssueIds = useMemo(
    () =>
      runningTickets.flatMap((running) => {
        if (running.source === 'redmine') return [Number(running.id)];
        const linked = ticketByKey.get(running.key)?.linked;
        return linked?.sourceId === 'redmine' &&
          carrierByIssueId.get(linked.id)?.key === running.key
          ? [Number(linked.id)]
          : [];
      }),
    [runningTickets, ticketByKey, carrierByIssueId],
  );

  const startCreate = useCallback(() => {
    if (!selectedTeam) {
      setShowNoTeamDialog(true);
      return;
    }
    setShowCreate(true);
  }, [selectedTeam]);

  // The list only carries the normalized shape, so fetch the full ticket the
  // edit form needs (description, assignees) when the modal actually opens.
  const openEditModal = useCallback(async (unified: UnifiedTicket) => {
    if (!unified.capabilities.edit) return;
    const ticket = await ticketApi.getTicket(unified.id);
    setEditTicket(ticket);
    setEditTitle(ticket.title);
    setEditDescription(ticket.description || '');
    setEditAssignees(ticket.assignedTo ?? []);
    setEditPriority(ticket.priority || 'none');
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editTicket || !editTitle.trim()) return;
    setEditSaving(true);
    try {
      await ticketApi.updateTicket(editTicket.id, {
        title: editTitle.trim(),
        description: editDescription.trim() || undefined,
      });
      const currentAssignees = editTicket.assignedTo ?? [];
      const hasChanged =
        editAssignees.length !== currentAssignees.length ||
        !editAssignees.every((id) => currentAssignees.includes(id));
      if (hasChanged) {
        await ticketApi.assignTicket(editTicket.id, editAssignees);
      }
      if (editPriority !== (editTicket.priority || 'none')) {
        await ticketApi.updateStatusPriority(editTicket.id, {
          priority: editPriority,
        });
      }
      setEditTicket(null);
      void refetch();
    } catch (err) {
      // E.g. a linked ticket someone is timing: the server says whose timer it is.
      toast.error(err instanceof ApiError && err.message ? err.message : ticketLinkText.saveFailed);
    } finally {
      setEditSaving(false);
    }
  }, [editTicket, editTitle, editDescription, editAssignees, editPriority, refetch, toast]);

  // A Redmine status change goes through the edit dialog: its choices are the
  // transitions Redmine's workflow allows, not Huddle's fixed status list.
  const handleChangeStatusRequest = useCallback((t: UnifiedTicket) => {
    // A linked ticket shows its Redmine issue's status, so that is the status
    // to change. A viewer who cannot read the issue changes the ticket's own.
    if (t.linked?.status) {
      setRedmineEditIssueId(Number(t.linked.id));
      return;
    }
    setChangeStatusTicket(t);
    setChangeStatusValue(t.status.native || 'open');
  }, []);

  const handleSaveStatus = useCallback(async () => {
    if (!changeStatusTicket || !changeStatusValue) return;
    setChangeStatusSaving(true);
    try {
      await ticketApi.updateStatusPriority(changeStatusTicket.id, { status: changeStatusValue });
      setChangeStatusTicket(null);
      void refetch();
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : ticketLinkText.saveFailed);
    } finally {
      setChangeStatusSaving(false);
    }
  }, [changeStatusTicket, changeStatusValue, refetch, toast]);

  const requestDelete = useCallback((tickets: UnifiedTicket[]) => {
    setDeleteError(null);
    setDeleteRequest({
      huddleIds: tickets.filter((t) => t.sourceId === 'huddle').map((t) => t.id),
    });
  }, []);

  const closeDeleteDialog = useCallback(() => setDeleteRequest(null), []);

  const handleDelete = useCallback(async () => {
    if (!deleteRequest) return;
    const { huddleIds } = deleteRequest;
    setDeleteLoading(true);
    setDeleteError(null);
    // A deleted ticket leaves its board entries behind.
    const huddleBoardRefs = huddleIds
      .filter((id) => boardKeys.has(`huddle:${id}`))
      .map((id) => ({ sourceId: 'huddle', ticketId: id }));
    let failed: boolean;
    try {
      const results = await Promise.allSettled([
        ...huddleIds.map((id) => ticketApi.deleteTicket(id)),
        ...(huddleBoardRefs.length ? [myBoardApi.removeMany(huddleBoardRefs)] : []),
      ]);
      failed = results.some((r) => r.status === 'rejected');
    } finally {
      setDeleteLoading(false);
    }
    void refetch();
    loadBoard();
    ticketsView.clearSelection();
    boardView.clearSelection();
    if (failed) {
      setDeleteError(removalText.deleteFailed);
      return;
    }
    setDeleteRequest(null);
  }, [deleteRequest, boardKeys, refetch, loadBoard, ticketsView, boardView]);

  /** Drop the board entries the server confirmed point at nothing. */
  const handleRemoveUnavailable = useCallback(() => {
    const refs = (unresolvedBoard?.removableKeys ?? []).map(ticketRefOf);
    if (!refs.length) return;
    setRemoveUnavailableFailed(false);
    void myBoardApi
      .removeMany(refs)
      .then(loadBoard)
      .catch(() => setRemoveUnavailableFailed(true));
  }, [unresolvedBoard, loadBoard]);

  // Ticket is eligible for the caller to delete — the same gate the row's ⋮
  // menu already applies (`capabilities.delete && isCreator`).
  const canDelete = useCallback(
    (ticket: UnifiedTicket) => ticket.capabilities.delete && ticket.createdBy?.id === userId,
    [userId],
  );

  // The bulk Delete button is disabled unless every currently selected
  // ticket (on whichever tab) is eligible.
  const canDeleteSelection = useCallback(
    (selectedKeys: Set<string>) =>
      selectedKeys.size > 0 &&
      [...selectedKeys].every((key) => {
        const ticket = ticketByKey.get(key);
        return !!ticket && canDelete(ticket);
      }),
    [ticketByKey, canDelete],
  );

  const handleBulkDeleteRequest = useCallback(
    (selectedKeys: Set<string>) => {
      requestDelete(
        [...selectedKeys].map((key) => ticketByKey.get(key)).filter((t): t is UnifiedTicket => !!t),
      );
    },
    [ticketByKey, requestDelete],
  );

  const [statusLoading, setStatusLoading] = useState(false);
  const handleBulkSetClosed = useCallback(
    async (view: TicketTableView, close: boolean) => {
      const tickets = [...view.selectedKeys]
        .map((key) => ticketByKey.get(key))
        .filter((t): t is UnifiedTicket => !!t);
      setStatusLoading(true);
      const failed = await setTicketsClosed(tickets, close).finally(() => setStatusLoading(false));
      refetchAfterRedmineWrite();
      loadBoard();
      view.clearSelection();
      if (failed) toast.error(bulkStatusText.failed(failed, close));
    },
    [ticketByKey, refetchAfterRedmineWrite, loadBoard, toast],
  );

  // The writes tell every board reader to look again (`useBoardActions`); the
  // board shown here is updated at once rather than after that read.
  const boardActions = useBoardActions();

  /**
   * Put rows on My Board. Resolves to what was added (see `BoardAdd`), or null;
   * a failure is toasted. A Redmine issue goes on as the ticket carrying it in
   * the selected team (#736), so with no team selected the team dialog opens
   * instead.
   */
  const addToBoard = useCallback(
    async (keys: string[]) => {
      if (!selectedTeam && keys.some((key) => ticketRefOf(key).sourceId === 'redmine')) {
        setShowNoTeamDialog(true);
        return null;
      }
      const result = await boardActions.add(keys);
      if (result) setBoardKeys((prev) => new Set([...prev, ...result.added]));
      return result;
    },
    [boardActions, setBoardKeys, selectedTeam],
  );

  /** Take rows off My Board; `undoLabel` as in `useBoardActions`. */
  const removeFromBoard = useCallback(
    (keys: string[], undoLabel?: string) =>
      boardActions.remove(keys, undoLabel).then((removed) => {
        if (removed) {
          setBoardKeys((prev) => {
            const next = new Set(prev);
            for (const key of keys) next.delete(key);
            return next;
          });
        }
        return removed;
      }),
    [boardActions, setBoardKeys],
  );

  // A suggestion's board button, for an issue that may not be a table row yet.
  // An issue counts as on the board through its own entry, or its carrier's (#736).
  const boardRedmineIssueIds = useMemo(
    () =>
      new Set([
        ...[...boardKeys]
          .map(ticketRefOf)
          .filter((ref) => ref.sourceId === 'redmine')
          .map((ref) => Number(ref.ticketId)),
        ...[...carrierByIssueId]
          .filter(([, carrier]) => isOnBoard(carrier, boardKeys))
          .map(([issueId]) => Number(issueId)),
      ]),
    [boardKeys, carrierByIssueId],
  );
  const handleSuggestionBoard = useCallback(
    (issue: RedmineIssue) => {
      const key = ticketKey('redmine', String(issue.id));
      const carrier = carrierByIssueId.get(String(issue.id));
      const entryKeys = [
        ...(boardKeys.has(key) ? [key] : []),
        ...(carrier ? boardEntryKeys(carrier, boardKeys) : []),
      ];
      return entryKeys.length > 0
        ? removeFromBoard([...new Set(entryKeys)], timerLabel('redmine', String(issue.id)))
        : addToBoard([key]);
    },
    [boardKeys, carrierByIssueId, addToBoard, removeFromBoard],
  );

  // A GitHub search result, which acts through the ticket carrying its address.
  const handleFoundTicketBoard = useCallback(
    (ticket: Ticket) => {
      const key = ticketKey('huddle', ticket.id);
      return boardKeys.has(key)
        ? removeFromBoard([key], timerLabel('huddle', ticket.id, ticket.title))
        : addToBoard([key]);
    },
    [boardKeys, addToBoard, removeFromBoard],
  );

  // One row's board button: on puts it there, off takes it away again.
  const [boardLoadingKey, setBoardLoadingKey] = useState<string | null>(null);
  const handleToggleBoard = useCallback(
    (ticket: UnifiedTicket) => {
      const entryKeys = boardEntryKeys(ticket, boardKeys);
      setBoardLoadingKey(ticket.key);
      void (
        entryKeys.length > 0
          ? removeFromBoard(entryKeys, timerLabel(ticket.sourceId, ticket.id, ticket.title))
          : addToBoard([ticket.key])
      ).finally(() => setBoardLoadingKey(null));
    },
    [boardKeys, addToBoard, removeFromBoard],
  );

  // Pin saves go one at a time: two in flight could each read the old order
  // on the server and together leave an order neither asked for. The board
  // reloads once the last one settles: a reload between them would replace
  // the pins shown, edits still waiting included, with a partial list.
  const pinWritesRef = useRef<Promise<unknown>>(Promise.resolve());
  const pinWritesPending = useRef(0);
  const queuePinWrite = useCallback(
    <T,>(write: () => Promise<T>): Promise<T> => {
      pinWritesPending.current += 1;
      const done = pinWritesRef.current.then(write).finally(() => {
        pinWritesPending.current -= 1;
        if (pinWritesPending.current === 0) loadBoard();
      });
      pinWritesRef.current = done.catch(() => {});
      return done;
    },
    [loadBoard],
  );

  // While clocked in, a new pin joins today's plan (#886): the open Huddle
  // tickets of the session's team, since a plan holds its own team's only.
  const addPinsToPlan = useCallback(
    (tickets: UnifiedTicket[]) => {
      if (!planTeamId) return;
      const ids = tickets
        .filter(
          (t) => t.sourceId === 'huddle' && !t.status.isClosed && t.container?.id === planTeamId,
        )
        .map((t) => t.id);
      if (!ids.length) return;
      addToPlan(ids).catch(() => toast.error(boardText.addToPlanFailed));
    },
    [planTeamId, addToPlan, toast],
  );

  // One row's Pin / Unpin (#884). A pin new to the list goes after the others.
  const handleTogglePin = useCallback(
    (ticket: UnifiedTicket) => {
      const entryKeys = boardEntryKeys(ticket, boardKeys);
      const pinnedEntries = entryKeys.filter((key) => pinnedKeys.includes(key));
      const unpinning = pinnedEntries.length > 0;
      if (!unpinning && entryKeys.length === 0) return;
      setBoardLoadingKey(ticket.key);
      // Shown at once, so a drag right after it starts from this pin list.
      setPinnedKeys(
        unpinning
          ? pinnedKeys.filter((key) => !pinnedEntries.includes(key))
          : [...pinnedKeys, entryKeys[0]],
      );
      void queuePinWrite<unknown>(() =>
        unpinning
          ? Promise.all(pinnedEntries.map((key) => myBoardApi.unpin(ticketRefOf(key))))
          : myBoardApi.pin(ticketRefOf(entryKeys[0])),
      )
        .catch(() => toast.error(unpinning ? boardText.unpinFailed : boardText.pinFailed))
        .finally(() => setBoardLoadingKey(null));
      if (!unpinning) addPinsToPlan([ticket]);
    },
    [boardKeys, pinnedKeys, setPinnedKeys, toast, queuePinWrite, addPinsToPlan],
  );

  // A drag into, within or out of Pinned saves the whole pin list in its new
  // order, shown at once and put back from the server (the reload once the
  // saves settle) if the save fails.
  const handleReorderPins = useCallback(
    (before: UnifiedTicket[], after: UnifiedTicket[]) => {
      const pinnedOf = (ticket: UnifiedTicket) =>
        boardEntryKeys(ticket, boardKeys).filter((key) => pinnedKeys.includes(key));
      const keysOf = (ticket: UnifiedTicket) => {
        const pinned = pinnedOf(ticket);
        return pinned.length ? pinned : boardEntryKeys(ticket, boardKeys).slice(0, 1);
      };
      const next = mergePinOrder(pinnedKeys, before.flatMap(pinnedOf), after.flatMap(keysOf));
      if (next.join() === pinnedKeys.join()) return;
      setPinnedKeys(next);
      void queuePinWrite(() => myBoardApi.setPins(next.map(ticketRefOf))).catch(() =>
        toast.error(boardText.reorderFailed),
      );
      const newlyPinned = (ticket: UnifiedTicket) =>
        keysOf(ticket).some((key) => next.includes(key) && !pinnedKeys.includes(key));
      addPinsToPlan(after.filter(newlyPinned));
    },
    [boardKeys, pinnedKeys, setPinnedKeys, toast, queuePinWrite, addPinsToPlan],
  );

  // Clocked out with pins, Start session (or the first pin's ▶) writes them
  // all into today's plan and starts the first once the user clocks in.
  // Mid-session pins join today's plan instead (addPinsToPlan).
  // During a session, Pinned's heading shows it's in progress instead: a
  // slow green pulse while you work, still while on a break.
  const isPaused = !!activeClockEvent?.isPaused;
  const sessionAction = activeClockEvent ? (
    <Badge
      variant="secondary"
      size="sm"
      role="status"
      className="session-indicator inline-flex items-center gap-1.5 rounded-full"
    >
      <span
        aria-hidden="true"
        className={cn(
          'session-dot h-2 w-2 shrink-0 rounded-full',
          isPaused
            ? 'bg-muted-foreground'
            : 'bg-success animate-[pulse_1.5s_ease-in-out_infinite] motion-reduce:animate-none',
        )}
      />
      {isPaused ? boardText.onBreak : boardText.inProgress}
    </Badge>
  ) : sessionPins.length > 0 ? (
    <Button
      size="sm"
      className="rounded-full"
      leftIcon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
      aria-label={boardText.startSessionLabel(sessionPins.length)}
      onClick={beginSession}
    >
      {boardText.startSession}
    </Button>
  ) : null;

  const handleMoveToBoard = useCallback(() => {
    void addToBoard([...ticketsView.selectedKeys]).then(
      (added) => added && ticketsView.clearSelection(),
    );
  }, [addToBoard, ticketsView]);

  // ── First fill of an empty board ──
  const assignedNotice = useAssignedNotice(userId);
  const { show: showAssignedNotice, dismiss: dismissAssignedNotice } = assignedNotice;
  // How many assigned issues the last fill left off the board; null when not
  // known, as after a reload (the notice itself is remembered, the count not).
  const [assignedRemaining, setAssignedRemaining] = useState<number | null>(null);
  // Issues a fill added whose carriers haven't shown up on the board yet. Each
  // leaves once its ticket is on the board: from then on the board answers, so
  // taking the ticket off makes the issue addable again.
  const assignedAddedRef = React.useRef(new Set<number>());
  const boardIssueIdsRef = React.useRef(boardRedmineIssueIds);
  const pruneAssignedAdded = useCallback(() => {
    const pending = assignedAddedRef.current;
    for (const id of pending) if (boardIssueIdsRef.current.has(id)) pending.delete(id);
  }, []);
  // On every change of the board, so an issue added then taken off before the
  // next fill isn't still held back by it.
  useEffect(() => {
    boardIssueIdsRef.current = boardRedmineIssueIds;
    pruneAssignedAdded();
  }, [boardRedmineIssueIds, pruneAssignedAdded]);
  useEffect(() => {
    setAssignedRemaining(null);
    assignedAddedRef.current = new Set();
  }, [userId]);
  const [gettingAssigned, setGettingAssigned] = useState(false);
  // For the first fill only: once the board holds anything, more is added by
  // searching or from All Sources.
  // Only for a board known to be empty: after a failed read it merely looks so.
  // Offered whenever Redmine is connected: the button asks Redmine itself, so
  // it can bring back issues the table no longer lists (#736).
  const offerAssigned = boardKnown && boardKeys.size === 0 && redmineConnected === true;

  /**
   * Put the next few assigned issues on the board: the empty board's button and
   * the notice's "Add more" both. Redmine is asked each time, a page of 100 at
   * a time, until there are enough off the board or the list ends, so the count
   * the notice shows is of what Redmine still has off the board.
   */
  const handleGetAssigned = useCallback(async () => {
    setGettingAssigned(true);
    try {
      const pending = assignedAddedRef.current;
      const { offBoard, nextOffset } = await collectAssignedOffBoard(
        (offset) => redmineApi.issues.assignedIds(offset),
        (id) => !boardRedmineIssueIds.has(id) && !pending.has(id),
      );
      if (offBoard.length === 0) {
        toast.info(starterText.noneAssigned);
        dismissAssignedNotice();
        return;
      }
      const batch = offBoard.slice(0, STARTER_LIMIT);
      // Each goes on as the ticket carrying it (`addToBoard`), new if need be.
      const result = await addToBoard(batch.map((id) => ticketKey('redmine', String(id))));
      if (!result) return;
      // Only the ones that made it: a failed one stays to be added again.
      for (const key of result.requested) pending.add(Number(ticketRefOf(key).ticketId));
      // The board may have caught up while they were being added.
      pruneAssignedAdded();
      const leftOver = offBoard.length - result.requested.length;
      // An unread page may hold more, so the count is only known at the end.
      setAssignedRemaining(nextOffset === null ? leftOver : null);
      if (leftOver > 0 || nextOffset !== null) showAssignedNotice();
      else dismissAssignedNotice();
    } catch {
      toast.error(starterText.fetchFailed);
    } finally {
      setGettingAssigned(false);
    }
  }, [
    boardRedmineIssueIds,
    addToBoard,
    pruneAssignedAdded,
    showAssignedNotice,
    dismissAssignedNotice,
    toast,
  ]);
  const nextAssignedCount = Math.min(assignedRemaining ?? STARTER_LIMIT, STARTER_LIMIT);

  const handleRemoveFromBoard = useCallback(() => {
    // A ticket can be on the board through the issue it is linked to; taking
    // the ticket off has to take that entry off too.
    const keys = [...boardView.selectedKeys].flatMap((key) => {
      const ticket = ticketByKey.get(key);
      return ticket ? boardEntryKeys(ticket, boardKeys) : [key];
    });
    void removeFromBoard(keys).then((removed) => removed && boardView.clearSelection());
  }, [boardView, ticketByKey, boardKeys, removeFromBoard]);

  const noFocusRingClass =
    'ring-0 focus:ring-0 focus-visible:ring-0 focus:outline-none focus-visible:outline-none focus:border-blue-300 focus-visible:border-blue-300';

  const newTicketButton = (
    <Button
      variant="primary"
      size="sm"
      leftIcon={<Plus className="h-4 w-4" aria-hidden="true" />}
      // Teams arrive asynchronously, so selectedTeam is null on first
      // paint even for users who have one. Without this guard an early
      // click reports "No team available" to a user who has a team.
      disabled={!teamsReady}
      onClick={startCreate}
      // The label shortens to "Ticket" on a phone, where the search bar needs
      // the width; the name stays whole for assistive tech.
      aria-label={viewText.newTicket}
      className="shrink-0 rounded-lg"
    >
      <span className="max-sm:hidden">{viewText.newTicketPrefix}</span>
      {viewText.ticket}
    </Button>
  );

  // What both tabs' lists share; each tab adds its own view and labels.
  const sharedListProps = {
    selecting: selectionOn,
    headerFolded,
    errors: sourceErrors,
    isCreator: (t: UnifiedTicket) => t.createdBy?.id === userId,
    runningTicketKeys,
    timerLoadingKey,
    onToggleTimer: handleToggleTimer,
    isOnBoard: (t: UnifiedTicket) => isOnBoard(t, boardKeys),
    boardKnown,
    boardLoadingKey,
    onToggleBoard: handleToggleBoard,
    onEditRequest: (t: UnifiedTicket) => void openEditModal(t),
    onDeleteRequest: (t: UnifiedTicket) => requestDelete([t]),
    onChangeStatusRequest: handleChangeStatusRequest,
  };

  return (
    <AppPage fill width="full">
      <TodayPlanRowsProvider value={planRows}>
        <h1 className="sr-only">Tickets</h1>

        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div
            className="tickets-views flex min-h-0 flex-1 flex-col"
            onScrollCapture={handleListScroll}
          >
            <div
              ref={switcherRef}
              inert={headerFolded}
              className={cn(
                'tickets-view-switcher flex shrink-0 items-center justify-between gap-2 overflow-hidden transition-[max-height,opacity,margin] duration-200 motion-reduce:transition-none',
                headerFolded ? 'mb-0 max-h-0 opacity-0' : 'mb-1.5 max-h-16 opacity-100',
              )}
            >
              <SegmentedSwitcher
                name="tickets-view"
                label={viewText.switcherLabel}
                hideLabel
                compact
                options={VIEW_OPTIONS}
                value={activeView}
                onValueChange={setActiveView}
              />
              {activeView !== 'week' && (
                <Button
                  variant={selectionOn ? 'primary' : 'secondary'}
                  size="sm"
                  aria-pressed={selectionOn}
                  rightIcon={<CheckCheck className="h-4 w-4" aria-hidden="true" />}
                  onClick={toggleSelecting}
                  className="tickets-select-toggle shrink-0 rounded-lg md:hidden"
                >
                  {selectionOn ? viewText.doneSelecting : viewText.select}
                </Button>
              )}
            </div>

            {/* One toolbar for both ticket lists: it stays put when the tab changes.
              My Week is a timesheet, so it has none. */}
            {activeView !== 'week' && (
              <div className="tickets-toolbar sticky top-0 z-20 -mx-4 mb-3 flex shrink-0 items-center gap-2 border-b border-neutral-200 bg-neutral-50/95 px-4 py-2 backdrop-blur supports-backdrop-filter:bg-neutral-50/80 dark:border-neutral-800 dark:bg-neutral-950/95 dark:supports-backdrop-filter:bg-neutral-950/80 md:static md:z-auto md:mx-0 md:border-0 md:bg-transparent md:px-0 md:py-0">
                {newTicketButton}

                <RedmineSuggestions
                  userId={userId}
                  query={searchQuery}
                  onQueryChange={setSearchQuery}
                  baseUrl={redmineBaseUrl}
                  sourcePrefixes={sourcePrefixes}
                  runningIssueIds={runningRedmineIssueIds}
                  onToggleTimer={handleSuggestionTimer}
                  runningTicketKeys={runningTicketKeys}
                  onToggleTicketTimer={handleFoundTicketTimer}
                  boardIssueIds={boardRedmineIssueIds}
                  boardKnown={boardKnown}
                  onToggleBoard={handleSuggestionBoard}
                  boardKeys={boardKeys}
                  onToggleTicketBoard={handleFoundTicketBoard}
                  inputClassName={`ps-8 rounded-lg ${noFocusRingClass}`}
                />
              </div>
            )}

            {/* ── My Week tab ── */}
            {activeView === 'week' && (
              <section
                aria-label={viewText.myWeek}
                className="tickets-week-panel min-h-0 flex-1 overflow-y-auto"
              >
                <React.Suspense
                  fallback={
                    <div className="flex justify-center py-12">
                      <Spinner size="md" />
                    </div>
                  }
                >
                  <WorkWeek />
                </React.Suspense>
              </section>
            )}

            {/* ── All Sources tab ── */}
            {allSourcesOpened && (
              <section
                aria-label={viewText.allSources}
                className={viewPanelClass(activeView === 'tickets')}
              >
                <TicketListPanel
                  {...sharedListProps}
                  view={ticketsView}
                  loading={ticketsLoading}
                  canDeleteSelected={canDeleteSelection(ticketsView.selectedKeys)}
                  onBulkDelete={() => handleBulkDeleteRequest(ticketsView.selectedKeys)}
                  statusLoading={statusLoading}
                  onSetClosed={(close) => void handleBulkSetClosed(ticketsView, close)}
                  primaryLabel="Move to My Board"
                  onPrimaryAction={handleMoveToBoard}
                  emptyText={{
                    open: 'No open tickets',
                    closed: 'No closed tickets',
                    hint: 'Create one to get started.',
                  }}
                  emptyNotice={
                    ticketsView.filters.containers.length ? viewText.emptyTeamNotice : null
                  }
                />
              </section>
            )}

            {/* ── My Board tab ── */}
            <section
              aria-label={viewText.myBoard}
              className={viewPanelClass(activeView === 'my-board')}
            >
              <TicketListPanel
                {...sharedListProps}
                view={boardView}
                pinnedKeys={pinnedKeys}
                onTogglePin={handleTogglePin}
                onPinsReorder={handleReorderPins}
                pinnedAction={sessionAction}
                loading={boardLoading}
                hideBoardButton
                // Unresolvable board entries, announced politely.
                afterBulkBar={
                  <>
                    {boardKnown && assignedNotice.open && (
                      <div
                        role="status"
                        className="board-assigned-notice flex flex-wrap items-center gap-x-2 gap-y-1"
                      >
                        <Text size="xs" variant="muted">
                          {assignedRemaining === null
                            ? starterText.moreAssignedUncounted
                            : starterText.moreAssigned(assignedRemaining)}
                        </Text>
                        {/* The link stays with the sentence; Dismiss goes to the far end. */}
                        <ButtonGroup split className="board-assigned-notice-actions flex-1">
                          <Button
                            variant="link"
                            size="sm"
                            className="h-auto p-0 text-xs"
                            isLoading={gettingAssigned}
                            loadingText={starterText.getting}
                            onClick={() => void handleGetAssigned()}
                            aria-label={starterText.addMoreLabel(nextAssignedCount)}
                          >
                            {starterText.addMore(nextAssignedCount)}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            onClick={assignedNotice.dismiss}
                            aria-label={starterText.dismiss}
                          >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </ButtonGroup>
                      </div>
                    )}
                    <div
                      role="status"
                      aria-live="polite"
                      className="board-unresolved-notice flex flex-wrap items-center gap-2 empty:hidden"
                    >
                      {unresolvedBoard && (
                        <>
                          <Text size="xs" variant="muted">
                            {unresolvedBoard.message}
                          </Text>
                          {removeUnavailableFailed && (
                            <Text size="xs" variant="destructive">
                              {removalText.removeUnavailableFailed}
                            </Text>
                          )}
                          {unresolvedBoard.removableKeys.length > 0 && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={handleRemoveUnavailable}
                              aria-label={removalText.removeUnavailableLabel(
                                unresolvedBoard.removableKeys.length,
                              )}
                            >
                              {removalText.removeUnavailable}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </>
                }
                canDeleteSelected={canDeleteSelection(boardView.selectedKeys)}
                onBulkDelete={() => handleBulkDeleteRequest(boardView.selectedKeys)}
                statusLoading={statusLoading}
                onSetClosed={(close) => void handleBulkSetClosed(boardView, close)}
                primaryLabel="Remove from My Board"
                onPrimaryAction={handleRemoveFromBoard}
                emptyText={{
                  open: 'Your board is empty',
                  closed: 'No closed tickets on your board',
                  hint: viewText.emptyBoardHint,
                }}
                // Wraps on a phone, where the two labels do not fit one row.
                emptyAction={
                  <ButtonGroup className="empty-board-actions max-w-full flex-wrap justify-center gap-2">
                    {offerAssigned && (
                      <Button
                        variant="primary"
                        size="sm"
                        leftIcon={<UserRoundArrowLeft className="h-4 w-4" aria-hidden="true" />}
                        isLoading={gettingAssigned}
                        loadingText={starterText.getting}
                        onClick={() => void handleGetAssigned()}
                      >
                        {starterText.getAssigned}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      leftIcon={<Binoculars className="h-4 w-4" aria-hidden="true" />}
                      onClick={browseAllSources}
                    >
                      {viewText.browseAllSources}
                    </Button>
                  </ButtonGroup>
                }
                emptyNotice={unresolvedBoardNotice}
              />
            </section>
          </div>

          {/* Edit ticket modal (creator only) */}
          <AppModal open={!!editTicket} onOpenChange={(open) => !open && setEditTicket(null)}>
            <ModalHeader>
              <ModalTitle>Edit Ticket</ModalTitle>
              <ModalClose />
            </ModalHeader>
            <ModalBody>
              <div className="space-y-4">
                <Input
                  label="Title"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className={noFocusRingClass}
                  autoFocus
                />
                <Textarea
                  label="Description"
                  placeholder="Add a description…"
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  className={noFocusRingClass}
                  autoResize
                  rows={3}
                />
                <div>
                  <label className="mb-2 block text-sm font-medium">Assignees</label>
                  <div className="max-h-48 space-y-2 overflow-y-auto rounded-md border border-neutral-200 p-3 dark:border-neutral-700">
                    {memberOptions.map((option) => (
                      <label
                        key={option.value}
                        className="flex items-center gap-2 cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800 p-1 rounded"
                      >
                        <input
                          type="checkbox"
                          checked={editAssignees.includes(option.value)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setEditAssignees([...editAssignees, option.value]);
                            } else {
                              setEditAssignees(editAssignees.filter((id) => id !== option.value));
                            }
                          }}
                          className="h-4 w-4 rounded border-neutral-300 text-primary focus:ring-primary"
                        />
                        <span className="text-sm">{option.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <Select
                  label="Priority"
                  options={PRIORITY_OPTIONS}
                  value={editPriority || 'none'}
                  onValueChange={setEditPriority}
                />
              </div>
            </ModalBody>
            <ModalFooter>
              <Button variant="outline" onClick={() => setEditTicket(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={handleSaveEdit}
                isLoading={editSaving}
                loadingText="Saving…"
                disabled={!editTitle.trim()}
              >
                Save
              </Button>
            </ModalFooter>
          </AppModal>

          {/* Change Status modal */}
          <AppModal
            open={!!changeStatusTicket}
            onOpenChange={(open) => !open && setChangeStatusTicket(null)}
            size="sm"
          >
            <ModalHeader>
              <ModalTitle>Change Status</ModalTitle>
              <ModalClose />
            </ModalHeader>
            <ModalBody>
              <Select
                label="Status"
                options={STATUS_OPTIONS}
                value={changeStatusValue}
                onValueChange={setChangeStatusValue}
              />
            </ModalBody>
            <ModalFooter>
              <Button variant="outline" onClick={() => setChangeStatusTicket(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={handleSaveStatus}
                isLoading={changeStatusSaving}
                loadingText="Saving…"
              >
                Save
              </Button>
            </ModalFooter>
          </AppModal>

          {/* Delete confirmation — covers both single-row (⋮ menu) and bulk delete */}
          <AppModal
            open={deleteRequest !== null}
            onOpenChange={(open) => !open && closeDeleteDialog()}
            size="sm"
          >
            <ModalHeader>
              <ModalTitle>
                {removalText.deleteTitle(deleteRequest?.huddleIds.length ?? 0)}
              </ModalTitle>
              <ModalClose />
            </ModalHeader>
            <ModalBody className="space-y-2">
              {!!deleteRequest?.huddleIds.length && (
                <Text variant="muted" size="sm">
                  {removalText.huddleDeleted(deleteRequest.huddleIds.length)}
                </Text>
              )}
              {deleteError && (
                <Alert variant="danger" role="alert">
                  <AlertDescription>{deleteError}</AlertDescription>
                </Alert>
              )}
            </ModalBody>
            <ModalFooter>
              <Button variant="outline" onClick={closeDeleteDialog}>
                Cancel
              </Button>
              <Button variant="danger" onClick={handleDelete} isLoading={deleteLoading}>
                Delete
              </Button>
            </ModalFooter>
          </AppModal>

          <AppModal open={showNoTeamDialog} onOpenChange={setShowNoTeamDialog} size="sm">
            <ModalHeader>
              <ModalTitle>No team available</ModalTitle>
              <ModalClose />
            </ModalHeader>
            <ModalBody className="space-y-3">
              <Text size="sm" className="text-neutral-600 dark:text-neutral-300">
                This organization does not have a team yet. A team must exist before tickets can be
                created.
              </Text>
              <Text size="sm" className="text-neutral-600 dark:text-neutral-300">
                Create or join a team in this organization, then come back to add tickets.
              </Text>
            </ModalBody>
            <ModalFooter>
              <Button variant="outline" onClick={() => setShowNoTeamDialog(false)}>
                Close
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setShowNoTeamDialog(false);
                  navigate('/app/teams');
                }}
              >
                Go to Teams
              </Button>
            </ModalFooter>
          </AppModal>

          <TicketCreateModal
            open={showCreate}
            onClose={() => setShowCreate(false)}
            // A new ticket is put on its creator's My Board by the server.
            onCreated={() => {
              void refetch();
              loadBoard();
            }}
            teams={teams}
            defaultTeamId={teams.find((team) => team.id === selectedTeam?.id)?.id ?? null}
            userId={userId}
          />
          <RedmineIssueEditModal
            issueId={redmineEditIssueId}
            onClose={() => setRedmineEditIssueId(null)}
            onSaved={refetchAfterRedmineWrite}
          />
        </div>
      </TodayPlanRowsProvider>
    </AppPage>
  );
};
