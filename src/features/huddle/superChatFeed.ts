/**
 * superChatFeed — map huddle posts onto SuperChatInbox conversations, grouped
 * by session, day, person, or ticket (`postsToConversations`). A post's text
 * is the message's bubble; its images and videos are the message's `media`
 * (`postMedia`), which SuperChat shows under the text, two or more as one
 * gallery, and plays in its media view (a Pulse video as Huddle's own card);
 * its other files are the message's `files`, one list under the media.
 * Comments have no
 * surface here — SuperChat has no per-message thread concept (see
 * .attic/huddle-superchat-inbox/README.md).
 */
import { resolveMediaUrl } from '@lib/api';
import type { HuddleConversation, HuddlePost, PulseVideoMark } from '@lib/api';
import { avatarColorToCss, getUserColor } from './avatar';
import { ticketIdsInText, ticketLinkMarkdown } from './planItems';
import { formatDuration, formatTime } from '@lib/timeUtils';
import { artifactPath, posterPath, pulseArtifactId } from '../pulse-upload/artifact';
import { knownVideoName } from '../pulse-upload/videoNames';
import { pulsePendingNote } from './PulsePendingNote';
import type {
  Participant,
  SuperChatConversation,
  SuperChatFileAttachment,
  SuperChatMediaAttachment,
  SuperChatMessage,
} from '@mieweb/ui/components/SuperChat';

type PostAttachment = HuddlePost['attachments'][number];

/** The PulseVault video an attachment is, or null (an image, a file, an outside link). */
function pulseVideoOf(att: PostAttachment): string | null {
  return att.type === 'video' ? pulseArtifactId(att.url) : null;
}

/**
 * A video attachment's name as shown: the newest this tab knows (a rename made
 * here, or a later fetch; see videoNames.ts), else the post copy's.
 */
function shownVideoName(att: PostAttachment): string | null {
  const video = pulseVideoOf(att);
  const known = video ? knownVideoName(video) : undefined;
  return known !== undefined ? known : (att.name ?? null);
}

/** The names a fetch of `posts` brought for their videos, to note in videoNames.ts. */
export function postVideoNames(posts: HuddlePost[]): [string, string | null][] {
  return posts.flatMap((post) =>
    post.attachments.flatMap((att) => {
      const video = pulseVideoOf(att);
      return video ? [[video, att.name ?? null] as [string, string | null]] : [];
    }),
  );
}

/** The `/uploads/…` path of a media URL, however it was stored. */
function mediaPathOf(url: string): string {
  try {
    return new URL(url, 'http://placeholder.invalid').pathname;
  } catch {
    return url;
  }
}

/**
 * A markdown image, `![alt](url)` (its url captured), and what shows as text
 * however it reads, so is passed over whole: code (a span or a fenced block)
 * and an escaped character (`\![alt](url)`).
 */
