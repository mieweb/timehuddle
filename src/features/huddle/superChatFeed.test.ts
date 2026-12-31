import { describe, expect, it } from 'vitest';
import type { HuddlePost } from '@lib/api';
import { noteRenamed, noteVideoNames } from '../pulse-upload/videoNames';
import { ticketLinkMarkdown } from './planItems';
import {
  ALL_CONVERSATION_ID,
  defaultConversation,
  postsToConversations,
  searchConversations,
  searchPosts,
  starterConversation,
  shownBody,
  postEditedAt,
  postRevisions,
  keptAttachments,
  withClockVideoProgress,
  withRefreshedTickets,
  withTodayConversation,
  conversationThreadId,
  toConversationTopics,
  topicIdOfThread,
  topicTitle,
  inboxTitle,
  standupRange,
  standupSpan,
  formatClockTime,
  withTopicConversations,
  postDestination,
  reasonsPostWontShow,
  type SendView,
  topicAcceptsPosts,
  isThreadLocked,
  postableTopics,
} from './superChatFeed';
import type { HuddleConversation } from '@lib/api';

/** Build an epoch ms from local calendar components, so fixtures and their
 *  expected "HH:MM" / weekday output stay identical regardless of the test
 *  runner's timezone (both are read back via local Date getters). */
function localMs(year: number, month: number, day: number, hour = 0, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute).getTime();
}

const SEP_29_0858 = localMs(2026, 9, 29, 8, 58);
const SEP_29_1032 = localMs(2026, 9, 29, 10, 32);
const SEP_28_0900 = localMs(2026, 9, 28, 9, 0);
const NOW = localMs(2026, 9, 29, 12, 0);

