/**
 * Huddle conversation topics (#866) — every post joins a checked conversation,
 * and a workday runs from one huddle start to the next.
 *
 * Covers plan milestones M1–M2 and races R1, R2, R3, R5, R7, R9, R11.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';
import { METEOR_URL } from './setup';

const AUTHOR = { name: 'Topic Author', email: 'conv-author@test.dev', password: 'Password1!' };
const TEAM_CODE = 'CONV0001';

let authorJwt: string;
let authorUserId: string;
let teamId: string;

/** Today's date in UTC — always within a day of the server's, as startWorkday requires. */
const today = () => new Date().toISOString().slice(0, 10);
const shiftDay = (dateKey: string, days: number) =>
  new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);

async function createPost(params: Record<string, unknown> = {}) {
  return wormhole<{ id: string }>(
    'huddle.createPost',
    { teamId, content: { text: 'A post', mentions: [] }, postDate: today(), ...params },
    authorJwt,
  );
}

async function storedPost(id: string) {
  const db = await getDb();
  return (await db.collection('huddlePosts').findOne({ _id: new ObjectId(id) }))!;
}

async function startWorkday(dateKey = today()) {
  return wormhole<{
    id: string;
    dateKey: string;
    startedBy: string | null;
    closedAt: string | null;
  }>('huddle.startWorkday', { teamId, dateKey }, authorJwt);
}

/** Runs a standup's held announcement now, rather than after its undo window. */
async function announceNow(standupId: string) {
  const db = await getDb();
  await db
    .collection('agendajobs')
    .updateOne(
      { name: 'standup-announce', 'data.conversationId': standupId },
      { $set: { nextRunAt: new Date(), lockedAt: null } },
    );
}

async function waitForNotices<T>(read: () => Promise<T[]>): Promise<T[]> {
  let found: T[] = [];
  for (let i = 0; i < 50 && found.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 200));
    found = await read();
  }
  return found;
}

async function openWorkdays() {
  const db = await getDb();
  return db.collection('huddleConversations').find({ teamId, open: true }).toArray();
}

beforeAll(async () => {
  await purgeUser(AUTHOR.email);
  authorJwt = (await createUserAndGetJwt(AUTHOR)).jwt;
  const db = await getDb();
  authorUserId = String(
    (await db.collection('users').findOne({ 'emails.address': AUTHOR.email }))!._id,
  );
  const teamDoc = {
    _id: new ObjectId(),
    name: 'Topic Team',
    members: [authorUserId],
    admins: [authorUserId],
    code: TEAM_CODE,
    isPersonal: false,
    createdAt: new Date(),
  };
  await db.collection('teams').insertOne(teamDoc);
  teamId = teamDoc._id.toHexString();
});

/** Yesterday's standup, started long enough ago that today's start isn't a double press. */
async function startedYesterday() {
  const started = await startWorkday(shiftDay(today(), -1));
  if (started.ok) await ageStandup(started.result.id);
  return started;
}

/** Moves a standup's start back two minutes, past the double-press guard. */
async function ageStandup(id: string) {
  const db = await getDb();
  await db
    .collection('huddleConversations')
    .updateOne({ _id: new ObjectId(id) }, { $set: { startedAt: new Date(Date.now() - 120_000) } });
}

// Each test starts with no conversations and no posts in the team.
beforeEach(async () => {
  const db = await getDb();
  await db.collection('huddlePosts').deleteMany({ teamId });
  await db.collection('huddleConversations').deleteMany({ teamId });
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('teams').deleteMany({ code: TEAM_CODE });
  await db.collection('huddlePosts').deleteMany({ teamId });
  await db.collection('huddleConversations').deleteMany({ teamId });
  await purgeUser(AUTHOR.email);
  await closeDb();
});

