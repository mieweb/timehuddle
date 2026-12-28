import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HuddlePost, Notification } from '@lib/api';
import type { SuperChatConversation } from '@mieweb/ui/components/SuperChat';

const inbox = vi.hoisted(() => ({ notifications: [] as unknown[], markRead: vi.fn() }));
const liveTickets = vi.hoisted(() => ({ docs: [] as unknown[] }));

vi.mock('@lib/ddp', async (original) => ({
  ...(await original<typeof import('@lib/ddp')>()),
  useLiveTickets: () => liveTickets,
}));
vi.mock('../notifications/NotificationInboxContext', () => ({
  useNotificationInbox: () => inbox,
}));

import {
  isNoticeConversationId,
  NOTICE_TEXT,
  useNotificationTopics,
} from './useNotificationTopics';

let seq = 0;
const note = (data: Record<string, unknown>, extra: Partial<Notification> = {}) =>
  ({
    id: `n${++seq}`,
    title: 'Huddle',
    body: 'body',
    read: false,
    createdAt: '2026-11-02T10:00:00.000Z',
    data: { teamId: 't1', ...data },
    ...extra,
  }) as Notification;
const ticketNote = (extra: Partial<Notification> = {}) =>
  note({ type: 'ticket-assigned', ticketId: 'x1', ticketTitle: 'Old title' }, extra);

const workday = (id: string, postIds: string[]) =>
  ({
    id,
    title: id,
    participants: [],
    thread: postIds.map((p) => ({ id: p, participantId: 'u', time: '2026-11-02T09:00:00.000Z' })),
  }) as unknown as SuperChatConversation;

function render(over: Partial<Parameters<typeof useNotificationTopics>[0]> = {}) {
  return renderHook(() =>
    useNotificationTopics({
      teamId: 't1',
      teamIds: ['t1', 't2'],
      conversations: [],
      posts: [],
      query: '',
      ...over,
    }),
  );
}
const noticeOf = (list: SuperChatConversation[]) =>
  list.filter((c) => isNoticeConversationId(c.id));

