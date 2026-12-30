/**
 * Unit tests for conversations-core (server/conversations-core.js), #866.
 */
import { describe, it, expect } from 'vitest';

import {
  LABEL_MAX,
  RESTART_GUARD_MS,
  UNDO_GRACE_MS,
  UNDO_WINDOW_MS,
  acceptsPosts,
  audienceFilter,
  audienceOf,
  canSee,
  checkStartDateKey,
  cleanLabel,
  directKey,
  displayLabel,
  isFreshStart,
  isOpen,
  isOutsideAudience,
  isTeamMember,
  legacyDateKeyFor,
  runsTeam,
  startedBy,
  teamForAudience,
  utcDateKey,
  visibleAtOf,
  withinUndoWindow,
} from '../server/conversations-core';

const team = { _id: 'team1', members: ['cindy', 'bob'], admins: ['admin'] };

describe('isTeamMember', () => {
  it('counts members and admins', () => {
    expect(isTeamMember(team, 'cindy')).toBe(true);
    expect(isTeamMember(team, 'admin')).toBe(true);
  });
  it('rejects outsiders and missing input', () => {
    expect(isTeamMember(team, 'eve')).toBe(false);
    expect(isTeamMember(null, 'cindy')).toBe(false);
    expect(isTeamMember(team, '')).toBe(false);
  });
});

describe('directKey', () => {
  it('is the same whichever person starts it', () => {
    expect(directKey('t1', 'cindy', 'bob')).toBe(directKey('t1', 'bob', 'cindy'));
    expect(directKey('t1', 'cindy', 'bob')).toBe('t1:bob:cindy');
  });
  it('differs by team, so a pair on two teams has a conversation on each', () => {
    expect(directKey('t1', 'cindy', 'bob')).not.toBe(directKey('t2', 'cindy', 'bob'));
  });
  it('refuses a conversation with yourself or a missing person or team', () => {
    expect(() => directKey('t1', 'cindy', 'cindy')).toThrow();
    expect(() => directKey('t1', 'cindy', '')).toThrow();
    expect(() => directKey('', 'cindy', 'bob')).toThrow();
  });
});

describe('acceptsPosts', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const closed = (closedAt: string) => ({ kind: 'workday', closedAt: new Date(closedAt) });

  it('takes posts into an open conversation whatever the window', () => {
    expect(acceptsPosts({ kind: 'workday', closedAt: null }, { windowHours: 0, now })).toBe(true);
    expect(acceptsPosts({ kind: 'group' }, { windowHours: 0, now })).toBe(true);
  });
  it('takes posts into a workday closed within the window, and not after it', () => {
    expect(acceptsPosts(closed('2026-12-01T12:00:00Z'), { windowHours: 48, now })).toBe(true);
    expect(acceptsPosts(closed('2026-11-30T12:00:00Z'), { windowHours: 48, now })).toBe(true);
    expect(acceptsPosts(closed('2026-11-30T11:59:00Z'), { windowHours: 48, now })).toBe(false);
    expect(acceptsPosts(closed('2026-11-30T11:59:00Z'), { windowHours: 168, now })).toBe(true);
  });
  it('refuses a missing conversation', () => {
    expect(acceptsPosts(null, { windowHours: 336, now })).toBe(false);
  });
});

describe('isOpen', () => {
  it('a workday is open until it has closedAt', () => {
    expect(isOpen({ kind: 'workday', closedAt: null })).toBe(true);
    expect(isOpen({ kind: 'workday', closedAt: new Date() })).toBe(false);
  });
  it('group and direct conversations never close', () => {
    expect(isOpen({ kind: 'group' })).toBe(true);
    expect(isOpen({ kind: 'direct', closedAt: new Date() })).toBe(true);
  });
  it('nothing is not open', () => {
    expect(isOpen(null)).toBe(false);
  });
});