function makePost(overrides: Partial<HuddlePost> & { id: string }): HuddlePost {
  const createdAt = overrides.createdAt ?? new Date(SEP_29_0858).toISOString();
  return {
    teamId: 'team-1',
    userId: 'user-aisha',
    userName: 'Aisha Khan',
    userInitials: 'AK',
    content: { text: 'Checklist UI is done.', mentions: [] },
    attachments: [],
    likes: [],
    commentCount: 0,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

const VIEWER_MEMBER = { userId: 'user-aisha', isAdmin: false };
const VIEWER_OTHER_MEMBER = { userId: 'user-priya', isAdmin: false };
const VIEWER_ADMIN = { userId: 'user-priya', isAdmin: true };

describe('withRefreshedTickets', () => {
  const live = makePost({
    id: 'plan',
    likes: ['user-priya'],
    tickets: [{ id: 't1', title: 'Fix login', label: 'TH-7: Fix login' }],
    ticketChips: [{ id: 't1', ref: 'TH-7', kind: 'internal' }],
    ticketsReadAt: 10,
  });

  it('takes refreshed labels and chips together while preserving live post state', () => {
    const refreshed = makePost({
      id: live.id,
      tickets: [{ id: 't1', title: 'Fix login', label: 'widget-42: Fix login' }],
      ticketChips: [{ id: 't1', ref: 'widget-42', kind: 'pr', code: 'widget', key: '42' }],
      ticketsReadAt: 20,
    });
    const merged = withRefreshedTickets(live, refreshed);
    expect(merged).toEqual({ ...refreshed, likes: live.likes });
    expect(withRefreshedTickets(merged, live)).toBe(merged);
    expect(withRefreshedTickets(merged, refreshed)).toBe(merged);
  });

  it('clears the last deleted chip and keeps an older response from reviving it', () => {
    const deleted = { id: 't1', title: null, label: null };
    const snapshot = makePost({
      id: live.id,
      tickets: [deleted],
      ticketChips: [],
      ticketsReadAt: 20,
    });
    const merged = withRefreshedTickets(live, snapshot);
    expect(merged.ticketChips).toEqual([]);
    expect(merged.tickets).toEqual([deleted]);
    expect(withRefreshedTickets(merged, live)).toBe(merged);
  });

  it('never applies ticket data to another edit, even if the lookup started later', () => {
    const edited = makePost({ id: live.id, updatedAt: new Date(NOW).toISOString() });
    expect(withRefreshedTickets(edited, live)).toBe(edited);
  });
});

describe('postsToConversations', () => {
  describe('grouping', () => {
    it('groups by session via clockEventId', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
        }),
        makePost({
          id: 'p2',
          userId: 'user-priya',
          userName: 'Priya Sharma',
          clockEventId: 'evt-2',
          session: { startTime: SEP_28_0900, endTime: null },
        }),
      ];
      const conversations = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      expect(conversations).toHaveLength(2);
      const ids = conversations.map((c) => c.id).sort();
      expect(ids).toEqual(['session:evt-1', 'session:evt-2']);
    });

    it('groups by day using postDate, falling back to the created date', () => {
      const posts = [
        makePost({ id: 'p1', postDate: '2026-09-29' }),
        makePost({
          id: 'p2',
          userId: 'user-priya',
          createdAt: new Date(SEP_29_1032).toISOString(),
        }),
        makePost({ id: 'p3', postDate: '2026-09-28' }),
      ];
      const conversations = postsToConversations(posts, 'day', VIEWER_MEMBER, NOW);
      const byId = new Map(conversations.map((c) => [c.id, c]));
      expect(byId.get('day:2026-09-29')?.thread.filter((m) => m.type !== 'system')).toHaveLength(2);
      expect(byId.get('day:2026-09-28')?.thread).toHaveLength(1);
    });

    it('groups by person via userId', () => {
      const posts = [
        makePost({ id: 'p1', userId: 'user-aisha' }),
        makePost({ id: 'p2', userId: 'user-aisha' }),
        makePost({ id: 'p3', userId: 'user-priya' }),
      ];
      const conversations = postsToConversations(posts, 'person', VIEWER_MEMBER, NOW);
      const ids = conversations.map((c) => c.id).sort();
      expect(ids).toEqual(['person:user-aisha', 'person:user-priya']);
    });

    it('groups by ticket, bucketing posts with no ticket under "none"', () => {
      const posts = [
        makePost({ id: 'p1', tickets: [{ id: 'tkt-1', title: 'Onboarding checklist' }] }),
        makePost({ id: 'p2', tickets: [{ id: 'tkt-1', title: 'Onboarding checklist' }] }),
        makePost({ id: 'p3' }),
      ];
      const conversations = postsToConversations(posts, 'ticket', VIEWER_MEMBER, NOW);
      const byId = new Map(conversations.map((c) => [c.id, c]));
      expect(byId.get('ticket:tkt-1')?.thread).toHaveLength(2);
      expect(byId.get('ticket:none')?.thread).toHaveLength(1);
      expect(byId.get('ticket:none')?.title).toBe('No ticket');
    });
  });

  describe('live sessions', () => {
    it('marks a live session (no endTime) as "● Live" and ends it with a still-clocked-in line', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: null },
        }),
      ];
      const [conversation] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      expect(conversation.title).toContain('● Live');
      const systemMessages = conversation.thread.filter((m) => m.type === 'system');
      expect(systemMessages.map((m) => m.text)).toEqual([
        'You clocked in · 8:58 AM',
        'You are still clocked in · since 8:58 AM',
      ]);
      expect(conversation.thread.at(-1)?.id).toBe('evt-1:still-in');
      expect(conversation.thread.some((m) => m.id === 'evt-1:clock-out')).toBe(false);
    });

    describe('in standups (#957)', () => {
      const hex = (c: string) => c.repeat(24);
      const iso = (ms: number) => new Date(ms).toISOString();
      const SEP_29_0930 = localMs(2026, 9, 29, 9, 30);
      const standup = (id: string, startedAt: string | null, closedAt: string | null) =>
        ({
          id,
          teamId: 'team-1',
          kind: 'workday',
          displayLabel: null,
          myLabel: null,
          dateKey: '2026-09-29',
          startedAt,
          startedBy: startedAt ? 'user-priya' : null,
          closedAt,
        }) as HuddleConversation;
      /** Clocked in at 8:58 with a plan, then a standup started at 9:30. */
      const clockLines = (closedEarlier: HuddleConversation, endTime: number | null, now = NOW) => {
        const topics = toConversationTopics([
          closedEarlier,
          standup(hex('b'), closedEarlier.closedAt!, null),
        ]);
        const session = { startTime: SEP_29_0858, endTime };
        const posts = [
          makePost({ id: 'plan', clockEventId: 'evt-1', conversationId: hex('a'), session }),
          makePost({
            id: 'later',
            clockEventId: 'evt-1',
            conversationId: hex('b'),
            session,
            createdAt: iso(SEP_29_1032),
          }),
        ];
        const threads = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          now,
          posts,
          topics,
        );
        return (id: string) =>
          threads
            .find((c) => c.id === conversationThreadId(id))!
            .thread.filter((m) => m.type === 'system' && /clocked/.test(m.text ?? ''))
            .map((m) => m.text);
      };

      it('shows "clocked in" in the standup open then, "clocked out" in the one open later', () => {
        const lines = clockLines(
          standup(hex('a'), iso(SEP_28_0900), iso(SEP_29_0930)),
          SEP_29_1032,
        );
        expect(lines(hex('a'))).toEqual(['You clocked in · 8:58 AM']);
        expect(lines(hex('b'))).toEqual(['You clocked out · 10:32 AM']);
      });

      it('shows "still clocked in" only in the open standup', () => {
        const lines = clockLines(standup(hex('a'), iso(SEP_28_0900), iso(SEP_29_0930)), null);
        expect(lines(hex('a'))).toEqual(['You clocked in · 8:58 AM']);
        expect(lines(hex('b'))).toEqual(['You are still clocked in · since 8:58 AM']);
      });

      it('moves "still clocked in" the moment a standup starts, not at the next whole minute', () => {
        const startedAt = SEP_29_0930 + 45_000;
        const lines = clockLines(
          standup(hex('a'), iso(SEP_28_0900), iso(startedAt)),
          null,
          // The page's clock is rounded down to the minute, before the start.
          SEP_29_0930,
        );
        expect(lines(hex('a'))).toEqual(['You clocked in · 8:58 AM']);
        expect(lines(hex('b'))).toEqual(['You are still clocked in · since 8:58 AM']);
      });

      it('shows a line in a later standup with no post of that session in it', () => {
        const session = { startTime: SEP_29_0858, endTime: SEP_29_1032 };
        const topics = toConversationTopics([
          standup(hex('a'), iso(SEP_28_0900), iso(SEP_29_0930)),
          standup(hex('b'), iso(SEP_29_0930), null),
        ]);
        // Only the plan was posted, before the 9:30 standup started.
        const posts = [
          makePost({ id: 'plan', clockEventId: 'evt-1', conversationId: hex('a'), session }),
        ];
        const threads = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          NOW,
          posts,
          topics,
        );
        const later = threads.find((c) => c.id === conversationThreadId(hex('b')));
        expect(later?.thread.map((m) => m.text)).toContain('You clocked out · 10:32 AM');
      });

      it('keeps earlier clock-ins out of a scheduled standup without a named starter', () => {
        const scheduled = {
          ...standup(hex('a'), iso(SEP_29_0930), null),
          startedBy: null,
          scheduled: true,
        };
        expect(standupSpan(scheduled)).toEqual({
          from: SEP_29_0930,
          to: Infinity,
          reachBack: null,
        });
      });

      it("shows the clock-in that opened a team's first standup, a moment before it", () => {
        const first = { ...standup(hex('a'), iso(SEP_29_0858 + 1_000), null), startedBy: null };
        const topics = toConversationTopics([first]);
        const session = { startTime: SEP_29_0858, endTime: null };
        const posts = [
          makePost({ id: 'plan', clockEventId: 'evt-1', conversationId: hex('a'), session }),
        ];
        const [thread] = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          NOW,
          posts,
          topics,
        );
        expect(thread.thread.map((m) => m.text)).toContain('You clocked in · 8:58 AM');
      });

      it('shows that clock-in however long the plan took to post', () => {
        // The press is kept while uploads finish (up to 30 minutes).
        const first = {
          ...standup(hex('a'), iso(SEP_29_0858 + 10 * 60_000), null),
          startedBy: null,
        };
        const session = { startTime: SEP_29_0858, endTime: null };
        const posts = [
          makePost({ id: 'plan', clockEventId: 'evt-1', conversationId: hex('a'), session }),
        ];
        const [thread] = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          NOW,
          posts,
          toConversationTopics([first]),
        );
        expect(thread.thread.map((m) => m.text)).toContain('You clocked in · 8:58 AM');
      });

      it("keeps an older day's lines out of a standup nobody started", () => {
        const legacy = standup(hex('a'), null, iso(SEP_29_0930));
        const auto = { ...standup(hex('b'), iso(SEP_29_1032 + 5 * 60_000), null), startedBy: null };
        const topics = toConversationTopics([legacy, auto]);
        const session = { startTime: SEP_28_0900, endTime: SEP_28_0900 + 3_600_000 };
        const posts = [
          makePost({ id: 'old', clockEventId: 'evt-old', conversationId: hex('a'), session }),
          makePost({ id: 'new', conversationId: hex('b'), createdAt: iso(SEP_29_1032 + 6e5) }),
        ];
        const threads = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          NOW,
          posts,
          topics,
        );
        const thread = threads.find((c) => c.id === conversationThreadId(hex('b')))!;
        expect(thread.thread.some((m) => /clocked/.test(m.text ?? ''))).toBe(false);
      });

      it('gives a standup a shift only passed through no thread of its own', () => {
        const topics = toConversationTopics([
          standup(hex('a'), iso(SEP_29_0858 - 60_000), iso(SEP_29_0930)),
          standup(hex('b'), iso(SEP_29_0930), iso(SEP_29_0930 + 60_000)),
          standup(hex('c'), iso(SEP_29_0930 + 60_000), null),
        ]);
        const session = { startTime: SEP_29_0858, endTime: SEP_29_1032 };
        const posts = [
          makePost({ id: 'plan', clockEventId: 'evt-1', conversationId: hex('a'), session }),
        ];
        const ids = postsToConversations(
          posts,
          'conversation',
          VIEWER_MEMBER,
          NOW,
          posts,
          topics,
        ).map((c) => c.id);
        expect(ids).toContain(conversationThreadId(hex('c')));
        expect(ids).not.toContain(conversationThreadId(hex('b')));
      });

      it('shows every line in a day from before #866, which has no start time', () => {
        const lines = clockLines(standup(hex('a'), null, iso(SEP_29_0930)), SEP_29_1032);
        expect(lines(hex('a'))).toEqual(['You clocked in · 8:58 AM', 'You clocked out · 10:32 AM']);
      });
    });

    it('says "is still clocked in" with the name for someone else', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: null },
        }),
      ];
      const [conversation] = postsToConversations(posts, 'session', VIEWER_OTHER_MEMBER, NOW);
      expect(conversation.thread.at(-1)?.text).toBe(
        'Aisha Khan is still clocked in · since 8:58 AM',
      );
    });

    it('keeps the still-clocked-in line last when a post lands after the minute NOW was rounded to', () => {
      const live = { startTime: SEP_29_0858, endTime: null };
      const posts = [
        makePost({ id: 'plan', clockEventId: 'evt-1', session: live }),
        makePost({
          id: 'late-reply',
          clockEventId: 'evt-1',
          session: live,
          createdAt: new Date(NOW + 30_000).toISOString(),
        }),
      ];
      const [conversation] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      const sorted = [...conversation.thread].sort(
        (a, b) => new Date(a.time).getTime() - new Date(b.time).getTime(),
      );
      expect(sorted.at(-1)?.id).toBe('evt-1:still-in');
    });

    it('drops the still-clocked-in line once the session ends', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
        }),
      ];
      const [conversation] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      expect(conversation.title).not.toContain('Live');
      const systemMessages = conversation.thread.filter((m) => m.type === 'system');
      expect(systemMessages.map((m) => m.text)).toEqual([
        'You clocked in · 8:58 AM',
        'You clocked out · 10:32 AM',
      ]);
    });
  });

  describe('clock lines', () => {
    const closed = { startTime: SEP_29_0858, endTime: SEP_29_1032 };
    const systemTexts = (conversation: { thread: { type?: string; text?: string }[] }) =>
      conversation.thread.filter((m) => m.type === 'system').map((m) => m.text);

    it('names the person, and says "You" for the viewer', () => {
      const posts = [makePost({ id: 'p1', clockEventId: 'evt-1', session: closed })];
      const [asOther] = postsToConversations(posts, 'session', VIEWER_OTHER_MEMBER, NOW);
      expect(systemTexts(asOther)).toEqual([
        'Aisha Khan clocked in · 8:58 AM',
        'Aisha Khan clocked out · 10:32 AM',
      ]);
    });

    it('attributes each line in a Day thread with two people on overlapping shifts', () => {
      const posts = [
        makePost({ id: 'aisha', postDate: '2026-09-29', clockEventId: 'evt-a', session: closed }),
        makePost({
          id: 'ravi',
          userId: 'user-ravi',
          userName: 'Ravi Shah',
          postDate: '2026-09-29',
          createdAt: new Date(localMs(2026, 9, 29, 9, 30)).toISOString(),
          clockEventId: 'evt-r',
          session: { startTime: localMs(2026, 9, 29, 9, 30), endTime: null },
        }),
      ];
      const [conversation] = postsToConversations(posts, 'day', VIEWER_OTHER_MEMBER, NOW);
      expect(systemTexts(conversation)).toEqual([
        'Aisha Khan clocked in · 8:58 AM',
        'Ravi Shah clocked in · 9:30 AM',
        'Aisha Khan clocked out · 10:32 AM',
        'Ravi Shah is still clocked in · since 9:30 AM',
      ]);
    });

    it('shows the shift length on clock-out to admins only', () => {
      const posts = [makePost({ id: 'p1', clockEventId: 'evt-1', session: closed })];
      const [adminView] = postsToConversations(posts, 'session', VIEWER_ADMIN, NOW);
      const [memberView] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      expect(systemTexts(adminView)).toContain('Aisha Khan clocked out · 10:32 AM · 1h 34m');
      expect(systemTexts(memberView)).toContain('You clocked out · 10:32 AM');
    });

    it('includes the day in Person threads, not in Session or Day threads', () => {
      const posts = [makePost({ id: 'p1', clockEventId: 'evt-1', session: closed })];
      const [person] = postsToConversations(posts, 'person', VIEWER_MEMBER, NOW);
      expect(systemTexts(person)).toEqual([
        'You clocked in · Tue, Sep 29 · 8:58 AM',
        'You clocked out · Tue, Sep 29 · 10:32 AM',
      ]);
      for (const threadBy of ['session', 'day'] as const) {
        const [conversation] = postsToConversations(posts, threadBy, VIEWER_MEMBER, NOW);
        expect(systemTexts(conversation)[0]).toBe('You clocked in · 8:58 AM');
      }
    });

    it('puts the clock-in above a plan posted just before the clock started', () => {
      const posts = [
        makePost({
          id: 'plan',
          createdAt: new Date(SEP_29_0858 - 20_000).toISOString(),
          clockEventId: 'evt-1',
          session: closed,
        }),
      ];
      for (const threadBy of ['session', 'day', 'person'] as const) {
        const [conversation] = postsToConversations(posts, threadBy, VIEWER_MEMBER, NOW);
        // SuperChat re-sorts the thread by time (stably), so the times must agree.
        const bySuperChat = [...conversation.thread].sort(
          (a, b) => new Date(a.time).getTime() - new Date(b.time).getTime(),
        );
        expect(bySuperChat.map((m) => m.id)).toEqual(['evt-1:clock-in', 'plan', 'evt-1:clock-out']);
      }
    });

    it("keeps another session's post where it was when reordering a clock-in", () => {
      const posts = [
        makePost({
          id: 'other',
          userId: 'user-ravi',
          userName: 'Ravi Shah',
          createdAt: new Date(SEP_29_0858 - 60_000).toISOString(),
        }),
        makePost({
          id: 'plan',
          createdAt: new Date(SEP_29_0858 - 20_000).toISOString(),
          clockEventId: 'evt-1',
          session: closed,
        }),
      ];
      const [conversation] = postsToConversations(posts, 'day', VIEWER_MEMBER, NOW);
      expect(conversation.thread.map((m) => m.id)).toEqual([
        'other',
        'evt-1:clock-in',
        'plan',
        'evt-1:clock-out',
      ]);
    });
  });

  describe('titles', () => {
    it('shows hours (and no-wrap-up warning) for admins, not for members', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
        }),
      ];
      const [adminView] = postsToConversations(posts, 'session', VIEWER_ADMIN, NOW);
      const [memberView] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      expect(adminView.title).toContain('1h 34m');
      expect(adminView.title).toContain('⚠ no wrap-up');
      expect(memberView.title).not.toContain('1h 34m');
      expect(memberView.title).not.toContain('no wrap-up');
    });

    it('omits the no-wrap-up warning once a post in the session has a wrap-up', () => {
      const posts = [
        makePost({
          id: 'p1',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
          wrapUpAt: new Date(SEP_29_1032).toISOString(),
        }),
      ];
      const [adminView] = postsToConversations(posts, 'session', VIEWER_ADMIN, NOW);
      expect(adminView.title).not.toContain('no wrap-up');
    });

    it('shows "You" for the viewer\'s own session thread', () => {
      const posts = [
        makePost({
          id: 'p1',
          userId: 'user-aisha',
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
        }),
      ];
      const [asAuthor] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
      const [asOther] = postsToConversations(posts, 'session', VIEWER_OTHER_MEMBER, NOW);
      expect(asAuthor.title.startsWith('You')).toBe(true);
      expect(asOther.title.startsWith('Aisha Khan')).toBe(true);
    });
  });

  describe('plan / wrap-up labels', () => {
    const session = { startTime: SEP_29_0858, endTime: null };
    const labelOf = (posts: HuddlePost[], id: string) =>
      postsToConversations(posts, 'session', VIEWER_MEMBER, NOW)[0].thread.find((m) => m.id === id)
        ?.label ?? '';

    it('labels only the earliest session post as the plan, not later inbox replies', () => {
      const posts = [
        makePost({ id: 'plan', clockEventId: 'evt-1', session }),
        makePost({
          id: 'reply',
          clockEventId: 'evt-1',
          session,
          createdAt: new Date(SEP_29_1032).toISOString(),
        }),
      ];
      expect(labelOf(posts, 'plan')).toContain('Plan');
      expect(labelOf(posts, 'reply')).not.toContain('Plan');
    });

    it('trusts the server on a post read alone, whose session plan is not loaded', () => {
      const alone = makePost({ id: 'reply', clockEventId: 'evt-1', session, isSessionPlan: false });
      expect(labelOf([alone], 'reply')).not.toContain('Plan');
      const plan = makePost({ id: 'plan', clockEventId: 'evt-1', session, isSessionPlan: true });
      expect(labelOf([plan], 'plan')).toContain('Plan');
    });

    it('labels the plan and its own wrap-up post', () => {
      const posts = [
        makePost({ id: 'plan', clockEventId: 'evt-1', session }),
        makePost({
          id: 'wrapup',
          clockEventId: 'evt-1',
          session,
          createdAt: new Date(SEP_29_1032).toISOString(),
          wrapUpAt: new Date(SEP_29_1032).toISOString(),
        }),
      ];
      expect(labelOf(posts, 'plan')).toContain('Plan');
      expect(labelOf(posts, 'wrapup')).toContain('Wrap-up');
    });

    it('reads a plan post that carries the wrap-up (written before #887) as the wrap-up', () => {
      const posts = [
        makePost({
          id: 'plan',
          clockEventId: 'evt-1',
          session,
          wrapUpAt: new Date(SEP_29_1032).toISOString(),
        }),
        makePost({
          id: 'reply',
          clockEventId: 'evt-1',
          session,
          createdAt: new Date(SEP_29_1032).toISOString(),
        }),
      ];
      expect(labelOf(posts, 'plan')).toContain('Wrap-up');
      expect(labelOf(posts, 'plan')).not.toContain('Plan');
      expect(labelOf(posts, 'reply')).not.toMatch(/Plan|Wrap-up/);
    });

    it('keeps labels and the wrap-up warning right when a search hides the plan', () => {
      const closed = { startTime: SEP_29_0858, endTime: SEP_29_1032 };
      const plan = makePost({
        id: 'plan',
        clockEventId: 'evt-1',
        session: closed,
        wrapUpAt: new Date(SEP_29_1032).toISOString(),
      });
      const reply = makePost({
        id: 'reply',
        clockEventId: 'evt-1',
        session: closed,
        createdAt: new Date(SEP_29_1032).toISOString(),
      });
      const [searched] = postsToConversations([reply], 'session', VIEWER_ADMIN, NOW, [plan, reply]);
      expect(searched.thread.find((m) => m.id === 'reply')?.text).not.toMatch(/Plan|Wrap-up/);
      expect(searched.title).not.toContain('no wrap-up');
    });
  });

  describe('scheduled posts', () => {
    const OCT_1_0900 = localMs(2026, 10, 1, 9, 0);
    const scheduled = (overrides: Partial<HuddlePost> = {}) =>
      makePost({
        id: 'p-sched',
        deliverAt: new Date(OCT_1_0900).toISOString(),
        ...overrides,
      });
    const messageOf = (post: HuddlePost) =>
      postsToConversations([post], 'person', VIEWER_MEMBER, NOW)[0].thread.find(
        (m) => m.id === post.id,
      )!;

    it('places a waiting post at its send time and says only you see it', () => {
      const message = messageOf(scheduled());
      expect(message.scheduledFor).toBe(new Date(OCT_1_0900).toISOString());
      expect(message.label).toContain('Only you can see this until it is sent');
      expect(message.time).toBe(new Date(OCT_1_0900).toISOString());
    });

    it('clears the schedule once delivered, keeping the post where it was sent', () => {
      const deliveredAt = new Date(SEP_29_1032).toISOString();
      const message = messageOf(scheduled({ deliveredAt }));
      expect(message.scheduledFor).toBeUndefined();
      expect(message.text).toBe('Checklist UI is done.');
      expect(message.time).toBe(deliveredAt);
    });

    it('keeps the note out of the text an edit starts from', () => {
      const post = scheduled();
      expect(messageOf(post).text).toBe(post.content.text);
      expect(messageOf(post).label).toContain('Only you can see this');
    });

    it('groups a post sent early under the day it actually appeared, not its original schedule', () => {
      const post = makePost({
        id: 'p-early',
        postDate: '2026-09-30', // originally scheduled for tomorrow
        deliverAt: new Date(SEP_29_0858).toISOString(),
        deliveredAt: new Date(SEP_29_1032).toISOString(), // sent early, today
      });
      const conversations = postsToConversations([post], 'day', VIEWER_MEMBER, NOW);
      expect(conversations.map((c) => c.id)).toEqual(['day:2026-09-29']);
    });
  });

  describe('posts without a session or ticket', () => {
    it('leaves off-the-clock posts out of the Session view; All, Day and Person keep them', () => {
      const posts = [makePost({ id: 'p1', postDate: '2026-09-29' })];
      expect(postsToConversations(posts, 'session', VIEWER_MEMBER, NOW)).toEqual([]);
      for (const threadBy of ['all', 'day', 'person'] as const) {
        const thread = postsToConversations(posts, threadBy, VIEWER_MEMBER, NOW).flatMap(
          (c) => c.thread,
        );
        expect(thread.map((m) => m.id)).toContain('p1');
      }
    });

    it('keeps the label out of message text in the other views (it would seed inline edit)', () => {
      const posts = [makePost({ id: 'bare' })];
      for (const threadBy of ['day', 'person', 'ticket'] as const) {
        const thread = postsToConversations(posts, threadBy, VIEWER_MEMBER, NOW).flatMap(
          (c) => c.thread,
        );
        expect(thread.find((m) => m.id === 'bare')?.text).not.toContain('Off the clock');
      }
    });
  });

  it("labels a session's plan but not an update posted while clocked in", () => {
    const session = { startTime: SEP_29_0858, endTime: null };
    const posts = [
      makePost({ id: 'update', clockEventId: 'evt-1', session, sessionUpdate: true }),
      makePost({
        id: 'plan',
        clockEventId: 'evt-1',
        session,
        createdAt: new Date(SEP_29_1032).toISOString(),
      }),
    ];
    const [conversation] = postsToConversations(posts, 'session', VIEWER_MEMBER, NOW);
    const labelOf = (id: string) => conversation.thread.find((m) => m.id === id)?.label;
    expect(labelOf('update')).toBeUndefined();
    expect(labelOf('plan')).toBe('Plan');
  });

  describe('Pulse videos sent with a clock action', () => {
    const session = { startTime: SEP_29_0858, endTime: SEP_29_1032 };
    const at = new Date(SEP_29_1032).toISOString();
    const labelOf = (post: HuddlePost) =>
      postsToConversations([post], 'session', VIEWER_MEMBER, NOW)[0].thread.find(
        (m) => m.id === post.id,
      )?.label;

    it("says the session post's wrap-up video is on its way", () => {
      const post = makePost({
        id: 'wrapup',
        clockEventId: 'evt-1',
        session,
        wrapUpAt: at,
        pendingVideos: [{ uploadId: 'up1', role: 'wrapup', at }],
      });
      expect(labelOf(post)).toBe('Wrap-up · Video on its way');
    });

    it('keeps the video status and only links tickets absent from the plan text', () => {
      const post = makePost({
        id: 'plan',
        clockEventId: 'evt-1',
        session,
        content: { text: '- [ ] [Onboarding](/app/tickets/tkt-1)', mentions: [] },
        tickets: [
          { id: 'tkt-1', title: 'Onboarding' },
          { id: 'tkt-2', title: 'Payroll' },
        ],
        pendingVideos: [{ uploadId: 'up1', role: 'plan', at }],
      });
      expect(labelOf(post)).toBe('Plan · Video on its way · [Payroll](/app/tickets/tkt-2)');
    });

    it("says a late one hasn't arrived yet, and a missing one didn't arrive", () => {
      const overdue = makePost({
        id: 'late',
        clockEventId: 'evt-1',
        session,
        wrapUpAt: at,
        pendingVideos: [{ uploadId: 'up1', role: 'wrapup', at, overdueAt: at }],
      });
      expect(labelOf(overdue)).toBe("Wrap-up · Wrap-up video hasn't arrived yet");
      const missing = makePost({
        id: 'gone',
        clockEventId: 'evt-1',
        session,
        missingVideos: [{ uploadId: 'up2', role: 'plan', at }],
      });
      expect(labelOf(missing)).toBe("Plan · Plan video didn't arrive");
    });

    it('says nothing once the video has landed', () => {
      const post = makePost({
        id: 'landed',
        clockEventId: 'evt-1',
        session,
        wrapUpAt: at,
        pendingVideos: [],
        missingVideos: [],
      });
      expect(labelOf(post)).toBe('Wrap-up');
    });

    it.each(['pendingVideos', 'missingVideos'] as const)(
      'picks up delivery over stale %s without inventing an edit or losing live state',
      (marks) => {
        const live = makePost({
          id: 'plan',
          clockEventId: 'evt-1',
          session,
          likes: ['user-priya'],
          [marks]: [{ uploadId: 'up1', role: 'plan', at }],
        });
        const landed = makePost({
          id: 'plan',
          pendingVideos: [],
          missingVideos: [],
          attachments: [{ mediaId: 'm1', type: 'video', url: '/pulsevault/artifacts/v1' }],
        });
        const merged = withClockVideoProgress(live, landed);
        expect(merged.attachments).toEqual(landed.attachments);
        expect(merged.likes).toEqual(live.likes);
        expect(labelOf(merged)).toBe('Plan');
        expect(postEditedAt(merged)).toBeUndefined();
        expect(withClockVideoProgress(merged, live)).toBe(merged);

        const edited = { ...live, updatedAt: at };
        expect(withClockVideoProgress(edited, landed)).toBe(edited);
        const deliveredAfterEdit = withClockVideoProgress(edited, { ...landed, updatedAt: at });
        expect(postEditedAt(deliveredAfterEdit)).toBe(at);
        expect(deliveredAfterEdit.attachments).toEqual(landed.attachments);
      },
    );

    it('picks up a cancelled or overdue video with no attachment change, and never steps back', () => {
      const onItsWay = { uploadId: 'up1', role: 'plan' as const, at };
      const live = makePost({ id: 'plan', likes: ['user-priya'], pendingVideos: [onItsWay] });
      const overdue = makePost({
        id: 'plan',
        pendingVideos: [{ ...onItsWay, overdueAt: at }],
      });
      const cancelled = makePost({ id: 'plan', pendingVideos: [], missingVideos: [onItsWay] });

      const late = withClockVideoProgress(live, overdue);
      expect(late.pendingVideos).toEqual(overdue.pendingVideos);
      expect(late.likes).toEqual(live.likes);
      const missing = withClockVideoProgress(late, cancelled);
      expect(missing.pendingVideos).toEqual([]);
      expect(missing.missingVideos).toEqual([onItsWay]);
      // An older snapshot never undoes it.
      expect(withClockVideoProgress(missing, live)).toBe(missing);
      expect(withClockVideoProgress(missing, overdue)).toBe(missing);
    });
  });

  describe('ticket links', () => {
    const tickets = [
      { id: 'tkt-1', title: 'Onboarding checklist', label: 'TH-1: Onboarding checklist' },
      { id: 'tkt-gone', title: null, label: null },
      { id: 'tkt-2', title: 'Fix [beta] *login*', label: 'TH-2: Fix [beta] *login*' },
    ];

    it('names a ticket by the label the server sends (#788)', () => {
      const carried = { id: 'tkt-3', title: 'Fix login', label: 'RMX-656: Fix login' };
      const [conversation] = postsToConversations(
        [makePost({ id: 'p1', tickets: [carried] })],
        'ticket',
        VIEWER_MEMBER,
        NOW,
      );
      const label = conversation.thread.find((m) => m.id === 'p1')?.label ?? '';
      expect(label).toContain('[RMX-656: Fix login](/app/tickets/tkt-3)');
    });

    it('leaves out of the label a ticket already linked in the plan text', () => {
      const post = makePost({
        id: 'p1',
        content: { text: '- [ ] [TH-1: Onboarding checklist](/app/tickets/tkt-1)', mentions: [] },
        tickets: [tickets[0], { id: 'tkt-4', title: 'Payroll', label: 'TH-4: Payroll' }],
      });
      const [conversation] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW);
      const label = conversation.thread[0].label ?? '';
      expect(label).not.toContain('/app/tickets/tkt-1');
      expect(label).toContain('[TH-4: Payroll](/app/tickets/tkt-4)');
    });

    it('falls back to the title when the post carries no label', () => {
      const [conversation] = postsToConversations(
        [makePost({ id: 'p1', tickets: [{ id: 'tkt-1', title: 'Onboarding checklist' }] })],
        'day',
        VIEWER_MEMBER,
        NOW,
      );
      expect(conversation.thread[0].label).toContain('[Onboarding checklist](/app/tickets/tkt-1)');
    });

    it('links each existing ticket to its page and skips deleted ones', () => {
      for (const threadBy of ['session', 'day', 'person', 'ticket'] as const) {
        const [conversation] = postsToConversations(
          [makePost({ id: 'p1', clockEventId: 'evt-1', tickets })],
          threadBy,
          VIEWER_MEMBER,
          NOW,
        );
        const label = conversation.thread.find((m) => m.id === 'p1')?.label ?? '';
        expect(label).toContain('[TH-1: Onboarding checklist](/app/tickets/tkt-1)');
        expect(label).toContain('[TH-2: Fix \\[beta\\] \\*login\\*](/app/tickets/tkt-2)');
        expect(label).not.toContain('🎫');
        expect(label).not.toContain('tkt-gone');
      }
    });

    it('keeps the rest of the label as plain text', () => {
      const post = makePost({ id: 'p1', clockEventId: 'evt-1', tickets: tickets.slice(0, 1) });
      const [conversation] = postsToConversations([post], 'session', VIEWER_MEMBER, NOW);
      const message = conversation.thread.find((m) => m.id === 'p1');
      expect(message?.text).toBe(post.content.text);
      expect(message?.label).toBe('Plan · [TH-1: Onboarding checklist](/app/tickets/tkt-1)');
    });

    it('keeps the link out of the text an edit starts from', () => {
      const post = makePost({ id: 'p1', tickets });
      const [conversation] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW);
      expect(conversation.thread.find((m) => m.id === 'p1')?.text).toBe(post.content.text);
    });
  });

  describe('ticket threads', () => {
    it('never include clock in/out messages, even when posts carry session data', () => {
      const posts = [
        makePost({
          id: 'p1',
          tickets: [{ id: 'tkt-1', title: 'Onboarding checklist' }],
          clockEventId: 'evt-1',
          session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
        }),
      ];
      const [conversation] = postsToConversations(posts, 'ticket', VIEWER_MEMBER, NOW);
      expect(conversation.thread.some((m) => m.type === 'system')).toBe(false);
      expect(conversation.participants.some((p) => p.kind === 'system')).toBe(false);
    });
  });
});

