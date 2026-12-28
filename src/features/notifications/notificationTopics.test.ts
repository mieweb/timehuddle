import { describe, expect, it } from 'vitest';

import type { Notification } from '../../lib/api';
import { groupVirtualTopics, topicFor } from './notificationTopics';

const MINE = ['t1', 't2'];
let seq = 0;
const note = (data: Record<string, unknown>, extra: Partial<Notification> = {}): Notification => ({
  id: `n${++seq}`,
  userId: 'u',
  title: 'title',
  body: '',
  read: false,
  readAt: null,
  createdAt: '2026-11-02T10:00:00.000Z',
  data,
  ...extra,
});

describe('topicFor', () => {
  it('sends post, mention and comment notifications to the post’s conversation', () => {
    const post = { teamId: 't1', postId: 'p1' };
    expect(topicFor(note({ type: 'huddle-post', ...post }), MINE)).toEqual({
      kind: 'post',
      teamId: 't1',
      postId: 'p1',
      mention: false,
    });
    expect(topicFor(note({ type: 'huddle-comment', ...post }), MINE)).toMatchObject({
      mention: false,
    });
    for (const type of ['huddle-mention', 'huddle-group-mention', 'huddle-comment-mention']) {
      expect(topicFor(note({ type, ...post }), MINE)).toMatchObject({
        kind: 'post',
        mention: true,
      });
    }
    expect(topicFor(note({ type: 'huddle-post', teamId: 't1' }), MINE)).toBeNull();
  });

  it('counts clock-in and clock-out notices on the team’s workday', () => {
    for (const type of ['clock-in', 'clock-out', 'clock-out-self', 'standup-started']) {
      expect(topicFor(note({ type, teamId: 't1' }), MINE)).toEqual({
        kind: 'workday',
        teamId: 't1',
      });
    }
  });

  it('keys ticket notifications by ticket', () => {
    for (const type of ['ticket-assigned', 'ticket-link-changed']) {
      expect(topicFor(note({ type, teamId: 't1', ticketId: 'x9' }), MINE)).toEqual({
        kind: 'virtual',
        teamId: 't1',
        key: 'ticket:x9',
      });
    }
    expect(topicFor(note({ type: 'ticket-assigned', teamId: 't1' }), MINE)).toBeNull();
  });

  it('keys requests and their outcomes under requests', () => {
    for (const type of [
      'timesheet-change-request',
      'team-join-request',
      'timesheet-change-approved',
      'timesheet-change-rejected',
      'timesheet-entry-changed',
      'clock-session-changed',
      'team-setting-change',
      'team-join-request-approved',
    ]) {
      expect(topicFor(note({ type, teamId: 't2' }), MINE)).toEqual({
        kind: 'virtual',
        teamId: 't2',
        key: 'requests',
      });
    }
  });

  it('keys the shift-end reminder and auto clock-out under reminders', () => {
    for (const type of ['shift-end-reminder', 'auto-clock-out']) {
      expect(topicFor(note({ type, teamId: 't1' }), MINE)).toMatchObject({ key: 'reminders' });
    }
  });

  it('gives no topic to a declined join request, an unknown type, or a team the user is not on', () => {
    expect(topicFor(note({ type: 'team-join-request-declined', teamId: 't1' }), MINE)).toBeNull();
    expect(topicFor(note({ type: 'brand-new-type', teamId: 't1' }), MINE)).toBeNull();
    expect(
      topicFor(note({ type: 'ticket-assigned', teamId: 'gone', ticketId: 'x' }), MINE),
    ).toBeNull();
    expect(topicFor(note({ type: 'clock-in' }), MINE)).toBeNull();
    expect(topicFor(note(undefined as never), MINE)).toBeNull();
  });
});

describe('groupVirtualTopics', () => {
  it('joins two notifications about one ticket in a single topic, newest first', () => {
    const older = note(
      { type: 'ticket-assigned', teamId: 't1', ticketId: 'x' },
      { createdAt: '2026-11-02T09:00:00.000Z', read: true },
    );
    const newer = note(
      { type: 'ticket-link-changed', teamId: 't1', ticketId: 'x' },
      { createdAt: '2026-11-02T11:00:00.000Z' },
    );
    const [topic, ...rest] = groupVirtualTopics([older, newer], 't1');
    expect(rest).toEqual([]);
    expect(topic).toMatchObject({ key: 'ticket:x', unread: 1, newestAt: newer.createdAt });
    expect(topic.notifications).toEqual([newer, older]);
  });

  it('keeps the same ticket in two teams apart, and lists only the asked team', () => {
    const inT1 = note({ type: 'ticket-assigned', teamId: 't1', ticketId: 'x' });
    const inT2 = note({ type: 'ticket-assigned', teamId: 't2', ticketId: 'x' });
    expect(groupVirtualTopics([inT1, inT2], 't1').map((t) => t.notifications)).toEqual([[inT1]]);
    expect(groupVirtualTopics([inT1, inT2], 't2').map((t) => t.notifications)).toEqual([[inT2]]);
  });

  it('skips post and workday notifications, and orders topics by their newest notification', () => {
    const request = note(
      { type: 'team-join-request', teamId: 't1' },
      { createdAt: '2026-11-02T08:00:00.000Z' },
    );
    const reminder = note(
      { type: 'shift-end-reminder', teamId: 't1' },
      { createdAt: '2026-11-02T12:00:00.000Z' },
    );
    const post = note({ type: 'huddle-post', teamId: 't1', postId: 'p' });
    expect(groupVirtualTopics([request, post, reminder], 't1').map((t) => t.key)).toEqual([
      'reminders',
      'requests',
    ]);
  });
});
