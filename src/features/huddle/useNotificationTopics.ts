import { useCallback, useMemo, useRef } from 'react';

import { planTicketName, type TicketNaming } from './planItems';
import { conversationThreadId, searchConversations, SYSTEM_PARTICIPANT_ID } from './superChatFeed';
import type { HuddlePost, Notification } from '@lib/api';
import { ddpDocToTicket, useLiveTickets } from '@lib/ddp';
import type { SuperChatConversation, SuperChatMessage } from '@mieweb/ui/components/SuperChat';

import { noticeActionsMedia } from '../notifications/NoticeActions';
import { useNotificationInbox } from '../notifications/NotificationInboxContext';
import {
  groupVirtualTopics,
  topicFor,
  type VirtualTopic,
} from '../notifications/notificationTopics';

/** User-facing text of the notification topics, kept in one place for translation. */
export const NOTICE_TEXT = {
  requests: 'Requests',
  reminders: 'Clock reminders',
  ticket: 'Ticket',
  other: 'Other notifications',
  noTeam: 'Not tied to a team',
  open: 'Open',
  sender: 'Notifications',
  noReplies: 'Notifications can’t be replied to',
} as const;

const NOTICE_PREFIX = 'notice:';
const OTHER_CARD_ID = 'other-notifications';
/** The one card of unread that no team holds: it has the same rows in every team's view. */
export const NO_TEAM_CARD_ID = 'no-team-notifications';
const TICKET_KEY_PREFIX = 'ticket:';

/** Whether a conversation id is one of a team's notification topics, which no one can post into. */
export const isNoticeConversationId = (id: string | null | undefined) =>
  !!id?.startsWith(NOTICE_PREFIX);

const SENDER = { id: SYSTEM_PARTICIPANT_ID, kind: 'system', name: NOTICE_TEXT.sender } as const;

const textOf = (value: unknown) => (typeof value === 'string' && value ? value : null);

function noticeMessage(n: Notification): SuperChatMessage {
  const url = textOf(n.data?.url);
  const lines = [`**${n.title}**`, n.body, url && `[${NOTICE_TEXT.open}](${url})`];
  return {
    id: n.id,
    participantId: SYSTEM_PARTICIPANT_ID,
    time: n.createdAt,
    media: noticeActionsMedia(n),
    text: lines.filter(Boolean).join('\n\n'),
  };
}

/** The post a Huddle or clock notification points at, found by its post id, link or session. */
function postIdOf(n: Notification, postByClockEvent: Map<string, string>): string | null {
  const direct = textOf(n.data?.postId);
  if (direct) return direct;
  const query = textOf(n.data?.url)?.split('?')[1];
  const linked = query ? new URLSearchParams(query).get('postId') : null;
  const clockEventId = textOf(n.data?.clockEventId);
  return linked ?? (clockEventId ? (postByClockEvent.get(clockEventId) ?? null) : null);
}

/**
 * The unread notifications about each conversation's own posts, by conversation id: a
 * post, mention, comment or clock notice counts on the conversation holding its post,
 * and "Standup started" on its standup's thread (#957). One whose post or standup
 * isn't loaded here counts nowhere (it stays in the team's total).
 */
function unreadByConversation(
  conversations: SuperChatConversation[],
  notifications: Notification[],
  teamId: string,
  posts: HuddlePost[],
): Map<string, Notification[]> {
  const conversationOfPost = new Map<string, string>();
  for (const c of conversations) for (const m of c.thread) conversationOfPost.set(m.id, c.id);
  const threadIds = new Set(conversations.map((c) => c.id));
  const postByClockEvent = new Map<string, string>();
  for (const p of posts) if (p.clockEventId) postByClockEvent.set(p.clockEventId, p.id);

  const unread = new Map<string, Notification[]>();
  for (const n of notifications) {
    const topic = n.read ? null : topicFor(n, [teamId]);
    if (topic?.kind !== 'post' && topic?.kind !== 'workday') continue;
    const standupId = topic.kind === 'workday' ? textOf(n.data?.conversationId) : null;
    const standupThread = standupId ? conversationThreadId(standupId) : null;
    const postId = topic.kind === 'post' ? topic.postId : postIdOf(n, postByClockEvent);
    const conversationId =
      standupThread && threadIds.has(standupThread)
        ? standupThread
        : postId
          ? conversationOfPost.get(postId)
          : undefined;
    if (conversationId) {
      unread.set(conversationId, [...(unread.get(conversationId) ?? []), n]);
    }
  }
  return unread;
}

/** The team's tickets by id, live, so a rename made anywhere reaches the topic's title. */
function useTicketsById(teamId: string | null, ticketIds: string[]) {
  const { docs } = useLiveTickets(teamId && ticketIds.length > 0 ? [teamId] : []);
  return useMemo(() => new Map(docs.map((doc) => [doc._id, ddpDocToTicket(doc)])), [docs]);
}

/** A conversation with something unread, as a Catch up card. */
export interface CatchUpCard {
  /** The conversation's id, which Huddle opens. */
  id: string;
  title: string;
  /** Unread notifications, mentions first, then newest first. */
  unread: Notification[];
  /** Whether one of them mentions the reader. */
  mention: boolean;
  newestAt: string;
  /** Opens the Notifications page rather than a conversation. */
  page?: boolean;
}

const isMention = (n: Notification, teamId: string | null) => {
  const topic = teamId ? topicFor(n, [teamId]) : null;
  return topic?.kind === 'post' && topic.mention;
};