describe('attachments', () => {
  const image = (name: string) => ({
    mediaId: `m-${name}`,
    type: 'image' as const,
    url: `http://localhost:3100/uploads/media/${name}`,
    filename: name,
  });

  it("shows a post's images under its text, those inlined in it too", () => {
    const post = makePost({
      id: 'p1',
      content: {
        text: 'Look ![shot](/uploads/media/a.png) and ![logo](https://cdn.example/logo.png)',
        mentions: [],
      },
      attachments: [image('a.png'), image('b.png')],
    });
    const [message] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread;
    // An attached image leaves the text; one that isn't attached stays.
    expect(message.text).not.toContain('a.png');
    expect(message.text).toContain('![logo](https://cdn.example/logo.png)');
    // A photo's file name is its alt text, not a title the media view shows.
    expect(message.media?.map((m) => [m.id, m.kind, m.alt, m.title])).toEqual([
      ['m-a.png', 'image', 'a.png', undefined],
      ['m-b.png', 'image', 'b.png', undefined],
    ]);
  });

  it("makes an uploaded video media and a document one of the message's files", () => {
    const post = makePost({
      id: 'p1',
      content: { text: 'Spec and demo', mentions: [] },
      attachments: [
        { mediaId: 'm-v', type: 'video', url: '/uploads/media/demo.mp4', filename: 'demo.mp4' },
        { mediaId: 'm-f', type: 'file', url: '/uploads/media/spec.pdf', filename: 'spec.pdf' },
      ],
    });
    const [message] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread;
    expect(message.text).not.toContain('spec.pdf');
    expect(message.media).toEqual([
      expect.objectContaining({
        id: 'm-v',
        kind: 'video',
        src: expect.stringMatching(/\/uploads\/media\/demo\.mp4$/),
        caption: 'Spec and demo',
      }),
    ]);
    expect(message.files).toEqual([
      { id: 'm-f', name: 'spec.pdf', url: expect.stringMatching(/\/uploads\/media\/spec\.pdf$/) },
    ]);
  });

  it("shows a document's size when the post has it", () => {
    const post = makePost({
      id: 'p1',
      attachments: [
        {
          mediaId: 'm-f',
          type: 'file',
          url: '/uploads/media/spec.pdf',
          filename: 'spec.pdf',
          size: 2048,
        },
      ],
    });
    const [message] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread;
    expect(message.files?.[0]?.size).toBe(2048);
  });

  it('saves an edit without the images it showed under the text', () => {
    const post = makePost({
      id: 'p1',
      content: { text: 'Before\n\n![shot](/uploads/media/a.png)\n\nAfter', mentions: [] },
      attachments: [image('a.png')],
    });
    const [message] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread;
    expect(shownBody(post)).toBe('Before\n\nAfter');
    // What an edit starts from, and so saves.
    expect(message.text).toBe('Before\n\nAfter');
  });

  it('keeps an image written in code or escaped, which shows as text', () => {
    const text = [
      'Inline `![shot](/uploads/media/a.png)` here',
      '```md\n![shot](/uploads/media/a.png)\n```',
      '~~~\n![shot](/uploads/media/a.png)\n~~~',
      'Escaped \\![shot](/uploads/media/a.png)',
    ].join('\n\n');
    const post = makePost({
      id: 'p1',
      content: { text: `${text}\n\n![shot](/uploads/media/a.png)`, mentions: [] },
      attachments: [image('a.png')],
    });
    expect(shownBody(post)).toBe(text);
  });

  it('takes off the attachments an edit removed, and leaves them alone otherwise', () => {
    const videoId = '0b8e2c1a-3f4d-4e5a-9b6c-7d8e9f0a1b2c';
    const post = makePost({
      id: 'p1',
      attachments: [
        image('a.png'),
        { mediaId: 'm-v', type: 'video', url: `/pulsevault/artifacts/${videoId}` },
        { mediaId: 'm-f', type: 'file', url: '/uploads/media/spec.pdf', filename: 'spec.pdf' },
      ],
    });
    expect(keptAttachments(post, { removedMedia: [], removedFiles: [] })).toBeUndefined();
    expect(
      keptAttachments(post, { removedMedia: [videoId], removedFiles: ['m-f'] })?.map(
        (att) => att.mediaId,
      ),
    ).toEqual(['m-a.png']);
  });

  it("makes a post's Pulse video the message's media, not text", () => {
    const videoId = '0b8e2c1a-3f4d-4e5a-9b6c-7d8e9f0a1b2c';
    const post = makePost({
      id: 'p1',
      content: { text: 'Standup', mentions: [] },
      attachments: [
        {
          mediaId: 'm-v',
          type: 'video',
          url: `/pulsevault/artifacts/${videoId}`,
          filename: 'clip.mp4',
          name: 'Sprint review',
        },
      ],
    });
    const [message] = postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread;
    expect(message.text).not.toContain(videoId);
    expect(message.media).toEqual([
      {
        id: videoId,
        kind: 'video',
        src: expect.stringMatching(new RegExp(`/pulsevault/artifacts/${videoId}$`)),
        poster: expect.stringMatching(new RegExp(`/pulsevault/artifacts/${videoId}/poster$`)),
        title: 'Sprint review',
        caption: 'Standup',
      },
    ]);
  });

  it("shows a video by the name it was renamed to in this tab, over the post's", () => {
    const videoId = '0b8e2c1a-3f4d-4e5a-9b6c-7d8e9f0a1b2d';
    const post = makePost({
      id: 'p1',
      attachments: [
        {
          mediaId: 'm-v',
          type: 'video',
          url: `/pulsevault/artifacts/${videoId}`,
          filename: 'clip.mp4',
          name: 'Old name',
        },
      ],
    });
    const shownName = () =>
      postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread[0].media?.[0]?.title;
    expect(shownName()).toBe('Old name');
    noteRenamed(videoId, 'New name');
    expect(shownName()).toBe('New name');
    noteRenamed(videoId, null);
    expect(shownName()).toBeUndefined();
  });

  it('lets a fetch after a rename take over, but not one from before it', () => {
    const videoId = '1c9f3d2b-4a5e-4f6b-8c7d-8e9f0a1b2c3e';
    const post = makePost({
      id: 'p1',
      attachments: [
        {
          mediaId: 'm-v',
          type: 'video',
          url: `/pulsevault/artifacts/${videoId}`,
          filename: 'clip.mp4',
          name: 'Posted name',
        },
      ],
    });
    const shownName = () =>
      postsToConversations([post], 'day', VIEWER_MEMBER, NOW)[0].thread[0].media?.[0]?.title;
    const beforeRename = Date.now() - 1000;
    noteRenamed(videoId, 'Renamed here');
    // A fetch that started before the rename brings older news.
    noteVideoNames([[videoId, 'Posted name']], beforeRename);
    expect(shownName()).toBe('Renamed here');
    // Another tab renames it again; the next fetch brings that.
    noteVideoNames([[videoId, 'Renamed elsewhere']], Date.now() + 1000);
    expect(shownName()).toBe('Renamed elsewhere');
  });
});

