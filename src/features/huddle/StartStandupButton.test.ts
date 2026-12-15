import { describe, expect, it } from 'vitest';
import type { HuddleConversation } from '@lib/api';

import { startedToday } from './StartStandupButton';
import { toConversationTopics } from './superChatFeed';

const standup = (startedAt: string | undefined): HuddleConversation =>
  ({
    id: 'w1',
    teamId: 't1',
    kind: 'workday',
    dateKey: '2026-12-14',
    startedAt,
    closedAt: null,
    memberIds: [],
  }) as unknown as HuddleConversation;

describe('startedToday (#957)', () => {
  const now = new Date(2026, 11, 14, 15, 0).getTime();

  it("gives the open standup's start when it started today, so the admin is asked first", () => {
    const nine = new Date(2026, 11, 14, 9, 30);
    expect(startedToday(toConversationTopics([standup(nine.toISOString())]), now)).toBe(
      nine.getTime(),
    );
  });

  it('is null for one started on an earlier day, one with no start, or none open', () => {
    const yesterday = new Date(2026, 11, 13, 9, 30).toISOString();
    expect(startedToday(toConversationTopics([standup(yesterday)]), now)).toBeNull();
    expect(startedToday(toConversationTopics([standup(undefined)]), now)).toBeNull();
    expect(startedToday(toConversationTopics([]), now)).toBeNull();
  });
});
