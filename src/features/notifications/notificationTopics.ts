import type { Notification } from '../../lib/api';

/**
 * Where a notification shows in the Huddle inbox. Nothing here is stored: the topic is
 * worked out from the notification each time, so the same key always gives the same topic.
 * The mapping follows docs/notification-inbox-frontend-plan.md ("Where every notification goes").
 */
export type NotificationTopic =
  /** Counts on the Huddle conversation holding this post; `mention` marks it with @. */
  | { kind: 'post'; teamId: string; postId: string; mention: boolean }
  /** Counts on the team's workday conversation. */
  | { kind: 'workday'; teamId: string }
  /** A topic of its own: `ticket:<ticketId>`, `requests` or `reminders`. */
  | { kind: 'virtual'; teamId: string; key: string };

/** Huddle post, mention and comment types, and whether each is a mention. */
const POST_TYPES: Record<string, boolean> = {
  'huddle-post': false,
  'huddle-comment': false,
  'huddle-mention': true,
  'huddle-group-mention': true,
  'huddle-comment-mention': true,
};
const WORKDAY_TYPES = new Set(['clock-in', 'clock-out', 'clock-out-self', 'standup-started']);
const TICKET_TYPES = new Set(['ticket-assigned', 'ticket-link-changed']);
const REQUEST_TYPES = new Set([
  'timesheet-change-request',
  'team-join-request',
  'timesheet-change-approved',
  'timesheet-change-rejected',
  'timesheet-entry-changed',
  'clock-session-changed',
  'team-setting-change',
  'team-join-request-approved',
]);
const REMINDER_TYPES = new Set(['shift-end-reminder', 'auto-clock-out']);

const text = (value: unknown) => (typeof value === 'string' && value ? value : null);

/** The topic a notification belongs to, or null when it only shows on the Notifications page. */
export function topicFor(
  notification: Notification,
  myTeamIds: readonly string[],
): NotificationTopic | null {
  const type = text(notification.data?.type);
  const teamId = text(notification.data?.teamId);
  if (!type || !teamId || !myTeamIds.includes(teamId)) return null;

  if (type in POST_TYPES) {
    const postId = text(notification.data?.postId);
    return postId ? { kind: 'post', teamId, postId, mention: POST_TYPES[type] } : null;
  }
  if (WORKDAY_TYPES.has(type)) return { kind: 'workday', teamId };
  if (TICKET_TYPES.has(type)) {
    const ticketId = text(notification.data?.ticketId);
    return ticketId ? { kind: 'virtual', teamId, key: `ticket:${ticketId}` } : null;
  }
  if (REQUEST_TYPES.has(type)) return { kind: 'virtual', teamId, key: 'requests' };
  if (REMINDER_TYPES.has(type)) return { kind: 'virtual', teamId, key: 'reminders' };
  return null;
}

export interface VirtualTopic {
  key: string;
  /** Newest first. */
  notifications: Notification[];
  unread: number;
  /** When the newest notification arrived (ISO). */
  newestAt: string;
}

/** One entry per virtual topic of a team, most recently active first. */
export function groupVirtualTopics(
  notifications: readonly Notification[],
  teamId: string,
): VirtualTopic[] {
  const byKey = new Map<string, Notification[]>();
  for (const n of notifications) {
    const topic = topicFor(n, [teamId]);
    if (topic?.kind !== 'virtual' || topic.teamId !== teamId) continue;
    byKey.set(topic.key, [...(byKey.get(topic.key) ?? []), n]);
  }
  return [...byKey]
    .map(([key, items]) => {
      const sorted = items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return {
        key,
        notifications: sorted,
        unread: sorted.filter((n) => !n.read).length,
        newestAt: sorted[0].createdAt,
      };
    })
    .sort((a, b) => b.newestAt.localeCompare(a.newestAt));
}