describe('searchConversations', () => {
  const posts = [
    makePost({
      id: 'p1',
      content: { text: 'Shipped the onboarding checklist', mentions: [] },
      tickets: [{ id: 't-1', title: 'Onboarding checklist' }],
      clockEventId: 'evt-1',
      session: { startTime: SEP_29_0858, endTime: SEP_29_1032 },
      wrapUpAt: new Date(SEP_29_1032).toISOString(),
      attachments: [
        { mediaId: 'm1', type: 'file', url: '/uploads/spec.pdf', filename: 'spec.pdf' },
      ],
    }),
    makePost({
      id: 'p2',
      userId: 'user-priya',
      userName: 'Priya Sharma',
      content: { text: 'Reviewing PRs', mentions: [] },
      createdAt: new Date(SEP_28_0900).toISOString(),
    }),
  ];
  const all = postsToConversations(posts, 'day', VIEWER_MEMBER, NOW);
  const titlesFor = (query: string) =>
    searchConversations(all, posts, query).map(
      (c) => c.thread.find((m) => m.id.startsWith('p'))?.id,
    );

  it('returns everything for a blank query', () => {
    expect(searchConversations(all, posts, '   ')).toHaveLength(2);
  });

  it.each([
    ['post text', 'reviewing'],
    ['author', 'priya'],
    ['ticket title', 'onboarding'],
    ['attachment filename', 'spec.pdf'],
    ['wrap-up label', 'wrap-up'],
    ['clock line', 'clocked out'],
    ['ISO date', '2026-09-28'],
    ['month name', 'september 28'],
  ])('matches by %s', (_field, query) => {
    expect(titlesFor(query).length).toBeGreaterThan(0);
  });

  it('requires every word, across fields, and ignores case and accents', () => {
    expect(titlesFor('AISHA Onbóarding')).toEqual(['p1']);
    expect(titlesFor('aisha reviewing')).toEqual([]);
  });

  it('does not match on media URLs', () => {
    expect(titlesFor('uploads')).toEqual([]);
  });

  it('matches a Pulse video by its name and file, never its id', () => {
    const videoId = '0b7e7c1e-5a3f-4c1d-9e2a-6f1d2c3b4a59';
    const withVideo = [
      makePost({
        id: 'p4',
        content: { text: 'Demo', mentions: [] },
        attachments: [
          {
            mediaId: 'm4',
            type: 'video',
            url: `/pulsevault/artifacts/${videoId}`,
            filename: 'Standup recap',
            name: 'Sprint review',
          },
        ],
      }),
    ];
    const grouped = postsToConversations(withVideo, 'day', VIEWER_MEMBER, NOW);
    const hits = (query: string) => searchConversations(grouped, withVideo, query).length;
    expect(hits('standup recap')).toBe(1);
    expect(hits('sprint review')).toBe(1);
    expect(hits('demo')).toBe(1);
    for (const query of [videoId, 'pulsevault']) expect(hits(query)).toBe(0);
  });

  it('searches a post built to be slow to strip without stalling', () => {
    const slow = [
      makePost({
        id: 'p7',
        content: {
          // Link openers with no target end, many times over.
          text: `Slow\n\n${'](x'.repeat(40_000)}`,
          mentions: [],
        },
      }),
    ];
    const grouped = postsToConversations(slow, 'day', VIEWER_MEMBER, NOW);
    const started = performance.now();
    expect(searchConversations(grouped, slow, 'slow')).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('still matches inside other GenUI blocks, which show as code', () => {
    const withChart = [
      makePost({
        id: 'p5',
        content: {
          text: 'Numbers\n\n```genui\n{"widget":"chart","props":{"series":"latency"}}\n```',
          mentions: [],
        },
      }),
    ];
    const grouped = postsToConversations(withChart, 'day', VIEWER_MEMBER, NOW);
    expect(searchConversations(grouped, withChart, 'latency')).toHaveLength(1);
  });

  it('finds off-the-clock and live posts the same way in every view that has them', () => {
    const livePost = makePost({
      id: 'p3',
      userId: 'user-priya',
      userName: 'Priya Sharma',
      clockEventId: 'evt-live',
      session: { startTime: SEP_29_1032, endTime: null },
    });
    const withLive = [...posts, livePost];
    // Session leaves off-the-clock posts out, so it isn't asked to find one.
    for (const threadBy of ['day', 'person', 'ticket'] as const) {
      const grouped = postsToConversations(withLive, threadBy, VIEWER_MEMBER, NOW);
      const idsFor = (query: string) =>
        searchConversations(grouped, withLive, query).flatMap((c) =>
          c.thread.filter((m) => m.type !== 'system').map((m) => m.id),
        );
      expect(idsFor('off the clock')).toContain('p2');
      expect(idsFor('live')).toContain('p3');
    }
  });
});

describe('starterConversation', () => {
  const viewer = { userId: 'u1', name: 'Test User' };

  it('lists only the viewer, so no system avatar shows in the header', () => {
    const conversation = starterConversation(viewer, 'team', NOW);
    expect(conversation.participants.map((p) => p.id)).toEqual(['u1']);
    expect(conversation.participants[0]).toMatchObject({ kind: 'human', name: 'Test User' });
  });

  it('holds a single system hint pointing at the input and Clock In', () => {
    const { thread } = starterConversation(viewer, 'team', NOW);
    expect(thread).toHaveLength(1);
    expect(thread[0]).toMatchObject({ type: 'system' });
    expect(thread[0].text).toMatch(/share what you.re working on below/i);
    expect(thread[0].text).toMatch(/clock in/i);
  });

  it('words the hint for the Personal view', () => {
    const { thread } = starterConversation(viewer, 'me', NOW);
    expect(thread[0].text).toMatch(/posted in Personal in the last 30 days/);
  });

  it('says Session has no shifts yet and still points at the input (#854)', () => {
    const conversation = starterConversation(viewer, 'team', NOW, 'session');
    expect(conversation.id).toBe('starter');
    expect(conversation.thread[0].text).toMatch(/no shifts yet/i);
    expect(conversation.thread[0].text).toMatch(/share an update below/i);
  });

  it("is Today's own thread in Day grouping, so a link to today opens it", () => {
    const conversation = starterConversation(viewer, 'team', NOW, 'day');
    expect(conversation.id).toBe('day:2026-09-29');
    expect(conversation.title).toBe(
      withTodayConversation(
        postsToConversations(
          [makePost({ id: 'old', createdAt: new Date(SEP_28_0900).toISOString() })],
          'day',
          VIEWER_MEMBER,
          NOW,
        ),
        'day',
        viewer,
        'team',
        NOW,
      )[0].title,
    );
  });
});

describe('Today as the default conversation', () => {
  const viewer = { userId: 'u1', name: 'Test User' };
  const older = [makePost({ id: 'old', createdAt: new Date(SEP_28_0900).toISOString() })];
  const withToday = [makePost({ id: 'new', createdAt: new Date(SEP_29_0858).toISOString() })];

  function dayConversations(posts: HuddlePost[]) {
    const grouped = postsToConversations(posts, 'day', VIEWER_MEMBER, NOW);
    return withTodayConversation(grouped, 'day', viewer, 'team', NOW);
  }

  it('adds an empty Today to Day grouping when nobody has posted today', () => {
    const conversations = dayConversations(older);
    expect(conversations.map((c) => c.id)).toEqual(['day:2026-09-29', 'day:2026-09-28']);
    expect(conversations[0].thread).toHaveLength(1);
  });

  it('leaves a real Today thread alone', () => {
    const conversations = dayConversations(withToday);
    expect(conversations.map((c) => c.id)).toEqual(['day:2026-09-29']);
    expect(conversations[0].thread[0].id).toBe('new');
  });

  it('adds nothing in other groupings or when there are no posts at all', () => {
    const grouped = postsToConversations(older, 'ticket', VIEWER_MEMBER, NOW);
    expect(withTodayConversation(grouped, 'ticket', viewer, 'team', NOW)).toBe(grouped);
    expect(withTodayConversation([], 'day', viewer, 'team', NOW)).toEqual([]);
  });

  it('opens Today in Day grouping even when an older day is more recent in the list', () => {
    const conversations = dayConversations(older);
    const reordered = [conversations[1], conversations[0]];
    expect(defaultConversation(reordered, 'day', NOW)?.id).toBe('day:2026-09-29');
  });

  it('opens the first conversation in other groupings', () => {
    const conversations = postsToConversations(older, 'person', VIEWER_MEMBER, NOW);
    expect(defaultConversation(conversations, 'person', NOW)).toBe(conversations[0]);
  });

  it('rolls over at local midnight', () => {
    const nextDay = localMs(2026, 9, 30, 0, 1);
    const grouped = postsToConversations(withToday, 'day', VIEWER_MEMBER, nextDay);
    const conversations = withTodayConversation(grouped, 'day', viewer, 'team', nextDay);
    expect(defaultConversation(conversations, 'day', nextDay)?.id).toBe('day:2026-09-30');
  });
});

describe('the All grouping', () => {
  const posts = [
    makePost({
      id: 'p-today',
      userId: 'user-priya',
      userName: 'Priya Sharma',
      content: { text: 'Reviewing PRs', mentions: [] },
      createdAt: new Date(SEP_29_1032).toISOString(),
    }),
    makePost({
      id: 'p-plan',
      content: { text: 'Plan: onboarding checklist', mentions: [] },
      createdAt: new Date(SEP_28_0900).toISOString(),
      clockEventId: 'evt-1',
      session: { startTime: SEP_28_0900, endTime: SEP_28_0900 + 60 * 60_000 },
    }),
    makePost({ id: 'p-morning', createdAt: new Date(SEP_29_0858).toISOString() }),
  ];
  const [conversation, ...rest] = postsToConversations(posts, 'all', VIEWER_MEMBER, NOW);
  const threadIds = conversation.thread.map((m) => m.id);

  it('puts every post, from everyone and every day, in one conversation', () => {
    expect(rest).toEqual([]);
    expect(conversation.id).toBe(ALL_CONVERSATION_ID);
    expect(conversation.title).toBe('All updates');
    expect(conversation.participants.map((p) => p.id)).toEqual(
      expect.arrayContaining(['user-aisha', 'user-priya']),
    );
  });

  it('runs oldest first, opening each day with its date and keeping clock lines', () => {
    expect(threadIds).toEqual([
      'day-divider:2026-09-28',
      'evt-1:clock-in',
      'p-plan',
      'evt-1:clock-out',
      'day-divider:2026-09-29',
      'p-morning',
      'p-today',
    ]);
    const dividers = conversation.thread.filter((m) => m.id.startsWith('day-divider:'));
    expect(dividers.map((m) => [m.type, m.text])).toEqual([
      ['system', 'Mon, Sep 28'],
      ['system', 'Tue, Sep 29'],
    ]);
  });

  it('adds no date lines to the other groupings', () => {
    for (const threadBy of ['day', 'session', 'person', 'ticket'] as const) {
      const messages = postsToConversations(posts, threadBy, VIEWER_MEMBER, NOW).flatMap(
        (c) => c.thread,
      );
      expect(messages.some((m) => m.id.startsWith('day-divider:'))).toBe(false);
    }
  });

  it('narrows the posts in the thread when searched, and keeps them all for a blank query', () => {
    const search = (query: string) => searchPosts(posts, query, VIEWER_MEMBER);
    expect(search('   ')).toBe(posts);
    expect(search('priya').map((p) => p.id)).toEqual(['p-today']);
    expect(search('onboarding sep 28').map((p) => p.id)).toEqual(['p-plan']);
    expect(search('nothing like this')).toEqual([]);
  });

  it('finds a post by the day All shows it under when that differs from its stored date', () => {
    // Stamped Sep 29 (e.g. by an author a timezone ahead), appeared Sep 28 here.
    const shifted = makePost({
      id: 'p-shifted',
      postDate: '2026-09-29',
      createdAt: new Date(localMs(2026, 9, 28, 21, 0)).toISOString(),
    });
    const [all] = postsToConversations([shifted], 'all', VIEWER_MEMBER, NOW);
    expect(all.thread[0].text).toBe('Mon, Sep 28');
    const search = (query: string) => searchPosts([shifted], query, VIEWER_MEMBER).map((p) => p.id);
    expect(search('Mon, Sep 28')).toEqual(['p-shifted']);
    expect(search('2026-09-28')).toEqual(['p-shifted']);
    expect(search('Sep 29')).toEqual(['p-shifted']);
  });

  it('finds a post by the clock lines of its session, as the other groupings do', () => {
    const search = (query: string) => searchPosts(posts, query, VIEWER_MEMBER).map((p) => p.id);
    expect(search('clocked out')).toEqual(['p-plan']);
    expect(search('you clocked in 9:00 AM')).toEqual(['p-plan']);
  });

  it('gives an empty feed an All thread of its own, so an all:feed link still opens', () => {
    const starter = starterConversation(
      { userId: 'user-aisha', name: 'Aisha' },
      'team',
      NOW,
      'all',
    );
    expect(starter.id).toBe(ALL_CONVERSATION_ID);
    expect(starter.title).toBe('All updates');
    expect(starterConversation({ userId: 'user-aisha', name: 'Aisha' }, 'team', NOW).id).toBe(
      'starter',
    );
  });
});

describe('Conversation grouping (#866)', () => {
  const WED = 'a1a1a1a1a1a1a1a1a1a1a1a1';
  const THU = 'b2b2b2b2b2b2b2b2b2b2b2b2';
  const DM = 'c3c3c3c3c3c3c3c3c3c3c3c3';
  const GROUP = 'd4d4d4d4d4d4d4d4d4d4d4d4';
  const topic = (overrides: Partial<HuddleConversation> & { id: string }): HuddleConversation => ({
    teamId: 'team-1',
    kind: 'workday',
    displayLabel: null,
    myLabel: null,
    ...overrides,
  });
  const list = [
    topic({ id: WED, dateKey: '2026-11-11', closedAt: '2026-11-12T14:00:00.000Z' }),
    topic({ id: THU, dateKey: '2026-11-12', closedAt: null }),
    topic({ id: DM, kind: 'direct', displayLabel: 'Bob', memberIds: ['user-aisha', 'user-bob'] }),
    topic({ id: GROUP, kind: 'group', displayLabel: 'Release 4.2', label: 'Release 4.2' }),
  ];
  const topics = toConversationTopics(list);
  const me = { userId: 'user-aisha', name: 'Aisha Khan' };

  it('finds the open workday', () => {
    expect(topics.openWorkdayId).toBe(THU);
  });

  it('names a topic by what the reader sees, else its workday date', () => {
    expect(topicTitle(list[2])).toBe('Bob');
    expect(topicTitle(list[0])).toBe('Wed, Nov 11');
  });

  describe('standup titles (#957)', () => {
    const at = (h: number, m = 0, day = 14) => new Date(2026, 11, day, h, m).getTime();
    const iso = (ms: number) => new Date(ms).toISOString();
    const live = topic({
      id: 'live',
      dateKey: '2026-12-14',
      startedAt: iso(at(9, 30)),
      closedAt: null,
    });
    const closed = { ...live, closedAt: iso(at(10, 5)) };
    const overnight = { ...live, closedAt: iso(at(1, 0, 15)) };

    it('runs from the start to now while live, then to the close', () => {
      expect(standupRange(live)).toBe(`${formatClockTime(at(9, 30))} – now`);
      expect(standupRange(closed)).toBe(
        `${formatClockTime(at(9, 30))} – ${formatClockTime(at(10, 5))}`,
      );
    });

    it("names the end's day when it closed on another date", () => {
      expect(standupRange(overnight)).toMatch(/^.+ – Tue .+$/);
    });

    it('has no range for a legacy workday or a team conversation', () => {
      expect(standupRange(list[0])).toBeNull();
      expect(standupRange(list[3])).toBeNull();
    });

    it('titles a standup with its day and range, and says Live or Closed in the inbox', () => {
      expect(topicTitle(live)).toBe(`Mon, Dec 14 (${standupRange(live)})`);
      expect(inboxTitle(live)).toBe(`${topicTitle(live)} · Live`);
      expect(inboxTitle(closed)).toBe(`${topicTitle(closed)} · Closed`);
      expect(inboxTitle(list[2])).toBe('Bob');
    });
  });

  it('round-trips a thread id and ignores other groupings', () => {
    expect(topicIdOfThread(conversationThreadId(DM))).toBe(DM);
    expect(topicIdOfThread('day:2026-11-11')).toBeNull();
    expect(topicIdOfThread(undefined)).toBeNull();
  });

  it('groups posts by their conversation, titled by the topic', () => {
    const posts = [
      // A 2 AM post that still belongs to Wednesday's workday.
      makePost({
        id: 'p1',
        conversationId: WED,
        createdAt: new Date(localMs(2026, 11, 12, 2)).toISOString(),
      }),
      makePost({ id: 'p2', conversationId: WED }),
      makePost({ id: 'p3', conversationId: DM }),
    ];
    const convs = postsToConversations(
      posts,
      'conversation',
      VIEWER_MEMBER,
      Date.now(),
      posts,
      topics,
    );
    const byId = new Map(convs.map((c) => [c.id, c]));
    expect(byId.get(conversationThreadId(WED))?.title).toBe('Wed, Nov 11 · Closed');
    expect(byId.get(conversationThreadId(DM))?.title).toBe('Bob');
    expect(
      byId.get(conversationThreadId(WED))?.thread.filter((m) => m.type !== 'system'),
    ).toHaveLength(2);
  });

  it('shows a scheduled post with no conversation yet in the open workday', () => {
    const posts = [makePost({ id: 'p1', deliverAt: new Date(Date.now() + 3600e3).toISOString() })];
    const convs = postsToConversations(
      posts,
      'conversation',
      VIEWER_MEMBER,
      Date.now(),
      posts,
      topics,
    );
    expect(convs.map((c) => c.id)).toEqual([conversationThreadId(THU)]);
  });

  it('adds empty threads for open topics with no posts, never for a closed workday', () => {
    const posts = [makePost({ id: 'p1', conversationId: DM })];
    const grouped = postsToConversations(
      posts,
      'conversation',
      VIEWER_MEMBER,
      Date.now(),
      posts,
      topics,
    );
    const ids = withTopicConversations(grouped, 'conversation', topics, me).map((c) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        conversationThreadId(THU),
        conversationThreadId(GROUP),
        conversationThreadId(DM),
      ]),
    );
    expect(ids).not.toContain(conversationThreadId(WED));
    expect(ids.filter((id) => id === conversationThreadId(DM))).toHaveLength(1);
  });

  it('still shows a closed workday with nothing loaded when a link points at it', () => {
    const wed = conversationThreadId(WED);
    const convs = withTopicConversations([], 'conversation', topics, me, Date.now(), wed);
    expect(convs.map((c) => c.id)).toContain(wed);
  });

  it('leaves other groupings alone', () => {
    expect(withTopicConversations([], 'day', topics, me)).toEqual([]);
  });

  it('opens the open workday by default', () => {
    const convs = withTopicConversations([], 'conversation', topics, me);
    expect(defaultConversation(convs, 'conversation', Date.now(), topics.openWorkdayId)?.id).toBe(
      conversationThreadId(THU),
    );
  });
});