const MARKDOWN_IMAGE = /(`+|~{3,})[\s\S]*?\1|\\[\s\S]|!\[[^\]]*\]\(([^()\s]+)\)/g;

/**
 * A post's text as its bubble shows it: without the images the composer wrote
 * into it (pasted or dropped images are inlined and recorded as attachments),
 * since those show under the text with the post's other media. An image
 * that isn't one of its attachments stays where it was written.
 */
export function shownBody(post: Pick<HuddlePost, 'content' | 'attachments'>): string {
  const text = post.content.text;
  if (!text || post.attachments.length === 0) return text;
  const attached = new Set(post.attachments.map((att) => mediaPathOf(att.url)));
  return text
    .replace(MARKDOWN_IMAGE, (found, _code, url?: string) =>
      url && attached.has(mediaPathOf(url)) ? '' : found,
    )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * When the post's wording last changed, or undefined if it never did. Before
 * #957 the clock-out wrap-up was written into the plan post in place, and
 * older apps still do; that isn't an edit anyone replied around, so a post
 * whose last change was its wrap-up doesn't read as edited.
 */
export function postEditedAt(
  post: Pick<HuddlePost, 'createdAt' | 'updatedAt' | 'wrapUpAt'>,
): string | undefined {
  return post.updatedAt !== post.createdAt && post.updatedAt !== post.wrapUpAt
    ? post.updatedAt
    : undefined;
}

/**
 * Relinking or deleting a ticket leaves the post's edit time unchanged.
 * Keep labels and chip sources from the newer lookup together, including
 * empty results. A cached REST page must not undo a newer live lookup.
 */
export function withRefreshedTickets(post: HuddlePost, snapshot: HuddlePost): HuddlePost {
  if (
    snapshot.updatedAt !== post.updatedAt ||
    (snapshot.ticketsReadAt ?? 0) <= (post.ticketsReadAt ?? 0)
  ) {
    return post;
  }
  return {
    ...post,
    tickets: snapshot.tickets,
    ticketChips: snapshot.ticketChips,
    ticketsReadAt: snapshot.ticketsReadAt,
  };
}

type VideoMarks = Pick<HuddlePost, 'pendingVideos' | 'missingVideos'>;

/**
 * How far a post's video has got: on its way (1), overdue (2), missing (3),
 * or landed (4, no mark left). A mark only moves forward, and every mark is
 * written with its post, so a copy without one is the copy where it landed.
 */
function videoProgress(
  post: VideoMarks,
  uploadId: string,
): { rank: number; mark?: PulseVideoMark } {
  const missing = post.missingVideos?.find((mark) => mark.uploadId === uploadId);
  if (missing) return { rank: 3, mark: missing };
  const pending = post.pendingVideos?.find((mark) => mark.uploadId === uploadId);
  if (pending) return { rank: pending.overdueAt ? 2 : 1, mark: pending };
  return { rank: 4 };
}

/**
 * A clock video's progress from a REST refresh: overdue, missing (sending
 * cancelled) or landed (an attachment added). None of them changes the
 * post's edit timestamp, and a refresh can see them before DDP catches up.
 * Each video keeps whichever copy is further along; the live post's other
 * fields stay, and a later edit is never undone.
 */
export function withClockVideoProgress(post: HuddlePost, snapshot: HuddlePost): HuddlePost {
  if (snapshot.updatedAt !== post.updatedAt) return post;
  const ids = new Set(
    [post, snapshot].flatMap((copy) =>
      [...(copy.pendingVideos ?? []), ...(copy.missingVideos ?? [])].map((mark) => mark.uploadId),
    ),
  );
  if (ids.size === 0) return post;
  const pendingVideos: PulseVideoMark[] = [];
  const missingVideos: PulseVideoMark[] = [];
  let advanced = false;
  for (const id of ids) {
    const live = videoProgress(post, id);
    const fresh = videoProgress(snapshot, id);
    const ahead = fresh.rank > live.rank ? fresh : live;
    if (ahead === fresh) advanced = true;
    if (ahead.rank === 3) missingVideos.push(ahead.mark!);
    else if (ahead.rank < 3) pendingVideos.push(ahead.mark!);
  }
  const attachments =
    snapshot.attachments.length > post.attachments.length ? snapshot.attachments : post.attachments;
  if (!advanced && attachments === post.attachments) return post;
  return { ...post, attachments, pendingVideos, missingVideos };
}

/**
 * A post's earlier wording and its author's confirmation, as SuperChat's
 * revision history reads them. Each earlier version is shown as its text was
 * (shownBody), so images the post still carries don't repeat in it.
 */
export function postRevisions(
  post: Pick<HuddlePost, 'content' | 'attachments' | 'revisions' | 'reconfirmation'>,
): Pick<SuperChatMessage, 'revisions' | 'reconfirmation'> {
  return {
    ...(post.revisions?.length && {
      revisions: post.revisions.map((revision) => ({
        text: shownBody({ ...post, content: { ...post.content, text: revision.text } }),
        time: revision.time,
      })),
    }),
    ...(post.reconfirmation && { reconfirmation: post.reconfirmation }),
  };
}

/** A post's Pulse video in the message's media, or null (any other attachment). */
export function pulseVideoOfMedia(attachment: SuperChatMediaAttachment): string | null {
  return attachment.kind === 'video' ? pulseArtifactId(attachment.src) : null;
}

/**
 * A post's images and videos, as the message's media, in the order attached.
 * A Pulse video's id is the video's, so Huddle's card finds it, and the media
 * view plays the artifact with its poster, titled with the video's name (the
 * newest this tab knows). Anything else is the uploaded file itself. The
 * caption is the post's text. A photo's file name is its alt text, not a
 * title: the media view heads a photo with nothing ("IMG_2446.jpg" is noise),
 * as Instagram does, where a video carries its name.
 */
function postMedia(post: HuddlePost): SuperChatMediaAttachment[] {
  const caption = shownBody(post);
  return post.attachments.flatMap((att): SuperChatMediaAttachment[] => {
    const video = pulseVideoOf(att);
    if (video) {
      const name = shownVideoName(att);
      return [
        {
          id: video,
          kind: 'video',
          src: resolveMediaUrl(artifactPath(video)),
          poster: resolveMediaUrl(posterPath(video)),
          ...(name ? { title: name } : {}),
          ...(att.captionsUrl ? { captionsUrl: att.captionsUrl } : {}),
          caption,
        },
      ];
    }
    if (att.type === 'file') return [];
    return [
      {
        id: att.mediaId,
        kind: att.type,
        src: resolveMediaUrl(att.url),
        ...(att.thumbnailUrl ? { poster: resolveMediaUrl(att.thumbnailUrl) } : {}),
        ...(att.width && att.height ? { width: att.width, height: att.height } : {}),
        ...(att.filename
          ? { alt: att.filename, ...(att.type === 'video' ? { title: att.filename } : {}) }
          : {}),
        caption,
      },
    ];
  });
}

/** User-facing file text, kept together for translation. */
const FILE_TEXT = { untitled: 'Attachment' };

/**
 * A post's attachments after an edit took some off: `removedMedia` are the
 * message's media ids (a Pulse video's id, else the upload's), `removedFiles`
 * its files' ids. Undefined when nothing was taken off, so the post's
 * attachments are left as they are.
 */
export function keptAttachments(
  post: HuddlePost,
  { removedMedia, removedFiles }: { removedMedia: string[]; removedFiles: string[] },
): HuddlePost['attachments'] | undefined {
  if (removedMedia.length === 0 && removedFiles.length === 0) return undefined;
  return post.attachments.filter((att) =>
    att.type === 'file'
      ? !removedFiles.includes(att.mediaId)
      : !removedMedia.includes(pulseVideoOf(att) ?? att.mediaId),
  );
}

/** A post's other files (documents), as the message's `files`. */
function postFiles(post: HuddlePost): SuperChatFileAttachment[] {
  return post.attachments
    .filter((att) => att.type === 'file')
    .map((att) => ({
      id: att.mediaId,
      name: att.filename ?? FILE_TEXT.untitled,
      url: resolveMediaUrl(att.url),
      ...(typeof att.size === 'number' ? { size: att.size } : {}),
    }));
}

// ─── SuperChatInbox grouping (postsToConversations) ────────────────────────

export type ThreadBy = 'all' | 'conversation' | 'session' | 'day' | 'person' | 'ticket';

// ─── Conversation topics (#866) ────────────────────────────────────────────

/** What the Conversation grouping needs to know about each conversation topic. */
export interface ConversationTopics {
  /** Every topic the reader can see, by id. */
  byId: Map<string, HuddleConversation>;
  /** The team's open workday, where a post with no conversation yet (a scheduled one) shows. */
  openWorkdayId: string | null;
  /** Hours a closed workday still takes new posts (the team's setting). */
  postWindowHours: number;
}

/** What a team gets when it hasn't chosen: two weeks, as on the server. */
export const DEFAULT_POST_WINDOW_HOURS = 336;

/** The topics from a fetched list. */
export function toConversationTopics(
  list: HuddleConversation[],
  postWindowHours: number = DEFAULT_POST_WINDOW_HOURS,
): ConversationTopics {
  const open = list.find((c) => c.kind === 'workday' && !c.closedAt);
  return {
    byId: new Map(list.map((c) => [c.id, c])),
    openWorkdayId: open?.id ?? null,
    postWindowHours,
  };
}

/** User-facing words for standups (#957). */
export const STANDUP_TEXT = {
  now: 'now',
  live: 'Live',
  closed: 'Closed',
  start: 'Start standup',
  startLabel: 'Start standup: closes the live standup and opens a new one for the team',
  confirmTitle: 'Start another standup?',
  confirmBody: (time: string) =>
    `A standup started at ${time} today. Starting another closes it, and new posts and clock-ins go to the new one.`,
  cancel: 'Cancel',
  started: (title: string) => `Standup started: ${title}. The team was notified.`,
} as const;

/**
 * When a standup ran: "9:30 AM – now" while open, "9:30 AM – 10:05 AM" once
 * closed, naming the end's day when it closed on another date ("Mon 9:30 AM").
 * Null for a team or direct conversation, or a day with no start time.
 */
export function standupRange(topic: HuddleConversation): string | null {
  if (topic.kind !== 'workday' || !topic.startedAt) return null;
  const from = Date.parse(topic.startedAt);
  if (!topic.closedAt) return `${formatClockTime(from)} – ${STANDUP_TEXT.now}`;
  const to = Date.parse(topic.closedAt);
  const sameDay = localDateKey(to) === localDateKey(from);
  const day = new Date(to).toLocaleDateString('en-US', { weekday: 'short' });
  return `${formatClockTime(from)} – ${sameDay ? '' : `${day} `}${formatClockTime(to)}`;
}

/**
 * The name a reader sees for a topic: theirs or its shared one, else a
 * standup's date and time range ("Mon, Dec 14 (9:30 AM – now)", #957).
 */
export function topicTitle(topic: HuddleConversation): string {
  if (topic.displayLabel) return topic.displayLabel;
  if (!topic.dateKey) return THREAD_TEXT.conversation;
  const range = standupRange(topic);
  return range ? `${formatDayLabel(topic.dateKey)} (${range})` : formatDayLabel(topic.dateKey);
}

/** A topic's title in the inbox: a standup's also says whether it is Live or Closed (#957). */
export function inboxTitle(topic: HuddleConversation): string {
  if (topic.kind !== 'workday') return topicTitle(topic);
  return `${topicTitle(topic)} · ${topicIsOpen(topic) ? STANDUP_TEXT.live : STANDUP_TEXT.closed}`;
}

/** Whether new posts can go into `topic`. Only a workday ever closes. */
export function topicIsOpen(topic: HuddleConversation): boolean {
  return topic.kind !== 'workday' || !topic.closedAt;
}

/**
 * Whether a new post can go into `topic` now: an open one, or a workday that
 * closed within `windowHours`. The server holds the same rule.
 */
export function topicAcceptsPosts(
  topic: HuddleConversation,
  windowHours: number,
  now: number = Date.now(),
): boolean {
  if (topicIsOpen(topic)) return true;
  const closedAt = topic.closedAt ? Date.parse(topic.closedAt) : Number.NaN;
  return Number.isFinite(closedAt) && now - closedAt <= windowHours * 3_600_000;
}

/** Id of the Conversation thread for a conversation topic. */
export function conversationThreadId(conversationId: string): string {
  return `conversation:${conversationId}`;
}

/** The conversation topic id inside a Conversation thread id, or null for any other thread. */
export function topicIdOfThread(threadId: string | null | undefined): string | null {
  const match = /^conversation:([a-f0-9]{24})$/i.exec(threadId ?? '');
  return match ? match[1] : null;
}

/** When a closed workday stops taking posts (epoch ms), or null for one that is open or has no close time. */
export function postingEndsAt(topic: HuddleConversation, windowHours: number): number | null {
  if (topicIsOpen(topic) || !topic.closedAt) return null;
  const closedAt = Date.parse(topic.closedAt);
  return Number.isFinite(closedAt) ? closedAt + windowHours * 3_600_000 : null;
}

/** "Thu, Dec 3"-style short date for when a closed workday stops taking posts. */
export const shortDate = (epochMs: number) =>
  new Date(epochMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/**
 * Whether the open thread is a workday that no longer takes posts (#866): it
 * closed longer ago than the team's window. Writing in it isn't possible until
 * the writer picks where the post goes.
 */
export function isThreadLocked(
  openThreadId: string | null | undefined,
  topics: ConversationTopics,
  now: number = Date.now(),
): boolean {
  const topic = topics.byId.get(topicIdOfThread(openThreadId) ?? '');
  return (
    !!topic && topic.kind === 'workday' && !topicAcceptsPosts(topic, topics.postWindowHours, now)
  );
}

/**
 * Every conversation a post can go to now, in the order the picker lists them:
 * the open workday, workdays still inside the window (newest first), then team
 * conversations and direct messages by name.
 */
export function postableTopics(
  topics: ConversationTopics,
  now: number = Date.now(),
): HuddleConversation[] {
  const accepting = [...topics.byId.values()].filter((t) =>
    topicAcceptsPosts(t, topics.postWindowHours, now),
  );
  const byTitle = (a: HuddleConversation, b: HuddleConversation) =>
    topicTitle(a).localeCompare(topicTitle(b));
  const closedAtOf = (t: HuddleConversation) => (t.closedAt ? Date.parse(t.closedAt) : Infinity);
  const workdays = accepting
    .filter((t) => t.kind === 'workday')
    .sort((a, b) => closedAtOf(b) - closedAtOf(a));
  return [
    ...workdays,
    ...accepting.filter((t) => t.kind === 'group').sort(byTitle),
    ...accepting.filter((t) => t.kind === 'direct').sort(byTitle),
  ];
}

/**
 * Where a post sent now goes: the conversation the writer picked, else the
 * open thread's conversation if it can take posts (a closed standup still can
 * within the team's window), otherwise the team's open standup (#957). Null
 * when none is open yet (the server opens the team's first for the post).
 */
export function postDestination(
  openThreadId: string | null | undefined,
  topics: ConversationTopics,
  chosenId?: string | null,
): HuddleConversation | null {
  const chosen = chosenId ? topics.byId.get(chosenId) : undefined;
  if (chosen && topicAcceptsPosts(chosen, topics.postWindowHours)) return chosen;
  const topic = topics.byId.get(topicIdOfThread(openThreadId) ?? '');
  if (topic && topicAcceptsPosts(topic, topics.postWindowHours)) return topic;
  return topics.openWorkdayId ? (topics.byId.get(topics.openWorkdayId) ?? null) : null;
}

/** User-facing reasons a just-sent post won't show where the reader is looking. */
export const DESTINATION_TEXT = {
  to: (name: string) => `To: ${name}`,
  inTeam: (team: string, conversation: string) =>
    team ? `${team} › ${conversation}` : conversation,
  newWorkday: 'a new standup',
  loading: 'Loading this conversation…',
  chooseWhere: 'Choose where to post',
  pickerLabel: (current: string) => `${current}. Choose where this post goes`,
  groupWorkdays: 'Standups',
  groupConversations: 'Conversations',
  groupDirect: 'Direct messages',
  openWorkdayHint: 'Open',
  postsUntil: (date: string) => `posts until ${date}`,
  openIt: (name: string) => `Open ${name}`,
  closedBadge: 'Closed',
  closedBadgeLabel: (name: string) => `${name} is closed and no longer takes new posts.`,
  lockedPlaceholder: 'This standup is closed. Choose where to post.',
  unresolved:
    "This conversation's details haven't loaded yet, so it can't be told who may see a reply. Your draft is kept; send again in a moment.",
  closedWorkday: (open: string, dest: string) =>
    `${open} closed and no longer takes new posts, so this one goes to ${dest}.`,
  otherConversation: (open: string, dest: string) =>
    `You're reading ${open}, but this post goes to ${dest}.`,
  otherPerson: (name: string) =>
    `You're reading ${name}'s posts. A post here goes to the whole team, not to ${name}, so it won't show there.`,
  otherTicket:
    'A post shows under the first ticket it links, and this one isn’t linked to this ticket first.',
  search: (query: string) => `Your search “${query}” would hide it.`,
} as const;