interface Options {
  /** The picked team; null in Personal, which has no notification topics. */
  teamId: string | null;
  /** Every team the user has a chip for; unread naming any other team goes to "Not tied to a team". */
  teamIds: string[];
  naming?: TicketNaming;
  /** The inbox's own conversations, as Huddle lists them. */
  conversations: SuperChatConversation[];
  posts: HuddlePost[];
  query: string;
}

/**
 * The team's notifications in the Huddle inbox, built in the browser from the live inbox
 * (nothing is stored). A ticket, the Requests and the Clock reminders each get a topic of
 * their own, listed beside the real conversations; a notification about a post counts as
 * unread on the conversation holding it. Opening either one marks its notifications read.
 */
export function useNotificationTopics({
  teamId,
  teamIds,
  naming,
  conversations,
  posts,
  query,
}: Options) {
  const { notifications, markRead } = useNotificationInbox();
  const topics = useMemo(
    () => (teamId ? groupVirtualTopics(notifications, teamId) : []),
    [notifications, teamId],
  );
  const ticketIds = useMemo(
    () =>
      topics
        .filter((t) => t.key.startsWith(TICKET_KEY_PREFIX))
        .map((t) => t.key.slice(TICKET_KEY_PREFIX.length)),
    [topics],
  );
  const tickets = useTicketsById(teamId, ticketIds);

  const noticeConversations = useMemo(() => {
    const titleOf = ({ key, notifications: items }: VirtualTopic) => {
      if (key === 'requests') return NOTICE_TEXT.requests;
      if (key === 'reminders') return NOTICE_TEXT.reminders;
      const ticket = tickets.get(key.slice(TICKET_KEY_PREFIX.length));
      // Before the ticket loads (or once it is deleted), its newest notification names it.
      return ticket
        ? planTicketName(ticket, naming)
        : (textOf(items[0].data?.ticketTitle) ?? NOTICE_TEXT.ticket);
    };
    return topics.map<SuperChatConversation>((topic) => ({
      id: `${NOTICE_PREFIX}${topic.key}`,
      title: titleOf(topic),
      participants: [SENDER],
      thread: [...topic.notifications].reverse().map(noticeMessage),
      unread: topic.unread,
      lastActivity: topic.newestAt,
    }));
  }, [topics, tickets, naming]);

  const unreadBy = useMemo(() => {
    const unread = teamId
      ? unreadByConversation(conversations, notifications, teamId, posts)
      : new Map<string, Notification[]>();
    for (const topic of topics) {
      unread.set(
        `${NOTICE_PREFIX}${topic.key}`,
        topic.notifications.filter((n) => !n.read),
      );
    }
    return unread;
  }, [teamId, conversations, notifications, posts, topics]);

  const listed = useMemo(
    () => [
      ...conversations.map((c) => {
        const unread = unreadBy.get(c.id)?.length;
        return unread ? { ...c, unread } : c;
      }),
      ...searchConversations(noticeConversations, [], query),
    ],
    [conversations, noticeConversations, unreadBy, query],
  );

  // Ids whose request is still out. Each batch that lands changes the rows, which runs the
  // caller's auto read again, so without this the ids still waiting would be sent twice.
  const sending = useRef(new Set<string>());
  const markConversationRead = useCallback(
    (conversationId: string) => {
      const ids = (unreadBy.get(conversationId) ?? [])
        .map((n) => n.id)
        .filter((id) => !sending.current.has(id));
      if (ids.length === 0) return;
      ids.forEach((id) => sending.current.add(id));
      markRead(ids)
        .catch((err) => console.error('[Huddle] mark read:', err))
        .finally(() => ids.forEach((id) => sending.current.delete(id)));
    },
    [unreadBy, markRead],
  );

  // One card per conversation with something unread, for Catch up.
  // What the team has unread that belongs to no conversation here (a post not loaded, or a
  // type with no topic) is one more card, so Catch up never says "all caught up" over an
  // unread count.
  const cards = useMemo(() => {
    const mention = (n: Notification) => Number(isMention(n, teamId));
    const conversationCards = listed.flatMap<CatchUpCard>((c) => {
      const unread = unreadBy.get(c.id);
      if (!unread?.length) return [];
      const items = [...unread].sort(
        (a, b) => mention(b) - mention(a) || b.createdAt.localeCompare(a.createdAt),
      );
      return [
        {
          id: c.id,
          title: c.title,
          unread: items,
          mention: items.some((n) => mention(n) === 1),
          newestAt: items.map((n) => n.createdAt).sort()[items.length - 1],
        },
      ];
    });
    const shown = new Set(conversationCards.flatMap((c) => c.unread.map((n) => n.id)));
    const newestFirst = (a: Notification, b: Notification) =>
      b.createdAt.localeCompare(a.createdAt);
    const pageCard = (id: string, title: string, items: Notification[]): CatchUpCard[] =>
      items.length
        ? [{ id, title, unread: items, mention: false, newestAt: items[0].createdAt, page: true }]
        : [];
    const unreadOnly = notifications.filter((n) => !n.read && !shown.has(n.id)).sort(newestFirst);
    return [
      ...conversationCards,
      ...pageCard(
        OTHER_CARD_ID,
        NOTICE_TEXT.other,
        unreadOnly.filter((n) => teamId && textOf(n.data?.teamId) === teamId),
      ),
      ...pageCard(
        NO_TEAM_CARD_ID,
        NOTICE_TEXT.noTeam,
        unreadOnly.filter((n) => !teamIds.includes(textOf(n.data?.teamId) ?? '')),
      ),
    ];
  }, [listed, unreadBy, notifications, teamId, teamIds]);

  return { conversations: listed, markConversationRead, cards };
}
