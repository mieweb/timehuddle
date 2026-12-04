import { useCallback, useEffect, useMemo, useState } from 'react';

import { planTicketName, type TicketNaming } from './planItems';
import { searchConversations, SYSTEM_PARTICIPANT_ID } from './superChatFeed';
import { ticketApi, type HuddlePost, type Notification, type Ticket } from '@lib/api';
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
  open: 'Open',
  sender: 'Notifications',
  noReplies: 'Notifications can’t be replied to',
} as const;

const NOTICE_PREFIX = 'notice:';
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
 * post, mention, comment or clock notice counts on the conversation holding its post.
 * One whose post isn't loaded here counts nowhere (it stays in the team's total).
 */
function unreadIdsByConversation(
  conversations: SuperChatConversation[],
  notifications: Notification[],
  teamId: string,
  posts: HuddlePost[],
): Map<string, string[]> {
  const conversationOfPost = new Map<string, string>();
  for (const c of conversations) for (const m of c.thread) conversationOfPost.set(m.id, c.id);
  const postByClockEvent = new Map<string, string>();
  for (const p of posts) if (p.clockEventId) postByClockEvent.set(p.clockEventId, p.id);

  const ids = new Map<string, string[]>();
  for (const n of notifications) {
    const topic = n.read ? null : topicFor(n, [teamId]);
    if (topic?.kind !== 'post' && topic?.kind !== 'workday') continue;
    const postId = topic.kind === 'post' ? topic.postId : postIdOf(n, postByClockEvent);
    const conversationId = postId ? conversationOfPost.get(postId) : undefined;
    if (conversationId) ids.set(conversationId, [...(ids.get(conversationId) ?? []), n.id]);
  }
  return ids;
}

/** The team's tickets by id, fetched again when a notification names a ticket not seen yet. */
function useTicketsById(teamId: string | null, ticketIds: string[]) {
  const [tickets, setTickets] = useState<Map<string, Ticket>>(new Map());
  const wanted = ticketIds.join(',');
  useEffect(() => {
    if (!teamId || !wanted) return;
    let cancelled = false;
    ticketApi
      .getTickets(teamId, { brief: true })
      .then((list) => !cancelled && setTickets(new Map(list.map((t) => [t.id, t]))))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [teamId, wanted]);
  return tickets;
}

interface Options {
  /** The picked team; null in Personal, which has no notification topics. */
  teamId: string | null;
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
export function useNotificationTopics({ teamId, naming, conversations, posts, query }: Options) {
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

  const unreadIds = useMemo(() => {
    const ids = teamId
      ? unreadIdsByConversation(conversations, notifications, teamId, posts)
      : new Map<string, string[]>();
    for (const topic of topics) {
      ids.set(
        `${NOTICE_PREFIX}${topic.key}`,
        topic.notifications.filter((n) => !n.read).map((n) => n.id),
      );
    }
    return ids;
  }, [teamId, conversations, notifications, posts, topics]);

  const listed = useMemo(
    () => [
      ...conversations.map((c) => {
        const unread = unreadIds.get(c.id)?.length;
        return unread ? { ...c, unread } : c;
      }),
      ...searchConversations(noticeConversations, [], query),
    ],
    [conversations, noticeConversations, unreadIds, query],
  );

  const markConversationRead = useCallback(
    (conversationId: string) => {
      const ids = unreadIds.get(conversationId);
      if (ids?.length) markRead(ids).catch((err) => console.error('[Huddle] mark read:', err));
    },
    [unreadIds, markRead],
  );

  return { conversations: listed, markConversationRead };
}
