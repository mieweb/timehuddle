import {
  faCheck,
  faChevronDown,
  faClock,
  faMagnifyingGlass,
} from '@fortawesome/free-solid-svg-icons';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  Alert,
  AlertDialog,
  Badge,
  Button,
  ButtonGroup,
  type ChatComposerError,
  Dropdown,
  DropdownItem,
  DropdownSeparator,
  Input,
  Spinner,
  Text,
} from '@mieweb/ui';
import {
  SuperChatInbox,
  type ComposerAttachment,
  type SuperChatMediaFeedProps,
  type SuperChatRenderMessageMedia,
} from '@mieweb/ui/components/SuperChat';
import {
  createCodePlugin,
  createImagePlugin,
  createMermaidPlugin,
  createReferencesPlugin,
} from '@mieweb/ui/components/SuperChat/plugins';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { discardMedia, uploadedMedia, toPostAttachment } from '../features/huddle/api';
import { DestinationPicker } from '../features/huddle/DestinationPicker';
import { ComposerError } from '../features/huddle/ComposerError';
import {
  composerErrorMessage,
  composerRefusalMessage,
  CONVERSATION_CLOSED_CODE,
  isSendBusyMessage,
  SEND_BUSY,
} from '../features/huddle/composerErrors';
import {
  attachmentLimitLabel,
  attachmentSizeLimit,
  uploadAttachment,
} from '../features/huddle/useComposerUploads';
import { UPLOAD_TEXT } from '../features/huddle/uploadText';
import {
  conversationThreadId,
  dayConversationId,
  conversationThreadIdForPost,
  defaultConversation,
  keptAttachments,
  isAwaitingDelivery,
  postsToConversations,
  postVideoNames,
  pulseVideoOfMedia,
  searchConversations,
  searchPosts,
  sessionConversationId,
  starterConversation,
  SYSTEM_PARTICIPANT_ID,
  type ThreadBy,
  DESTINATION_TEXT,
  isThreadLocked,
  postDestination,
  postableTopics,
  reasonsPostWontShow,
  topicAcceptsPosts,
  topicIdOfThread,
  topicTitle,
  withClockVideoProgress,
  withTodayConversation,
  withTopicConversations,
} from '../features/huddle/superChatFeed';
import { CatchUp, CatchUpButton } from '../features/huddle/CatchUp';
import { isNoticeActionsMedia, NoticeActions } from '../features/notifications/NoticeActions';
import { useConversationTopics } from '../features/huddle/useConversationTopics';
import { useHuddleComposerLayout } from '../features/huddle/useHuddleComposerLayout';
import { useHuddlePulseCapture } from '../features/huddle/useHuddlePulseCapture';
import { StartStandupButton } from '../features/huddle/StartStandupButton';
import {
  isNoticeConversationId,
  NOTICE_TEXT,
  useNotificationTopics,
} from '../features/huddle/useNotificationTopics';
import {
  ConversationMenu,
  MessageDirectlyButton,
  NewConversationButton,
} from '../features/huddle/ConversationControls';
import type { MediaItem } from '../features/huddle/types';
import { ScheduleDialog, ScheduledPostsButton } from '../features/huddle/ScheduleSend';
import { SCHEDULE_TEXT, type PostSchedule } from '../features/huddle/postSchedule';
import { PulseButton } from '../features/pulse-upload/PulseButton';
import { UnsentHereLink } from '../features/pulse-embed/PulseRecordButton';
import { pulseArtifactId, videoLabel } from '../features/pulse-upload/artifact';
import { PulseVideoPlayer, VIDEO_CARD_SIZE } from '../features/pulse-upload/PulseVideoPlayer';
import { renderSuperChatMedia } from '../features/pulse-upload/VideoFeedView';
import { VideoMenu } from '../features/pulse-upload/VideoMenu';
import { noteVideoNames, useVideoNamesVersion } from '../features/pulse-upload/videoNames';
import { focusChatComposer, TicketButton } from '../features/huddle/TicketButton';
import {
  PlanStartProvider,
  withPlanStart,
  type PlanStart,
} from '../features/huddle/planStartPlugin';
import { WorkingTimersProvider, withWorkingTimer } from '../features/huddle/workingTimerPlugin';
import { usePlanTicketStart } from '../features/clock/usePlanTicketStart';
import { useSessionPlan } from '../features/clock/useSessionPlan';
import { clockText } from '../features/clock/clockStrings';
import { HuddleNotifyMenu } from '../features/huddle/HuddleNotifyMenu';
import { useHuddleViewing, usePageVisible } from '../features/huddle/useHuddleViewing';
import {
  findConversationHeader,
  findListHeader,
  useInboxSlot,
  useIsShown,
} from '../features/huddle/useInboxSlot';
import { LoadOlderSentinel } from '../features/huddle/LoadOlderSentinel';
import { useLinkedHuddlePost } from '../features/huddle/useLinkedHuddlePost';
import { isOutsideFirstWindow, useFeedWindow } from '../features/huddle/useFeedWindow';
import { useStoredSidebarWidth } from '../features/huddle/useStoredSidebarWidth';
import {
  GROUP_MENTION_OPTIONS,
  detectGroupMentions,
  useTeamMentions,
} from '../features/huddle/useTeamMentions';
import {
  PERSON_LINKS,
  TICKET_LINKS,
  usePersonTrigger,
  useTicketTrigger,
} from '../features/huddle/referenceTriggers';
import { useIssueLinkTickets } from '../features/huddle/useIssueLinkTickets';
import { editedTicketIds } from '../features/huddle/planItems';
import { fetchTeamRefs, postRefsIn, refsNeeded } from '../features/huddle/postRefs';
import { fetchTicketVideos } from '../features/huddle/ticketVideos';
import { AppPage } from '../ui/AppPage';
import { NoAccessState } from '../ui/NoAccessState';
import { liveLocation, useQueryParams, useRouter, useSearchParam } from '../ui/router';
import { useSession } from '@lib/useSession';
import { useTeam } from '@lib/TeamContext';
import { isTeamMember } from '@lib/organizationAccess';
import { TEAMS_STRINGS } from '../features/teams/teamsStrings';
import {
  ApiError,
  huddleApi,
  resolveMediaUrl,
  type HuddleConversation,
  type HuddlePost,
  type HuddleReviewedEdit,
} from '@lib/api';
import { getDdpClient, useLiveClockEvents } from '@lib/ddp';
import { useRefresh } from '@lib/RefreshContext';
import { useHuddleRefreshRequests } from '@lib/huddleRefresh';
import { useRunningTickets } from '@lib/useRunningTickets';
import { toDateString } from '@lib/timeUtils';
import styles from './Huddle.module.css';

const THREAD_BY_KEY = 'app:huddleThreadBy';
// How long to wait for a first snapshot (DDP ready or REST) before reporting a load failure.
const LOAD_TIMEOUT_MS = 10_000;
// Team-picker value for the Personal view; team ids are never this string.
const PERSONAL_VIEW = 'personal';
// URL params that say which view Huddle is showing; any of them in the URL means the link chose the view.
const VIEW_PARAMS = ['conversation', 'post', 'postId', 'view', 'q'];
// Key of the Personal view's feed window; team feeds are keyed by team id.
const ME_FEED_KEY = 'me';
// How far back to look for a conversation link without a post id.
const LINK_SEARCH_MAX_DAYS = 360;
/** The composer's attachment cap (ChatComposer's default). */
const COMPOSER_MAX_FILES = 10;
/** The send button's "Send later…" option id. */
const SEND_LATER = 'schedule';
const HUDDLE_PATH = '/app/huddle';
// All comes first and sits apart: it is the one option that doesn't group.
const THREAD_BY_OPTIONS: ThreadBy[] = ['all', 'conversation', 'day', 'session', 'person', 'ticket'];
/** The "won't show here" warning before sending (#866). */
const SEND_ELSEWHERE_TEXT = {
  title: "This post won't show in the thread you're reading",
  description: (destination: string) => `It goes to ${destination}.`,
  send: 'Send and open it',
} as const;

const POST_LINK_TEXT = {
  loadError: 'Couldn’t load this post.',
  loadingTopic: 'Loading conversation for this post',
  topicError: 'Couldn’t load the conversation for this post.',
  retry: 'Retry',
  recent: 'Show recent messages',
  openInbox: 'Open Huddle',
} as const;

/** The grouping for someone who hasn't picked one. */
const DEFAULT_THREAD_BY: ThreadBy = 'conversation';
/** Kept stable so the inbox's rows don't re-render for it. */
const EDIT_MEDIA_LABELS = { removeAttachment: UPLOAD_TEXT.remove };

const THREAD_BY_LABELS: Record<ThreadBy, string> = {
  all: 'All',
  conversation: 'Standup',
  day: 'Day',
  session: 'Session',
  person: 'Author',
  ticket: 'Ticket',
};
// Must not contain another option's label: e2e picks menu items by name.
const THREAD_BY_DESCRIPTIONS: Record<ThreadBy, string> = {
  all: 'Every update in one thread, oldest first',
  conversation: 'Stand-up to stand-up threads, team conversations and direct messages',
  day: "Everyone's updates, one thread per date",
  session: 'Each clock-in to clock-out with its plan, updates and wrap-up',
  person: 'Posts written by one teammate, visible to the whole team',
  ticket: 'Updates grouped by the work item they link to',
};

const baseImagePlugin = createImagePlugin();
const ZoomableImage = baseImagePlugin.components!.img;
/** Post markdown stores backend media by path (`/uploads/…`), which the native
 *  app would resolve against capacitor://localhost — bind it to the backend. */
function BackendImage(props: Record<string, unknown>) {
  const { src } = props;
  const isRelative = typeof src === 'string' && !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src);
  return <ZoomableImage {...props} src={isRelative ? resolveMediaUrl(src) : src} />;
}
const imagePlugin = {
  ...baseImagePlugin,
  components: { ...baseImagePlugin.components, img: BackendImage },
};

/** Reserves the check's slot on unselected items so every label lines up. */
function SelectedCheck({ selected }: { selected: boolean }) {
  return <FontAwesomeIcon icon={faCheck} className={selected ? undefined : 'invisible'} />;
}

function loadStoredThreadBy(): ThreadBy {
  try {
    const stored = localStorage.getItem(THREAD_BY_KEY);
    return (THREAD_BY_OPTIONS as string[]).includes(stored ?? '')
      ? (stored as ThreadBy)
      : DEFAULT_THREAD_BY;
  } catch {
    return DEFAULT_THREAD_BY;
  }
}

/** The grouping a conversation id belongs to — ids are `${threadBy}:${key}`. */
function threadByOf(conversationId: string | null): ThreadBy | null {
  const prefix = conversationId?.split(':')[0] ?? '';
  return (THREAD_BY_OPTIONS as string[]).includes(prefix) ? (prefix as ThreadBy) : null;
}

/** Local midnight (epoch ms) of a `day:YYYY-MM-DD` conversation id; null for any other id. */
function dayConversationStart(conversationId: string | null): number | null {
  const match = /^day:(\d{4})-(\d{2})-(\d{2})$/.exec(conversationId ?? '');
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const start = new Date(year, month - 1, day);
  // A date that rolled over (month 13, Feb 30) is not a day.
  return start.getMonth() === month - 1 && start.getDate() === day ? start.getTime() : null;
}