describe('topicAcceptsPosts', () => {
  const closed = (closedAt: string | null) =>
    ({
      id: 'a'.repeat(24),
      teamId: 't',
      kind: 'workday',
      displayLabel: null,
      myLabel: null,
      closedAt,
    }) as HuddleConversation;
  const now = Date.parse('2026-12-02T12:00:00Z');

  it('takes posts while open, and until the window after it closed', () => {
    expect(topicAcceptsPosts(closed(null), 48, now)).toBe(true);
    expect(topicAcceptsPosts(closed('2026-11-30T12:00:00Z'), 48, now)).toBe(true);
    expect(topicAcceptsPosts(closed('2026-11-30T11:59:00Z'), 48, now)).toBe(false);
    expect(topicAcceptsPosts(closed('2026-11-30T11:59:00Z'), 168, now)).toBe(true);
  });
});

describe('where a post can go (the destination menu)', () => {
  const hex = (c: string) => c.repeat(24);
  const base = { teamId: 'team-1', displayLabel: null, myLabel: null } as const;
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const topics = toConversationTopics(
    [
      {
        ...base,
        id: hex('1'),
        kind: 'workday',
        dateKey: '2026-11-20',
        closedAt: hoursAgo(24 * 30),
      },
      { ...base, id: hex('2'), kind: 'workday', dateKey: '2026-11-30', closedAt: hoursAgo(30) },
      { ...base, id: hex('3'), kind: 'workday', dateKey: '2026-12-01', closedAt: null },
      { ...base, id: hex('4'), kind: 'group', displayLabel: 'Release planning' },
      { ...base, id: hex('5'), kind: 'direct', displayLabel: 'Bob' },
      { ...base, id: hex('6'), kind: 'group', displayLabel: 'Alpha' },
    ],
    168,
  );

  it('posts to the open thread if it takes posts, else the open standup (#957)', () => {
    // A closed standup inside the window (hex 2) still takes posts; one past it (hex 1) doesn't.
    expect(postDestination(conversationThreadId(hex('2')), topics)?.id).toBe(hex('2'));
    expect(postDestination(conversationThreadId(hex('1')), topics)?.id).toBe(hex('3'));
    expect(postDestination(conversationThreadId(hex('5')), topics)?.id).toBe(hex('5'));
    expect(postDestination('person:bob', topics)?.id).toBe(hex('3'));
    expect(postDestination('person:bob', topics, hex('4'))?.id).toBe(hex('4'));
  });

  it('lists what takes posts: open workday, recent ones, then conversations and direct messages', () => {
    expect(postableTopics(topics).map((t) => t.id)).toEqual([
      hex('3'),
      hex('2'),
      hex('6'),
      hex('4'),
      hex('5'),
    ]);
  });

  it('goes where the writer picked, if it still takes posts, whatever thread is open', () => {
    const thread = conversationThreadId(hex('2'));
    expect(postDestination(thread, topics, hex('5'))?.id).toBe(hex('5'));
    // A workday past the window can't be picked: the default applies.
    expect(postDestination(thread, topics, hex('1'))?.id).toBe(hex('2'));
  });

  it('locks a thread that is a workday past the window, and no other', () => {
    expect(isThreadLocked(conversationThreadId(hex('1')), topics)).toBe(true);
    expect(isThreadLocked(conversationThreadId(hex('2')), topics)).toBe(false);
    expect(isThreadLocked(conversationThreadId(hex('3')), topics)).toBe(false);
    expect(isThreadLocked(conversationThreadId(hex('4')), topics)).toBe(false);
    expect(isThreadLocked('person:bob', topics)).toBe(false);
  });
});

