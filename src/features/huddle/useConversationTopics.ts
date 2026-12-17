import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { huddleApi, type HuddleConversation, type HuddlePost } from '@lib/api';
import { useLiveOpenStandupId } from '@lib/ddp';

import { useNotificationInbox } from '../notifications/NotificationInboxContext';

import { toConversationTopics, type ConversationTopics } from './superChatFeed';

/**
 * The conversation topics (#866) the reader can see on `teamId`, fetched once
 * per team. Posts stream in live but the list doesn't, so when a post names a
 * conversation the list doesn't have yet (a direct conversation someone just
 * opened with you, a workday a teammate just started), the list is fetched
 * again — once per unknown id (#866 R22). So it is when the team's open
 * standup, watched live, or a "Standup started" notice names one the list
 * doesn't have, or has closed (#957; a start can adopt a listed day): a new one shows, and the old one reads Closed, for
 * everyone on Huddle, without waiting for a post in it. A list that failed to load is
 * tried again whenever the posts change, and when the page is shown again, so
 * names also catch up with a rename made elsewhere.
 */
export function useConversationTopics(
  teamId: string | null,
  posts: HuddlePost[],
  postWindowHours?: number,
): {
  conversations: HuddleConversation[];
  topics: ConversationTopics;
  ready: boolean;
  failed: boolean;
  /** Whether I may start a standup on this team (#957). */
  canStartStandup: boolean;
  refresh: () => Promise<void>;
} {
  const [conversations, setConversations] = useState<HuddleConversation[]>([]);
  const [canStartStandup, setCanStartStandup] = useState(false);
  // The team the list was last loaded for; until then a post can't be "unknown".
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  // Whether the last load failed: nothing can be called "unknown" then, and the list is asked for again.
  const [failedFor, setFailedFor] = useState<string | null>(null);
  // The same fact for the retry effect below, which must not rerun when it is set.
  const failedRef = useRef<string | null>(null);
  // Answers for a team the reader has since left are dropped.
  const teamRef = useRef(teamId);
  teamRef.current = teamId;
  // Only the newest request's answer counts: an older one arriving last would be a stale list.
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!teamId) {
      setConversations([]);
      setCanStartStandup(false);
      return;
    }
    const request = ++requestRef.current;
    try {
      const { conversations: list, canStartStandup: canStart } =
        await huddleApi.listConversations(teamId);
      if (teamRef.current !== teamId || requestRef.current !== request) return;
      setConversations(list);
      setCanStartStandup(!!canStart);
      setLoadedFor(teamId);
      failedRef.current = null;
      setFailedFor(null);
    } catch (err) {
      // The feed still works without names; the next refresh tries again.
      console.error('[Huddle] Failed to load conversations:', err);
      if (teamRef.current === teamId && requestRef.current === request) {
        failedRef.current = teamId;
        setFailedFor(teamId);
      }
    }
  }, [teamId]);

  useEffect(() => {
    setConversations([]);
    setCanStartStandup(false);
    setLoadedFor(null);
    failedRef.current = null;
    setFailedFor(null);
    void refresh();
  }, [refresh]);

  // Coming back to the page: names changed by someone else show up.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  const { notifications } = useNotificationInbox();
  const liveOpenId = useLiveOpenStandupId(teamId);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    asked.current = new Set();
  }, [teamId]);
  useEffect(() => {
    if (!teamId) return;
    if (failedRef.current === teamId) {
      void refresh();
      return;
    }
    if (loadedFor !== teamId) return;
    const known = new Set(conversations.map((c) => c.id));
    // Each return to a standup (A, B, then A again after an undo) is asked
    // about afresh: only the live one's marker is kept.
    const liveMarker = `open:${typeof liveOpenId === 'string' && liveOpenId ? liveOpenId : 'none'}`;
    for (const key of [...asked.current]) {
      if (key.startsWith('open:') && key !== liveMarker) asked.current.delete(key);
    }
    // A start can adopt a day already in the list (a legacy one), so the open
    // standup is stale when the list has it closed, not only when it lacks it.
    const openStale =
      typeof liveOpenId === 'string' &&
      !!liveOpenId &&
      !asked.current.has(`open:${liveOpenId}`) &&
      conversations.some((c) => c.id === liveOpenId && !!c.closedAt);
    // An undone first standup leaves none open: the list still has it live.
    const openGone =
      liveOpenId === null &&
      !asked.current.has('open:none') &&
      conversations.some((c) => c.kind === 'workday' && !c.closedAt);
    if (openGone) {
      asked.current.add('open:none');
      void refresh();
      return;
    }
    const isUnknown = (id: unknown): id is string =>
      typeof id === 'string' && !!id && !known.has(id) && !asked.current.has(id);
    if (openStale) {
      asked.current.add(`open:${liveOpenId}`);
      void refresh();
      return;
    }
    const unknown =
      (isUnknown(liveOpenId) ? liveOpenId : undefined) ??
      posts.find((p) => isUnknown(p.conversationId))?.conversationId ??
      notifications
        .map((n) => n.data)
        .find(
          (d) =>
            d?.type === 'standup-started' && d.teamId === teamId && isUnknown(d.conversationId),
        )?.conversationId;
    if (!isUnknown(unknown)) return;
    asked.current.add(unknown);
    void refresh();
  }, [teamId, loadedFor, liveOpenId, posts, notifications, conversations, refresh]);

  const topics = useMemo(
    () => toConversationTopics(conversations, postWindowHours),
    [conversations, postWindowHours],
  );
  return {
    conversations,
    topics,
    ready: !!teamId && loadedFor === teamId,
    failed: !!teamId && failedFor === teamId,
    canStartStandup: !!teamId && loadedFor === teamId && canStartStandup,
    refresh,
  };
}