describe('canSee', () => {
  const workday = { teamId: 'team1', kind: 'workday' };
  const direct = { teamId: 'team1', kind: 'direct', memberIds: ['cindy', 'bob'] };
  const group = { teamId: 'team1', kind: 'group', memberIds: ['cindy'] };

  it('a workday is open to everyone on the team', () => {
    expect(canSee(workday, 'bob', team)).toBe(true);
    expect(canSee(workday, 'admin', team)).toBe(true);
  });
  it('group and direct conversations are members only, admins included', () => {
    expect(canSee(direct, 'bob', team)).toBe(true);
    expect(canSee(group, 'bob', team)).toBe(false);
    expect(canSee(group, 'admin', team)).toBe(false);
  });
  it('someone off the team sees nothing, even a listed member', () => {
    const leftTeam = { ...team, members: ['cindy'] };
    expect(canSee(direct, 'bob', leftTeam)).toBe(false);
  });
  it('a conversation of another team is never visible', () => {
    expect(canSee({ ...workday, teamId: 'team2' }, 'bob', team)).toBe(false);
  });
  it('matches an ObjectId-like team id by its string form', () => {
    const oidTeam = { ...team, _id: { toString: () => 'team1' } };
    expect(canSee(workday, 'bob', oidTeam)).toBe(true);
  });
});

describe('cleanLabel', () => {
  it('trims a usable name', () => {
    expect(cleanLabel('  Release 4.2  ')).toEqual({ label: 'Release 4.2' });
  });
  it('treats an empty name as clearing it', () => {
    expect(cleanLabel('   ')).toEqual({ label: null });
    expect(cleanLabel(null)).toEqual({ label: null });
    expect(cleanLabel(undefined)).toEqual({ label: null });
  });
  it('refuses a name that is too long or not text', () => {
    expect(cleanLabel('x'.repeat(LABEL_MAX))).toEqual({ label: 'x'.repeat(LABEL_MAX) });
    expect(cleanLabel('x'.repeat(LABEL_MAX + 1)).error).toBeTruthy();
    expect(cleanLabel(42).error).toBeTruthy();
  });
});

describe('displayLabel', () => {
  const names: Record<string, string> = { cindy: 'Cindy', bob: 'Bob' };
  const nameOf = (id: string) => names[id] ?? null;
  const direct = { kind: 'direct', memberIds: ['cindy', 'bob'] };

  it('a direct conversation shows the other person', () => {
    expect(displayLabel(direct, 'cindy', { nameOf })).toBe('Bob');
    expect(displayLabel(direct, 'bob', { nameOf })).toBe('Cindy');
  });
  it('a personal name wins over everything', () => {
    expect(displayLabel(direct, 'cindy', { nameOf, personalLabel: 'B.' })).toBe('B.');
    expect(displayLabel({ kind: 'group', label: 'Release' }, 'cindy', { personalLabel: 'Mine' })).toBe(
      'Mine',
    );
  });
  it('a group shows its shared name', () => {
    expect(displayLabel({ kind: 'group', label: 'Release' }, 'cindy')).toBe('Release');
  });
  it('a workday has no stored name (the client formats its date)', () => {
    expect(displayLabel({ kind: 'workday', dateKey: '2026-11-11' }, 'cindy')).toBeNull();
  });
});

describe('legacyDateKeyFor', () => {
  it("uses the post's own date when it has one", () => {
    expect(legacyDateKeyFor({ postDate: '2026-11-11', createdAt: new Date('2026-11-12T07:00:00Z') })).toBe(
      '2026-11-11',
    );
  });
  it('uses the day a scheduled post was delivered, not the day it was scheduled for', () => {
    expect(
      legacyDateKeyFor({
        postDate: '2026-11-20',
        deliverAt: new Date('2026-11-20T09:00:00Z'),
        deliveredAt: new Date('2026-11-12T07:00:00Z'),
        createdAt: new Date('2026-11-01T07:00:00Z'),
      }),
    ).toBe('2026-11-12');
  });
  it('falls back to the UTC date it went out', () => {
    expect(legacyDateKeyFor({ createdAt: new Date('2026-11-12T07:00:00Z') })).toBe('2026-11-12');
    expect(
      legacyDateKeyFor({
        createdAt: new Date('2026-11-10T07:00:00Z'),
        deliveredAt: new Date('2026-11-12T01:00:00Z'),
      }),
    ).toBe('2026-11-12');
  });
  it('ignores a malformed postDate', () => {
    expect(legacyDateKeyFor({ postDate: 'Nov 11', createdAt: new Date('2026-11-12T07:00:00Z') })).toBe(
      '2026-11-12',
    );
  });
});