describe('useNotificationTopics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inbox.notifications = [];
    inbox.markRead.mockResolvedValue(undefined);
    liveTickets.docs = [];
  });
  afterEach(cleanup);

  it('makes one topic of a ticket’s notifications, with the unread count and oldest message first', () => {
    const first = ticketNote({ createdAt: '2026-11-02T09:00:00.000Z' });
    inbox.notifications = [ticketNote(), first];
    const [topic, ...rest] = noticeOf(render().result.current.conversations);
    expect(rest).toEqual([]);
    expect(topic).toMatchObject({ id: 'notice:ticket:x1', unread: 2, title: 'Old title' });
    expect(topic.thread[0].id).toBe(first.id);
  });

  it('names a ticket topic by the ticket’s current title, and follows a rename', () => {
    inbox.notifications = [ticketNote()];
    liveTickets.docs = [{ _id: 'x1', number: 142, title: 'New title' }];
    const { result, rerender } = render({ naming: { ticketPrefix: 'TH' } });
    expect(noticeOf(result.current.conversations)[0].title).toBe('TH-142: New title');
    liveTickets.docs = [{ _id: 'x1', number: 142, title: 'Renamed' }];
    rerender();
    expect(noticeOf(result.current.conversations)[0].title).toBe('TH-142: Renamed');
  });

  it('names Requests and Clock reminders, and leaves other teams’ notifications out', () => {
    inbox.notifications = [
      note({ type: 'team-join-request' }),
      note({ type: 'shift-end-reminder' }),
      note({ type: 'ticket-assigned', ticketId: 'x', teamId: 't2' }),
    ];
    const titles = noticeOf(render().result.current.conversations).map((c) => c.title);
    expect(titles.sort()).toEqual([NOTICE_TEXT.reminders, NOTICE_TEXT.requests].sort());
  });

  it('has no topics in Personal, and honours the search box', () => {
    inbox.notifications = [note({ type: 'team-join-request' })];
    expect(noticeOf(render({ teamId: null }).result.current.conversations)).toEqual([]);
    expect(noticeOf(render({ query: 'zzz' }).result.current.conversations)).toEqual([]);
    expect(noticeOf(render({ query: 'requests' }).result.current.conversations)).toHaveLength(1);
  });

  it('counts a post notification as unread on the conversation holding the post', () => {
    inbox.notifications = [
      note({ type: 'huddle-mention', postId: 'p1' }),
      note({ type: 'huddle-post', postId: 'p1' }),
      note({ type: 'huddle-post', postId: 'p9' }),
      note({ type: 'huddle-comment', postId: 'p1' }, { read: true }),
    ];
    const { result } = render({ conversations: [workday('a', ['p1']), workday('b', ['p2'])] });
    const [a, b] = result.current.conversations;
    expect([a.unread, b.unread]).toEqual([2, undefined]);
  });

  it('counts a clock notice on the workday holding its session’s post', () => {
    inbox.notifications = [note({ type: 'clock-out', clockEventId: 'e1' })];
    const posts = [{ id: 'p1', clockEventId: 'e1' }] as HuddlePost[];
    const { result } = render({ conversations: [workday('a', ['p1'])], posts });
    expect(result.current.conversations[0].unread).toBe(1);
  });

  it('counts "Standup started" on its standup, though no post of it is loaded (#957)', () => {
    const started = note({ type: 'standup-started', conversationId: 'abc' });
    inbox.notifications = [started];
    const { result } = render({ conversations: [workday('conversation:abc', [])] });
    expect(result.current.conversations[0].unread).toBe(1);
    result.current.markConversationRead('conversation:abc');
    expect(inbox.markRead).toHaveBeenCalledWith([started.id]);
  });

  it('marks a conversation’s unread notifications read in one call when it is opened', () => {
    const a = note({ type: 'huddle-post', postId: 'p1' });
    const b = note({ type: 'huddle-mention', postId: 'p1' });
    const ticket = ticketNote();
    inbox.notifications = [a, b, ticket, note({ type: 'huddle-post', postId: 'p2' })];
    const { result } = render({ conversations: [workday('a', ['p1'])] });
    result.current.markConversationRead('a');
    expect(inbox.markRead).toHaveBeenCalledWith([a.id, b.id]);
    result.current.markConversationRead('notice:ticket:x1');
    expect(inbox.markRead).toHaveBeenLastCalledWith([ticket.id]);
    inbox.markRead.mockClear();
    result.current.markConversationRead('nothing-unread');
    expect(inbox.markRead).not.toHaveBeenCalled();
  });

  it('does not send ids again while their request is still out, and does once it settles', async () => {
    const a = note({ type: 'huddle-post', postId: 'p1' });
    inbox.notifications = [a];
    let settle: () => void = () => {};
    inbox.markRead.mockImplementation(() => new Promise<void>((resolve) => (settle = resolve)));
    const { result } = render({ conversations: [workday('a', ['p1'])] });
    result.current.markConversationRead('a');
    result.current.markConversationRead('a');
    expect(inbox.markRead).toHaveBeenCalledTimes(1);

    settle();
    await waitFor(() => {
      result.current.markConversationRead('a');
      expect(inbox.markRead).toHaveBeenCalledTimes(2);
    });
  });

  it('puts unread that is in no conversation on one more card, so none is left uncounted', () => {
    const inConversation = note({ type: 'huddle-post', postId: 'p1' });
    const unresolved = note({ type: 'huddle-post', postId: 'not-loaded' });
    const noTopic = note({ type: 'team-join-request-declined' });
    const elsewhere = note({ type: 'huddle-post', postId: 'p1', teamId: 't2' });
    inbox.notifications = [inConversation, unresolved, noTopic, elsewhere];
    const { result } = render({ conversations: [workday('a', ['p1'])] });
    const [conversationCard, otherCard, ...rest] = result.current.cards;
    expect(rest).toEqual([]);
    expect(conversationCard.id).toBe('a');
    expect(conversationCard.page).toBeUndefined();
    expect(otherCard).toMatchObject({ page: true });
    expect(otherCard.unread.map((n) => n.id).sort()).toEqual([unresolved.id, noTopic.id].sort());
  });

  it('puts unread that names no team on its own card, in any team view', () => {
    const noTeam = note({ type: 'brand-new-type' }, { data: { type: 'brand-new-type' } });
    inbox.notifications = [noTeam];
    for (const teamId of ['t1', null]) {
      const { cards } = render({ teamId }).result.current;
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ page: true, unread: [noTeam] });
    }
  });

  it('puts unread naming a team with no chip there too, so the bell count is reachable', () => {
    const stranger = note({ type: 'brand-new-type', teamId: 'gone' });
    inbox.notifications = [stranger];
    const { cards } = render().result.current;
    expect(cards[0]).toMatchObject({ page: true, unread: [stranger] });
  });
});
