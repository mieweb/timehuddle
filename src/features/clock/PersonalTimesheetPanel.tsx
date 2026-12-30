/**
 * PersonalTimesheetPanel — The signed-in user's own clock history.
 *
 * Features:
 *   • Date range presets (Today, Yesterday, 7d, This Week, 14d, Custom)
 *   • Session list with date, times, duration, team name, tickets
 *   • Summary stats (total hours, break hours, sessions, avg, working days)
 *   • Add Entry (manual past session) and per-session edit/delete with breaks
 *
 * Rendered by the Dashboard's Me → Timesheet view. There is no member picker
 * here by design: this panel is always scoped to the current user. Admins
 * viewing someone else use `features/teams/AdminTimesheetPanel`.
 */
import { faCalendar, faPlus } from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  Input,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Select,
  Spinner,
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
  Text,
} from '@mieweb/ui';
import { AppModal } from '@ui/AppModal';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTeam } from '../../lib/TeamContext';
import { formatDate, formatDuration } from '../../lib/timeUtils';
import {
  ApiError,
  clockApi,
  isPendingChange,
  timesheetApprovalApi,
  type ClockEvent,
  type ShiftTicketAllocation,
  type ShiftTicketSession,
  type Team,
  type TimesheetChangeRequest,
} from '../../lib/api';
import {
  timesheetApprovalRequired,
  timesheetApproversFor,
  timesheetVideoRequired,
} from '../../lib/timesheetApproval';
import { isTeamMember } from '../../lib/organizationAccess';
import { useSession } from '../../lib/useSession';
import { useRefresh } from '../../lib/RefreshContext';
import { useRedmineStatus } from '../../lib/useRedmineStatus';
import { timeLogText } from '../timers/timeLogStrings';
import { getDdpClient, subscribeNewNotifications } from '../../lib/ddp';
import { AttachmentsPanel } from './AttachmentsPanel';
import { ChangeRequestWalkthrough, ChangeRequestWalkthroughHost } from './ChangeRequestWalkthrough';
import { TimesheetRow } from './TimesheetRow';
import { TimesheetSourceFilter } from './TimesheetSourceFilter';
import {
  filterShiftsBySource,
  pickedAmong,
  sourceOfTicket,
  ticketSeconds,
  timesheetSources,
} from './timesheetSources';
import {
  emptyJustification,
  isJustificationComplete,
  TimesheetJustificationFields,
  type TimesheetJustificationState,
} from './TimesheetJustificationFields';
import {
  fromLocalDateTimeInputValue,
  getDateRange,
  getLocalDateKey,
  PRESETS,
  roundDurationSecondsForDisplay,
  STICKY_ACTIONS_CELL,
  sumRoundedDurationsForDisplay,
  toLocalDateTimeInputValue,
  type Preset,
} from './timesheetUtils';

interface TimesheetData {
  sessions: ClockEvent[];
  summary: {
    totalSeconds: number;
    totalBreakSeconds: number;
    totalSessions: number;
    completedSessions: number;
    averageSessionSeconds: number;
    workingDays: number;
  };
}

interface EditableBreak {
  id: string;
  start: string;
  end: string;
}

interface Props {
  /**
   * The panel owns the remaining page height and scrolls the session list
   * internally, for a host that gives it the whole screen. Embedded uses (the
   * Dashboard) leave this off and stack normally, with the list capped so it
   * doesn't run away down the page.
   */
  fill?: boolean;
}

function getSessionWorkSeconds(session: ClockEvent, now: number): number {
  if (session.endTime === null) {
    if (typeof session.workSeconds === 'number') return Math.max(0, session.workSeconds);
    const accumulated = Math.max(0, session.accumulatedTime ?? 0);
    if (session.isPaused) return accumulated;
    return accumulated + Math.max(0, Math.floor((now - session.startTime) / 1000));
  }

  const accumulated = Math.max(0, session.accumulatedTime ?? 0);
  if (accumulated > 0) return accumulated;
  return Math.max(0, Math.floor((session.endTime - session.startTime) / 1000));
}

/** "Mar 3, 9:00 am – 5:00 pm · Acme" for an addition nobody has ruled on yet. */
function describePendingAddition(request: TimesheetChangeRequest, teams: Team[]): string {
  const { startTime, endTime } = request.payload as { startTime?: number; endTime?: number };
  const teamName = teams.find((t) => t.id === request.teamId)?.name;
  if (typeof startTime !== 'number') return teamName ? `New entry in ${teamName}` : 'New entry';
  const time = (ms: number) =>
    new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Date(startTime).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
  const range =
    typeof endTime === 'number' ? `${time(startTime)} – ${time(endTime)}` : time(startTime);
  return [`${day}, ${range}`, teamName].filter(Boolean).join(' · ');
}

function getSessionBreakSeconds(session: ClockEvent, now: number): number {
  const breaks = Array.isArray(session.breaks) ? session.breaks : [];
  return breaks.reduce((sum, brk) => {
    if (typeof brk.startTime !== 'number') return sum;
    // A break with no endTime is only truly "still open" while its session is
    // still open. If the session already ended, clamp to the session's end
    // instead of `now` — otherwise a dangling break on a completed session
    // accrues phantom hours forever. Matches TimesheetRow's buildTimelineRows.
    const end = typeof brk.endTime === 'number' ? brk.endTime : (session.endTime ?? now);
    if (end <= brk.startTime) return sum;
    return sum + Math.max(0, Math.floor((end - brk.startTime) / 1000));
  }, 0);
}