/** What the reader is looking at when they send. */
export interface SendView {
  threadBy: ThreadBy;
  /** The open thread's id and title. */
  openThreadId: string | null;
  openThreadTitle: string;
  searchQuery: string;
  /** The text being sent. */
  text: string;
  viewer: { userId: string; name: string };
}

/**
 * Why a post sent now would not appear in the thread being read (#866):
 * another conversation, a closed workday, another person's or ticket's
 * thread, or a search it won't match. Empty when it will show right there.
 *
 * Day and Session need no warning: after a send they already open the thread
 * the post landed in (#854), so the reader is taken to it.
 */
export function reasonsPostWontShow(
  destination: HuddleConversation | null,
  topics: ConversationTopics,
  view: SendView,
): string[] {
  const reasons: string[] = [];
  const dest = destination ? topicTitle(destination) : DESTINATION_TEXT.newWorkday;
  const [kind, key] = splitThreadId(view.openThreadId);
  switch (view.threadBy) {
    case 'conversation': {
      const open = topics.byId.get(key);
      if (open && open.id !== destination?.id) {
        reasons.push(
          topicAcceptsPosts(open, topics.postWindowHours)
            ? DESTINATION_TEXT.otherConversation(topicTitle(open), dest)
            : DESTINATION_TEXT.closedWorkday(topicTitle(open), dest),
        );
      }
      break;
    }
    case 'person':
      if (kind === 'person' && key !== view.viewer.userId) {
        reasons.push(DESTINATION_TEXT.otherPerson(view.openThreadTitle));
      }
      break;
    case 'ticket':
      // The post threads under the first ticket linked in its text.
      if (kind === 'ticket' && ticketIdsInText(view.text)[0] !== key) {
        reasons.push(DESTINATION_TEXT.otherTicket);
      }
      break;
    case 'day':
    case 'session':
    case 'all':
      break;
  }
  const query = view.searchQuery.trim();
  // A search keeps a whole thread once any of its posts matches, so a post that
  // lands in the thread being read stays visible whatever its own text says.
  // Only All filters single posts; Session's landing thread isn't known here.
  const staysInOpenThread =
    reasons.length === 0 &&
    (view.threadBy === 'conversation' || kind === 'person' || kind === 'ticket');
  if (query && !staysInOpenThread) {
    // Link targets aren't searched, as in the feed's own search.
    const haystack = normalizeForSearch(`${withoutLinkTargets(view.text)}\n${view.viewer.name}`);
    if (!searchWords(query).every((word) => haystack.includes(word))) {
      reasons.push(DESTINATION_TEXT.search(query));
    }
  }
  return reasons;
}