describe('where a post goes, and whether it shows here (#866 M5)', () => {
  const OPEN = 'e5e5e5e5e5e5e5e5e5e5e5e5';
  const CLOSED = 'f6f6f6f6f6f6f6f6f6f6f6f6';
  const DM = '0a0a0a0a0a0a0a0a0a0a0a0a';
  const base = { teamId: 'team-1', displayLabel: null, myLabel: null } as const;
  const topics = toConversationTopics([
    { ...base, id: OPEN, kind: 'workday', dateKey: '2026-11-12', closedAt: null },
    {
      ...base,
      id: CLOSED,
      kind: 'workday',
      dateKey: '2026-11-11',
      closedAt: '2026-11-12T14:00:00Z',
    },
    { ...base, id: DM, kind: 'direct', displayLabel: 'Bob' },
  ]);
  const linked = (id: string) => ticketLinkMarkdown({ id, name: `Ticket ${id}` });
  const view = (overrides: Partial<SendView> = {}): SendView => ({
    threadBy: 'conversation',
    openThreadId: conversationThreadId(OPEN),
    openThreadTitle: 'Thu, Nov 12',
    searchQuery: '',
    text: 'Deploy finished',
    viewer: { userId: 'user-aisha', name: 'Aisha Khan' },
    ...overrides,
  });

  it('goes to the open thread when it can take posts, else the open workday', () => {
    expect(postDestination(conversationThreadId(DM), topics)?.id).toBe(DM);
    expect(postDestination(conversationThreadId(CLOSED), topics)?.id).toBe(OPEN);
    expect(postDestination('day:2026-11-11', topics)?.id).toBe(OPEN);
    expect(postDestination(null, toConversationTopics([]))).toBeNull();
  });

  it("goes to a closed workday that is still inside the team's window (the setting)", () => {
    const closedYesterday = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const recent = (hours: number) =>
      toConversationTopics(
        [
          { ...base, id: OPEN, kind: 'workday', dateKey: '2026-11-12', closedAt: null },
          {
            ...base,
            id: CLOSED,
            kind: 'workday',
            dateKey: '2026-11-11',
            closedAt: closedYesterday,
          },
        ],
        hours,
      );
    const inside = recent(48);
    expect(postDestination(conversationThreadId(CLOSED), inside)?.id).toBe(CLOSED);
    // Nothing to warn about: the post shows in the thread being read.
    const dest = postDestination(conversationThreadId(CLOSED), inside);
    expect(
      reasonsPostWontShow(dest, inside, view({ openThreadId: conversationThreadId(CLOSED) })),
    ).toEqual([]);
    // Past the window it goes to the open workday, as before.
    expect(postDestination(conversationThreadId(CLOSED), recent(12))?.id).toBe(OPEN);
  });

  it('shows here when sent from the thread it goes to', () => {
    const dest = postDestination(conversationThreadId(OPEN), topics);
    expect(reasonsPostWontShow(dest, topics, view())).toEqual([]);
  });

  it('warns from a closed workday (row 8)', () => {
    const dest = postDestination(conversationThreadId(CLOSED), topics);
    const reasons = reasonsPostWontShow(
      dest,
      topics,
      view({ openThreadId: conversationThreadId(CLOSED) }),
    );
    expect(reasons).toEqual([expect.stringContaining('no longer takes new posts')]);
  });

  it("warns when a search wouldn't match the post, in All, where posts are filtered one by one (row 32)", () => {
    const all = (overrides: Partial<SendView>) =>
      view({ threadBy: 'all', openThreadId: 'all:feed', ...overrides });
    const dest = postDestination(conversationThreadId(OPEN), topics);
    expect(reasonsPostWontShow(dest, topics, all({ searchQuery: 'migration' }))).toEqual([
      expect.stringContaining('“migration”'),
    ]);
    expect(reasonsPostWontShow(dest, topics, all({ searchQuery: 'deploy' }))).toEqual([]);
    // The author's own name matches too.
    expect(reasonsPostWontShow(dest, topics, all({ searchQuery: 'aisha' }))).toEqual([]);
    // A link's target isn't searched, as in the feed's own search.
    expect(
      reasonsPostWontShow(
        dest,
        topics,
        all({ searchQuery: 'migration', text: '[Runbook](https://docs.example/migration)' }),
      ),
    ).toEqual([expect.stringContaining('“migration”')]);
  });

  it('a search keeps the whole thread being read, so a post there needs no search warning', () => {
    const dest = postDestination(conversationThreadId(OPEN), topics);
    expect(reasonsPostWontShow(dest, topics, view({ searchQuery: 'migration' }))).toEqual([]);
  });

  it('warns from another person or ticket; Day and Session open the landing thread instead (row 33)', () => {
    const dest = postDestination(null, topics);
    const reasonsFor = (overrides: Partial<SendView>) =>
      reasonsPostWontShow(dest, topics, view(overrides));
    expect(
      reasonsFor({ threadBy: 'person', openThreadId: 'person:user-bob', openThreadTitle: 'Bob' }),
    ).toEqual([expect.stringContaining("Bob's posts")]);
    expect(reasonsFor({ threadBy: 'person', openThreadId: 'person:user-aisha' })).toEqual([]);
    // It says the post goes to the whole team, not to the person whose thread it is.
    expect(
      reasonsFor({ threadBy: 'person', openThreadId: 'person:user-bob', openThreadTitle: 'Bob' }),
    ).toEqual([expect.stringContaining('whole team')]);
    expect(reasonsFor({ threadBy: 'ticket', openThreadId: 'ticket:t1' })).toHaveLength(1);
    expect(
      reasonsFor({ threadBy: 'ticket', openThreadId: 'ticket:t1', text: linked('t1') }),
    ).toEqual([]);
    // A post threads under its first ticket only.
    expect(
      reasonsFor({
        threadBy: 'ticket',
        openThreadId: 'ticket:t2',
        text: `${linked('t1')} ${linked('t2')}`,
      }),
    ).toHaveLength(1);
    expect(reasonsFor({ threadBy: 'day', openThreadId: 'day:2026-11-11' })).toEqual([]);
    expect(reasonsFor({ threadBy: 'session', openThreadId: 'session:s1' })).toEqual([]);
    expect(reasonsFor({ threadBy: 'all', openThreadId: 'all:feed' })).toEqual([]);
  });
});

