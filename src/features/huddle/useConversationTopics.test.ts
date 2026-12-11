import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HuddleConversation, HuddlePost } from '@lib/api';

const listConversations = vi.fn();
vi.mock('@lib/api', () => ({
  huddleApi: { listConversations: (id: string) => listConversations(id) },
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
