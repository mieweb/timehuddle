import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HuddleConversation, HuddlePost } from '@lib/api';

const listConversations = vi.fn();
vi.mock('@lib/api', () => ({
  huddleApi: { listConversations: (id: string) => listConversations(id) },
}));

const inbox = vi.hoisted(() => ({ notifications: [] as unknown[] }));
const live = vi.hoisted(() => ({ openId: undefined as string | null | undefined }));
vi.mock('@lib/ddp', () => ({ useLiveOpenStandupId: () => live.openId }));
vi.mock('../notifications/NotificationInboxContext', () => ({
  useNotificationInbox: () => inbox,
}));

import { useConversationTopics } from './useConversationTopics';

const workday = {
  id: 'a'.repeat(24),
  kind: 'workday',
  dateKey: '2026-11-12',
} as HuddleConversation;
const postIn = (conversationId: string) => ({ id: conversationId, conversationId }) as HuddlePost;

describe('useConversationTopics', () => {
  beforeEach(() => {
    listConversations.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(cleanup);

  it('asks again for a list that failed, when the posts change', async () => {
    listConversations.mockRejectedValueOnce(new Error('offline'));
    listConversations.mockResolvedValue({ conversations: [workday] });
    const { result, rerender } = renderHook(({ posts }) => useConversationTopics('t1', posts), {
      initialProps: { posts: [] as HuddlePost[] },
    });
    await waitFor(() => expect(listConversations).toHaveBeenCalledTimes(1));
    expect(result.current.topics.byId.size).toBe(0);

    rerender({ posts: [postIn(workday.id)] });
    await waitFor(() => expect(result.current.topics.byId.has(workday.id)).toBe(true));
  });

  it('keeps a failed list failed, with one request, until the posts change', async () => {
    listConversations.mockRejectedValue(new Error('offline'));
    const posts: HuddlePost[] = [];
    const { result } = renderHook(() => useConversationTopics('t1', posts));
    await waitFor(() => expect(result.current.failed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listConversations).toHaveBeenCalledTimes(1);
  });

  it('asks again when "Standup started" names a standup it does not have (#957)', async () => {
    const started = { ...workday, id: 'b'.repeat(24) };
    listConversations.mockResolvedValueOnce({ conversations: [workday] });
    listConversations.mockResolvedValue({ conversations: [workday, started] });
    const posts: HuddlePost[] = [];
    const { result, rerender } = renderHook(() => useConversationTopics('t1', posts));
    await waitFor(() => expect(result.current.topics.byId.size).toBe(1));
    inbox.notifications = [
      { id: 'n1', data: { type: 'standup-started', teamId: 't1', conversationId: started.id } },
    ];
    rerender();
    await waitFor(() => expect(result.current.topics.byId.has(started.id)).toBe(true));
    inbox.notifications = [];
  });

  it('asks again when the live open standup is one it does not have, whoever started it (#957)', async () => {
    const started = { ...workday, id: 'c'.repeat(24) };
    listConversations.mockResolvedValueOnce({ conversations: [workday] });
    listConversations.mockResolvedValue({ conversations: [workday, started] });
    const posts: HuddlePost[] = [];
    const { result, rerender } = renderHook(() => useConversationTopics('t1', posts));
    await waitFor(() => expect(result.current.topics.byId.size).toBe(1));
    live.openId = started.id;
    rerender();
    await waitFor(() => expect(result.current.topics.byId.has(started.id)).toBe(true));
    live.openId = undefined;
  });

  it('asks again when the live open standup is one it has listed as closed, once (an adopted day)', async () => {
    const closed = { ...workday, closedAt: '2026-11-12T17:00:00.000Z' };
    listConversations.mockResolvedValueOnce({ conversations: [closed] });
    listConversations.mockResolvedValue({ conversations: [workday] });
    const posts: HuddlePost[] = [];
    const { result, rerender } = renderHook(() => useConversationTopics('t1', posts));
    await waitFor(() => expect(result.current.topics.byId.get(closed.id)?.closedAt).toBeTruthy());
    live.openId = closed.id;
    rerender();
    await waitFor(() => expect(result.current.topics.byId.get(closed.id)?.closedAt).toBeFalsy());
    rerender();
    expect(listConversations).toHaveBeenCalledTimes(2);
    live.openId = undefined;
  });

  it('asks again when the live open standup goes away, once: the first standup was undone (#967)', async () => {
    listConversations.mockResolvedValueOnce({ conversations: [workday] });
    listConversations.mockResolvedValue({ conversations: [] });
    live.openId = workday.id;
    const { result, rerender } = renderHook(() => useConversationTopics('t1', []));
    await waitFor(() => expect(result.current.topics.byId.size).toBe(1));
    live.openId = null;
    rerender();
    await waitFor(() => expect(result.current.topics.byId.size).toBe(0));
    rerender();
    expect(listConversations).toHaveBeenCalledTimes(2);
    live.openId = undefined;
  });

  it('asks again each time a standup is returned to, not only the first (A, B, A)', async () => {
    const a = { ...workday, closedAt: '2026-11-12T17:00:00.000Z' };
    listConversations.mockResolvedValue({ conversations: [a] });
    const { result, rerender } = renderHook(() => useConversationTopics('t1', []));
    await waitFor(() => expect(result.current.ready).toBe(true));
    const steps: [string, number][] = [
      [a.id, 2],
      ['d'.repeat(24), 3],
      [a.id, 4],
    ];
    for (const [openId, calls] of steps) {
      live.openId = openId;
      rerender();
      await waitFor(() => expect(listConversations).toHaveBeenCalledTimes(calls));
    }
    live.openId = undefined;
  });

  it('ignores an older list that arrives after a newer one', async () => {
    const started = { ...workday, id: 'c'.repeat(24) };
    let answerOld: (value: unknown) => void = () => {};
    listConversations.mockResolvedValueOnce({ conversations: [workday] });
    listConversations.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
    listConversations.mockResolvedValueOnce({ conversations: [workday, started] });
    const { result } = renderHook(() => useConversationTopics('t1', []));
    await waitFor(() => expect(result.current.topics.byId.size).toBe(1));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(result.current.topics.byId.has(started.id)).toBe(true));
    await act(async () => answerOld({ conversations: [workday] }));
    expect(result.current.topics.byId.has(started.id)).toBe(true);
  });

  it('reloads the list when the page is shown again, so a rename elsewhere arrives', async () => {
    listConversations.mockResolvedValue({ conversations: [workday] });
    renderHook(() => useConversationTopics('t1', []));
    await waitFor(() => expect(listConversations).toHaveBeenCalledTimes(1));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(listConversations).toHaveBeenCalledTimes(2));
  });
});