describe('postEditedAt', () => {
  const sent = '2026-12-15T14:40:35.304Z';
  const wrapUp = '2026-12-15T21:52:34.264Z';

  it('treats a plan post whose last change was its in-place wrap-up as unedited', () => {
    expect(
      postEditedAt(makePost({ id: 'p1', createdAt: sent, updatedAt: wrapUp, wrapUpAt: wrapUp })),
    ).toBeUndefined();
  });

  it('still marks a wrap-up edited after it was posted', () => {
    const edited = '2026-12-16T09:00:00.000Z';
    expect(
      postEditedAt(makePost({ id: 'p1', createdAt: wrapUp, updatedAt: edited, wrapUpAt: wrapUp })),
    ).toBe(edited);
    expect(
      postEditedAt(makePost({ id: 'p1', createdAt: sent, updatedAt: edited, wrapUpAt: wrapUp })),
    ).toBe(edited);
  });

  it('marks an ordinary edit and leaves an unedited post alone', () => {
    expect(postEditedAt(makePost({ id: 'p1', createdAt: sent, updatedAt: wrapUp }))).toBe(wrapUp);
    expect(postEditedAt(makePost({ id: 'p1', createdAt: sent, updatedAt: sent }))).toBeUndefined();
  });
});

describe('postRevisions', () => {
  const photo = {
    type: 'image' as const,
    url: 'http://localhost:3100/uploads/a.png',
    name: 'a.png',
  } as HuddlePost['attachments'][number];

  it('adds nothing for a post never edited or reconfirmed', () => {
    expect(postRevisions(makePost({ id: 'p1' }))).toEqual({});
    expect(postRevisions(makePost({ id: 'p1', revisions: [], reconfirmation: null }))).toEqual({});
  });

  it('shows earlier versions as their text was, without the photos the post carries', () => {
    const post = makePost({
      id: 'p1',
      attachments: [photo],
      revisions: [
        { text: 'First take\n\n![a.png](/uploads/a.png)', time: '2026-12-18T10:00:00.000Z' },
      ],
    });
    expect(postRevisions(post).revisions).toEqual([
      { text: 'First take', time: '2026-12-18T10:00:00.000Z' },
    ]);
  });

  it("passes the author's confirmation through", () => {
    const reconfirmation = {
      replyVersion: '2026-12-18T10:05:00.000Z',
      time: '2026-12-18T11:00:00.000Z',
      edits: [{ messageId: 'p0', editedAt: '2026-12-18T10:30:00.000Z' }],
    };
    expect(postRevisions(makePost({ id: 'p1', reconfirmation })).reconfirmation).toBe(
      reconfirmation,
    );
  });
});