export const PersonalTimesheetPanel: React.FC<Props> = ({ fill }) => {
  const { user } = useSession();
  const { teamsReady, teams, allTeams, selectedTeamId, currentTime } = useTeam();

  const [preset, setPreset] = useState<Preset>('week');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<TimesheetData | null>(null);
  const [activeSession, setActiveSession] = useState<ClockEvent | null>(null);
  const [sessionDialogOpen, setSessionDialogOpen] = useState(false);
  /** The session whose videos are open, apart from the edit dialog: a video lands at once, a change waits for approval. */
  const [videosSession, setVideosSession] = useState<ClockEvent | null>(null);
  const [editClockIn, setEditClockIn] = useState('');
  const [editClockOut, setEditClockOut] = useState('');
  const [editBreaks, setEditBreaks] = useState<EditableBreak[]>([]);
  const [sessionSaveLoading, setSessionSaveLoading] = useState(false);
  const [sessionDeleteLoading, setSessionDeleteLoading] = useState(false);
  const [sessionSaveError, setSessionSaveError] = useState<string | null>(null);
  const [editJustification, setEditJustification] =
    useState<TimesheetJustificationState>(emptyJustification);

  // Add entry modal state
  const [addEntryOpen, setAddEntryOpen] = useState(false);
  const [newClockIn, setNewClockIn] = useState('');
  const [newClockOut, setNewClockOut] = useState('');
  const [newTeamId, setNewTeamId] = useState('');
  const [addEntryLoading, setAddEntryLoading] = useState(false);
  const [addEntryError, setAddEntryError] = useState<string | null>(null);
  const [addJustification, setAddJustification] =
    useState<TimesheetJustificationState>(emptyJustification);

  // Changes the user has submitted but no admin has ruled on, keyed by the
  // entry they target so a row can show its own pending/declined state.
  const [myRequests, setMyRequests] = useState<TimesheetChangeRequest[]>([]);

  const userId = user?.id ?? '';
  // `teams` is scoped to the selected org, and a team the user has left drops
  // out of both lists — while their sessions from it stay here, editable, and
  // still reviewed by that team's admins.
  const teamOf = useCallback(
    (teamId: string) => teams.find((t) => t.id === teamId) ?? allTeams.find((t) => t.id === teamId),
    [teams, allTeams],
  );

  // Whether the team behind each modal reviews retroactive changes. Mirrors the
  // server so the form can ask for a justification up front instead of letting
  // someone fill in a whole change and only then be told it needs one.
  const editTeam = activeSession ? teamOf(activeSession.teamId) : undefined;
  // An unresolvable team is one the user is no longer in, which the server
  // always reviews — hiding the fields there would make every save fail.
  const editNeedsApproval = activeSession
    ? !editTeam || timesheetApprovalRequired(editTeam, userId)
    : false;
  const editApproverCount = timesheetApproversFor(editTeam, userId).length;

  const addTeam = teamOf(newTeamId);
  const addNeedsApproval = timesheetApprovalRequired(addTeam, userId);
  const addApproverCount = timesheetApproversFor(addTeam, userId).length;

  // The latest request per entry, so a row can report that it is awaiting
  // review or that the reviewer turned it down. `listMine` is newest-first, so
  // the first one seen for an entry is the one that still stands.
  const requestByTarget = useMemo(() => {
    const map = new Map<string, TimesheetChangeRequest>();
    for (const r of myRequests) {
      if (r.targetId && !map.has(r.targetId)) map.set(r.targetId, r);
    }
    return map;
  }, [myRequests]);

  // A queued addition has no entry yet, so there is no row for `requestByTarget`
  // to hang a status off. Without listing them the modal just closes and the
  // time looks like it never went anywhere — so it gets submitted again.
  const pendingAdditions = useMemo(
    () => myRequests.filter((r) => r.action === 'create' && r.status === 'pending'),
    [myRequests],
  );

  const loadMyRequests = useCallback(() => {
    if (!userId) return;
    timesheetApprovalApi
      .listMine()
      .then(setMyRequests)
      .catch(() => {});
  }, [userId]);

  useEffect(loadMyRequests, [loadMyRequests]);

  // Guards against out-of-order responses: fetchData can be triggered
  // repeatedly in quick succession (preset change, Apply click, DDP live
  // update, pull-to-refresh) with no cancellation, so a slower earlier
  // request can resolve after a faster later one and silently overwrite
  // its correct result with stale data. Each call claims the next id and
  // only applies its response if it's still the most recent call.
  const fetchRequestIdRef = useRef(0);

  const fetchData = useCallback(async () => {
    if (!user?.id) return;
    let startMs: number;
    let endMs: number;

    if (preset === 'custom') {
      if (!customStart || !customEnd) return;
      startMs = new Date(`${customStart}T00:00:00`).getTime();
      endMs = new Date(`${customEnd}T23:59:59.999`).getTime();
    } else {
      const [s, e] = getDateRange(preset);
      startMs = s.getTime();
      endMs = e.getTime();
    }

    const requestId = ++fetchRequestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await clockApi.getTimesheet(user?.id ?? '', startMs, endMs);
      if (fetchRequestIdRef.current !== requestId) return;
      setData(result);
    } catch (e) {
      if (fetchRequestIdRef.current !== requestId) return;
      setError(e instanceof Error ? e.message : 'Failed to load timesheet');
    } finally {
      if (fetchRequestIdRef.current === requestId) setLoading(false);
    }
  }, [user?.id, preset, customStart, customEnd]);

  useEffect(() => {
    void fetchData();
  }, [preset]);

  // A decision changes a request this user raised rather than their own
  // timesheet data, so without this nothing would re-run to pick up the new
  // status — or, for an approval, the entry it just rewrote.
  useEffect(() => {
    if (!user?.id) return;
    return subscribeNewNotifications((n) => {
      const type = (n.data as Record<string, unknown> | undefined)?.type;
      if (type === 'timesheet-change-approved' || type === 'timesheet-change-rejected') {
        loadMyRequests();
        void fetchData();
      }
    });
  }, [user?.id, loadMyRequests, fetchData]);

  // ── Real-time timesheet updates (Meteor DDP, oplog-backed) ──
  useEffect(() => {
    if (!user?.id) return;
    const ddp = getDdpClient();
    const offChange = ddp.onCollectionChange('clockevents', () => {
      void fetchData();
    });
    const unsubscribe = ddp.subscribe('clock.liveForUser', [user.id]);
    return () => {
      offChange();
      unsubscribe();
    };
  }, [user?.id, fetchData]);

  // Pull-to-refresh
  useRefresh(
    useCallback(async () => {
      loadMyRequests();
      await fetchData();
    }, [loadMyRequests, fetchData]),
  );

  const openSessionDialog = useCallback((session: ClockEvent) => {
    setActiveSession(session);
    setEditClockIn(toLocalDateTimeInputValue(session.originalStartTime ?? session.startTime));
    setEditClockOut(session.endTime ? toLocalDateTimeInputValue(session.endTime) : '');
    const nextBreaks = (Array.isArray(session.breaks) ? session.breaks : [])
      .filter((brk) => typeof brk.startTime === 'number')
      .sort((a, b) => a.startTime - b.startTime)
      .map((brk, idx) => ({
        id: `${session.id}-break-${idx}`,
        start: toLocalDateTimeInputValue(brk.startTime),
        end: typeof brk.endTime === 'number' ? toLocalDateTimeInputValue(brk.endTime) : '',
      }));
    setEditBreaks(nextBreaks);
    setSessionSaveError(null);
    setEditJustification(emptyJustification);
    setSessionDialogOpen(true);
  }, []);

  const handleSaveSession = useCallback(async () => {
    if (!activeSession) return;

    const parsedStart = fromLocalDateTimeInputValue(editClockIn);
    if (parsedStart === null) {
      setSessionSaveError('Enter a valid clock-in date and time.');
      return;
    }

    const now = Date.now();
    if (parsedStart > now) {
      setSessionSaveError('Clock-in time cannot be in the future.');
      return;
    }

    let parsedEnd: number | null = null;
    if (editClockOut.trim()) {
      parsedEnd = fromLocalDateTimeInputValue(editClockOut);
      if (parsedEnd === null) {
        setSessionSaveError('Enter a valid clock-out date and time, or leave it blank.');
        return;
      }
      if (parsedEnd > now) {
        setSessionSaveError('Clock-out time cannot be in the future.');
        return;
      }
    }

    const parsedBreaks: Array<{ startTime: number; endTime: number | null }> = [];
    for (const brk of editBreaks) {
      const startInput = brk.start.trim();
      const endInput = brk.end.trim();

      if (!startInput && !endInput) continue;
      if (!startInput) {
        setSessionSaveError('Each break must include a start time.');
        return;
      }

      const breakStart = fromLocalDateTimeInputValue(startInput);
      if (breakStart === null) {
        setSessionSaveError('Enter a valid break start time.');
        return;
      }

      if (breakStart < parsedStart) {
        setSessionSaveError('Break start cannot be earlier than clock-in.');
        return;
      }

      if (parsedEnd !== null && breakStart >= parsedEnd) {
        setSessionSaveError('Break start must be before clock-out.');
        return;
      }

      let breakEnd: number | null = null;
      if (endInput) {
        breakEnd = fromLocalDateTimeInputValue(endInput);
        if (breakEnd === null) {
          setSessionSaveError('Enter a valid break end time.');
          return;
        }
        if (breakEnd <= breakStart) {
          setSessionSaveError('Break end must be later than break start.');
          return;
        }
        if (parsedEnd !== null && breakEnd > parsedEnd) {
          setSessionSaveError('Break end cannot be later than clock-out.');
          return;
        }
      } else if (parsedEnd !== null) {
        setSessionSaveError('Completed sessions require a break end time.');
        return;
      }

      parsedBreaks.push({ startTime: breakStart, endTime: breakEnd });
    }

    setSessionSaveLoading(true);
    setSessionSaveError(null);
    try {
      const result = await clockApi.updateTimes(
        activeSession.id,
        {
          startTime: parsedStart,
          endTime: parsedEnd,
          breaks: parsedBreaks,
        },
        editNeedsApproval
          ? {
              description: editJustification.description,
              videoUrl: editJustification.videoUrl ?? undefined,
            }
          : undefined,
      );
      if (isPendingChange(result)) setMyRequests((prev) => [result.request, ...prev]);
      setSessionDialogOpen(false);
      setActiveSession(null);
      setEditBreaks([]);
      setEditJustification(emptyJustification);
      await fetchData();
    } catch (e) {
      if (e instanceof ApiError) {
        setSessionSaveError(e.message);
      } else {
        setSessionSaveError('Unable to update session times.');
      }
    } finally {
      setSessionSaveLoading(false);
    }
  }, [
    activeSession,
    editBreaks,
    editClockIn,
    editClockOut,
    editJustification,
    editNeedsApproval,
    fetchData,
  ]);

  const handleDeleteSession = useCallback(async () => {
    if (!activeSession) return;

    setSessionDeleteLoading(true);
    setSessionSaveError(null);
    try {
      const result = await clockApi.deleteEvent(
        activeSession.id,
        editNeedsApproval
          ? {
              description: editJustification.description,
              videoUrl: editJustification.videoUrl ?? undefined,
            }
          : undefined,
      );
      if (isPendingChange(result)) setMyRequests((prev) => [result.request, ...prev]);
      setSessionDialogOpen(false);
      setActiveSession(null);
      setEditBreaks([]);
      setEditJustification(emptyJustification);
      await fetchData();
    } catch (e) {
      if (e instanceof ApiError) {
        setSessionSaveError(e.message);
      } else {
        setSessionSaveError('Unable to delete session.');
      }
    } finally {
      setSessionDeleteLoading(false);
    }
  }, [activeSession, editJustification, editNeedsApproval, fetchData]);

  // Where an entry can be added: shared teams the user has joined.
  const memberTeams = useMemo(
    () => teams.filter((t) => !t.isPersonal && isTeamMember(t, userId)),
    [teams, userId],
  );

  const openAddEntry = useCallback(() => {
    setNewClockIn('');
    setNewClockOut('');
    setNewTeamId(memberTeams.find((t) => t.id === selectedTeamId)?.id ?? memberTeams[0]?.id ?? '');
    setAddEntryError(null);
    setAddJustification(emptyJustification);
    setAddEntryOpen(true);
  }, [selectedTeamId, memberTeams]);

  const handleAddEntry = useCallback(async () => {
    const parsedStart = fromLocalDateTimeInputValue(newClockIn);
    if (parsedStart === null) {
      setAddEntryError('Enter a valid clock-in date and time.');
      return;
    }
    const parsedEnd = fromLocalDateTimeInputValue(newClockOut);
    if (parsedEnd === null) {
      setAddEntryError('Enter a valid clock-out date and time.');
      return;
    }
    const now = Date.now();
    if (parsedStart > now || parsedEnd > now) {
      setAddEntryError('Times cannot be in the future.');
      return;
    }
    if (parsedEnd <= parsedStart) {
      setAddEntryError('Clock-out must be after clock-in.');
      return;
    }
    if (!newTeamId) {
      setAddEntryError('Please select a team.');
      return;
    }
    setAddEntryLoading(true);
    setAddEntryError(null);
    try {
      const result = await clockApi.createManualEntry(
        {
          teamId: newTeamId,
          startTime: parsedStart,
          endTime: parsedEnd,
        },
        addNeedsApproval
          ? {
              description: addJustification.description,
              videoUrl: addJustification.videoUrl ?? undefined,
            }
          : undefined,
      );
      if (isPendingChange(result)) setMyRequests((prev) => [result.request, ...prev]);
      setAddEntryOpen(false);
      setNewClockIn('');
      setNewClockOut('');
      setNewTeamId('');
      setAddJustification(emptyJustification);
      await fetchData();
    } catch (e) {
      if (e instanceof ApiError) {
        setAddEntryError(e.message);
      } else {
        setAddEntryError('Unable to create entry.');
      }
    } finally {
      setAddEntryLoading(false);
    }
  }, [newClockIn, newClockOut, newTeamId, addJustification, addNeedsApproval, fetchData]);

  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const withdrawRequest = useCallback(async (requestId: string) => {
    setWithdrawing(requestId);
    try {
      await timesheetApprovalApi.cancel(requestId);
      setMyRequests((prev) => prev.filter((r) => r.id !== requestId));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Unable to withdraw that request.');
    } finally {
      setWithdrawing(null);
    }
  }, []);

  // Duration previews (display-only, computed from inputs)
  const editDurationSeconds = useMemo(() => {
    if (!editClockIn || !editClockOut) return null;
    const s = fromLocalDateTimeInputValue(editClockIn);
    const e = fromLocalDateTimeInputValue(editClockOut);
    if (!s || !e || e <= s) return null;
    const breakSeconds = editBreaks.reduce((sum, brk) => {
      const bs = fromLocalDateTimeInputValue(brk.start);
      const be = fromLocalDateTimeInputValue(brk.end);
      if (!bs || !be || be <= bs) return sum;
      if (be <= s || bs >= e) return sum;
      const clipStart = Math.max(bs, s);
      const clipEnd = Math.min(be, e);
      if (clipEnd <= clipStart) return sum;
      return sum + Math.floor((clipEnd - clipStart) / 1000);
    }, 0);
    return Math.max(0, Math.floor((e - s) / 1000) - breakSeconds);
  }, [editBreaks, editClockIn, editClockOut]);

  const newDurationSeconds = useMemo(() => {
    if (!newClockIn || !newClockOut) return null;
    const s = fromLocalDateTimeInputValue(newClockIn);
    const e = fromLocalDateTimeInputValue(newClockOut);
    if (!s || !e || e <= s) return null;
    return Math.floor((e - s) / 1000);
  }, [newClockIn, newClockOut]);

  // Team name lookup for edit modal
  const editTeamName = useMemo(() => {
    if (!activeSession) return '';
    return teams.find((t) => t.id === activeSession.teamId)?.name ?? '';
  }, [activeSession, teams]);

  // Team options for new entry (exclude personal workspace)
  const teamOptions = useMemo(
    () => memberTeams.map((t) => ({ value: t.id, label: t.name })),
    [memberTeams],
  );

  const presets = PRESETS;

  // Filter sessions by selected team
  const filteredSessions = useMemo(() => {
    if (!data) return [];
    return selectedTeamId
      ? data.sessions.filter((s) => s.teamId === selectedTeamId)
      : data.sessions;
  }, [data, selectedTeamId]);

  // The source filter (#916): the teams in view name the sources, by their identifiers.
  const redmineStatus = useRedmineStatus();
  const [chosenSources, setPickedSources] = useState<Set<string> | null>(null);
  const sourceTeams = useMemo(
    // Without a team picked, the sheet spans every organization's shifts.
    () => (selectedTeamId ? teams.filter((t) => t.id === selectedTeamId) : allTeams),
    [teams, allTeams, selectedTeamId],
  );
  const sources = useMemo(
    () =>
      timesheetSources(
        sourceTeams,
        redmineStatus?.connected && redmineStatus.baseUrl
          ? { baseUrl: redmineStatus.baseUrl }
          : null,
      ),
    [sourceTeams, redmineStatus],
  );
  const pickedSources = useMemo(
    () => pickedAmong(chosenSources, sources),
    [chosenSources, sources],
  );
  const shownSessions = useMemo(
    () => filterShiftsBySource(filteredSessions, pickedSources, allTeams, sources),
    [filteredSessions, pickedSources, allTeams, sources],
  );
  const pickedLabels = pickedSources
    ? sources.filter((s) => pickedSources.has(s.key)).map((s) => s.label)
    : null;
  const ticketSourceLabel = useCallback(
    (shift: ClockEvent) => (ticket: ShiftTicketSession | ShiftTicketAllocation) =>
      sourceOfTicket(ticket, teamOf(shift.teamId), sources).label,
    [teamOf, sources],
  );

  // Recompute summary from filtered sessions
  const filteredSummary = useMemo(() => {
    const completed = filteredSessions.filter((s) => s.endTime !== null);
    const rawWorkSeconds = filteredSessions.reduce(
      (sum, s) => sum + getSessionWorkSeconds(s, currentTime),
      0,
    );
    // Round each session first so Total Hours matches visible row minutes (#434).
    const totalSeconds = sumRoundedDurationsForDisplay(
      filteredSessions.map((s) => getSessionWorkSeconds(s, currentTime)),
    );
    const totalBreakSeconds = filteredSessions.reduce(
      (sum, s) => sum + getSessionBreakSeconds(s, currentTime),
      0,
    );
    const workingDays = new Set(
      filteredSessions.map((s) => getLocalDateKey(s.originalStartTime ?? s.startTime)),
    ).size;
    return {
      totalSeconds,
      totalBreakSeconds,
      totalSessions: filteredSessions.length,
      completedSessions: completed.length,
      averageSessionSeconds:
        completed.length > 0 ? Math.floor(rawWorkSeconds / completed.length) : 0,
      workingDays,
    };
  }, [filteredSessions, currentTime]);

  if (!teamsReady) {
    return (
      <div className="flex items-center justify-center p-12">
        <Spinner size="lg" label="Loading…" />
      </div>
    );
  }

  return (
    <div
      className={cn(
        'personal-timesheet',
        fill ? 'flex min-h-0 flex-1 flex-col gap-6' : 'flex flex-col gap-6',
      )}
    >
      {/* Fixed top: filters + summary stats */}
      <div className="flex shrink-0 flex-col gap-3">
        {/* Date range filter + Add Entry */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {presets.map((p) => (
              <Button
                key={p.key}
                variant={preset === p.key ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => setPreset(p.key)}
                className="rounded-full transition-all duration-200 font-medium"
              >
                {p.label}
              </Button>
            ))}
          </div>
          <Button
            variant="primary"
            size="sm"
            leftIcon={<FontAwesomeIcon icon={faPlus} />}
            onClick={openAddEntry}
            disabled={teamOptions.length === 0}
          >
            Add Entry
          </Button>
        </div>

        {/* Custom date inputs */}
        {preset === 'custom' && (
          <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-end">
            <Input
              label="Start"
              type="date"
              value={customStart}
              onChange={(e) => setCustomStart(e.target.value)}
              size="sm"
            />
            <Input
              label="End"
              type="date"
              value={customEnd}
              onChange={(e) => setCustomEnd(e.target.value)}
              size="sm"
            />
            <Button
              variant="primary"
              size="sm"
              onClick={fetchData}
              disabled={loading || !customStart || !customEnd}
              isLoading={loading}
              loadingText="Applying…"
              className="w-full md:w-auto"
            >
              Apply
            </Button>
          </div>
        )}

        {/* Summary stats */}
        {data && (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Card>
              <CardContent>
                <Text variant="muted" size="xs">
                  Total Hours
                </Text>
                <Text size="lg" weight="semibold" data-testid="stat-total-hours">
                  {formatDuration(filteredSummary.totalSeconds)}
                </Text>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Text variant="muted" size="xs">
                  Break Hours
                </Text>
                <Text size="lg" weight="semibold">
                  {formatDuration(
                    roundDurationSecondsForDisplay(filteredSummary.totalBreakSeconds),
                  )}
                </Text>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Text variant="muted" size="xs">
                  Sessions
                </Text>
                <Text size="lg" weight="semibold">
                  {filteredSummary.totalSessions}
                </Text>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Text variant="muted" size="xs">
                  Avg Session
                </Text>
                <Text size="lg" weight="semibold">
                  {formatDuration(
                    roundDurationSecondsForDisplay(filteredSummary.averageSessionSeconds),
                  )}
                </Text>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Text variant="muted" size="xs">
                  Working Days
                </Text>
                <Text size="lg" weight="semibold">
                  {filteredSummary.workingDays}
                </Text>
              </CardContent>
            </Card>
          </div>
        )}

        {/* Loading */}
        {loading && (
          <div className="flex items-center justify-center p-8">
            <Spinner label="Loading timesheet…" />
          </div>
        )}

        {/* Error */}
        {error && (
          <Alert variant="danger" dismissible>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Additions waiting on an admin — no session row exists for these yet. */}
        {pendingAdditions.length > 0 && (
          <Alert variant="warning" aria-live="polite">
            <AlertDescription>
              <Text size="sm" weight="medium">
                Awaiting approval
              </Text>
              <ul className="mt-2 space-y-2">
                {pendingAdditions.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2">
                    <Text size="sm" className="grow">
                      {describePendingAddition(r, teams)}
                    </Text>
                    <ButtonGroup orientation="horizontal" className="pending-addition-actions">
                      <ChangeRequestWalkthrough request={r} onAdded={loadMyRequests} />
                      <Button
                        size="sm"
                        variant="ghost"
                        isLoading={withdrawing === r.id}
                        onClick={() => void withdrawRequest(r.id)}
                        aria-label={`Withdraw ${describePendingAddition(r, teams)}`}
                      >
                        Withdraw
                      </Button>
                    </ButtonGroup>
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
      </div>

      {/* Flexible bottom: sessions list / empty state */}
      <div className={cn('flex flex-col', fill && 'min-h-0 flex-1')}>
        {data && filteredSessions.length > 0 && (
          <Card
            padding="none"
            className={cn('flex flex-col overflow-hidden', fill && 'min-h-0 flex-1')}
          >
            <CardHeader className="flex flex-row shrink-0 items-center justify-between gap-2 px-5 py-3">
              <div className="timesheet-sessions-title flex items-center gap-2">
                <CardTitle className="text-sm">Sessions</CardTitle>
                <Badge variant="secondary" size="sm">
                  {shownSessions.length}
                </Badge>
                {pickedLabels && (
                  <Text
                    size="xs"
                    variant="muted"
                    className="timesheet-source-total"
                    aria-live="polite"
                  >
                    {timeLogText.sourceTotal(
                      formatDuration(roundDurationSecondsForDisplay(ticketSeconds(shownSessions))),
                      pickedLabels,
                    )}
                  </Text>
                )}
              </div>
              {sources.length > 1 && (
                <TimesheetSourceFilter
                  sources={sources}
                  picked={pickedSources}
                  onChange={setPickedSources}
                />
              )}
            </CardHeader>
            <div
              className={cn(
                'scrollbar-mieweb scrollbar-mieweb-visible overflow-x-auto',
                // Filling: the card owns the leftover page height. Embedded:
                // cap the list so a long range can't push the rest of the
                // dashboard off the bottom of the page.
                fill ? 'min-h-0 flex-1 overflow-y-scroll' : 'max-h-[32rem] overflow-y-auto',
              )}
            >
              <Table responsive={false}>
                <TableHeader className="sticky top-0 z-10 [&_th]:bg-card">
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Clock In</TableHead>
                    <TableHead>Clock Out</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>Team</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className={cn('w-24 text-right', STICKY_ACTIONS_CELL)}>
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shownSessions.map((s) => {
                    const request = requestByTarget.get(s.id);
                    const row = (pendingAction?: React.ReactNode) => (
                      <TimesheetRow
                        key={s.id}
                        session={s}
                        teams={teams}
                        onEdit={openSessionDialog}
                        onVideos={setVideosSession}
                        ticketSourceLabel={ticketSourceLabel(s)}
                        expandTickets={pickedSources !== null}
                        changeStatus={
                          request?.status === 'pending' || request?.status === 'rejected'
                            ? request.status
                            : undefined
                        }
                        changeNote={request?.responseNote ?? undefined}
                        pendingAction={pendingAction}
                      />
                    );
                    // The row moves the walkthrough between breakpoints; its
                    // upload lives here, above both places.
                    return request?.status === 'pending' ? (
                      <ChangeRequestWalkthroughHost
                        key={s.id}
                        request={request}
                        onAdded={loadMyRequests}
                      >
                        {(walkthrough) => row(walkthrough ?? undefined)}
                      </ChangeRequestWalkthroughHost>
                    ) : (
                      row()
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </Card>
        )}

        {data && filteredSessions.length === 0 && !loading && (
          <Card variant="outlined" padding="lg" className="border-dashed text-center">
            <CardContent>
              <FontAwesomeIcon
                icon={faCalendar}
                className="mb-2 text-2xl text-neutral-300 dark:text-neutral-600"
              />
              <Text variant="muted" size="sm">
                No clock events in this date range.
              </Text>
            </CardContent>
          </Card>
        )}
      </div>

      <AppModal
        open={sessionDialogOpen}
        onOpenChange={(open) => {
          setSessionDialogOpen(open);
          if (!open) {
            setActiveSession(null);
            setEditBreaks([]);
            setSessionSaveError(null);
            // Cleared on the way out too: evidence gathered for one session
            // must not be submitted as justification for a different one.
            setEditJustification(emptyJustification);
          }
        }}
        aria-labelledby="edit-session-title"
        className="mt-[env(safe-area-inset-top,0px)]"
      >
        <ModalHeader>
          <Text weight="semibold" id="edit-session-title">
            Edit Session
          </Text>
        </ModalHeader>
        <ModalBody className="space-y-4">
          {editTeamName && (
            <div className="flex items-center justify-between rounded-md bg-neutral-50 px-3 py-2 dark:bg-neutral-800">
              <Text size="xs" variant="muted">
                Team
              </Text>
              <Text size="sm" weight="medium">
                {editTeamName}
              </Text>
            </div>
          )}
          <Input
            label="Clock In"
            type="datetime-local"
            value={editClockIn}
            onChange={(e) => setEditClockIn(e.target.value)}
          />
          <Input
            label="Clock Out"
            type="datetime-local"
            value={editClockOut}
            onChange={(e) => setEditClockOut(e.target.value)}
            placeholder="Leave blank to keep active"
          />
          {editDurationSeconds !== null && (
            <div className="flex items-center justify-between rounded-md bg-neutral-50 px-3 py-2 dark:bg-neutral-800">
              <Text size="xs" variant="muted">
                Duration
              </Text>
              <Text size="sm" weight="medium">
                {formatDuration(roundDurationSecondsForDisplay(editDurationSeconds))}
              </Text>
            </div>
          )}
          <div className="space-y-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-700">
            <div className="flex items-center justify-between">
              <Text size="sm" weight="medium">
                Breaks
              </Text>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setEditBreaks((prev) => [
                    ...prev,
                    {
                      id: `new-break-${Date.now()}-${prev.length}`,
                      start: '',
                      end: '',
                    },
                  ])
                }
                disabled={sessionSaveLoading || sessionDeleteLoading}
              >
                Add Break
              </Button>
            </div>
            {editBreaks.length === 0 ? (
              <Text size="xs" variant="muted">
                No breaks configured.
              </Text>
            ) : (
              <div className="space-y-3">
                {editBreaks.map((brk, idx) => (
                  <div
                    key={brk.id}
                    className="space-y-2 rounded-md border border-neutral-200 p-2 dark:border-neutral-700"
                  >
                    <Text size="xs" variant="muted">
                      Break {idx + 1}
                    </Text>
                    <Input
                      label="Break Start"
                      type="datetime-local"
                      value={brk.start}
                      onChange={(e) =>
                        setEditBreaks((prev) =>
                          prev.map((entry) =>
                            entry.id === brk.id ? { ...entry, start: e.target.value } : entry,
                          ),
                        )
                      }
                    />
                    <Input
                      label="Break End"
                      type="datetime-local"
                      value={brk.end}
                      onChange={(e) =>
                        setEditBreaks((prev) =>
                          prev.map((entry) =>
                            entry.id === brk.id ? { ...entry, end: e.target.value } : entry,
                          ),
                        )
                      }
                      placeholder="Leave blank for open break"
                    />
                    <div className="flex justify-end">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setEditBreaks((prev) => prev.filter((entry) => entry.id !== brk.id))
                        }
                        disabled={sessionSaveLoading || sessionDeleteLoading}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          {sessionSaveError && (
            <Text size="xs" className="text-danger">
              {sessionSaveError}
            </Text>
          )}
          {editNeedsApproval && (
            <TimesheetJustificationFields
              value={editJustification}
              onChange={setEditJustification}
              videoRequired={timesheetVideoRequired('update')}
              disabled={sessionSaveLoading || sessionDeleteLoading}
              approverCount={editApproverCount}
            />
          )}
        </ModalBody>
        <ModalFooter>
          <div className="flex w-full flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onClick={handleSaveSession}
              isLoading={sessionSaveLoading}
              disabled={
                sessionDeleteLoading ||
                (editNeedsApproval &&
                  !isJustificationComplete(editJustification, timesheetVideoRequired('update')))
              }
            >
              {editNeedsApproval ? 'Submit for approval' : 'Save'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => setSessionDialogOpen(false)}
              disabled={sessionSaveLoading || sessionDeleteLoading}
            >
              Cancel
            </Button>
            {activeSession?.endTime !== null && (
              <Button
                variant="danger"
                className="ml-auto"
                onClick={handleDeleteSession}
                isLoading={sessionDeleteLoading}
                disabled={
                  sessionSaveLoading ||
                  (editNeedsApproval &&
                    !isJustificationComplete(editJustification, timesheetVideoRequired('delete')))
                }
              >
                Delete
              </Button>
            )}
          </div>
        </ModalFooter>
      </AppModal>

      {/* Session videos: added the moment they land, so kept out of the edit
          dialog, whose changes wait for approval. */}
      <AppModal
        open={videosSession !== null}
        onOpenChange={(open) => {
          if (!open) setVideosSession(null);
        }}
        aria-labelledby="session-videos-title"
        className="mt-[env(safe-area-inset-top,0px)]"
      >
        <ModalHeader>
          <Text weight="semibold" id="session-videos-title">
            Session videos
          </Text>
          {videosSession && (
            <Text size="xs" variant="muted">
              {formatDate(new Date(videosSession.startTime), true)} ·{' '}
              {teams.find((t) => t.id === videosSession.teamId)?.name ?? ''}
            </Text>
          )}
        </ModalHeader>
        <ModalBody>
          {videosSession && (
            <AttachmentsPanel
              kind="clock"
              entityId={videosSession.id}
              currentUserId={user?.id}
              showHeading={false}
              // Pulse in the app records a session video for it (clock.session),
              // the open session's included: never its wrap-up.
              place={{
                type: 'clock.session',
                clockEventId: videosSession.id,
                label: [
                  formatDate(new Date(videosSession.startTime), true),
                  teams.find((t) => t.id === videosSession.teamId)?.name,
                ]
                  .filter(Boolean)
                  .join(' · '),
              }}
              teamId={videosSession.teamId}
            />
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={() => setVideosSession(null)}>
            Close
          </Button>
        </ModalFooter>
      </AppModal>

      {/* Add Entry modal */}
      <AppModal
        open={addEntryOpen}
        onOpenChange={(open) => {
          setAddEntryOpen(open);
          if (!open) {
            setAddEntryError(null);
            setAddJustification(emptyJustification);
          }
        }}
        aria-labelledby="add-entry-title"
        className="mt-[env(safe-area-inset-top,0px)]"
      >
        <ModalHeader>
          <Text weight="semibold" id="add-entry-title">
            Add Past Entry
          </Text>
        </ModalHeader>
        <ModalBody className="space-y-4">
          <Select
            label="Team"
            value={newTeamId}
            onValueChange={(val) => setNewTeamId(val)}
            options={teamOptions}
          />
          <Input
            label="Clock In"
            type="datetime-local"
            value={newClockIn}
            onChange={(e) => setNewClockIn(e.target.value)}
          />
          <Input
            label="Clock Out"
            type="datetime-local"
            value={newClockOut}
            onChange={(e) => setNewClockOut(e.target.value)}
          />
          {newDurationSeconds !== null && (
            <div className="flex items-center justify-between rounded-md bg-neutral-50 px-3 py-2 dark:bg-neutral-800">
              <Text size="xs" variant="muted">
                Duration
              </Text>
              <Text size="sm" weight="medium">
                {formatDuration(roundDurationSecondsForDisplay(newDurationSeconds))}
              </Text>
            </div>
          )}
          {addEntryError && (
            <Text size="xs" className="text-danger">
              {addEntryError}
            </Text>
          )}
          {addNeedsApproval && (
            <TimesheetJustificationFields
              value={addJustification}
              onChange={setAddJustification}
              videoRequired={timesheetVideoRequired('create')}
              disabled={addEntryLoading}
              approverCount={addApproverCount}
            />
          )}
        </ModalBody>
        <ModalFooter>
          <div className="flex w-full flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onClick={handleAddEntry}
              isLoading={addEntryLoading}
              disabled={
                addNeedsApproval &&
                !isJustificationComplete(addJustification, timesheetVideoRequired('create'))
              }
            >
              {addNeedsApproval ? 'Submit for approval' : 'Save Entry'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => setAddEntryOpen(false)}
              disabled={addEntryLoading}
            >
              Cancel
            </Button>
          </div>
        </ModalFooter>
      </AppModal>
    </div>
  );
};