/** `[grouping, key]` of a thread id (`day:2026-11-12` → `['day', '2026-11-12']`). */
function splitThreadId(threadId: string | null): [string, string] {
  const at = threadId?.indexOf(':') ?? -1;
  return threadId && at > 0 ? [threadId.slice(0, at), threadId.slice(at + 1)] : ['', ''];
}

const ALL_KEY = 'feed';
/** The one conversation of the All grouping: every post, in time order. */
export const ALL_CONVERSATION_ID = `all:${ALL_KEY}`;

export interface InboxViewer {
  userId: string;
  isAdmin: boolean;
}

export const SYSTEM_PARTICIPANT_ID = 'system';
const OFF_THE_CLOCK = 'Off the clock';

/** User-facing thread line text, kept in one place for translation. */
const THREAD_TEXT = {
  you: 'You',
  unknown: 'Unknown',
  clockedIn: (who: string, when: string) => `${who} clocked in · ${when}`,
  clockedOut: (who: string, when: string) => `${who} clocked out · ${when}`,
  stillClockedIn: (who: string, isViewer: boolean, since: string) =>
    `${who} ${isViewer ? 'are' : 'is'} still clocked in · since ${since}`,
  allUpdates: 'All updates',
  conversation: 'Conversation',
  earlier: 'Earlier updates',
  emptyWorkday: 'No updates yet in this standup. Share what you’re working on below.',
  emptyConversation: 'No posts yet. Say hello below.',
  scheduledHidden: '🔒 Only you can see this until it is sent',
} as const;

/** A scheduled post whose time hasn't come (and wasn't sent early). */
export function isAwaitingDelivery(post: Pick<HuddlePost, 'deliverAt' | 'deliveredAt'>): boolean {
  return !!post.deliverAt && !post.deliveredAt;
}

/** When a post sits in its thread: a scheduled one when it is sent, others when written. */
function postAt(post: HuddlePost): string {
  if (!post.deliverAt) return post.createdAt;
  return post.deliveredAt ?? post.deliverAt;
}

const postTime = (post: HuddlePost) => new Date(postAt(post)).getTime();