export default function Huddle() {
  // View state in the URL (see src/ui/ROUTING.md):
  //   ?conversation=  the open conversation (opening one pushes, so Back closes it)
  //   ?post=          a post to open (alias ?postId=, from notifications); it
  //                   resolves to the ?conversation= that contains it
  //   ?q=             search
  const { params, setParams } = useQueryParams();
  const conversationParam = params.get('conversation');
  const postParam = params.get('post') || params.get('postId');
  const [searchQuery, setSearchQuery] = useSearchParam('q');

  // AppLayout keeps Huddle mounted behind other pages, but the sidebar link
  // back to it carries none of the view. Remember the view while Huddle is on
  // screen and put it back when it returns to a bare URL; a link that names a
  // view (a notification, a shared conversation) wins. The layout effect runs
  // before paint, so the return never flashes the default conversation, and it
  // re-runs each time <Activity> shows the page again.
  const { pathname, navigate } = useRouter();
  const onScreen = pathname === HUDDLE_PATH;

  // A post can link into the app: a timer update links its ticket. The chat
  // opens a link in a new tab; one that stays in the app opens here instead.
  // A modified click (new tab, new window) is left to the browser.
  const openAppLinkHere = useCallback(
    (event: React.MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;
      const url = new URL(anchor.href, window.location.origin);
      const inApp = url.pathname === '/app' || url.pathname.startsWith('/app/');
      if (url.origin !== window.location.origin || !inApp) return;
      event.preventDefault();
      navigate(`${url.pathname}${url.search}`);
    },
    [navigate],
  );
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const lastViewRef = useRef<Record<string, string | null>>({});
  // The team the remembered view was read in, and the one selected now (set once
  // useTeam has answered): a post or conversation id means nothing in another team.
  const lastViewTeamRef = useRef<string | null>(null);
  const currentTeamRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (VIEW_PARAMS.some((key) => paramsRef.current.has(key))) return;
    if (lastViewTeamRef.current !== currentTeamRef.current) return;
    setParams(lastViewRef.current);
  }, [setParams]);
  // A hidden <Activity> keeps its DOM, so playing media would carry on, audible,
  // behind the next page. Layout-effect cleanups run when it hides.
  const huddleRootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = huddleRootRef.current;
    return () =>
      root?.querySelectorAll<HTMLMediaElement>('video, audio').forEach((media) => media.pause());
  }, []);
  useEffect(() => {
    if (!onScreen) return;
    // The search draft, not the URL's `q`: the URL follows it after a pause, and
    // leaving inside that pause would otherwise lose what was typed.
    lastViewTeamRef.current = currentTeamRef.current;
    lastViewRef.current = {
      conversation: params.get('conversation'),
      post: params.get('post') || params.get('postId'),
      view: params.get('view'),
      q: searchQuery,
    };
  }, [onScreen, params, searchQuery]);
  const [posts, setPosts] = useState<HuddlePost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A failed inbox send or inline edit. Separate from `error` above, which is
  // a feed-load failure and takes the feed's place on screen.
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [threadByMenuOpen, setThreadByMenuOpen] = useState(false);
  const [teamMenuOpen, setTeamMenuOpen] = useState(false);
  // How the inbox groups posts into conversations. Persisted so a reload
  // keeps the reader's choice; switching it only re-runs the grouping
  // function below, it never refetches. A linked conversation or post brings
  // its own grouping without overwriting the saved one (posts are found by
  // session).
  const [storedThreadBy, _setThreadBy] = useState<ThreadBy>(loadStoredThreadBy);
  // A post link opens the post's session, even when All is the saved grouping:
  // SuperChatInbox can't scroll to a message yet, and a session's short thread
  // keeps the post in view (see docs/superchat-inbox-gaps.md).
  const threadBy =
    threadByOf(conversationParam) ?? (postParam ? 'session' : null) ?? storedThreadBy;
  const setThreadBy = useCallback(
    (next: ThreadBy) => {
      _setThreadBy(next);
      // The open conversation belongs to the old grouping.
      setParams({ conversation: null, post: null, postId: null });
      try {
        localStorage.setItem(THREAD_BY_KEY, next);
      } catch {
        // Storage may be unavailable (private mode, embedded webview) — the
        // in-memory choice for this session still works.
      }
    },
    [setParams],
  );
  const { user } = useSession();
  const [sidebarWidth, setSidebarWidth] = useStoredSidebarWidth(user?.id);
  const {
    selectedTeamId: contextTeamId,
    selectedTeam,
    isSelectedTeamMember,
    setSelectedTeamId,
    teams,
    allTeams,
    isAdmin,
    currentTime,
    teamsReady,
    activeClockEvent,
  } = useTeam();
  currentTeamRef.current = contextTeamId;
  // An organization owner can open a team they haven't joined, but its feed is
  // members-only: the team has no Huddle here until they join it.
  const unjoinedTeam = selectedTeam && !isSelectedTeamMember ? selectedTeam : null;
  const selectedTeamId = unjoinedTeam ? null : contextTeamId;

  // Personal is a view, not a team selection: entering it leaves the selected
  // team and org alone, so the team picker stays put. It shows the posts in the
  // caller's personal team, fetched separately over REST. Having the Personal
  // team itself selected (e.g. from the header switcher) lands in the same view.
  //
  // It lives in the URL because the selected team is not the Personal team:
  // without `?view=me` a reloaded or shared link would fall back to the team
  // feed, where a Personal conversation reads as not found.
  const showMe = params.get('view') === 'me';
  // A team switch while reading Personal leaves that view. When Huddle resumes
  // behind an explicit Personal post link, the team can already have changed on
  // another page. In that case the link selects the destination.
  const previousScope = useRef({ team: contextTeamId, visible: false });
  useEffect(() => {
    const previous = previousScope.current;
    previousScope.current = { team: contextTeamId, visible: teamsReady };
    if (previous.team !== contextTeamId && showMe && (previous.visible || !postParam)) {
      setParams({ view: null });
    }
  }, [contextTeamId, showMe, postParam, teamsReady, setParams]);
  useEffect(
    () => () => {
      previousScope.current.visible = false;
    },
    [],
  );
  const personalTeamId = allTeams.find((t) => t.isPersonal)?.id ?? null;
  const scope: 'team' | 'me' =
    showMe || (selectedTeamId !== null && selectedTeamId === personalTeamId) ? 'me' : 'team';
  // Where the inbox's chat input posts: the Personal team in the Personal
  // view, the selected team otherwise.
  const postingTeamId = scope === 'me' ? personalTeamId : selectedTeamId;

  // @mentions reach the whole team, not just whoever is in the open thread.
  const mentions = useTeamMentions(postingTeamId);
  // A teammate picked with `@` goes in as a link to their profile, which the
  // posted message draws as a chip.
  const personTrigger = usePersonTrigger(mentions);
  // `#` searches the team's tickets; a pick goes in as a link to it. The
  // Ticket button types the `#` (TicketButton).
  const postingTeam = allTeams.find((t) => t.id === postingTeamId);
  const ticketTrigger = useTicketTrigger(postingTeamId, postingTeam);
  // A GitHub or Redmine issue address in a post goes out as its ticket's chip (#971).
  const withIssueTickets = useIssueLinkTickets();
  // The conversations with a send in flight: guards re-entry in each, as
  // SuperChat's busy Send does (see handleMessageSent).
  const sendingInRef = useRef(new Set<string>());
  // The open "Send later…" dialog: settles the send that is waiting on it.
  const [schedulePrompt, setSchedulePrompt] = useState<{
    resolve: (schedule: PostSchedule) => void;
    reject: () => void;
  } | null>(null);
  const askForSchedule = () =>
    new Promise<PostSchedule>((resolve, reject) =>
      setSchedulePrompt({ resolve, reject: () => reject(new Error('Scheduling cancelled')) }),
    );
  // The open "won't show here" warning (#866): settles the send waiting on it.
  // Cancel rejects, which puts the draft back in the composer.
  const [elsewherePrompt, setElsewherePrompt] = useState<{
    reasons: string[];
    destination: string;
    resolve: () => void;
    reject: () => void;
  } | null>(null);
  const confirmSendElsewhere = (reasons: string[], destination: string) =>
    new Promise<void>((resolve, reject) =>
      setElsewherePrompt({
        reasons,
        destination,
        resolve,
        reject: () => reject(new Error('Sending cancelled')),
      }),
    );
  const teamOptions = teams.filter((t) => !t.isPersonal && isTeamMember(t, user?.id ?? null));
  // Catch up follows the bell, which counts every organization, so its team chips do too.
  const catchUpTeams = useMemo(
    () => allTeams.filter((t) => !t.isPersonal && isTeamMember(t, user?.id ?? null)),
    [allTeams, user?.id],
  );
  const catchUpTeamIds = useMemo(() => catchUpTeams.map((t) => t.id), [catchUpTeams]);
  const teamPickerValue = scope === 'me' ? PERSONAL_VIEW : (selectedTeamId ?? '');
  const teamPickerLabel =
    scope === 'me'
      ? 'Personal'
      : (teamOptions.find((t) => t.id === selectedTeamId)?.name ?? 'Select team');
  const selectTeamView = (value: string) => {
    // DropdownItem doesn't close its menu on its own.
    setTeamMenuOpen(false);
    if (value === PERSONAL_VIEW) {
      setParams({ view: 'me', conversation: null, post: null, postId: null }, 'push');
      return;
    }
    setParams({ view: null, conversation: null, post: null, postId: null }, 'push');
    setSelectedTeamId(value);
  };
  // How far back each feed reaches. The team feed and the Personal view keep
  // their own windows; the team's resets when the selected team changes.
  const teamFeedKey = `team:${selectedTeamId}`;
  const teamWindow = useFeedWindow(teamFeedKey);
  const meWindow = useFeedWindow(ME_FEED_KEY);
  const feedWindow = scope === 'me' ? meWindow : teamWindow;

  const [myPosts, setMyPosts] = useState<HuddlePost[]>([]);
  // Starts true so the Personal view's first render shows the spinner, not an
  // empty feed, before its fetch effect runs.
  const [myPostsLoading, setMyPostsLoading] = useState(true);
  const [myPostsError, setMyPostsError] = useState<string | null>(null);
  const { since: meSince, beginRefresh: beginMeRefresh } = meWindow;
  const meLoadedRef = useRef(false);
  // Resolves to the posts it loaded, or null when the fetch failed or was superseded.
  const refreshMyPosts = useCallback(async (): Promise<HuddlePost[] | null> => {
    const finish = beginMeRefresh();
    try {
      const asOf = Date.now();
      const page = await huddleApi.getMyPosts(meSince);
      if (!finish({ ok: true, hasMore: page.hasMore })) return null;
      // The server's names as of the fetch, newer than any rename made before it.
      noteVideoNames(postVideoNames(page.posts), asOf);
      setMyPosts(page.posts);
      setMyPostsError(null);
      meLoadedRef.current = true;
      return page.posts;
    } catch (err) {
      if (!finish({ ok: false })) return null;
      console.error('[Huddle] refreshMyPosts failed:', err);
      // Only the first load replaces the feed; a failed older window keeps what
      // is loaded and reports through the list footer's Retry.
      if (!meLoadedRef.current) setMyPostsError('Failed to load your posts.');
      return null;
    }
  }, [meSince, beginMeRefresh]);
  useEffect(() => {
    if (scope !== 'me') return;
    // No spinner here: a widened window or a return to Personal keeps the posts
    // already on screen while the fetch runs.
    refreshMyPosts().finally(() => setMyPostsLoading(false));
  }, [scope, refreshMyPosts]);

  // Live session state for the inbox titles and the classic card header. The
  // posts publication only fires on post writes, so a clock-out would never
  // reach the feed on its own — `clock.liveForTeams` carries every still-open
  // session for the team in scope.
  const liveTeamIds = useMemo(() => (postingTeamId ? [postingTeamId] : []), [postingTeamId]);
  const { docs: liveClockEvents } = useLiveClockEvents(liveTeamIds);

  // Last REST snapshot for the team, replaced wholesale on every refetch (not
  // merged) so an edit or delete that happened while DDP was disconnected is
  // reflected, and a post absent from a later snapshot doesn't linger forever.
  const restPostsRef = useRef<Map<string, HuddlePost>>(new Map());
  // Reconfirms still in flight (handleMessageReconfirmed).
  const pendingReconfirmsRef = useRef(0);

  // Build the feed from the DDP cache plus any pending overlay posts. Lifted to
  // component scope so posting and pull-to-refresh can trigger an immediate
  // re-sync.
  const syncPosts = useCallback(() => {
    if (!selectedTeamId) return;
    const ddp = getDdpClient();
    const byId = new Map<string, HuddlePost>();
    for (const p of ddp.docs('huddlePosts')) {
      if (p.teamId !== selectedTeamId) continue;
      const post = { ...p, id: (p.id ?? p._id) as string } as unknown as HuddlePost;
      byId.set(post.id, post);
    }
    // REST snapshot wins over the DDP cache when it's newer — DDP may be
    // holding a stale copy while the socket is disconnected (e.g. backgrounded
    // for a Pulse recording), so a plain "DDP always wins" merge would hide
    // REST-only edits indefinitely.
    for (const [id, restPost] of restPostsRef.current) {
      const ddpPost = byId.get(id);
      if (
        !ddpPost ||
        new Date(restPost.updatedAt).getTime() > new Date(ddpPost.updatedAt).getTime()
      ) {
        byId.set(id, restPost);
      } else if (restPost.session?.endTime != null && ddpPost.session?.endTime == null) {
        // Clock-out doesn't touch the post, so the DDP copy keeps its open
        // session snapshot; take the closed one from the post-clock-out refetch.
        byId.set(id, { ...ddpPost, session: restPost.session });
      } else if ((restPost.scheduleVersion ?? 0) > (ddpPost.scheduleVersion ?? 0)) {
        // Delivery and reschedule don't bump updatedAt either (so a scheduled
        // post isn't shown as edited), so compare scheduleVersion instead —
        // it's bumped on every write to deliverAt/deliveredAt/postDate.
        // Whichever copy has the higher version is the newer one: this
        // covers Send now / Reschedule made from another tab, or made here
        // while DDP was disconnected, without letting an older cached REST
        // snapshot (e.g. from right after the post was created, before
        // either happened) undo a delivery or reschedule that's since
        // happened live.
        byId.set(id, {
          ...ddpPost,
          deliverAt: restPost.deliverAt,
          deliveredAt: restPost.deliveredAt,
          postDate: restPost.postDate,
          // Delivery gives the post its conversation.
          conversationId: restPost.conversationId,
          scheduleVersion: restPost.scheduleVersion,
        });
      }
      const currentPost = byId.get(id)!;
      const merged = withClockVideoProgress(currentPost, restPost);
      if (merged !== currentPost) byId.set(id, merged);
      // Linking or stopping a timer doesn't touch its post either, and may come
      // on top of any merge above: fill a missing timer, and keep the stint's
      // closed time over an open one.
      if (
        restPost.timer &&
        (!merged.timer ||
          (restPost.timer.endTime != null &&
            merged.timer.endTime == null &&
            merged.timer.startTime === restPost.timer.startTime))
      ) {
        byId.set(id, { ...merged, timer: restPost.timer });
      }
      // Reconfirming doesn't touch the post's updatedAt either (its wording is
      // unchanged): keep whichever confirmation of this same version is the
      // later one. An edit since clears it, and must not get it back.
      const current = byId.get(id)!;
      if (
        restPost.reconfirmation &&
        restPost.updatedAt === current.updatedAt &&
        (!current.reconfirmation ||
          new Date(restPost.reconfirmation.time).getTime() >
            new Date(current.reconfirmation.time).getTime())
      ) {
        byId.set(id, { ...current, reconfirmation: restPost.reconfirmation });
      }
    }
    const teamPosts = [...byId.values()].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    setPosts(teamPosts);
  }, [selectedTeamId]);

  // Fetch the feed over REST and overlay it. Used by pull-to-refresh and as a
  // fallback when the live DDP socket is down (dropped while backgrounded for a
  // Pulse recording), so the feed still updates without a reconnect.
  const { since: teamSince, settle: settleTeam, beginRefresh: beginTeamRefresh } = teamWindow;
  /** Resolves false when the fetch failed. */
  const refreshFeed = useCallback(async (): Promise<boolean> => {
    if (!selectedTeamId) return true;
    const finish = beginTeamRefresh();
    try {
      const asOf = Date.now();
      const page = await huddleApi.getPosts(selectedTeamId, teamSince);
      if (!finish({ ok: true, hasMore: page.hasMore })) return true;
      // The server's names as of the fetch, whichever copy of a post wins below.
      noteVideoNames(postVideoNames(page.posts), asOf);
      restPostsRef.current = new Map(page.posts.map((post) => [post.id, post]));
      syncPosts();
      // A fetched snapshot is real data, even when it is empty.
      setLoading(false);
      setError(null);
      return true;
    } catch (err) {
      if (!finish({ ok: false })) return true;
      console.error('[Huddle] refreshFeed failed:', err);
      return false;
    }
  }, [selectedTeamId, teamSince, syncPosts, beginTeamRefresh]);

  const feedLoading = scope === 'me' ? myPostsLoading : loading;
  const feedError = scope === 'me' ? myPostsError : error;
  const windowPosts = scope === 'me' ? myPosts : posts;
  const windowTarget = postParam
    ? windowPosts.find((post) => post.id === postParam && post.teamId === postingTeamId)
    : undefined;
  const { result: linkedPostResult, retry: retryLinkedPost } = useLinkedHuddlePost(
    onScreen && teamsReady && !feedLoading && !feedError && !windowTarget ? postingTeamId : null,
    postParam,
    user?.id,
  );
  const archivedPost = linkedPostResult?.state === 'found' ? linkedPostResult.post : null;
  // Wire pull-to-refresh (swipe down) to the REST refetch for whichever scope
  // is active.
  const refreshActiveScope = useCallback(async () => {
    retryLinkedPost();
    if (scope === 'me') await refreshMyPosts();
    else await refreshFeed();
  }, [scope, refreshMyPosts, refreshFeed, retryLinkedPost]);
  // A timer or today's plan posted from another page: read it now, not when DDP says.
  useHuddleRefreshRequests(refreshActiveScope);

  // A post's `session.endTime` is a snapshot from when it was last fetched —
  // clocking out doesn't touch the huddlePosts document, so the change stream
  // behind the posts subscription never fires for it. The live clock event
  // list above drops a session the instant it closes, so refetch only when a
  // session that was open in scope has closed — not on first load, a team
  // switch or a clock-in. In Personal only the caller's own sessions count.
  const liveClockEventIdsKey = liveClockEvents
    .map((d) => `${d._id}:${d.endTime ?? 'open'}`)
    .join(',');
  const openSessionsRef = useRef<Map<string, string>>(new Map());
  const refreshActiveScopeRef = useRef(refreshActiveScope);
  refreshActiveScopeRef.current = refreshActiveScope;
  useEffect(() => {
    const inScope = new Set(liveTeamIds);
    const open = new Map<string, string>();
    for (const d of liveClockEvents) {
      const teamId = String(d.teamId ?? '');
      if (d.endTime != null || !inScope.has(teamId)) continue;
      if (scope === 'me' && d.userId !== user?.id) continue;
      open.set(String(d._id), teamId);
    }
    const previous = openSessionsRef.current;
    openSessionsRef.current = open;
    const closed = [...previous].some(([id, teamId]) => inScope.has(teamId) && !open.has(id));
    if (closed) void refreshActiveScopeRef.current();
  }, [liveClockEventIdsKey, liveTeamIds, scope, user?.id]);

  // A team's feed starts over when the selected team changes — and only then.
  // Huddle is paused (see AppLayout) when another page is showing, which runs
  // every effect's cleanup; the posts already on screen must survive that.
  const loadedTeamRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedTeamId) {
      loadedTeamRef.current = null;
      setPosts([]);
      setLoading(false);
      return;
    }
    if (loadedTeamRef.current === selectedTeamId) return;
    loadedTeamRef.current = selectedTeamId;
    setPosts([]);
    restPostsRef.current.clear();
    setLoading(true);
    setError(null);
  }, [selectedTeamId]);

  // The live subscription hasn't delivered in time: fetch over REST, and only
  // when that fails too say so — an empty feed would read as "no posts" (and
  // offer the starter conversation).
  const refreshFeedRef = useRef(refreshFeed);
  refreshFeedRef.current = refreshFeed;
  useEffect(() => {
    if (!loading || !selectedTeamId) return;
    const loadingFallback = setTimeout(() => {
      void refreshFeedRef.current().then((ok) => {
        if (ok) return;
        setLoading(false);
        setError('Failed to load posts. Pull down to retry.');
      });
    }, LOAD_TIMEOUT_MS);
    return () => clearTimeout(loadingFallback);
  }, [loading, selectedTeamId]);

  // Subscribe to the live DDP publication for the team's posts in the window.
  // The subscription is the one source of the posts: REST only answers whether
  // older posts exist (fetching them there too downloaded every post twice),
  // unless the socket is down — then REST carries the feed instead.
  useEffect(() => {
    if (!selectedTeamId) return;

    const ddp = getDdpClient();
    let cancelled = false;
    let offChange = () => {};
    let markReady = () => {};
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    // The feed is rebuilt from the DDP cache only once the window's posts are
    // all in, then on every change. Not before: returning to a paused Huddle
    // re-subscribes, and the cache is empty until the posts arrive again —
    // syncing then would blank the feed and lose the open conversation and the
    // list's scroll position.
    const unsub = ddp.subscribe('huddlePosts.byTeam', [selectedTeamId, teamSince], () => {
      if (cancelled) return;
      setLoading(false);
      setError(null);
      syncPosts();
      offChange();
      offChange = ddp.onCollectionChange('huddlePosts', syncPosts);
      markReady();
    });

    if (ddp.status === 'failed') {
      // Dropped while the app was backgrounded for a Pulse recording.
      void refreshFeed();
    } else {
      // Settle the window once its posts are in, so the list's end doesn't ask
      // for an older window before this one has rendered.
      void Promise.all([huddleApi.hasPostsBefore(selectedTeamId, teamSince), ready])
        .then(([hasMore]) => {
          if (!cancelled) settleTeam(teamFeedKey, { ok: true, hasMore });
        })
        .catch((err) => {
          console.error('[Huddle] hasPostsBefore failed:', err);
          if (!cancelled) settleTeam(teamFeedKey, { ok: false });
        });
    }

    return () => {
      cancelled = true;
      unsub();
      offChange();
    };
  }, [selectedTeamId, teamSince, teamFeedKey, syncPosts, refreshFeed, settleTeam]);

  // The posts driving the inbox: one team's feed, or (in the "Me" scope) the
  // caller's personal team.
  const activePosts = useMemo(
    () => (archivedPost ? [...windowPosts, archivedPost] : windowPosts),
    [windowPosts, archivedPost],
  );
  // The conversation topics (#866) the posts belong to, with the names I see.
  const postWindowHours = allTeams.find((t) => t.id === postingTeamId)?.resolvedSettings
    .huddleClosedWorkdayHours?.value;
  const {
    topics,
    ready: topicsReady,
    failed: topicsFailed,
    refresh: refreshTopics,
    canStartStandup,
  } = useConversationTopics(postingTeamId, activePosts, postWindowHours);
  // Pull-to-refresh reloads the conversations' names too: a rename by someone
  // else reaches no live feed.
  useRefresh(
    useCallback(async () => {
      await Promise.all([refreshActiveScope(), refreshTopics()]);
    }, [refreshActiveScope, refreshTopics]),
  );
  const myScheduledPosts = useMemo(
    () => activePosts.filter((p) => p.userId === user?.id && isAwaitingDelivery(p)),
    [activePosts, user?.id],
  );

  // Personal scope has no live subscription at all (huddle.getMyPosts is a
  // one-time REST call), and a team's own DDP feed can just as easily be
  // disconnected (mobile backgrounded for a Pulse recording) — either way, a
  // post's own Agenda-driven delivery while this tab is open would otherwise
  // never update it here. Poll the active scope's own REST refresh while any
  // of mine are still waiting, matching Agenda's own processEvery, so the
  // dashed bubble and "Scheduled (n)" catch up without a manual refresh.
  useEffect(() => {
    if (!myScheduledPosts.length) return;
    const id = setInterval(() => void refreshActiveScopeRef.current(), 30_000);
    return () => clearInterval(id);
  }, [myScheduledPosts.length]);

  // A post link (dashboard Recent Activity, clock-in/out and huddle-comment
  // notifications) opens the conversation containing it once loaded. Its team
  // comes in the link's ?team= (TeamContext switches to it); a search that
  // would hide it is cleared when it resolves. Against the active scope, since
  // Personal fetches its own posts.
  // A boolean, not the array itself: that gets a fresh identity on every DDP
  // change event.
  const targetPost = windowTarget ?? archivedPost;
  const targetPostLoaded = !!targetPost;
  // One condition for every archived-link behavior: keeping `?post=` in the URL,
  // opening the thread at the post, and leaving it for the recent messages. It
  // follows where the post falls, not how it was loaded, so a reader who has
  // already widened the window gets the same result as a fresh visit.
  const archivedTarget =
    targetPost && (archivedPost || isOutsideFirstWindow(targetPost, user?.id)) ? targetPost : null;
  const linkIsArchived = !!archivedTarget;
  // A scheduled post has no permanent conversation until it is delivered, and
  // delivery may put it in another workday: its link keeps the id until then,
  // but it is not archived (the thread still opens at the newest message).
  const linkIsPendingDelivery =
    !!targetPost && isAwaitingDelivery(targetPost) && !targetPost.conversationId;
  const linkKeepsPostId = linkIsArchived || linkIsPendingDelivery;
  const waitingForPostTopics =
    !!targetPost &&
    !targetPost.clockEventId &&
    !targetPost.conversationId &&
    isAwaitingDelivery(targetPost) &&
    !topicsReady;
  const topicLookupFailed = waitingForPostTopics && topicsFailed;

  // Team admins (and org owners) get the extra session-title detail (hours,
  // no-wrap-up warning). Not in Personal: `isAdmin` there reflects the
  // Personal team, where everyone is admin, not the posts' source teams.
  const viewerIsAdmin = scope === 'team' && isAdmin;
  const viewer = useMemo(
    () => ({ userId: user?.id ?? '', isAdmin: viewerIsAdmin }),
    [user?.id, viewerIsAdmin],
  );

  // ── SuperChatInbox mapping (memoized — posts update via DDP) ──
  // Keyed on the post arrays themselves: syncPosts/refreshMyPosts replace them
  // on every change, including ones that don't bump `updatedAt` (clock-in
  // linking a plan to its session, clock-out closing it). `nowMinute` keeps a
  // live session's worked duration moving without regrouping every second.
  const nowMinute = Math.floor(currentTime / 60_000) * 60_000;
  // A rename doesn't change the post, so the feed rebuilds on a name itself.
  const videoNamesVersion = useVideoNamesVersion();
  const allConversations = useMemo(() => {
    const grouped = postsToConversations(
      activePosts,
      threadBy,
      viewer,
      nowMinute,
      activePosts,
      topics,
    );
    if (!user) return grouped;
    const me = { userId: user.id, name: user.name };
    return withTopicConversations(
      withTodayConversation(grouped, threadBy, me, scope, nowMinute),
      threadBy,
      topics,
      me,
      nowMinute,
      conversationParam,
    );
  }, [
    activePosts,
    threadBy,
    viewer,
    nowMinute,
    user,
    scope,
    videoNamesVersion,
    topics,
    conversationParam,
  ]);
  // Search runs over whole conversations (titles, people, clock lines, post
  // fields), after grouping, so a match keeps its thread intact. All has just
  // the one thread, so there it narrows the posts in it instead.
  // With nothing to group (no posts at all, or in Session none made on the
  // clock), the inbox shows a starter conversation instead: SuperChat's chat
  // input only exists inside an open conversation, and it is where the first
  // update gets posted.
  const postConversations = useMemo(() => {
    const nothingGrouped = allConversations.length === 0 && !searchQuery.trim();
    // Conversation grouping already lists its open topics, posts or not.
    const topicsListed = threadBy === 'conversation' && allConversations.length > 0;
    if ((activePosts.length === 0 || nothingGrouped) && user && !topicsListed) {
      return [
        starterConversation({ userId: user.id, name: user.name }, scope, nowMinute, threadBy),
      ];
    }
    if (threadBy === 'all' && searchQuery.trim()) {
      const matches = searchPosts(activePosts, searchQuery, viewer);
      return postsToConversations(matches, 'all', viewer, nowMinute, activePosts);
    }
    return searchConversations(allConversations, activePosts, searchQuery);
  }, [allConversations, activePosts, searchQuery, user, scope, threadBy, viewer, nowMinute]);
  const [catchUpOpen, setCatchUpOpen] = useState(false);
  // The team's notifications join the list as topics of their own, and count as
  // unread on the conversations whose posts they are about (#914).
  const {
    conversations,
    markConversationRead,
    cards: catchUpCards,
  } = useNotificationTopics({
    teamId: scope === 'team' ? selectedTeamId : null,
    teamIds: catchUpTeamIds,
    naming: allTeams.find((t) => t.id === postingTeamId),
    conversations: postConversations,
    posts: activePosts,
    query: searchQuery,
  });
  // Links to teammates and tickets show as chips that open in the app.
  const renderPlugins = useMemo(
    () => [
      createCodePlugin(),
      imagePlugin,
      createMermaidPlugin(),
      // In your plan post for the session you're in, a ticket chip has a ▶
      // (M4); a "Working on …" update has its stint's time beside it.
      withWorkingTimer(
        withPlanStart(
          createReferencesPlugin({
            triggers: [PERSON_LINKS, TICKET_LINKS],
            onOpen: (reference) => navigate(reference.href),
          }),
        ),
      ),
    ],
    [navigate],
  );
  // The posted plan is the launching point for the day: your plan post for
  // the session you're clocked in to starts and stops its tickets' timers.
  const running = useRunningTickets(!!activeClockEvent).tickets;
  const sessionPlan = useSessionPlan();
  const {
    togglePlanTicket,
    isBusy: isPlanTicketBusy,
    busy: ticketTimerBusy,
    isRunning: isPlanTicketRunning,
    addBackPrompt,
  } = usePlanTicketStart(running, sessionPlan);
  const planStart = useMemo<PlanStart>(() => {
    const sessionId = activeClockEvent && !activeClockEvent.endTime ? activeClockEvent.id : null;
    return {
      postIds: new Set(
        sessionId && user
          ? activePosts
              .filter(
                (post) =>
                  post.userId === user.id && post.clockEventId === sessionId && !post.sessionUpdate,
              )
              .map((post) => post.id)
          : [],
      ),
      toggle: togglePlanTicket,
      isBusy: isPlanTicketBusy,
      busy: ticketTimerBusy,
      isRunning: isPlanTicketRunning,
      startLabel: clockText.startPlanTicketLabel,
      stopLabel: clockText.stopPlanTicketLabel,
    };
  }, [
    activeClockEvent,
    user,
    activePosts,
    togglePlanTicket,
    isPlanTicketBusy,
    ticketTimerBusy,
    isPlanTicketRunning,
  ]);
  const workingTimers = useMemo(
    () =>
      new Map(activePosts.flatMap((post) => (post.timer ? [[post.id, post.timer] as const] : []))),
    [activePosts],
  );
  // A post's Pulse video (its message's media, see superChatFeed.ts) is the
  // same card as everywhere else; here ▶ opens the conversation's media view.
  // Who owns each video in view, for Rename: its owner, not whoever posted it
  // (a post can carry a ticket's videos). Read through a ref, so the media
  // callbacks below keep their identity as posts change.
  const videoOwners = useRef(new Map<string, string | null>());
  videoOwners.current = useMemo(() => {
    const owners = new Map<string, string | null>();
    for (const post of activePosts) {
      for (const att of post.attachments) {
        const video = att.type === 'video' ? pulseArtifactId(att.url) : null;
        if (video) owners.set(video, att.ownerId ?? null);
      }
    }
    return owners;
  }, [activePosts]);
  const ownsVideo = useCallback(
    (videoId: string) => !!user?.id && videoOwners.current.get(videoId) === user.id,
    [user?.id],
  );
  // A notification topic's message that takes an answer draws its buttons here;
  // a Pulse video is our card (▶ opens it in the media view), never folded
  // into a gallery; an image is SuperChat's own tile, and two or more its
  // gallery.
  const renderMessageMedia = useCallback<SuperChatRenderMessageMedia>(
    ({ message, attachment, open, launchId, maxSize }) =>
      isNoticeActionsMedia(attachment) ? (
        <NoticeActions notificationId={message.id} />
      ) : pulseVideoOfMedia(attachment) ? (
        <PulseVideoPlayer
          maxSize={maxSize}
          video={attachment.id}
          title={videoLabel(attachment.title, attachment.id)}
          caption={attachment.title}
          renamable={ownsVideo(attachment.id)}
          onOpen={open && (() => open(true))}
          launchId={launchId}
        />
      ) : null,
    [ownsVideo],
  );
  // The conversation's media view (SuperChat's feed of its photos and
  // videos). Opening one is a tap to watch it, so a clip starts with its sound,
  // as on every card (the player's own mute is in its bar); a Pulse video's ⋯
  // menu is there too, to copy its link or rename one of your own.
  const mediaFeedProps = useMemo<SuperChatMediaFeedProps>(
    () => ({
      // Mobile first: each clip edge to edge, and on a phone the media view
      // takes the whole screen above the message box.
      layout: 'overlay',
      muted: false,
      // Each item in a player that shows a Pulse video's captions.
      renderMedia: renderSuperChatMedia,
      // A Pulse video's menu; an image or an uploaded file has none.
      renderActions: ({ attachment }) =>
        pulseVideoOfMedia(attachment) ? (
          <VideoMenu
            video={attachment.id}
            name={attachment.title ?? null}
            label={videoLabel(attachment.title, attachment.id)}
            renamable={ownsVideo(attachment.id)}
            inFeed
          />
        ) : null,
    }),
    [ownsVideo],
  );

  // SuperChatInbox has no slot for its list header, so the page's filters are
  // portaled into it.
  const feedRef = useRef<HTMLDivElement>(null);
  const listHeaderEl = useInboxSlot(feedRef, findListHeader);
  const conversationHeaderEl = useInboxSlot(feedRef, findConversationHeader);
  const conversationShown = useIsShown(conversationHeaderEl);
  // Pushes about this team are skipped while it's on screen (#784).
  useHuddleViewing(scope === 'team' ? selectedTeamId : null);

  // Both filter dropdowns share one look: equal-width bordered fields with a
  // small legend notched into the top border.
  const filterFieldClass = 'relative flex min-w-0 flex-1 [&>*]:min-w-0 [&>*]:flex-1';
  const filterLegendClass =
    'pointer-events-none absolute -top-1.5 start-2 z-10 bg-background px-1 text-[10px] leading-none text-muted-foreground';
  const filterTriggerClass =
    'w-full justify-between gap-1 border border-input bg-background px-2.5';

  const groupByDropdown = (
    <div className={filterFieldClass}>
      <span aria-hidden className={filterLegendClass}>
        Group by
      </span>
      <Dropdown
        open={threadByMenuOpen}
        onOpenChange={setThreadByMenuOpen}
        trigger={
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Group by: ${THREAD_BY_LABELS[threadBy]}`}
            className={filterTriggerClass}
          >
            <span className="min-w-0 truncate">{THREAD_BY_LABELS[threadBy]}</span>
            <FontAwesomeIcon icon={faChevronDown} className="shrink-0 text-xs" />
          </Button>
        }
      >
        {THREAD_BY_OPTIONS.map((option) => (
          <Fragment key={option}>
            <DropdownItem
              icon={<SelectedCheck selected={option === threadBy} />}
              onClick={() => {
                setThreadBy(option);
                // DropdownItem doesn't close its menu on its own.
                setThreadByMenuOpen(false);
              }}
            >
              <span className="flex flex-col">
                <span className="flex items-center gap-2">
                  {THREAD_BY_LABELS[option]}
                  {(option === 'all' || option === 'conversation') && (
                    <Badge variant="secondary" size="sm">
                      New
                    </Badge>
                  )}
                </span>
                <Text as="span" variant="muted" size="xs" className="max-w-56 whitespace-normal">
                  {THREAD_BY_DESCRIPTIONS[option]}
                </Text>
              </span>
            </DropdownItem>
            {option === 'all' && <DropdownSeparator />}
          </Fragment>
        ))}
      </Dropdown>
    </div>
  );

  // Search, then team picker (left) and Group by (right). "Personal" is a view
  // (see `showMe`); picking a team uses the same setSelectedTeamId as the
  // header team switcher.
  const inboxControls = (
    <div className="huddle-inbox-controls flex w-full min-w-0 flex-col gap-3">
      <div className="huddle-search-row flex items-center gap-2">
        <div className="huddle-search relative min-w-0 flex-1">
          <FontAwesomeIcon
            icon={faMagnifyingGlass}
            aria-hidden
            className="pointer-events-none absolute start-3 top-1/2 z-10 -translate-y-1/2 text-xs text-neutral-400"
          />
          <Input
            label="Search posts"
            hideLabel
            size="sm"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search posts, people, tickets, dates…"
            className="ps-8"
          />
        </div>
        {scope === 'team' && postingTeamId && user && (
          <NewConversationButton
            teamId={postingTeamId}
            roster={mentions.options}
            viewerId={user.id}
            onCreated={(created) => void openTopic(created.id)}
            onUndone={(undone) => closeUndoneTopic(undone)}
          />
        )}
      </div>
      <ButtonGroup orientation="horizontal">
        <div className={filterFieldClass}>
          <span aria-hidden className={filterLegendClass}>
            Team
          </span>
          <Dropdown
            open={teamMenuOpen}
            onOpenChange={setTeamMenuOpen}
            trigger={
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Team: ${teamPickerLabel}`}
                className={filterTriggerClass}
              >
                <span className="min-w-0 truncate">{teamPickerLabel}</span>
                <FontAwesomeIcon icon={faChevronDown} className="shrink-0 text-xs" />
              </Button>
            }
          >
            {[{ id: PERSONAL_VIEW, name: 'Personal' }, ...teamOptions].map((option) => (
              <DropdownItem
                key={option.id}
                icon={<SelectedCheck selected={option.id === teamPickerValue} />}
                onClick={() => selectTeamView(option.id)}
              >
                {option.name}
              </DropdownItem>
            ))}
          </Dropdown>
        </div>
        {groupByDropdown}
      </ButtonGroup>
      {scope === 'team' && postingTeamId && canStartStandup && (
        <StartStandupButton
          teamId={postingTeamId}
          topics={topics}
          onStarted={(standup) => void openTopic(standup.id)}
          onUndone={(undone) => closeUndoneTopic(undone)}
          onError={(err) =>
            setInboxError(
              composerErrorMessage(err, 'Could not start the standup. Please try again.'),
            )
          }
        />
      )}
      {searchQuery.trim() && conversations.length === 0 && (
        <Text as="p" variant="muted" size="xs" role="status">
          No matching posts
        </Text>
      )}
    </div>
  );

  // The conversation the inbox has open (controlled — see onConversationOpened
  // below).
  //
  // A linked id is resolved against every conversation, not the search-filtered
  // list, so the search box can't hide what the link points at. The starter
  // conversation is the one id that exists only in the rendered list. An id
  // that resolves to nothing is a dead link rather than a reason to open
  // someone else's conversation, so it gets the not-found state instead of
  // silently falling back to the first one.
  const linkedConversation = conversationParam
    ? (allConversations.find((c) => c.id === conversationParam) ??
      conversations.find((c) => c.id === conversationParam) ??
      null)
    : null;
  const activeConversation = conversationParam
    ? linkedConversation
    : defaultConversation(conversations, threadBy, nowMinute, topics.openWorkdayId);
  // SuperChat opens at the newest bubble. For a linked post before the window
  // the intervening messages haven't been read; show its end of the thread
  // until the reader chooses the recent messages or sends one.
  const archivedIndex =
    archivedTarget && linkedConversation
      ? linkedConversation.thread.findIndex((message) => message.id === archivedTarget.id)
      : -1;
  const hasNewerMessages =
    !!linkedConversation &&
    archivedIndex >= 0 &&
    linkedConversation.thread.slice(archivedIndex + 1).some((message) => message.type !== 'system');
  const inboxConversations = useMemo(
    () =>
      hasNewerMessages
        ? conversations.map((conversation) =>
            conversation.id === conversationParam
              ? { ...conversation, thread: conversation.thread.slice(0, archivedIndex + 1) }
              : conversation,
          )
        : conversations,
    [conversations, conversationParam, hasNewerMessages, archivedIndex],
  );
  const openConversation = (conversationId: string) =>
    setParams({ conversation: conversationId, post: null, postId: null }, 'push');
  // A topic just made or started: reload the list first, so its thread is
  // there to open rather than a not-found.
  const openTopic = async (topicId: string) => {
    await refreshTopics();
    openConversation(conversationThreadId(topicId));
  };
  // A start was undone: its conversation is gone, so reload the list and, if it
  // was open, leave it for the default one (#967).
  const closeUndoneTopic = async (undone: HuddleConversation) => {
    await refreshTopics();
    // Read again: the reader may have opened another conversation meanwhile.
    const openNow = new URLSearchParams(liveLocation().search).get('conversation');
    if (liveLocation().pathname === HUDDLE_PATH && openNow === conversationThreadId(undone.id)) {
      setParams({ conversation: null, post: null, postId: null }, 'replace');
    }
  };
  // Opening a conversation reads its notifications, and so does one arriving in it
  // while it is open. A notification topic takes no posts: it is only read.
  const activeConversationId = activeConversation?.id;
  const pageVisible = usePageVisible();
  // The team and view being read, and the last one the open conversation was reset for (the
  // reset effect further down updates it, after this render's effects below have run).
  const scopeKey = `${contextTeamId}|${scope}`;
  const scopeKeyRef = useRef(scopeKey);

  useEffect(() => {
    // Not while Catch up is open (its cards are what is being read, one at a time), not in a
    // tab nobody is looking at, and not while a phone shows the list with the conversation
    // still open behind it; it reads what it holds when the conversation is on screen again.
    // Nor in the render that switches team or view: a notification topic's id (`notice:requests`)
    // is the same in every team, and the open conversation is only cleared after this runs, so
    // the new team's Requests would be read without being opened.
    // Nor while an older post hides the messages after it: they haven't been seen.
    if (scopeKeyRef.current !== scopeKey || hasNewerMessages) return;
    if (onScreen && pageVisible && conversationShown && !catchUpOpen && activeConversationId) {
      markConversationRead(activeConversationId);
    }
  }, [
    scopeKey,
    hasNewerMessages,
    onScreen,
    pageVisible,
    conversationShown,
    catchUpOpen,
    activeConversationId,
    markConversationRead,
  ]);
  const noticeOpen = isNoticeConversationId(activeConversationId);
  // The topic behind the open thread, when it is one (Conversation grouping).
  const activeTopicId = topicIdOfThread(activeConversation?.id);
  const activeTopic = activeTopicId ? (topics.byId.get(activeTopicId) ?? null) : null;
  // Under Author grouping, another teammate's thread holds their posts for the
  // whole team; a direct message is the way to write to them alone.
  const authorId = /^person:(.+)$/.exec(activeConversation?.id ?? '')?.[1];
  const otherAuthor =
    threadBy === 'person' && authorId && authorId !== user?.id && authorId !== SYSTEM_PARTICIPANT_ID
      ? { id: authorId, name: activeConversation?.title ?? '' }
      : null;
  // Where the writer sent the next post by picking it in the destination menu;
  // null follows the open thread. One-shot: cleared once the post is sent, and
  // when the thread or team changes.
  const [chosenDestinationId, setChosenDestinationId] = useState<string | null>(null);
  useEffect(() => {
    setChosenDestinationId(null);
  }, [activeConversation?.id, postingTeamId]);
  const chosenTopic = chosenDestinationId ? topics.byId.get(chosenDestinationId) : undefined;
  const chosenDestination =
    chosenTopic && topicAcceptsPosts(chosenTopic, topics.postWindowHours) ? chosenTopic : null;
  // An open conversation whose details haven't loaded can't be told from a
  // private one: nothing is sent to it unless the writer picked somewhere else.
  const threadUnresolved = !!activeTopicId && !activeTopic && !chosenDestination;
  // A workday that closed longer ago than the team's window takes no posts: the
  // message box stays off until the writer picks where the post goes.
  const threadLocked = isThreadLocked(activeConversation?.id, topics);
  const composerLocked = threadLocked && !chosenDestination;
  // When a thread locks under a writer who had the cursor in the message box,
  // focus moves to the destination menu's chip: the browser would otherwise
  // leave a caret in the disabled box, and the chip is what to do next. Never
  // when focus was elsewhere, and it never opens the menu.
  const destinationChipRef = useRef<HTMLButtonElement>(null);
  const messageBoxHadFocus = useRef(false);
  useEffect(() => {
    const track = (event: FocusEvent) => {
      const el = event.target;
      messageBoxHadFocus.current =
        el instanceof HTMLTextAreaElement && el.getAttribute('aria-label') === 'Message';
    };
    document.addEventListener('focusin', track);
    return () => document.removeEventListener('focusin', track);
  }, []);
  useEffect(() => {
    if (!composerLocked || !messageBoxHadFocus.current) return;
    messageBoxHadFocus.current = false;
    destinationChipRef.current?.focus();
  }, [composerLocked, activeConversation?.id]);

  // A locked thread needs its destination picker to enable the input.
  const composerLayout = useHuddleComposerLayout(
    postingTeamId,
    activeConversationId,
    composerLocked || noticeOpen,
  );

  // Where the composer's next post goes, shown whenever Send is available (#866).
  // The team names it too (a direct message names the person, its audience).
  const composerDestination = postDestination(
    activeConversation?.id,
    topics,
    chosenDestination?.id,
  );
  const destinationTeamName =
    scope === 'me' ? 'Personal' : (teamOptions.find((t) => t.id === selectedTeamId)?.name ?? '');
  const composerDestinationName = composerDestination
    ? composerDestination.kind === 'direct'
      ? topicTitle(composerDestination)
      : DESTINATION_TEXT.inTeam(destinationTeamName, topicTitle(composerDestination))
    : DESTINATION_TEXT.inTeam(destinationTeamName, DESTINATION_TEXT.newWorkday);
  // A Pulse video posts to the composer's destination, so it is on wherever a
  // typed post could go.
  const pulseDisabled = threadUnresolved || composerLocked || noticeOpen;
  const pulseTarget = postingTeamId
    ? {
        teamId: postingTeamId,
        ...(composerDestination ? { conversationId: composerDestination.id } : {}),
      }
    : null;
  const pulseCapture = useHuddlePulseCapture(
    pulseDisabled || !onScreen ? null : pulseTarget,
    composerDestinationName,
    activeConversationId,
  );
  // The open thread when it is a workday that no longer takes posts: its header
  // says so. One still inside the window takes posts like any other, so it
  // carries no badge (the destination menu says until when).
  const lockedWorkday = threadLocked ? activeTopic : null;
  const lockedWorkdayNote = lockedWorkday
    ? DESTINATION_TEXT.closedBadgeLabel(topicTitle(lockedWorkday))
    : undefined;

  // Switching team or view leaves the open conversation behind. Compared with
  // the previous value so a linked conversation survives the first render.
  // Skipped until the teams are in: `scope` can only be trusted once
  // `personalTeamId` is known, and the flip it makes on arrival is the app
  // settling, not the reader moving.
  // The grouping on screen now, for a send that finishes after it changed.
  const threadByRef = useRef(threadBy);
  useEffect(() => {
    threadByRef.current = threadBy;
  }, [threadBy]);
  useEffect(() => {
    if (!teamsReady) {
      scopeKeyRef.current = scopeKey;
      return;
    }
    if (scopeKeyRef.current === scopeKey) return;
    scopeKeyRef.current = scopeKey;
    setParams({ conversation: null });
  }, [scopeKey, teamsReady, setParams]);

  // A conversation link without a post id can still need an older window: widen
  // until it turns up. Only `hasMore === false` (or, for a day link, a window
  // that now covers its date) says it isn't there — `null` just means no fetch
  // has reported yet. Widening stops on its own at LINK_SEARCH_MAX_DAYS, and
  // after a failed load, leaving the list footer to carry on by hand.
  const { hasMore, loadingOlder, loadFailed, loadOlder } = feedWindow;
  const conversationMissing = !postParam && !!conversationParam && !linkedConversation;
  const dayStart = dayConversationStart(conversationParam);
  const conversationSearched =
    hasMore === false || (dayStart !== null && Date.parse(feedWindow.since) <= dayStart);
  const searchingForLink = conversationMissing && !conversationSearched;
  const linkSearchStopped = loadFailed || feedWindow.days >= LINK_SEARCH_MAX_DAYS;
  const linkStateSettled = scopeKeyRef.current === scopeKey && !feedLoading && !feedError;
  const resolvingLink = searchingForLink && !linkSearchStopped && linkStateSettled;
  // Still missing, but history hasn't been ruled out: the reader loads the rest.
  const linkSearchPaused = searchingForLink && linkSearchStopped && linkStateSettled;
  useEffect(() => {
    if (resolvingLink) loadOlder();
  }, [resolvingLink, loadingOlder, loadOlder]);

  // The link points at a conversation we have, but the search box is hiding
  // it — the link wins, so the search goes. Once per link: after that the
  // reader is searching for something else, and clearing every keystroke that
  // filtered the open conversation out would make the box impossible to type in.
  const searchClearedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedConversation) {
      searchClearedForRef.current = null;
      return;
    }
    if (searchClearedForRef.current === linkedConversation.id) return;
    if (!searchQuery.trim()) return;
    if (conversations.some((c) => c.id === linkedConversation.id)) return;
    searchClearedForRef.current = linkedConversation.id;
    setSearchQuery('');
  }, [linkedConversation, conversations, searchQuery, setSearchQuery]);

  // A conversation that was open and then went — its last post deleted, or the
  // starter replaced by the first real one — is not a dead link. Drop back to
  // the list instead of covering the inbox with not-found, which would leave
  // nothing to pick from. A link that never resolved still gets not-found.
  const everResolvedRef = useRef<string | null>(null);
  useEffect(() => {
    if (linkedConversation && conversationParam) {
      everResolvedRef.current = conversationParam;
      return;
    }
    if (!conversationParam || everResolvedRef.current !== conversationParam) return;
    everResolvedRef.current = null;
    setParams({ conversation: null });
  }, [conversationParam, linkedConversation, setParams]);

  // Only once the posts are in, and not across a scope change, where the
  // effect above clears the param a render later. Not while an older window
  // could still hold it (`conversationSearched`).
  const conversationUnavailable = conversationMissing && conversationSearched && linkStateSettled;

  // Post link → the conversation that holds it (see `targetPostLoaded`).
  // Searched in every conversation, not just the ones the search box shows.
  // Conversation mode too: a retained post link follows its post when that moves
  // to another conversation (a scheduled post, once delivered).
  useEffect(() => {
    if (!postParam || !targetPostLoaded || waitingForPostTopics) return;
    if (threadBy !== 'session' && threadBy !== 'conversation') return;
    const match = allConversations.find((c) => c.thread.some((m) => m.id === postParam));
    // A post made off the clock has no Session thread: its conversation holds it.
    const offClock = match ? null : activePosts.find((p) => p.id === postParam && !p.clockEventId);
    const conversation = match?.id ?? (offClock && conversationThreadIdForPost(offClock, topics));
    if (!conversation) return;
    // The post id stays on an archived post (a reload needs it) and on one still
    // waiting for its conversation; opening another conversation clears it. A
    // post a fresh visit already loads needs only its conversation. The search is
    // cleared only when the link lands in another conversation: this effect also
    // reruns whenever the conversations rebuild, and must not erase what the
    // reader has typed since.
    setParams({
      conversation,
      post: linkKeepsPostId ? postParam : null,
      postId: null,
      ...(conversation === conversationParam ? {} : { q: null }),
    });
  }, [
    postParam,
    conversationParam,
    targetPostLoaded,
    waitingForPostTopics,
    threadBy,
    allConversations,
    activePosts,
    setParams,
    topics,
    linkKeepsPostId,
  ]);

  // A scoped lookup distinguishes a missing/private post from a transient
  // failure. In neither case show a different conversation in its place.
  const resolvingPost = !!postParam && !targetPostLoaded && !linkedPostResult && !feedError;
  const postUnavailable = linkedPostResult?.state === 'missing';
  const postLookupFailed = linkedPostResult?.state === 'error';

  // Posting from the inbox's chat input → huddle.createPost. Rejecting tells
  // SuperChat to put the typed text back, so only a failed upload or create
  // rejects; a slow refresh afterwards doesn't.
  async function handleMessageSent(
    text: string,
    composerAttachments: ComposerAttachment[],
    conversationId: string,
    sendOption?: string,
  ) {
    // A second click during an upload would post the same thing again.
    // SuperChat shows this conversation's Send busy a render later; the ref
    // covers the click that lands before that render. Refused out loud (a
    // rejection), so SuperChat puts this draft and its files back rather than
    // dropping them.
    const sendingIn = sendingInRef.current;
    // Said here, not just thrown: SuperChat reports the rejection as
    // 'send-failed', which handleComposerError leaves to this handler. Cleared
    // when the post it waited on is done (see the `finally` below).
    const refuseIfBusy = () => {
      if (!sendingIn.has(conversationId)) return;
      setInboxError(SEND_BUSY.conversation);
      throw new Error(SEND_BUSY.conversation);
    };
    refuseIfBusy();
    // A conversation whose details haven't loaded (or failed to) has no known
    // audience, and posting would fall back to the team's workday: a private
    // reply would reach everyone. Refused until its details are in, and the
    // draft is kept.
    // Where the writer picked in the destination menu is explicit: there is
    // nothing unresolved about it, and no warning to give.
    const explicitDestination = chosenDestination;
    const openTopicId = topicIdOfThread(conversationId);
    if (!explicitDestination && openTopicId && !topics.byId.has(openTopicId)) {
      void refreshTopics();
      setInboxError(DESTINATION_TEXT.unresolved);
      throw new Error(DESTINATION_TEXT.unresolved);
    }
    // Cancelling the dialog rejects, so SuperChat puts the typed text back.
    const sendSchedule = sendOption === SEND_LATER ? await askForSchedule() : null;
    // Stamped once: the post's Day thread, even if midnight passes while it sends.
    const postDate = toDateString(sendSchedule?.deliverAt ?? new Date());
    // Posting from a conversation thread posts into that conversation (#866).
    // Where it goes is named explicitly, so a standup that closed past the
    // team's window while this was typed is refused and explained rather than
    // the post moving silently (#866 R5). The open standup is the exception:
    // a post bound for it names none, so the server puts it in whichever is
    // open now (#957 D8) even if this list missed a newer start; the landing
    // below then opens that one. A scheduled post names none for the same
    // reason: its standup is the one open when it is delivered.
    // A workday that no longer takes posts has none to give until one is picked.
    if (!explicitDestination && isThreadLocked(conversationId, topics)) {
      setInboxError(DESTINATION_TEXT.lockedPlaceholder);
      throw new Error(DESTINATION_TEXT.lockedPlaceholder);
    }
    const destination = postDestination(conversationId, topics, explicitDestination?.id);
    // A post bound for the open standup names none unless the writer picked it:
    // it joins whichever is open when it is posted, or for a scheduled one,
    // delivered.
    const toOpenStandup =
      destination?.id === topics.openWorkdayId && (!!sendSchedule || !explicitDestination);
    const postTopicId = destination && !toOpenStandup ? destination.id : null;
    // Warn before sending a post that won't show in the thread being read.
    // Cancelling rejects, so SuperChat puts the draft back. A destination the
    // writer picked is the decision, so it isn't asked about; but the post
    // still lands out of sight the same way, so it takes the same landing
    // below (open its thread, clear a search that hides it).
    const reasons = reasonsPostWontShow(destination, topics, {
      threadBy,
      openThreadId: conversationId,
      openThreadTitle: conversations.find((c) => c.id === conversationId)?.title ?? '',
      searchQuery,
      text,
      viewer: { userId: user?.id ?? '', name: user?.name ?? '' },
    });
    // The post won't show where the reader is: they are taken to it once sent.
    const confirmedElsewhere = reasons.length > 0;
    if (confirmedElsewhere && !explicitDestination) {
      await confirmSendElsewhere(
        reasons,
        destination ? topicTitle(destination) : DESTINATION_TEXT.newWorkday,
      );
    }
    refuseIfBusy();
    sendingIn.add(conversationId);
    setInboxError(null);
    let id: string;
    let clockEventId: string | undefined;
    // The conversation the server put it in (#866).
    let landedTopicId: string | undefined;
    // The tickets the post links: it threads under the first.
    let postedTicketIds: string[] = [];
    // The conversation open in the live URL, read again when the post lands
    // to tell whether the reader opened another one meanwhile.
    const openConversationParam = () =>
      new URLSearchParams(liveLocation().search).get('conversation');
    const sentFromParam = openConversationParam();
    try {
      if (!postingTeamId) throw new Error('Select a team before posting.');
      // Every file was uploaded as it was attached (composerProps.uploadAttachment),
      // and the composer waited for the rest before calling this.
      const media = composerAttachments.map(uploadedMedia);
      // Issue addresses become links to their tickets, found or created.
      // The team this send started with, as `postingTeamId` below.
      const postText = await withIssueTickets(text, postingTeam);
      // Mentions and linked tickets checked against the team's, read fresh;
      // each lookup skipped when the text has nothing for it. A teammate's
      // profile link names exactly them, and its label isn't read as typed.
      const { mentions: mentionedIds, ticketIds: linkedTicketIds } = postRefsIn(
        postText,
        await fetchTeamRefs(postingTeamId, refsNeeded(postText)),
      );
      // Tickets linked with # bring their Pulse videos along.
      const videos = linkedTicketIds.length ? await fetchTicketVideos(linkedTicketIds) : [];
      postedTicketIds = linkedTicketIds;
      ({
        id,
        clockEventId,
        conversationId: landedTopicId,
      } = await huddleApi.createPost({
        teamId: postingTeamId,
        content: {
          text: postText,
          // From the team's roster, not SuperChat's thread-only match, which
          // reads a profile link's label as a typed name.
          mentions: mentionedIds,
          // @team / @here only mean something in a team's Huddle, not Personal.
          groupMentions: scope === 'team' ? detectGroupMentions(postText) : [],
        },
        // Linked in the text with # (typed, or by the Ticket button).
        ticketIds: linkedTicketIds,
        attachments: [...media, ...videos].map(toPostAttachment),
        postDate,
        ...(sendSchedule && { deliverAt: sendSchedule.deliverAt.toISOString() }),
        ...(postTopicId && { conversationId: postTopicId }),
      }));
    } catch (err) {
      console.error('[Huddle] Failed to post:', err);
      setInboxError(composerErrorMessage(err, 'Failed to post. Please try again.'));
      // The workday closed while this was written: reload the topics, so the
      // composer shows the new workday as where the kept draft goes (#866 R5).
      if (err instanceof ApiError && err.code === CONVERSATION_CLOSED_CODE) void refreshTopics();
      throw err;
    } finally {
      sendingIn.delete(conversationId);
      // A send refused while this one was on its way can go now: its message
      // is stale. A failure of this post's own (set just above) stays.
      setInboxError((current) => (isSendBusyMessage(current) ? null : current));
    }
    // Where the post landed, opened only once it is in the loaded feed (else
    // it opens on not-found) so a failed send restores its draft where it was
    // written. Conversation grouping: its conversation (the open workday when
    // it was sent from a closed one). Day: its date's thread. Session: the live shift, or with none
    // its conversation. Person and Ticket: its author's or first ticket's
    // thread, but only when the reader agreed to a send that wouldn't show
    // where they were.
    const landedThread = landedTopicId ? conversationThreadId(landedTopicId) : null;
    const landing =
      threadBy === 'conversation'
        ? landedThread
        : threadBy === 'day'
          ? dayConversationId(postDate)
          : threadBy === 'session'
            ? clockEventId
              ? sessionConversationId(clockEventId)
              : landedThread
            : confirmedElsewhere && threadBy === 'person'
              ? `person:${user?.id}`
              : confirmedElsewhere && threadBy === 'ticket'
                ? `ticket:${postedTicketIds[0] ?? 'none'}`
                : null;
    // The picked destination was for this post only.
    setChosenDestinationId(null);

    // Not if the reader left Huddle or moved to another team, view, grouping
    // or conversation meanwhile: opening it would undo their choice.
    const openLanding = async (postLoaded: boolean) => {
      if (!postLoaded) return;
      const opensThread = !!landing && landing !== conversationId;
      const leavesArchive = archivedTarget && !sendSchedule;
      // Nothing to do: it landed in the thread being read, and nothing hides it.
      if (!opensThread && !confirmedElsewhere && !leavesArchive) return;
      // The new workday may not be in the topics yet.
      if (opensThread && landedTopicId && !topics.byId.has(landedTopicId)) await refreshTopics();
      // The live URL: hidden behind another page, Huddle's own render (and
      // `onScreen`) is paused at the moment it was left.
      const stillHere = liveLocation().pathname === HUDDLE_PATH;
      if (
        !stillHere ||
        threadByRef.current !== threadBy ||
        scopeKeyRef.current !== scopeKey ||
        openConversationParam() !== sentFromParam
      )
        return;
      // A search that would hide the post stays on the screen otherwise.
      if (confirmedElsewhere) setSearchQuery('');
      if (opensThread) openConversation(landing);
      else if (
        leavesArchive &&
        new URLSearchParams(liveLocation().search).get('post') === archivedTarget.id
      ) {
        setParams({ post: null, postId: null });
      }
    };

    // The Personal view reads its own cross-team list, not the team feed —
    // the post went to the Personal team, so it can never appear in `posts`.
    if (scope === 'me') {
      const mine = await refreshMyPosts();
      await openLanding(!!mine?.some((p) => p.id === id));
      return;
    }

    // Show the new post without waiting on the live DDP socket, which may be
    // down (dropped while the app was backgrounded for a Pulse recording):
    // refreshFeed refetches over REST and overlays the result, and syncPosts
    // drops the overlay once the subscription catches up. Retry until the post
    // is in the feed by *either* route.
    const ddp = getDdpClient();
    const inFeed = () =>
      restPostsRef.current.has(id) || ddp.docs('huddlePosts').some((p) => (p.id ?? p._id) === id);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 1500));
      await refreshFeed();
      if (inFeed()) break;
    }
    await openLanding(inFeed());
  }

  // Taking back a file removed from the message box after it uploaded.
  const discardAttachment = useCallback((result: unknown) => discardMedia(result as MediaItem), []);

  // The composer refused a file: say which and why (composerErrors.ts).
  const handleComposerError = useCallback((message: string, context?: ChatComposerError) => {
    // A failed post: handleMessageSent has already said why ("too large",
    // "no connection"); the box's generic "Failed to send" would cover it.
    if (context?.reason === 'send-failed') return;
    setInboxError(
      composerRefusalMessage(context, {
        limitOf: attachmentLimitLabel,
        maxFiles: COMPOSER_MAX_FILES,
      }) ?? message,
    );
  }, []);

  // Inline edit from the feed (self-authored messages only) → huddle.updatePost
  async function handleMessageEdited(
    messageId: string,
    text: string,
    edits: {
      removedMedia: string[];
      removedFiles: string[];
      reconfirmEdits?: HuddleReviewedEdit[];
    },
  ) {
    const post = activePosts.find((p) => p.id === messageId);
    if (!post) return;
    // The edit starts from the post's text as shown (shownBody: images
    // inlined in it show under it, and stay the post's attachments), without
    // its label, which is the message's `label`, not its text.
    const body = text;
    const attachments = keptAttachments(post, edits);
    // Recompute from the edited text rather than keeping the original
    // mentions: a scheduled post can sit unsent for a while, and swapping who
    // it mentions before delivery must notify the new name, not the old one.
    // Always load the post's own team roster rather than reuse the composer's:
    // that one only covers `postingTeamId`, and it is empty while loading or
    // after a failed fetch, which
    // would save `mentions: []` and deliver a scheduled post silently. A failed
    // fetch here fails the save instead.
    try {
      const refs = await fetchTeamRefs(post.teamId, {
        members: true,
        tickets: refsNeeded(body).tickets || refsNeeded(post.content.text).tickets,
      });
      const editedMentions = postRefsIn(body, refs).mentions.filter(
        (participantId) => participantId !== SYSTEM_PARTICIPANT_ID,
      );
      // Ticket links added or deleted in the edit; sent only when that changes them.
      const carried = (post.tickets ?? []).map((t) => t.id);
      const ticketIds = editedTicketIds(carried, post.content.text, body, refs.ticketIds);
      const ticketsChanged =
        ticketIds.length !== carried.length || ticketIds.some((id) => !carried.includes(id));
      await huddleApi.updatePost(
        messageId,
        { text: body, mentions: editedMentions, groupMentions: detectGroupMentions(body) },
        attachments || ticketsChanged || edits.reconfirmEdits?.length
          ? {
              ...(attachments && { attachments }),
              ...(ticketsChanged && { ticketIds }),
              // Earlier posts' edits in view when the author began: saving confirms against them.
              ...(edits.reconfirmEdits?.length && { reconfirmEdits: edits.reconfirmEdits }),
            }
          : undefined,
      );
      // REST refresh too: with the DDP socket down (mobile, backgrounded) the
      // saved edit would otherwise stay invisible until a manual refresh.
      await refreshActiveScope();
    } catch (err) {
      console.error('[Huddle] Failed to save edit:', err);
      setInboxError(composerErrorMessage(err, 'Failed to save the edit. Please try again.'));
    }
  }

  // "Reconfirm" on one of my posts flagged after an earlier post was edited.
  // Rejects on failure, so SuperChat shows the reconfirm as failed and offers a retry.
  // Refreshes either way: a refusal usually means the post changed elsewhere,
  // and the retry should start from what it says now. "Reconfirm all" calls
  // this for every flagged post at once, so only the last to settle refreshes:
  // one feed read for the batch, not one per post.
  async function handleMessageReconfirmed(
    messageId: string,
    review: { replyVersion: string | Date; edits: HuddleReviewedEdit[] },
  ) {
    pendingReconfirmsRef.current += 1;
    try {
      await huddleApi.reconfirmPost(messageId, review);
    } finally {
      pendingReconfirmsRef.current -= 1;
      if (pendingReconfirmsRef.current === 0) await refreshActiveScope();
    }
  }

  return (
    // Flush: the inbox fills the whole area beside the sidebar, no margins.
    <AppPage fill flush hideTitle>
      {/* Phones only: clip (not hide) sideways overflow so the page can't be
          dragged horizontally; clip creates no scroll container, so vertical
          scrolling is unchanged. */}
      <div ref={huddleRootRef} className="huddle flex h-full min-h-0 gap-0 max-md:overflow-x-clip">
        <CatchUp
          open={catchUpOpen}
          onOpenChange={setCatchUpOpen}
          cards={catchUpCards}
          teams={catchUpTeams}
          teamId={scope === 'team' ? selectedTeamId : null}
          onTeamChange={selectTeamView}
          onOpenConversation={(id) => openConversation(id)}
          onOpenNotifications={() => navigate('/app/notifications')}
        />
        {/* The filters live in the inbox's list header; until the inbox is on
            screen (loading, error, no team) they sit in a column the size of
            that list, so they don't jump when it appears. Phones open on the
            chat, where the list is hidden, so they show nothing here. */}
        {!listHeaderEl && (
          <aside className="huddle-toolbar hidden w-64 shrink-0 border-e border-border p-3 sm:block">
            {inboxControls}
          </aside>
        )}

        {/* Feed */}
        <div
          ref={feedRef}
          className="huddle-feed flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
          onClickCapture={openAppLinkHere}
          onScrollCapture={composerLayout.onScrollCapture}
        >
          {scope === 'team' && unjoinedTeam && (
            <div className="huddle-not-joined flex flex-col items-center justify-center gap-4 py-16 px-4 text-center">
              <p className="max-w-md text-sm text-gray-500 dark:text-neutral-400">
                {TEAMS_STRINGS.huddleNotJoined}
              </p>
              <ButtonGroup>
                <Button size="sm" onClick={() => navigate(`/app/teams/${unjoinedTeam.id}`)}>
                  {TEAMS_STRINGS.openTeamToJoin}
                </Button>
              </ButtonGroup>
            </div>
          )}

          {scope === 'team' && !unjoinedTeam && !selectedTeamId && (
            <div className="flex items-center justify-center py-16 px-4">
              <p className="text-sm text-gray-500 dark:text-neutral-400">
                Please select a team to view the huddle feed
              </p>
            </div>
          )}

          {(scope === 'me' || selectedTeamId) && (
            <>
              {(feedLoading ||
                resolvingLink ||
                resolvingPost ||
                (waitingForPostTopics && !topicLookupFailed)) && (
                <div className="huddle-loading flex items-center justify-center py-16">
                  <Spinner
                    size="lg"
                    label={waitingForPostTopics ? POST_LINK_TEXT.loadingTopic : 'Loading posts'}
                  />
                </div>
              )}

              {feedError && (
                <div className="huddle-load-error flex items-center justify-center py-16 px-4">
                  <p role="alert" className="text-sm text-red-500 dark:text-red-400">
                    {feedError}
                  </p>
                </div>
              )}

              {conversationUnavailable && (
                <NoAccessState kind="not-found" resource="conversation" />
              )}

              {!conversationUnavailable && postUnavailable && (
                <NoAccessState
                  kind="not-found"
                  resource="post"
                  action={{
                    label: POST_LINK_TEXT.openInbox,
                    onClick: () => setParams({ post: null, postId: null, conversation: null }),
                  }}
                />
              )}

              {(postLookupFailed || topicLookupFailed) && (
                <Alert variant="danger" className="m-3">
                  {topicLookupFailed ? POST_LINK_TEXT.topicError : POST_LINK_TEXT.loadError}
                  <Button
                    size="sm"
                    variant="link"
                    onClick={topicLookupFailed ? refreshTopics : retryLinkedPost}
                  >
                    {POST_LINK_TEXT.retry}
                  </Button>
                </Alert>
              )}

              {hasNewerMessages && (
                <ButtonGroup>
                  <Button
                    size="sm"
                    variant="link"
                    onClick={() => setParams({ post: null, postId: null }, 'push')}
                  >
                    {POST_LINK_TEXT.recent}
                  </Button>
                </ButtonGroup>
              )}

              {linkSearchPaused && (
                <Alert variant="info" className="m-3">
                  That link isn’t in the posts loaded so far. Load older posts at the end of the
                  list to keep looking.
                </Alert>
              )}

              <ComposerError message={inboxError} onDismiss={() => setInboxError(null)} />

              {schedulePrompt && (
                <ScheduleDialog
                  title={SCHEDULE_TEXT.dialogTitle}
                  confirmLabel={SCHEDULE_TEXT.confirm}
                  onConfirm={(picked) => {
                    schedulePrompt.resolve(picked);
                    setSchedulePrompt(null);
                  }}
                  onClose={() => {
                    schedulePrompt.reject();
                    setSchedulePrompt(null);
                  }}
                />
              )}

              {/* Warned before sending a post that won't show here (#866). */}
              <AlertDialog
                open={elsewherePrompt !== null}
                onOpenChange={(next) => {
                  if (next || !elsewherePrompt) return;
                  elsewherePrompt.reject();
                  setElsewherePrompt(null);
                }}
                title={SEND_ELSEWHERE_TEXT.title}
                description={SEND_ELSEWHERE_TEXT.description(elsewherePrompt?.destination ?? '')}
                actionLabel={SEND_ELSEWHERE_TEXT.send}
                onAction={() => {
                  elsewherePrompt?.resolve();
                  setElsewherePrompt(null);
                }}
                onCancel={() => {
                  elsewherePrompt?.reject();
                  setElsewherePrompt(null);
                }}
              >
                <ul className="huddle-send-elsewhere-reasons list-disc space-y-1 ps-5 text-sm">
                  {elsewherePrompt?.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </AlertDialog>

              {/* SuperChatInbox, grouped by the selected Thread by option.
                  Its chat input posts to the team; own messages edit inline.
                  Stays mounted through an empty search so the filters in its
                  list header don't vanish mid-typing, and with no posts at all
                  it opens the starter conversation (see `conversations`). */}
              {!feedLoading &&
                !resolvingLink &&
                !resolvingPost &&
                !waitingForPostTopics &&
                !postLookupFailed &&
                !feedError &&
                !conversationUnavailable &&
                !postUnavailable &&
                user && (
                  <PlanStartProvider value={planStart}>
                    <WorkingTimersProvider value={workingTimers}>
                      <SuperChatInbox
                        // One box for the thread's cards, ours and SuperChat's.
                        mediaMaxSize={VIDEO_CARD_SIZE}
                        // An edited message's × says what the message box's does.
                        mediaLabels={EDIT_MEDIA_LABELS}
                        // Posting uploads each picked File; a base64 copy of a large
                        // video is more than a browser string, or a phone, can hold.
                        attachmentDataUrls={false}
                        conversations={inboxConversations}
                        activeConversationId={activeConversation?.id}
                        onConversationOpened={(conversation) => openConversation(conversation.id)}
                        currentParticipantId={user.id}
                        virtualized
                        // On a phone, open straight into the conversation (Today) rather than the list.
                        defaultMobileView="chat"
                        // Drag the divider to widen the list; the width survives a reload.
                        resizableSidebar
                        sidebarWidth={sidebarWidth}
                        onSidebarWidthChange={setSidebarWidth}
                        listFooter={
                          // The starter stands in for an empty feed, but an empty window can still have history behind it — or a failed fetch that never said.
                          activePosts.length > 0 ||
                          feedWindow.hasMore === true ||
                          feedWindow.loadFailed ? (
                            <LoadOlderSentinel
                              hasMore={feedWindow.hasMore}
                              loading={feedWindow.loadingOlder}
                              failed={feedWindow.loadFailed}
                              onVisible={feedWindow.loadOlder}
                              onRetry={() => {
                                feedWindow.retry();
                                void refreshActiveScope();
                              }}
                            />
                          ) : undefined
                        }
                        renderPlugins={renderPlugins}
                        renderMessageMedia={renderMessageMedia}
                        mediaFeedProps={mediaFeedProps}
                        acceptedFileTypes={['image', 'video', 'pdf', 'document']}
                        onComposerError={handleComposerError}
                        onMessageSent={(text, { conversation, attachments, sendOption }) =>
                          handleMessageSent(text, attachments, conversation.id, sendOption)
                        }
                        onMessageEdited={(messageId, text, edits) =>
                          void handleMessageEdited(messageId, text, edits)
                        }
                        onMessageReconfirmed={handleMessageReconfirmed}
                        composerProps={{
                          // Keep the same input, uploads and destination when reading older posts.
                          layout: composerLayout.compact ? 'responsive' : 'stacked',
                          className: composerLayout.compact ? styles.compactComposer : undefined,
                          textareaProps: { onFocus: composerLayout.expand },
                          captureRibbon: pulseCapture?.ribbon,
                          // Pulse sits in this row; say it's another way to post.
                          placeholder: noticeOpen
                            ? NOTICE_TEXT.noReplies
                            : composerLocked
                              ? DESTINATION_TEXT.lockedPlaceholder
                              : postingTeamId
                                ? 'Share an update, or post a Pulse…'
                                : 'Share an update…',
                          // A closed workday past the team's window takes no
                          // posts until the writer picks where this one goes.
                          disabled: composerLocked || noticeOpen,
                          // 500 MB for a video (PulseVault), 100 MB for anything else.
                          maxFileSize: attachmentSizeLimit,
                          // Each file uploads as it's attached, in place; removing
                          // it before sending takes it back.
                          uploadAttachment: uploadAttachment,
                          discardAttachment: discardAttachment,
                          uploadLabels: UPLOAD_TEXT,
                          // SuperChat shows Send busy in the conversation whose post
                          // is on its way; tickets' videos still loading at send are
                          // read in handleSend.
                          // Teammates come from personTrigger alone: listing the
                          // roster here too offered each person twice, and that
                          // entry inserted plain `@First` instead of a chip.
                          mentionOptions: scope === 'team' ? GROUP_MENTION_OPTIONS : [],
                          triggers: postingTeamId ? [personTrigger, ticketTrigger] : undefined,
                          sendOptions: postingTeamId
                            ? [
                                {
                                  id: SEND_LATER,
                                  label: SCHEDULE_TEXT.sendLater,
                                  icon: <FontAwesomeIcon icon={faClock} aria-hidden="true" />,
                                },
                              ]
                            : undefined,
                          leadingSlot: noticeOpen ? undefined : (
                            // ChatComposer's leadingSlot wrapper has no gap of its own, and the
                            // CSS module lets its two children join the composer's row.
                            <>
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5 [&>*]:max-w-full">
                                {/* Where this post goes (#866); a menu of everywhere it can go. */}
                                <DestinationPicker
                                  triggerRef={destinationChipRef}
                                  label={
                                    threadUnresolved
                                      ? DESTINATION_TEXT.loading
                                      : composerLocked
                                        ? DESTINATION_TEXT.chooseWhere
                                        : DESTINATION_TEXT.to(composerDestinationName)
                                  }
                                  current={composerLocked ? null : composerDestination}
                                  options={postableTopics(topics)}
                                  windowHours={topics.postWindowHours}
                                  openWorkdayId={topics.openWorkdayId}
                                  disabled={threadUnresolved}
                                  onChoose={setChosenDestinationId}
                                  onOpen={
                                    composerDestination
                                      ? () =>
                                          openConversation(
                                            conversationThreadId(composerDestination.id),
                                          )
                                      : undefined
                                  }
                                />
                                {postingTeamId && (
                                  // Locked with the message box: nothing to type into.
                                  <TicketButton
                                    focusEditor={focusChatComposer}
                                    disabled={composerLocked}
                                  />
                                )}
                                <ScheduledPostsButton
                                  posts={myScheduledPosts}
                                  onSendNow={async (post) => {
                                    await huddleApi.sendScheduledNow(post.id);
                                    await refreshActiveScope();
                                  }}
                                  onReschedule={async (post, next) => {
                                    await huddleApi.reschedulePost(post.id, {
                                      deliverAt: next.deliverAt.toISOString(),
                                      postDate: toDateString(next.deliverAt),
                                    });
                                    await refreshActiveScope();
                                  }}
                                  onDelete={async (post) => {
                                    await huddleApi.deletePost(post.id);
                                    await refreshActiveScope();
                                  }}
                                />
                              </div>
                              {/* The standalone Pulse app stays available beside the composer's +,
                                  even when the ribbon can open the in-app recorder. */}
                              {pulseTarget && (
                                <div
                                  className={`huddle-composer-pulse flex items-center gap-1.5 ${styles.pulseGroup}`}
                                >
                                  <span
                                    className={`huddle-composer-or px-1 text-sm text-muted-foreground ${styles.pulseOr}`}
                                    aria-hidden="true"
                                  >
                                    /
                                  </span>
                                  <PulseButton
                                    destination={{ kind: 'huddle', ...pulseTarget }}
                                    ariaLabel="Post a video with Pulse"
                                    disabled={pulseDisabled || (!topicsReady && !topicsFailed)}
                                    prepare={
                                      onScreen &&
                                      pageVisible &&
                                      conversationShown &&
                                      topicsReady &&
                                      !pulseDisabled
                                    }
                                    onSettled={() => void refreshActiveScope()}
                                  />
                                  {pulseCapture && (
                                    <UnsentHereLink
                                      key={pulseCapture.contextKey}
                                      contextKey={pulseCapture.contextKey}
                                    />
                                  )}
                                  {pulseCapture?.prompt}
                                </div>
                              )}
                            </>
                          ),
                        }}
                        // No outer border or rounding: the inbox sits on the page as the page.
                        className={`min-h-0 flex-1 rounded-none border-0 ${styles.inbox}`}
                      />
                    </WorkingTimersProvider>
                  </PlanStartProvider>
                )}
              {addBackPrompt}
              {listHeaderEl && createPortal(inboxControls, listHeaderEl)}
              {/* Catch up is in every view; a team's bell is not, as the Personal view mixes teams. */}
              {conversationHeaderEl &&
                createPortal(
                  <div className="huddle-conversation-actions flex items-center gap-1">
                    <CatchUpButton
                      teamId={scope === 'team' ? selectedTeamId : null}
                      teamIds={catchUpTeamIds}
                      onClick={() => setCatchUpOpen(true)}
                    />
                    {scope === 'team' && selectedTeamId && (
                      <>
                        {lockedWorkday && (
                          <Badge
                            variant="secondary"
                            aria-label={lockedWorkdayNote}
                            title={lockedWorkdayNote}
                          >
                            {DESTINATION_TEXT.closedBadge}
                          </Badge>
                        )}
                        {otherAuthor && (
                          <MessageDirectlyButton
                            teamId={selectedTeamId}
                            personId={otherAuthor.id}
                            personName={otherAuthor.name}
                            onOpened={(direct) => void openTopic(direct.id)}
                            onUndone={(undone) => closeUndoneTopic(undone)}
                          />
                        )}
                        {activeTopic && (
                          <ConversationMenu
                            conversation={activeTopic}
                            canRenameForEveryone={
                              activeTopic.kind === 'group' &&
                              (activeTopic.createdBy === user?.id || viewerIsAdmin)
                            }
                            onChanged={() => void refreshTopics()}
                          />
                        )}
                        <HuddleNotifyMenu
                          teamId={selectedTeamId}
                          teamName={teamOptions.find((t) => t.id === selectedTeamId)?.name ?? ''}
                        />
                      </>
                    )}
                  </div>,
                  conversationHeaderEl,
                )}
            </>
          )}
        </div>
      </div>
    </AppPage>
  );
}