describe('every post belongs to a conversation', () => {
  it('opens a workday for the first post when none is open, then reuses it', async () => {
    const first = await createPost();
    expect(first.ok).toBe(true);
    const second = await createPost();
    const a = await storedPost(first.result.id);
    const b = await storedPost(second.result.id);
    expect(a.conversationId).toMatch(/^[a-f0-9]{24}$/);
    expect(b.conversationId).toBe(a.conversationId);

    const open = await openWorkdays();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'workday', dateKey: today(), startedBy: null });
  });

  it('returns the conversation id in the feed', async () => {
    const res = await createPost();
    const post = await storedPost(res.result.id);
    const feed = await wormhole<{ posts: { id: string; conversationId?: string }[] }>(
      'huddle.getPosts',
      { teamId, since: new Date(Date.now() - 864e5).toISOString() },
      authorJwt,
    );
    expect(feed.ok).toBe(true);
    expect(feed.result.posts.find((p) => p.id === res.result.id)?.conversationId).toBe(
      post.conversationId,
    );
  });

  it('reopens a legacy day instead of making a second thread for the same date', async () => {
    const db = await getDb();
    const legacyId = new ObjectId();
    await db.collection('huddleConversations').insertOne({
      _id: legacyId,
      teamId,
      kind: 'workday',
      legacy: true,
      dateKey: today(),
      startedAt: null,
      closedAt: new Date(),
    });
    const res = await createPost();
    expect((await storedPost(res.result.id)).conversationId).toBe(legacyId.toHexString());
    expect(
      await db.collection('huddleConversations').countDocuments({ teamId, dateKey: today() }),
    ).toBe(1);
  });
});