describe('who may see a post (R21)', () => {
  const direct = { kind: 'direct', memberIds: ['cindy', 'bob'] };

  it('a team or direct conversation post carries its members; a workday post carries none', () => {
    expect(audienceOf(direct)).toEqual(['cindy', 'bob']);
    expect(audienceOf({ kind: 'group', memberIds: ['cindy'] })).toEqual(['cindy']);
    expect(audienceOf({ kind: 'workday' })).toBeNull();
    expect(audienceOf(null)).toBeNull();
  });
  it('a copy, so changing it never touches the conversation', () => {
    const copy = audienceOf(direct)!;
    copy.push('eve');
    expect(direct.memberIds).toEqual(['cindy', 'bob']);
  });
  it('only a post with an audience can be outside it', () => {
    expect(isOutsideAudience({ audienceIds: ['cindy', 'bob'] }, 'eve')).toBe(true);
    expect(isOutsideAudience({ audienceIds: ['cindy', 'bob'] }, 'bob')).toBe(false);
    expect(isOutsideAudience({}, 'eve')).toBe(false);
  });
  it('the query form matches the same posts', () => {
    expect(audienceFilter('bob')).toEqual({ $or: [{ audienceIds: { $exists: false } }, { audienceIds: 'bob' }] });
  });
  it('narrows a team to the audience for notifications', () => {
    const narrowed = teamForAudience({ ...team, members: ['cindy', 'bob', 'eve'] }, ['cindy', 'admin']);
    expect(narrowed.members).toEqual(['cindy']);
    expect(narrowed.admins).toEqual(['admin']);
    expect(teamForAudience(team, undefined)).toBe(team);
  });
});

describe('checkStartDateKey (R9)', () => {
  const now = new Date('2026-11-12T15:00:00Z');

  it("accepts the starter's date within a day of the server's", () => {
    expect(checkStartDateKey('2026-11-12', null, now)).toBeNull();
    expect(checkStartDateKey('2026-11-11', null, now)).toBeNull(); // far west of UTC
    expect(checkStartDateKey('2026-11-13', '2026-11-12', now)).toBeNull(); // far east of UTC
  });
  it('refuses a malformed or impossible date', () => {
    expect(checkStartDateKey('Nov 12', null, now)).toBeTruthy();
    expect(checkStartDateKey('2026-02-30', null, now)).toBeTruthy();
    expect(checkStartDateKey(undefined, null, now)).toBeTruthy();
  });
  it('refuses a device date more than a day off', () => {
    expect(checkStartDateKey('2026-11-10', null, now)).toBeTruthy();
    expect(checkStartDateKey('2026-11-14', null, now)).toBeTruthy();
  });
  it('refuses a date earlier than the standup already open', () => {
    expect(checkStartDateKey('2026-11-11', '2026-11-12', now)).toBeTruthy();
  });
});

describe('utcDateKey', () => {
  it('is the UTC calendar date', () => {
    expect(utcDateKey(new Date('2026-11-12T23:30:00Z'))).toBe('2026-11-12');
  });
});