/** "YYYY-MM-DD" for the given epoch ms, based on the local calendar date. */
export function localDateKey(epochMs: number): string {
  const d = new Date(epochMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * A post's plan/wrap-up calendar date, falling back to its created date. A
 * delivered scheduled post groups by the date it actually appeared instead of
 * the `postDate` stamped for its original schedule — otherwise sending one
 * early (Send now) leaves it in tomorrow's Day/Session conversation with
 * today's time inside it.
 */
function getPostDateKey(post: HuddlePost): string {
  if (post.deliverAt && post.deliveredAt) return localDateKey(new Date(post.deliveredAt).getTime());
  return post.postDate ?? localDateKey(new Date(post.createdAt).getTime());
}

/** "8:58 AM" — local wall-clock time, matching the post timestamps in the feed. */
export function formatClockTime(epochMs: number): string {
  return formatTime(new Date(epochMs));
}

/** "Tue, Sep 29" for a "YYYY-MM-DD" key, parsed as a local calendar date. */
function formatDayLabel(dateKey: string): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

/**
 * A post's tickets that still exist (a deleted one comes back with no title),
 * each with the name the feed shows: its `label`, e.g. `TH-7: Fix login`.
 */
function existingTickets(post: HuddlePost): { id: string; name: string }[] {
  return (post.tickets ?? []).flatMap((t) =>
    t.title ? [{ id: t.id, name: t.label ?? t.title }] : [],
  );
}

/** Names of a post's tickets that still exist. */
function ticketNames(post: HuddlePost): string[] {
  return existingTickets(post).map((t) => t.name);
}

/** A post's Conversation thread key: its topic; a not-yet-delivered scheduled post shows in the open workday. */
const NO_TOPIC = 'none';
function topicKeyFor(post: HuddlePost, topics: ConversationTopics | undefined): string {
  if (post.conversationId) return post.conversationId;
  // A scheduled post gets its conversation when it is delivered; until then
  // its author sees it in the open workday.
  if (isAwaitingDelivery(post)) return topics?.openWorkdayId ?? NO_TOPIC;
  // Anything else without one (written while a deploy was rolling out, before
  // the backfill reached it) waits in "Earlier updates" — a key that doesn't
  // move when the topic list loads, so a link to it stays put.
  return NO_TOPIC;
}

/** Id of the Conversation thread `post` is shown in — the same key the grouping uses. */
export function conversationThreadIdForPost(post: HuddlePost, topics: ConversationTopics): string {
  return `conversation:${topicKeyFor(post, topics)}`;
}

function groupKeyFor(post: HuddlePost, threadBy: ThreadBy, topics?: ConversationTopics): string {
  switch (threadBy) {
    case 'all':
      return ALL_KEY;
    case 'conversation':
      return topicKeyFor(post, topics);
    case 'session':
      // Only posts with a session reach here (see postsToConversations).
      return post.clockEventId as string;
    case 'day':
      return getPostDateKey(post);
    case 'person':
      return post.userId;
    case 'ticket':
      // A post threads under its first ticket; its label still names them all.
      return post.tickets?.[0]?.id ?? 'none';
  }
}

interface SessionInfo {
  clockEventId: string;
  userId: string;
  userName: string;
  startTime: number;
  endTime: number | null;
  /** Earliest post in the session — a plan posted just before the clock started. */
  firstPostAt: number;
}

/** Every distinct clock session referenced by a group's posts, oldest first. */
function collectSessions(posts: HuddlePost[]): SessionInfo[] {
  const byId = new Map<string, SessionInfo>();
  for (const post of posts) {
    if (!post.clockEventId || !post.session) continue;
    const createdAt = new Date(post.createdAt).getTime();
    const existing = byId.get(post.clockEventId);
    if (existing) {
      existing.firstPostAt = Math.min(existing.firstPostAt, createdAt);
      continue;
    }
    byId.set(post.clockEventId, {
      clockEventId: post.clockEventId,
      userId: post.userId,
      userName: authorName(post),
      startTime: post.session.startTime,
      endTime: post.session.endTime,
      firstPostAt: createdAt,
    });
  }
  return [...byId.values()].sort((a, b) => a.startTime - b.startTime);
}

interface ClockLineContext {
  viewer: InboxViewer;
  /** Person threads span several days, so each line names its day. */
  includeDay: boolean;
  /** When the "still clocked in" line sorts: now, but never above a post already in the thread. */
  liveAt: number;
  /** A standup thread's span: only clock lines inside it show there (#957). Null shows them all. */
  span: StandupSpan | null;
}

interface StandupSpan {
  from: number;
  to: number;
  /**
   * For one nobody started: how far back the clock-in of a shift still running
   * when it opened may be (the close of the standup before it), so the clock-in
   * that opened it shows, however long its plan took to post.
   */
  reachBack: number | null;
}

/**
 * When a standup ran (epoch ms): from its start to its close, or on for an open
 * one (#957). Null for a team or direct conversation, and for a day from before
 * #866 with no start time, whose clock lines all show as before.
 */
export function standupSpan(
  topic: HuddleConversation | null | undefined,
  topics?: ConversationTopics,
): StandupSpan | null {
  if (topic?.kind !== 'workday' || !topic.startedAt) return null;
  const from = Date.parse(topic.startedAt);
  const to = topic.closedAt ? Date.parse(topic.closedAt) : Infinity;
  if (topic.startedBy || topic.scheduled) return { from, to, reachBack: null };
  // Opened by a post or clock-in (#957 D7), after that clock-in was pressed.
  const closes = [...(topics?.byId.values() ?? [])]
    .map((t) => (t.kind === 'workday' && t.closedAt ? Date.parse(t.closedAt) : -Infinity))
    .filter((closedAt) => closedAt <= from);
  return { from, to, reachBack: Math.max(-Infinity, ...closes) };
}

const inSpan = (span: StandupSpan | null, at: number) => !span || (at >= span.from && at < span.to);

/** Whether `session`'s clock-in shows in `span`: in it, or the one that opened it. */
const clockInInSpan = (span: StandupSpan | null, { startTime, endTime }: SessionInfo) =>
  inSpan(span, startTime) ||
  (span?.reachBack != null &&
    startTime >= span.reachBack &&
    startTime < span.from &&
    (endTime ?? Infinity) >= span.from);

/** Whether any of `session`'s clock lines falls in `span`: what systemMessagesForSession shows. */
const sessionInSpan = (session: SessionInfo, span: StandupSpan, now: number) =>
  clockInInSpan(span, session) || inSpan(span, session.endTime ?? now);

function clockLineWhen(epochMs: number, includeDay: boolean): string {
  const time = formatClockTime(epochMs);
  return includeDay ? `${formatDayLabel(localDateKey(epochMs))} · ${time}` : time;
}

function systemLine(id: string, text: string, epochMs: number): SuperChatMessage {
  return {
    id,
    type: 'system',
    participantId: SYSTEM_PARTICIPANT_ID,
    text,
    time: new Date(epochMs),
  };
}

function systemMessagesForSession(
  session: SessionInfo,
  { viewer, includeDay, liveAt, span }: ClockLineContext,
): SuperChatMessage[] {
  const isViewer = session.userId === viewer.userId;
  const who = isViewer ? THREAD_TEXT.you : session.userName;
  const { clockEventId, startTime, endTime } = session;
  const messages: SuperChatMessage[] = [];
  if (clockInInSpan(span, session)) {
    messages.push(
      systemLine(
        `${clockEventId}:clock-in`,
        THREAD_TEXT.clockedIn(who, clockLineWhen(startTime, includeDay)),
        // Above the plan posted just before the clock started (SuperChat orders by time).
        Math.min(startTime, session.firstPostAt),
      ),
    );
  }
  if (endTime == null) {
    if (inSpan(span, liveAt)) {
      messages.push(
        systemLine(
          `${clockEventId}:still-in`,
          THREAD_TEXT.stillClockedIn(who, isViewer, clockLineWhen(startTime, includeDay)),
          liveAt,
        ),
      );
    }
    return messages;
  }
  if (!inSpan(span, endTime)) return messages;
  let outText = THREAD_TEXT.clockedOut(who, clockLineWhen(endTime, includeDay));
  // Shift length stays admin-only, matching the session title.
  if (viewer.isAdmin) outText += ` · ${formatDuration((endTime - startTime) / 1000)}`;
  messages.push(systemLine(`${clockEventId}:clock-out`, outText, endTime));
  return messages;
}

const isClockIn = (m: SuperChatMessage) => m.id.endsWith(':clock-in');

/**
 * A time-sorted thread with a system line naming the date ahead of each day's
 * first message. SuperChat has no date separators of its own (see
 * docs/superchat-inbox-gaps.md); its stable sort keeps the line above the
 * message it shares a time with.
 */
function withDayDividers(thread: SuperChatMessage[]): SuperChatMessage[] {
  const out: SuperChatMessage[] = [];
  let currentDay: string | null = null;
  for (const message of thread) {
    const day = localDateKey(new Date(message.time).getTime());
    if (day !== currentDay) {
      currentDay = day;
      out.push(
        systemLine(`day-divider:${day}`, formatDayLabel(day), new Date(message.time).getTime()),
      );
    }
    out.push(message);
  }
  return out;
}

/**
 * Each session's plan and wrap-up posts: its earliest post that isn't an
 * update (the plan), and any post carrying the wrap-up. A wrap-up is its own
 * post; one written before that (#887) is on the plan post itself, which then
 * reads as the wrap-up. Any other post in a session is an update.
 */
function sessionPostIds(posts: HuddlePost[]): Set<string> {
  const plans = new Map<string, HuddlePost>();
  const ids = new Set<string>();
  for (const post of posts) {
    // An update posted while clocked in is in the session but never its plan.
    if (!post.clockEventId || post.sessionUpdate) continue;
    if (post.wrapUpAt) ids.add(post.id);
    // The server saw the whole session: trust it over the posts loaded here.
    if (post.isSessionPlan === false) continue;
    if (post.isSessionPlan) ids.add(post.id);
    const current = plans.get(post.clockEventId);
    if (!current || new Date(post.createdAt).getTime() < new Date(current.createdAt).getTime()) {
      plans.set(post.clockEventId, post);
    }
  }
  for (const plan of plans.values()) ids.add(plan.id);
  return ids;
}

/** Plan/wrap-up + ticket label for a post, e.g. "Plan · [TH-7: Onboarding checklist](/app/tickets/…)". */
function postLabelParts(post: HuddlePost, isSessionPost: boolean): string[] {
  const parts: string[] = [];
  // SuperChat draws the scheduled time (`scheduledFor`); this says who can see it.
  if (isAwaitingDelivery(post)) {
    parts.push(THREAD_TEXT.scheduledHidden);
  }
  if (isSessionPost) {
    parts.push(post.wrapUpAt ? 'Wrap-up' : 'Plan');
  }
  // A Pulse video sent with its clock action: on its way, late, or not coming.
  const pulseNote = pulsePendingNote(post);
  if (pulseNote) parts.push(pulseNote);
  // A ticket written into the post as a plan item is already linked there.
  const inText = new Set(ticketIdsInText(post.content.text));
  for (const ticket of existingTickets(post)) {
    if (!inText.has(ticket.id)) parts.push(ticketLinkMarkdown(ticket));
  }
  return parts;
}

/** A post's label (its message's `label`, under it): who can see it yet,
 *  plan or wrap-up and its tickets, e.g. "Plan · [TH-7: …](…)". Not part of
 *  its text, so an edit or a copy leaves it out. */
function postLabel(post: HuddlePost, isSessionPost: boolean): string | undefined {
  const parts = postLabelParts(post, isSessionPost);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function authorName(post: HuddlePost): string {
  return post.userName || post.userInitials || THREAD_TEXT.unknown;
}

function displayName(post: HuddlePost, viewer: InboxViewer): string {
  return post.userId === viewer.userId ? THREAD_TEXT.you : authorName(post);
}

function buildTitle(
  threadBy: ThreadBy,
  posts: HuddlePost[],
  sessions: SessionInfo[],
  viewer: InboxViewer,
  now: number,
  wrappedUpSessions: Set<string>,
  topics?: ConversationTopics,
): string {
  const first = posts[0];
  switch (threadBy) {
    case 'all':
      return THREAD_TEXT.allUpdates;
    case 'conversation': {
      const topic = topics?.byId.get(topicKeyFor(first, topics));
      return topic ? inboxTitle(topic) : THREAD_TEXT.earlier;
    }
    case 'day':
      return formatDayLabel(getPostDateKey(first));
    case 'person':
      return displayName(first, viewer);
    case 'ticket':
      return first.tickets?.length
        ? (first.tickets[0].label ?? first.tickets[0].title ?? 'Ticket')
        : 'No ticket';
    case 'session': {
      const dateLabel = formatDayLabel(getPostDateKey(first));
      const name = displayName(first, viewer);
      const session = sessions[0];
      if (!session) return `${name} · ${dateLabel}`;

      const isLive = session.endTime == null;
      const span = `${formatClockTime(session.startTime)}\u2013${isLive ? 'now' : formatClockTime(session.endTime as number)}`;
      let title = `${name} · ${dateLabel} · ${span}`;
      if (isLive) title += ' · \u25CF Live';
      if (viewer.isAdmin) {
        const endTime = session.endTime ?? now;
        title += ` · ${formatDuration((endTime - session.startTime) / 1000)}`;
        if (!isLive && !wrappedUpSessions.has(session.clockEventId)) {
          title += ' · \u26A0 no wrap-up';
        }
      }
      return title;
    }
  }
}

/**
 * Group huddle posts (+ their clock sessions) into SuperChatInbox
 * conversations. Pure: no React, no API calls, no `Date.now()` — pass `now`
 * explicitly so callers (and tests) get a stable "live" duration/label.
 *
 * `sessionContext` is the unfiltered post list when `posts` is a search
 * result: which post is a session's plan, and whether it has a wrap-up, are
 * facts about the whole session, not about what the search happened to match.
 */
export function postsToConversations(
  posts: HuddlePost[],
  threadBy: ThreadBy,
  viewer: InboxViewer,
  now: number = Date.now(),
  sessionContext: HuddlePost[] = posts,
  topics?: ConversationTopics,
): SuperChatConversation[] {
  const groups = new Map<string, HuddlePost[]>();
  const planPostIds = sessionPostIds(sessionContext);
  const wrappedUpSessions = new Set(
    sessionContext.flatMap((p) => (p.clockEventId && p.wrapUpAt ? [p.clockEventId] : [])),
  );
  for (const post of posts) {
    // Session view shows shifts only: a post made off the clock is in All, Day and Person.
    if (threadBy === 'session' && !post.clockEventId) continue;
    const key = groupKeyFor(post, threadBy, topics);
    const bucket = groups.get(key);
    if (bucket) bucket.push(post);
    else groups.set(key, [post]);
  }
  // A standup shows every clock line in its span (#957 D9), whoever's posts
  // the session's are in: someone clocked in before it started, who clocks
  // out or is still in with nothing posted there, still shows there. So a
  // standup with clock lines and no posts gets a thread too.
  const spanOf = (key: string) =>
    threadBy === 'conversation' ? standupSpan(topics?.byId.get(key), topics) : null;
  const allSessions = threadBy === 'conversation' ? collectSessions(sessionContext) : [];
  // `now` is rounded down to the minute, but a standup starts at a second: judged at
  // `now`, a running shift would stay in the standup that just closed until the
  // next minute. So the present is never taken as earlier than the newest start.
  const spanNow = Math.max(
    now,
    ...[...(topics?.byId.values() ?? [])].map((t) => (t.startedAt ? Date.parse(t.startedAt) : 0)),
  );
  for (const topic of topics?.byId.values() ?? []) {
    const span = threadBy === 'conversation' ? standupSpan(topic, topics) : null;
    if (span && !groups.has(topic.id) && allSessions.some((s) => sessionInSpan(s, span, spanNow))) {
      groups.set(topic.id, []);
    }
  }

  const conversations: SuperChatConversation[] = [];
  for (const [key, groupPosts] of groups) {
    const span = spanOf(key);
    const sessions =
      threadBy === 'ticket'
        ? []
        : span
          ? allSessions.filter((s) => sessionInSpan(s, span, spanNow))
          : collectSessions(groupPosts);

    const participants = new Map<string, Participant>();
    for (const post of groupPosts) {
      if (!participants.has(post.userId)) {
        participants.set(post.userId, {
          id: post.userId,
          kind: 'human',
          name: authorName(post),
          color: avatarColorToCss(getUserColor(post.userId)),
        });
      }
    }

    const lineContext: ClockLineContext = {
      viewer,
      includeDay: threadBy === 'person',
      liveAt: Math.max(spanNow, ...groupPosts.map((p) => postTime(p) + 1)),
      // A Conversation thread's key is its topic's id.
      span,
    };
    const systemMessages = sessions.flatMap((s) => systemMessagesForSession(s, lineContext));
    const postMessages: SuperChatMessage[] = groupPosts.map((post) => ({
      id: post.id,
      participantId: post.userId,
      text: shownBody(post),
      label: postLabel(post, planPostIds.has(post.id)),
      media: postMedia(post),
      files: postFiles(post),
      time: postAt(post),
      editedAt: postEditedAt(post),
      ...postRevisions(post),
      ...(isAwaitingDelivery(post) && { scheduledFor: post.deliverAt }),
    }));

    // On a tie the clock-in goes first, above the plan it shares a moment with;
    // SuperChat's own sort by time is stable, so it keeps this order.
    const sorted = [...systemMessages, ...postMessages].sort(
      (a, b) =>
        new Date(a.time).getTime() - new Date(b.time).getTime() ||
        Number(isClockIn(b)) - Number(isClockIn(a)),
    );
    // All runs across many days in one thread, so each day opens with its date;
    // so can a conversation, and a workday past midnight (#866).
    const thread =
      threadBy === 'all' || threadBy === 'conversation' ? withDayDividers(sorted) : sorted;
    if (thread.some((m) => m.participantId === SYSTEM_PARTICIPANT_ID)) {
      participants.set(SYSTEM_PARTICIPANT_ID, {
        id: SYSTEM_PARTICIPANT_ID,
        kind: 'system',
        name: 'Clock',
      });
    }

    // Live where someone is still clocked in: in a standup, only the one whose
    // span holds the "still clocked in" line, not every one that shift crossed.
    const isLive = span
      ? thread.some((m) => m.id.endsWith(':still-in'))
      : sessions.some((s) => s.endTime == null);
    const lastActivity = isLive
      ? new Date(now)
      : new Date(Math.max(...thread.map((m) => new Date(m.time).getTime())));

    // A standup holding only clock lines has no post to read its topic from.
    conversations.push({
      id: `${threadBy}:${key}`,
      title:
        groupPosts.length === 0 && topics?.byId.has(key)
          ? inboxTitle(topics.byId.get(key)!)
          : buildTitle(threadBy, groupPosts, sessions, viewer, now, wrappedUpSessions, topics),
      participants: [...participants.values()],
      thread,
      lastActivity,
    });
  }

  // Newest first, as the posts came; a standup holding only clock lines was
  // added after them, so Standup grouping sorts by its latest line (#957).
  return threadBy === 'conversation'
    ? conversations.sort((a, b) => +b.lastActivity! - +a.lastActivity!)
    : conversations;
}

/** Lower-cased, accent-free form used on both sides of a search match. */
function normalizeForSearch(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * `text` as a reader sees it, for search: each markdown link target dropped
 * (`[name](url)` → `[name]`), so media URLs don't match every query. One pass:
 * once a `](` has no `)` after it, no later one can either.
 */
function withoutLinkTargets(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('](', from);
    const close = open === -1 ? -1 : text.indexOf(')', open + 2);
    if (close === -1) return out + text.slice(from);
    out += text.slice(from, open + 1);
    from = close + 1;
  }
}

/** Everything a post can be found by: body, author, ticket, attachments and
 *  its date in several spellings ("2026-09-24", "Thu, Sep 24", "September"). */
function postSearchText(post: HuddlePost): string {
  // The post's own date, and the day All's divider shows it under (when it
  // appeared, in the reader's timezone) when that differs.
  const dateKeys = new Set([getPostDateKey(post), localDateKey(postTime(post))]);
  return [
    withoutLinkTargets(post.content.text),
    post.userName,
    ...ticketNames(post),
    post.wrapUpAt ? 'wrap-up wrapup' : undefined,
    post.clockEventId ? undefined : OFF_THE_CLOCK,
    post.session && post.session.endTime == null ? 'live' : undefined,
    ...post.attachments.flatMap((att) => [
      att.filename,
      shownVideoName(att) ?? undefined,
      att.type,
    ]),
    ...[...dateKeys].flatMap(dateSearchTerms),
  ]
    .filter(Boolean)
    .join('\n');
}

/** A date in the spellings search accepts: "2026-09-24", "Thu, Sep 24", "Thursday, September 24, 2026". */
function dateSearchTerms(dateKey: string): string[] {
  const [year, month, day] = dateKey.split('-').map(Number);
  const longDate = new Date(year, month - 1, day).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
  return [dateKey, formatDayLabel(dateKey), longDate];
}

/** Id of the {@link starterConversation}; it never matches a real post. */
export const STARTER_CONVERSATION_ID = 'starter';

/** A post-less conversation holding one system hint, so the chat input has somewhere to live. */
function emptyConversation(
  id: string,
  title: string,
  viewer: { userId: string; name: string },
  hint: string,
  now: number,
): SuperChatConversation {
  return {
    id,
    title,
    participants: [
      {
        id: viewer.userId,
        kind: 'human',
        name: viewer.name,
        color: avatarColorToCss(getUserColor(viewer.userId)),
      },
    ],
    thread: [
      {
        id: `${id}:hint`,
        type: 'system',
        participantId: SYSTEM_PARTICIPANT_ID,
        text: hint,
        time: new Date(now),
      },
    ],
    lastActivity: new Date(now),
  };
}

/**
 * The conversation the inbox shows when there are no posts at all. SuperChat
 * only renders its chat input inside an open conversation, so with zero data
 * the page still needs one for the user to post the first update from. It
 * exists only on screen: the first real post replaces it.
 */
export function starterConversation(
  viewer: { userId: string; name: string },
  scope: 'team' | 'me',
  now: number = Date.now(),
  threadBy?: ThreadBy,
): SuperChatConversation {
  // Session can be empty with posts elsewhere: it lists shifts only.
  const hint =
    threadBy === 'session'
      ? 'No shifts yet. Clock in to post your plan, or share an update below.'
      : scope === 'me'
        ? "You haven't posted in Personal in the last 30 days. Share an update below, or clock in to post your plan."
        : 'No updates yet. Share what you’re working on below, or clock in to post your plan.';
  // In All it is the one thread itself, so a saved `all:feed` link still opens;
  // in Day it is Today's thread, so a link to today opens it too.
  if (threadBy === 'all') {
    return emptyConversation(ALL_CONVERSATION_ID, THREAD_TEXT.allUpdates, viewer, hint, now);
  }
  if (threadBy === 'day') {
    const today = localDateKey(now);
    return emptyConversation(dayConversationId(today), formatDayLabel(today), viewer, hint, now);
  }
  return emptyConversation(STARTER_CONVERSATION_ID, 'Today', viewer, hint, now);
}

/** Id of the Day thread for a post dated `dateKey` (YYYY-MM-DD, a post's `postDate`). */
export function dayConversationId(dateKey: string): string {
  return `day:${dateKey}`;
}

/** Id of the Day thread holding `post`. */
export function dayConversationIdForPost(post: HuddlePost): string {
  return dayConversationId(getPostDateKey(post));
}

/** Id of the Session thread for a clock session. */
export function sessionConversationId(clockEventId: string): string {
  return `session:${clockEventId}`;
}

/** Id of the Day thread for the calendar day containing `now`. */
function todayConversationId(now: number): string {
  return dayConversationId(localDateKey(now));
}

/**
 * Day grouping always has a Today thread: with no post yet today, an empty one
 * (same id the first post will land in) is added so Today is both the default
 * and somewhere to post. Other groupings are returned as they are.
 */
export function withTodayConversation(
  conversations: SuperChatConversation[],
  threadBy: ThreadBy,
  viewer: { userId: string; name: string },
  scope: 'team' | 'me',
  now: number = Date.now(),
): SuperChatConversation[] {
  if (threadBy !== 'day' || conversations.length === 0) return conversations;
  const id = todayConversationId(now);
  if (conversations.some((c) => c.id === id)) return conversations;
  const hint =
    scope === 'me'
      ? 'You haven’t posted today. Share an update below, or clock in to post your plan.'
      : 'No updates yet today. Share what you’re working on below, or clock in to post your plan.';
  const title = formatDayLabel(localDateKey(now));
  return [emptyConversation(id, title, viewer, hint, now), ...conversations];
}

/**
 * Conversation grouping lists every open topic, posts or not: a direct or team
 * conversation someone just made, or a workday just started, gets an empty
 * thread (same id its first post will land in) so it can be opened and posted
 * to. Closed workdays with nothing loaded stay out, unless one is the
 * `linkedId` conversation a link points at: a notice for a standup that closed
 * unposted still opens. Other groupings are returned as they are.
 */
export function withTopicConversations(
  conversations: SuperChatConversation[],
  threadBy: ThreadBy,
  topics: ConversationTopics,
  viewer: { userId: string; name: string },
  now: number = Date.now(),
  linkedId: string | null = null,
): SuperChatConversation[] {
  if (threadBy !== 'conversation') return conversations;
  const present = new Set(conversations.map((c) => c.id));
  const empty: SuperChatConversation[] = [];
  for (const topic of topics.byId.values()) {
    const id = conversationThreadId(topic.id);
    if (present.has(id) || (!topicIsOpen(topic) && id !== linkedId)) continue;
    const hint =
      topic.kind === 'workday' ? THREAD_TEXT.emptyWorkday : THREAD_TEXT.emptyConversation;
    empty.push(emptyConversation(id, inboxTitle(topic), viewer, hint, now));
  }
  return [...empty, ...conversations];
}

/**
 * The conversation to open when the URL doesn't name one: Today in Day
 * grouping, the open workday in Conversation grouping, the first (most
 * recent) conversation otherwise.
 */
export function defaultConversation(
  conversations: SuperChatConversation[],
  threadBy: ThreadBy,
  now: number = Date.now(),
  openWorkdayId: string | null = null,
): SuperChatConversation | undefined {
  if (threadBy === 'conversation' && openWorkdayId) {
    const workday = conversations.find((c) => c.id === conversationThreadId(openWorkdayId));
    if (workday) return workday;
  }
  if (threadBy === 'day') {
    const id = todayConversationId(now);
    const today = conversations.find((c) => c.id === id);
    if (today) return today;
  }
  return conversations[0];
}

/** A query's words, normalized; every one must match. */
function searchWords(query: string): string[] {
  return normalizeForSearch(query).split(/\s+/).filter(Boolean);
}

/**
 * The posts matching a free-text query, by the same fields and rules as
 * {@link searchConversations}. All grouping has a single conversation, so it
 * narrows the posts in it rather than keeping or dropping the whole thread.
 */
export function searchPosts(posts: HuddlePost[], query: string, viewer: InboxViewer): HuddlePost[] {
  const words = searchWords(query);
  if (words.length === 0) return posts;
  return posts.filter((post) => {
    const haystack = normalizeForSearch(
      [postSearchText(post), clockLinesText(post, viewer)].join('\n'),
    );
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * The clock-in/out lines shown for a post's session ("You clocked out ·
 * 17:30"), so a search finds the post by them in All as it does in the
 * groupings that search whole conversations.
 */
function clockLinesText(post: HuddlePost, viewer: InboxViewer): string {
  return collectSessions([post])
    .flatMap((session) =>
      systemMessagesForSession(session, { viewer, includeDay: false, liveAt: 0, span: null }),
    )
    .map((m) => m.text ?? '')
    .join('\n');
}

/**
 * Filter inbox conversations by a free-text query. Every word must appear
 * somewhere in the conversation — its title, participants, message text
 * (including clock-in/out lines and plan/wrap-up labels) or the fields of any
 * post in it — so "priya wrap-up sep 24" narrows across all of them. A match
 * keeps the whole conversation, so the hit is seen in context.
 */
export function searchConversations(
  conversations: SuperChatConversation[],
  posts: HuddlePost[],
  query: string,
): SuperChatConversation[] {
  const words = searchWords(query);
  if (words.length === 0) return conversations;

  const postsById = new Map(posts.map((post) => [post.id, post]));
  return conversations.filter((conversation) => {
    const haystack = normalizeForSearch(
      [
        conversation.title,
        ...conversation.participants.map((p) => p.name),
        ...conversation.thread.map((message) => {
          const shown = withoutLinkTargets(message.text ?? '');
          const post = postsById.get(message.id);
          return post ? `${shown}\n${postSearchText(post)}` : shown;
        }),
      ].join('\n'),
    );
    return words.every((word) => haystack.includes(word));
  });
}