describe('workdays run from one huddle start to the next', () => {
  it('a post before the next huddle joins the previous workday, whatever the calendar says (row 1)', async () => {
    const yesterday = shiftDay(today(), -1);
    const started = await startWorkday(yesterday);
    expect(started.ok).toBe(true);
    // Posted "today" (a new calendar day), but nobody has started today's huddle.
    const res = await createPost({ postDate: today() });
    expect((await storedPost(res.result.id)).conversationId).toBe(started.result.id);
  });

  it("starting the next huddle closes the previous workday and opens one for the starter's date", async () => {
    const first = await startedYesterday();
    const second = await startWorkday(today());
    expect(second.ok).toBe(true);
    expect(second.result.id).not.toBe(first.result.id);
    expect(second.result).toMatchObject({
      dateKey: today(),
      startedBy: authorUserId,
      closedAt: null,
    });

    const db = await getDb();
    const previous = await db
      .collection('huddleConversations')
      .findOne({ _id: new ObjectId(first.result.id) });
    expect(previous!.closedAt).toBeTruthy();
    expect(previous!.open).toBeUndefined();
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('a second start within a minute returns the standup just started (#957)', async () => {
    const first = await startWorkday();
    const again = await startWorkday();
    expect(again.result.id).toBe(first.result.id);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('a second start within a minute is guarded whatever date it carries (two time zones)', async () => {
    const first = await startWorkday(today());
    const again = await startWorkday(shiftDay(today(), 1));
    expect(again.result.id).toBe(first.result.id);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('a later start the same day leaves an adopted legacy day closed, opening a new one', async () => {
    const db = await getDb();
    const legacyId = new ObjectId();
    await db.collection('huddleConversations').insertOne({
      _id: legacyId,
      teamId,
      kind: 'workday',
      dateKey: today(),
      legacy: true,
      createdAt: new Date(),
    });
    const adopted = await startWorkday();
    expect(adopted.result.id).toBe(legacyId.toHexString());
    await ageStandup(adopted.result.id);
    const next = await startWorkday();
    expect(next.result.id).not.toBe(legacyId.toHexString());
    const legacy = await db.collection('huddleConversations').findOne({ _id: legacyId });
    expect(legacy!.closedAt).toBeTruthy();
    expect(legacy!.open).toBeUndefined();
  });

  it('a later start the same day closes the standup and opens another (#957)', async () => {
    const first = await startWorkday();
    const db = await getDb();
    await db
      .collection('huddleConversations')
      .updateOne(
        { _id: new ObjectId(first.result.id) },
        { $set: { startedAt: new Date(Date.now() - 120_000) } },
      );
    const second = await startWorkday();
    expect(second.ok).toBe(true);
    expect(second.result.id).not.toBe(first.result.id);
    expect(second.result).toMatchObject({
      dateKey: today(),
      startedBy: authorUserId,
      closedAt: null,
    });
    expect(await openWorkdays()).toHaveLength(1);
  });

  it("a start after a post opened the workday closes it at once: only a person's start is guarded (#957)", async () => {
    const opened = await createPost();
    const started = await startWorkday();
    expect(started.result.id).not.toBe((await storedPost(opened.result.id)).conversationId);
  });

  describe("clocking in doesn't start a standup (#957)", () => {
    const clockIn = (params: Record<string, unknown> = {}) =>
      wormhole<{ id: string }>('clock.start', { teamId, dateKey: today(), ...params }, authorJwt);
    beforeEach(async () => {
      const db = await getDb();
      await db.collection('clockevents').deleteMany({ teamId });
    });
    afterAll(async () => {
      const db = await getDb();
      await db.collection('clockevents').deleteMany({ teamId });
    });

    it("the first clock-in of a new date leaves yesterday's standup open, with the plan in it", async () => {
      const previous = await startedYesterday();
      const plan = await createPost({ content: { text: 'Plan', mentions: [] } });
      expect((await clockIn({ planPostId: plan.result.id })).ok).toBe(true);

      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]._id.toHexString()).toBe(previous.result.id);
      expect((await storedPost(plan.result.id)).conversationId).toBe(previous.result.id);
    });

    it("a team's first clock-in opens its first standup, and tells nobody (D7)", async () => {
      expect((await clockIn()).ok).toBe(true);
      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ dateKey: today(), startedBy: null });
      const db = await getDb();
      expect(
        await db
          .collection('notifications')
          .countDocuments({ 'data.type': 'standup-started', 'data.teamId': teamId }),
      ).toBe(0);
    });

    it('a later clock-in with no standup open opens none: only the first ever does', async () => {
      const first = await startWorkday();
      const db = await getDb();
      await db
        .collection('huddleConversations')
        .updateOne(
          { _id: new ObjectId(first.result.id) },
          { $set: { closedAt: new Date() }, $unset: { open: '' } },
        );
      expect((await clockIn()).ok).toBe(true);
      expect(await openWorkdays()).toHaveLength(0);
    });

    it('still clocks in, and starts nothing, with no date or any date', async () => {
      const previous = await startedYesterday();
      expect((await clockIn({ dateKey: undefined })).ok).toBe(true);
      expect((await clockIn({ dateKey: '2099-01-01' })).ok).toBe(true);
      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]._id.toHexString()).toBe(previous.result.id);
    });
  });

  it('two people starting at the same moment end with one open workday (R1)', async () => {
    const old = await startedYesterday();
    const results = await Promise.all([startWorkday(), startWorkday(), startWorkday()]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(new Set(results.map((r) => r.result.id)).size).toBe(1);
    const open = await openWorkdays();
    expect(open).toHaveLength(1);
    // The new one starts the instant the old one closed, whichever start won each step (#957 D9).
    const db = await getDb();
    const closed = await db
      .collection('huddleConversations')
      .findOne({ _id: new ObjectId(old.result.id) });
    expect(open[0].startedAt.getTime()).toBe(closed!.closedAt.getTime());
  });

  it('a start that finds the old standup just closed and none open opens at that close (R1)', async () => {
    const old = await startedYesterday();
    const closedAt = new Date(Date.now() - 5_000);
    const db = await getDb();
    // Another start is between its close and its open.
    await db
      .collection('huddleConversations')
      .updateOne(
        { _id: new ObjectId(old.result.id) },
        { $set: { closedAt }, $unset: { open: '' } },
      );
    expect((await startWorkday()).ok).toBe(true);
    const open = await openWorkdays();
    expect(open).toHaveLength(1);
    expect(open[0].startedAt.getTime()).toBe(closedAt.getTime());
  });

  it('posts racing with no workday open end with one workday (R3)', async () => {
    const results = await Promise.all([createPost(), createPost(), createPost(), createPost()]);
    expect(results.every((r) => r.ok)).toBe(true);
    const ids = await Promise.all(
      results.map(async (r) => (await storedPost(r.result.id)).conversationId),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('posts racing a huddle start end in the old or the new workday, with one open (R2)', async () => {
    const old = await startedYesterday();
    // Posts sent from a device whose date is still yesterday, so one that lands
    // between the close and the open would open a workday dated yesterday.
    const [started, ...posts] = await Promise.all([
      startWorkday(today()),
      ...Array.from({ length: 6 }, () => createPost({ postDate: shiftDay(today(), -1) })),
    ]);
    expect(started.ok).toBe(true);
    expect(posts.every((p) => p.ok)).toBe(true);

    const open = await openWorkdays();
    expect(open).toHaveLength(1);
    // Whoever opened it, the open workday is the starter's: their date, their name.
    expect(open[0]).toMatchObject({ dateKey: today(), startedBy: authorUserId });
    expect(started.result.id).toBe(open[0]._id.toHexString());
    for (const p of posts) {
      expect([old.result.id, started.result.id]).toContain(
        (await storedPost(p.result.id)).conversationId,
      );
    }
  });

  it("refuses a dateKey that isn't a nearby real date, or is before the open workday (R9)", async () => {
    await ageStandup((await startWorkday(today())).result.id);
    for (const dateKey of ['Nov 12', '2026-02-30', shiftDay(today(), -5), shiftDay(today(), -1)]) {
      const res = await startWorkday(dateKey);
      expect(res.ok).toBe(false);
    }
    expect(await openWorkdays()).toHaveLength(1);
  });

  describe('who may start a standup (#957)', () => {
    const MEMBER = { name: 'Topic Member', email: 'conv-member@test.dev', password: 'Password1!' };
    let memberJwt: string;
    let memberId: string;
    let orgId: ObjectId;

    beforeAll(async () => {
      await purgeUser(MEMBER.email);
      memberJwt = (await createUserAndGetJwt(MEMBER)).jwt;
      const db = await getDb();
      memberId = String(
        (await db.collection('users').findOne({ 'emails.address': MEMBER.email }))!._id,
      );
      orgId = new ObjectId();
      await db
        .collection('teams')
        .updateOne(
          { _id: new ObjectId(teamId) },
          { $addToSet: { members: memberId }, $set: { orgId: orgId.toHexString() } },
        );
    });
    afterEach(async () => {
      const db = await getDb();
      await db
        .collection('teams')
        .updateOne({ _id: new ObjectId(teamId) }, { $set: { admins: [authorUserId] } });
      await db.collection('org_members').deleteMany({ orgId: orgId.toHexString() });
    });
    afterAll(async () => {
      const db = await getDb();
      await db
        .collection('teams')
        .updateOne({ _id: new ObjectId(teamId) }, {
          $pull: { members: memberId },
          $unset: { orgId: '' },
        } as never);
      await purgeUser(MEMBER.email);
    });

    const memberStarts = () =>
      wormhole<{ id: string }>('huddle.startWorkday', { teamId, dateKey: today() }, memberJwt);
    const memberCanStart = async () =>
      (
        await wormhole<{ canStartStandup: boolean }>(
          'huddle.conversations.list',
          { teamId },
          memberJwt,
        )
      ).result.canStartStandup;

    it('refuses a member who is not an admin, and tells the client', async () => {
      const res = await memberStarts();
      expect(res.ok).toBe(false);
      expect(await openWorkdays()).toHaveLength(0);
      expect(await memberCanStart()).toBe(false);
    });

    it('lets an org admin on the team start one', async () => {
      const db = await getDb();
      await db
        .collection('org_members')
        .insertOne({ orgId: orgId.toHexString(), userId: memberId, role: 'admin' });
      expect((await memberStarts()).ok).toBe(true);
      expect(await memberCanStart()).toBe(true);
    });

    it('lets any member start one when the team has no admins', async () => {
      const db = await getDb();
      await db
        .collection('teams')
        .updateOne({ _id: new ObjectId(teamId) }, { $set: { admins: [] } });
      expect((await memberStarts()).ok).toBe(true);
      expect(await memberCanStart()).toBe(true);
    });

    it('tells the rest of the team once the starter can no longer undo, never the starter, with a link to the standup', async () => {
      const db = await getDb();
      const notices = (userId: string) =>
        db
          .collection('notifications')
          .find({ userId, 'data.type': 'standup-started', 'data.teamId': teamId })
          .toArray();
      await db
        .collection('notifications')
        .deleteMany({ 'data.type': 'standup-started', 'data.teamId': teamId });

      // A double press, both in flight at once: one standup, announced once.
      const [started] = await Promise.all([startWorkday(), startWorkday()]);
      expect(await notices(memberId)).toHaveLength(0);
      await announceNow(started.result.id);
      const received = await waitForNotices(() => notices(memberId));
      expect(received).toHaveLength(1);
      expect(received[0].title).toBe('Standup started by Topic Author');
      expect(received[0].data).toMatchObject({
        conversationId: started.result.id,
        url: `/app/huddle?team=${teamId}&conversation=conversation:${started.result.id}`,
      });
      expect(await notices(authorUserId)).toHaveLength(0);
      await db
        .collection('notifications')
        .deleteMany({ 'data.type': 'standup-started', 'data.teamId': teamId });
    });

    it('tells a team admin they can start one', async () => {
      const res = await wormhole<{ canStartStandup: boolean }>(
        'huddle.conversations.list',
        { teamId },
        authorJwt,
      );
      expect(res.result.canStartStandup).toBe(true);
    });
  });

  it('only team members can start the huddle', async () => {
    const outsider = await createUserAndGetJwt({
      name: 'Topic Outsider',
      email: 'conv-outsider@test.dev',
      password: 'Password1!',
    });
    const res = await wormhole('huddle.startWorkday', { teamId, dateKey: today() }, outsider.jwt);
    expect(res.ok).toBe(false);
    await purgeUser('conv-outsider@test.dev');
  });
});

/** Close `workdayId` as if it had closed `hoursAgo` hours ago. */
async function closedHoursAgo(workdayId: string, hoursAgo: number) {
  const db = await getDb();
  await db
    .collection('huddleConversations')
    .updateOne(
      { _id: new ObjectId(workdayId) },
      { $set: { closedAt: new Date(Date.now() - hoursAgo * 3_600_000) } },
    );
}

async function setWindowHours(hours: number | null) {
  const db = await getDb();
  await db
    .collection('teams')
    .updateOne(
      { _id: new ObjectId(teamId) },
      hours === null
        ? { $unset: { 'settings.huddleClosedWorkdayHours': '' } }
        : { $set: { 'settings.huddleClosedWorkdayHours': hours } },
    );
}

describe('which posts join the shift (#866)', () => {
  beforeEach(async () => {
    const db = await getDb();
    await db.collection('clockevents').deleteMany({ teamId });
  });
  afterAll(async () => {
    const db = await getDb();
    await db.collection('clockevents').deleteMany({ teamId });
  });

  const clockedInEvent = async () => {
    const clock = await wormhole<{ id: string }>('clock.start', { teamId }, authorJwt);
    expect(clock.ok).toBe(true);
    return clock.result.id;
  };

  it('a post into the open workday joins the shift', async () => {
    const eventId = await clockedInEvent();
    const res = await createPost();
    expect((await storedPost(res.result.id)).clockEventId).toBe(eventId);
  });

  it("a post into a closed standup doesn't: its clock lines would follow it into that thread", async () => {
    const old = await startedYesterday();
    await clockedInEvent();
    await startWorkday(today());
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    expect((await storedPost(res.result.id)).conversationId).toBe(old.result.id);
    expect((await storedPost(res.result.id)).clockEventId).toBeUndefined();
  });
});

describe("a shift's posts go to the standup open when they are posted (#957)", () => {
  const clockIn = () => wormhole<{ id: string }>('clock.start', { teamId }, authorJwt);
  const clockOut = () => wormhole('clock.stop', { teamId }, authorJwt);
  const setPlanRequired = async (value: boolean | null) => {
    const db = await getDb();
    await db
      .collection('teams')
      .updateOne(
        { _id: new ObjectId(teamId) },
        value === null
          ? { $unset: { 'settings.requirePlanForClock': '' } }
          : { $set: { 'settings.requirePlanForClock': value } },
      );
  };

  beforeEach(async () => {
    const db = await getDb();
    await db.collection('clockevents').deleteMany({ teamId });
    await setPlanRequired(false);
  });
  afterAll(async () => {
    const db = await getDb();
    await db.collection('clockevents').deleteMany({ teamId });
    await setPlanRequired(null);
  });

  /** Clock in during one standup (with a plan), then let an admin start the next. */
  async function standupAfterClockIn() {
    const before = await startedYesterday();
    const plan = await createPost({ content: { text: 'Plan', mentions: [] } });
    const shift = await wormhole<{ id: string }>(
      'clock.start',
      { teamId, planPostId: plan.result.id },
      authorJwt,
    );
    expect(shift.ok).toBe(true);
    const next = await startWorkday(today());
    expect(next.ok).toBe(true);
    return {
      eventId: shift.result.id,
      planId: plan.result.id,
      beforeId: before.result.id,
      nextId: next.result.id,
    };
  }

  it('records no standup on the clock event, nor returns one from clock.start', async () => {
    await startWorkday();
    const shift = await wormhole<{ id: string; conversationId?: string }>(
      'clock.start',
      { teamId },
      authorJwt,
    );
    expect(shift.result.conversationId).toBeUndefined();
    const db = await getDb();
    const event = await db
      .collection('clockevents')
      .findOne({ _id: new ObjectId(shift.result.id) });
    expect(event?.conversationId).toBeUndefined();
  });

  it('the plan stays in the standup it was posted to; a later post goes to the new one and joins the shift', async () => {
    const { eventId, planId, beforeId, nextId } = await standupAfterClockIn();
    expect((await storedPost(planId)).conversationId).toBe(beforeId);
    const post = await storedPost((await createPost()).result.id);
    expect(post.conversationId).toBe(nextId);
    expect(post.clockEventId).toBe(eventId);
    expect(post.sessionUpdate).toBe(true);
  });

  it('naming the closed standup posts there, outside the shift', async () => {
    const { beforeId } = await standupAfterClockIn();
    const post = await storedPost((await createPost({ conversationId: beforeId })).result.id);
    expect(post.conversationId).toBe(beforeId);
    expect(post.clockEventId).toBeUndefined();
  });

  it('the wrap-up after clock-out lands in the standup open then', async () => {
    const { eventId, nextId } = await standupAfterClockIn();
    expect((await clockOut()).ok).toBe(true);
    const wrapUp = await storedPost((await createPost({ clockEventId: eventId })).result.id);
    expect(wrapUp.conversationId).toBe(nextId);
  });

  it('clocking out and back in makes a new shift, still in the open standup', async () => {
    const { eventId, nextId } = await standupAfterClockIn();
    expect((await clockOut()).ok).toBe(true);
    const again = await clockIn();
    expect(again.ok).toBe(true);
    expect(again.result.id).not.toBe(eventId);
    expect(await openWorkdays()).toHaveLength(1);
    const post = await storedPost((await createPost()).result.id);
    expect(post.conversationId).toBe(nextId);
    expect(post.clockEventId).toBe(again.result.id);
  });
});

describe('posting to a closed workday (the team window)', () => {
  afterAll(() => setWindowHours(null));

  it("a workday that just closed still takes the composer's post, two weeks by default", async () => {
    const old = await startedYesterday();
    await startWorkday(today());
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    expect((await storedPost(res.result.id)).conversationId).toBe(old.result.id);
  });

  it('refuses a workday closed longer ago than the team allows', async () => {
    await setWindowHours(48);
    const old = await startedYesterday();
    await startWorkday(today());
    await closedHoursAgo(old.result.id, 72);
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(false);
    await setWindowHours(null);
  });

  it('takes it again when the team allows a week', async () => {
    await setWindowHours(168);
    const old = await startedYesterday();
    await startWorkday(today());
    await closedHoursAgo(old.result.id, 72);
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    await setWindowHours(null);
  });

  it('sends a server-side post to the open workday, whatever the window', async () => {
    const old = await startedYesterday();
    const open = await startWorkday(today());
    const res = await createPost();
    expect((await storedPost(res.result.id)).conversationId).toBe(open.result.id);
    expect(open.result.id).not.toBe(old.result.id);
  });
});

describe('posting to a named conversation', () => {
  it('the composer is refused a workday closed past the window (R5)', async () => {
    const old = await startedYesterday();
    await startWorkday(today());
    await closedHoursAgo(old.result.id, 24 * 20);
    const res = await fetch(`${METEOR_URL}/api/huddle_createPost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authorJwt}` },
      body: JSON.stringify({
        teamId,
        content: { text: 'Late', mentions: [] },
        postDate: today(),
        conversationId: old.result.id,
      }),
    });
    expect(res.ok).toBe(false);
    // REST carries the error code; the client then refetches the conversation
    // list to find the open workday (R22). Meteor.Error details don't reach REST.
    expect(((await res.json()) as { error?: string }).error).toBe('conversation-closed');
    const db = await getDb();
    expect(await db.collection('huddlePosts').countDocuments({ teamId })).toBe(0);
  });

  it('posts into the open workday it names', async () => {
    const current = await startWorkday();
    const res = await createPost({ conversationId: current.result.id });
    expect((await storedPost(res.result.id)).conversationId).toBe(current.result.id);
  });

  it("refuses another team's conversation or a malformed id", async () => {
    const db = await getDb();
    const foreign = new ObjectId();
    await db.collection('huddleConversations').insertOne({
      _id: foreign,
      teamId: new ObjectId().toHexString(),
      kind: 'workday',
      open: true,
      dateKey: today(),
      closedAt: null,
    });
    expect((await createPost({ conversationId: foreign.toHexString() })).ok).toBe(false);
    expect((await createPost({ conversationId: 'nope' })).ok).toBe(false);
    await db.collection('huddleConversations').deleteOne({ _id: foreign });
  });

  it('a wrap-up still lands on a plan in a closed workday (row 9)', async () => {
    const old = await startedYesterday();
    const plan = await createPost({ conversationId: old.result.id });
    await startWorkday(today());
    const res = await wormhole(
      'huddle.updatePost',
      {
        postId: plan.result.id,
        content: { text: 'Plan\n\nWrap-up: done', mentions: [] },
        wrapUp: true,
      },
      authorJwt,
    );
    expect(res.ok).toBe(true);
    const stored = await storedPost(plan.result.id);
    expect(stored.conversationId).toBe(old.result.id);
    expect(stored.wrapUpAt).toBeTruthy();
  });
});

describe('scheduled posts', () => {
  it('join the workday open at delivery, not the one open when scheduled (rows 13, 15; R11)', async () => {
    await startedYesterday();
    const deliverAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const scheduled = await createPost({ deliverAt });
    expect(scheduled.ok).toBe(true);
    expect((await storedPost(scheduled.result.id)).conversationId).toBeUndefined();

    const current = await startWorkday(today());
    const sent = await wormhole(
      'huddle.sendScheduledNow',
      { postId: scheduled.result.id },
      authorJwt,
    );
    expect(sent.ok).toBe(true);
    const delivered = await storedPost(scheduled.result.id);
    expect(delivered.deliveredAt).toBeTruthy();
    expect(delivered.conversationId).toBe(current.result.id);
  });
});

describe('undoing a standup just started (#967)', () => {
  const undo = (conversationId: string) =>
    wormhole<{ id: string; undone: boolean }>('huddle.undoStart', { conversationId }, authorJwt);
  const standup = async (id: string) => {
    const db = await getDb();
    return db.collection('huddleConversations').findOne({ _id: new ObjectId(id) });
  };

  it('reopens the standup the start closed, as it was, and removes the new one', async () => {
    const previous = await startedYesterday();
    const before = await standup(previous.result.id);
    const started = await startWorkday();
    expect(started.result).toMatchObject({ undoWindowMs: 15_000 });
    expect((await standup(previous.result.id))?.open).toBeUndefined();

    expect((await undo(started.result.id)).ok).toBe(true);

    expect(await standup(started.result.id)).toBeNull();
    const reopened = await standup(previous.result.id);
    expect(reopened).toMatchObject({ open: true, closedAt: null, startedBy: before!.startedBy });
    expect(reopened!.startedAt).toEqual(before!.startedAt);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('reopens the standup another start had just closed when this one opens the replacement', async () => {
    const previous = await startedYesterday();
    const db = await getDb();
    // Another start closed it and has not yet opened its own.
    await db
      .collection('huddleConversations')
      .updateOne(
        { _id: new ObjectId(previous.result.id) },
        { $set: { closedAt: new Date() }, $unset: { open: '' } },
      );
    const started = await startWorkday();
    expect(await standup(started.result.id)).toMatchObject({
      replacesId: new ObjectId(previous.result.id),
    });

    expect((await undo(started.result.id)).ok).toBe(true);
    expect(await standup(previous.result.id)).toMatchObject({ open: true, closedAt: null });
  });

  it('undoes the first standup of a team, leaving none open', async () => {
    const started = await startWorkday();
    expect((await undo(started.result.id)).ok).toBe(true);
    expect(await openWorkdays()).toHaveLength(0);
  });

  it('refuses once someone has posted, and the start stands with one live standup', async () => {
    const previous = await startedYesterday();
    const started = await startWorkday();
    await createPost({ conversationId: started.result.id });

    const res = await undo(started.result.id);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('already posted');
    expect(await standup(started.result.id)).toMatchObject({ open: true });
    expect((await standup(previous.result.id))?.open).toBeUndefined();
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('does nothing if a newer standup has taken its place, or on a second undo', async () => {
    const previous = await startedYesterday();
    const started = await startWorkday();
    const db = await getDb();
    // The state a newer start leaves: this standup closed, another open.
    await db
      .collection('huddleConversations')
      .updateOne(
        { _id: new ObjectId(started.result.id) },
        { $set: { closedAt: new Date() }, $unset: { open: '' } },
      );
    await db.collection('huddleConversations').insertOne({
      teamId,
      kind: 'workday',
      dateKey: today(),
      open: true,
      closedAt: null,
      startedAt: new Date(),
      startedBy: authorUserId,
      createdAt: new Date(),
    });

    const res = await undo(started.result.id);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('newer standup');
    expect(await standup(started.result.id)).not.toBeNull();
    expect((await standup(previous.result.id))?.open).toBeUndefined();
    expect(await openWorkdays()).toHaveLength(1);

    await db.collection('huddleConversations').deleteMany({ teamId, kind: 'workday', open: true });
    const fresh = await startWorkday();
    expect((await undo(fresh.result.id)).ok).toBe(true);
    expect((await undo(fresh.result.id)).error).toContain('Already undone');
  });

  it('is only for the person who started it, and only for a short while', async () => {
    const started = await startWorkday();
    const db = await getDb();
    const id = new ObjectId(started.result.id);

    await db
      .collection('huddleConversations')
      .updateOne({ _id: id }, { $set: { startedBy: 'someone-else' } });
    expect((await undo(started.result.id)).ok).toBe(false);

    await db
      .collection('huddleConversations')
      .updateOne(
        { _id: id },
        { $set: { startedBy: authorUserId, startedAt: new Date(Date.now() - 60_000) } },
      );
    const late = await undo(started.result.id);
    expect(late.ok).toBe(false);
    expect(late.error).toContain('Too late');
    expect(await standup(started.result.id)).not.toBeNull();
  });

  it('cannot be undone once the team has been told', async () => {
    const started = await startWorkday();
    const db = await getDb();
    await announceNow(started.result.id);
    let row = await standup(started.result.id);
    for (let i = 0; i < 50 && !row?.announcedAt; i++) {
      await new Promise((r) => setTimeout(r, 200));
      row = await standup(started.result.id);
    }
    expect(row?.announcedAt).toBeTruthy();

    const res = await undo(started.result.id);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Too late');
    expect(
      await db
        .collection('huddleConversations')
        .countDocuments({ _id: new ObjectId(started.result.id), open: true }),
    ).toBe(1);
  });

  it('holds the announcement until the window is over, and drops it for an undone standup', async () => {
    const db = await getDb();
    const held = (id: string) =>
      db
        .collection('agendajobs')
        .countDocuments({ name: 'standup-announce', 'data.conversationId': id });
    const started = await startWorkday();
    expect(await held(started.result.id)).toBe(1);
    expect((await undo(started.result.id)).ok).toBe(true);
    expect(await held(started.result.id)).toBe(0);
  });
});