describe('visibleAtOf', () => {
  it('is the delivery time of a scheduled post, and the written time of any other', () => {
    const wrote = new Date('2026-11-01T10:00:00Z');
    const delivered = new Date('2026-12-01T10:00:00Z');
    expect(visibleAtOf({ createdAt: wrote, deliveredAt: delivered })).toBe(delivered);
    expect(visibleAtOf({ createdAt: wrote, deliveredAt: null })).toBe(wrote);
    expect(visibleAtOf({ createdAt: wrote })).toBe(wrote);
  });
});

describe('runsTeam (#957)', () => {
  it('lets a team admin run the team', () => {
    expect(runsTeam(team, 'admin', 'member')).toBe(true);
  });

  it('lets an org owner or admin run a team they are on', () => {
    expect(runsTeam(team, 'cindy', 'owner')).toBe(true);
    expect(runsTeam(team, 'cindy', 'admin')).toBe(true);
  });

  it("doesn't let an org owner or admin run a team they aren't on", () => {
    expect(runsTeam(team, 'outsider', 'owner')).toBe(false);
    expect(runsTeam(team, 'outsider', 'admin')).toBe(false);
  });

  it("doesn't let a plain member run a team that has admins", () => {
    expect(runsTeam(team, 'cindy', 'member')).toBe(false);
  });

  it('lets every member run a team with no admins, but not an outsider', () => {
    const noAdmins = { _id: 'team2', members: ['cindy', 'bob'], admins: [] };
    expect(runsTeam(noAdmins, 'cindy', 'member')).toBe(true);
    expect(runsTeam({ _id: 'team3', members: ['cindy'] }, 'cindy', 'member')).toBe(true);
    expect(runsTeam(noAdmins, 'outsider', 'member')).toBe(false);
  });
});

describe('isFreshStart (#957)', () => {
  const now = new Date('2026-12-14T09:30:30Z');
  const startedAgo = (ms: number, startedBy: string | null = 'admin') => ({
    startedBy,
    startedAt: new Date(now.getTime() - ms),
  });

  it('is fresh for a person\'s start less than a minute ago', () => {
    expect(isFreshStart(startedAgo(30_000), now)).toBe(true);
  });

  it('is not fresh once the guard has passed', () => {
    expect(isFreshStart(startedAgo(RESTART_GUARD_MS), now)).toBe(false);
  });

  it('applies the same guard to a scheduled start without a person (#998)', () => {
    const scheduled = (ms: number) => ({ ...startedAgo(ms, null), scheduled: true });
    expect(isFreshStart(scheduled(1_000), now)).toBe(true);
    expect(isFreshStart(scheduled(RESTART_GUARD_MS), now)).toBe(false);
  });

  it('is never fresh for a workday a post opened, or none', () => {
    expect(isFreshStart(startedAgo(1_000, null), now)).toBe(false);
    expect(isFreshStart({ startedBy: 'admin' }, now)).toBe(false);
    expect(isFreshStart(null, now)).toBe(false);
  });
});

describe('undoing a start (#967)', () => {
  const now = new Date('2026-12-14T09:30:30Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("names who started it: a standup's starter, else the creator", () => {
    expect(startedBy({ kind: 'workday', startedBy: 'admin', createdBy: 'other' })).toBe('admin');
    expect(startedBy({ kind: 'group', createdBy: 'cindy' })).toBe('cindy');
    expect(startedBy({ kind: 'workday', startedBy: null })).toBeNull();
  });

  it('allows the window plus a little grace, measured from the start', () => {
    expect(withinUndoWindow({ kind: 'group', createdAt: ago(UNDO_WINDOW_MS) }, now)).toBe(true);
    expect(
      withinUndoWindow({ kind: 'workday', startedAt: ago(UNDO_WINDOW_MS + UNDO_GRACE_MS) }, now),
    ).toBe(true);
    expect(
      withinUndoWindow({ kind: 'direct', createdAt: ago(UNDO_WINDOW_MS + UNDO_GRACE_MS + 1) }, now),
    ).toBe(false);
  });

  it('never allows a start with no start time', () => {
    expect(withinUndoWindow({ kind: 'workday', startedAt: null }, now)).toBe(false);
  });
});
