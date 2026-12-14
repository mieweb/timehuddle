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
  return wormhole<{ id: string; dateKey: string; startedBy: string | null; closedAt: string | null }>(
    'huddle.startWorkday',
    { teamId, dateKey },
    authorJwt,
  );
}

async function openWorkdays() {
  const db = await getDb();
  return db.collection('huddleConversations').find({ teamId, open: true }).toArray();
}

beforeAll(async () => {
  await purgeUser(AUTHOR.email);
  authorJwt = (await createUserAndGetJwt(AUTHOR)).jwt;
  const db = await getDb();
  authorUserId = String((await db.collection('users').findOne({ 'emails.address': AUTHOR.email }))!._id);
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
    expect(feed.result.posts.find((p) => p.id === res.result.id)?.conversationId).toBe(post.conversationId);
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
    expect(await db.collection('huddleConversations').countDocuments({ teamId, dateKey: today() })).toBe(1);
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
    const first = await startWorkday(shiftDay(today(), -1));
    const second = await startWorkday(today());
    expect(second.ok).toBe(true);
    expect(second.result.id).not.toBe(first.result.id);
    expect(second.result).toMatchObject({ dateKey: today(), startedBy: authorUserId, closedAt: null });

    const db = await getDb();
    const previous = await db.collection('huddleConversations').findOne({ _id: new ObjectId(first.result.id) });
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

  it('a later start the same day closes the standup and opens another (#957)', async () => {
    const first = await startWorkday();
    const db = await getDb();
    await db
      .collection('huddleConversations')
      .updateOne({ _id: new ObjectId(first.result.id) }, { $set: { startedAt: new Date(Date.now() - 120_000) } });
    const second = await startWorkday();
    expect(second.ok).toBe(true);
    expect(second.result.id).not.toBe(first.result.id);
    expect(second.result).toMatchObject({ dateKey: today(), startedBy: authorUserId, closedAt: null });
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('a start after a post opened the workday closes it at once: only a person\'s start is guarded (#957)', async () => {
    const opened = await createPost();
    const started = await startWorkday();
    expect(started.result.id).not.toBe((await storedPost(opened.result.id)).conversationId);
  });

  describe('clocking in starts the huddle', () => {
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

    it("the first clock-in of a new date closes the old workday, opens today's, and takes the plan with it", async () => {
      const previous = await startWorkday(shiftDay(today(), -1));
      // The plan is posted before the clock-in, into the workday open then.
      const plan = await createPost({ content: { text: 'Plan', mentions: [] } });
      expect((await storedPost(plan.result.id)).conversationId).toBe(previous.result.id);

      expect((await clockIn({ planPostId: plan.result.id })).ok).toBe(true);

      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ dateKey: today(), startedBy: authorUserId });
      expect(open[0]._id.toHexString()).not.toBe(previous.result.id);
      expect((await storedPost(plan.result.id)).conversationId).toBe(open[0]._id.toHexString());
    });

    it("a plan posted before a teammate's clock-in rolled the day over still moves into today's workday", async () => {
      const previous = await startWorkday(shiftDay(today(), -1));
      const plan = await createPost({ content: { text: 'Late plan', mentions: [] } });
      expect((await storedPost(plan.result.id)).conversationId).toBe(previous.result.id);
      // A teammate's clock-in starts today's workday first.
      const todays = await startWorkday(today());
      expect(todays.result.id).not.toBe(previous.result.id);

      expect((await clockIn({ planPostId: plan.result.id })).ok).toBe(true);
      expect((await storedPost(plan.result.id)).conversationId).toBe(todays.result.id);
      expect(await openWorkdays()).toHaveLength(1);
    });

    it('leaves a plan more than a day old in the workday it was posted in', async () => {
      const previous = await startWorkday(shiftDay(today(), -1));
      const plan = await createPost();
      const db = await getDb();
      await db
        .collection('huddlePosts')
        .updateOne({ _id: new ObjectId(plan.result.id) }, { $set: { createdAt: new Date(Date.now() - 3 * 864e5) } });
      await startWorkday(today());
      expect((await clockIn({ planPostId: plan.result.id })).ok).toBe(true);
      expect((await storedPost(plan.result.id)).conversationId).toBe(previous.result.id);
    });

    it('opens the first workday when none is open', async () => {
      expect((await clockIn()).ok).toBe(true);
      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0].dateKey).toBe(today());
    });

    it('later clock-ins the same day change nothing', async () => {
      await startWorkday(shiftDay(today(), -1));
      expect((await clockIn()).ok).toBe(true);
      const [first] = await openWorkdays();
      expect((await clockIn()).ok).toBe(true);
      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]._id.toHexString()).toBe(first._id.toHexString());
    });

    it('still clocks in, and starts nothing, with no date or a date it refuses', async () => {
      const previous = await startWorkday(shiftDay(today(), -1));
      expect((await clockIn({ dateKey: undefined })).ok).toBe(true);
      expect((await clockIn({ dateKey: '2099-01-01' })).ok).toBe(true);
      const open = await openWorkdays();
      expect(open).toHaveLength(1);
      expect(open[0]._id.toHexString()).toBe(previous.result.id);
    });
  });

  it('two people starting at the same moment end with one open workday (R1)', async () => {
    await startWorkday(shiftDay(today(), -1));
    const results = await Promise.all([startWorkday(), startWorkday(), startWorkday()]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(new Set(results.map((r) => r.result.id)).size).toBe(1);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('posts racing with no workday open end with one workday (R3)', async () => {
    const results = await Promise.all([createPost(), createPost(), createPost(), createPost()]);
    expect(results.every((r) => r.ok)).toBe(true);
    const ids = await Promise.all(results.map(async (r) => (await storedPost(r.result.id)).conversationId));
    expect(new Set(ids).size).toBe(1);
    expect(await openWorkdays()).toHaveLength(1);
  });

  it('posts racing a huddle start end in the old or the new workday, with one open (R2)', async () => {
    const old = await startWorkday(shiftDay(today(), -1));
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
      expect([old.result.id, started.result.id]).toContain((await storedPost(p.result.id)).conversationId);
    }
  });

  it("refuses a dateKey that isn't a nearby real date, or is before the open workday (R9)", async () => {
    await startWorkday(today());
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
      memberId = String((await db.collection('users').findOne({ 'emails.address': MEMBER.email }))!._id);
      orgId = new ObjectId();
      await db
        .collection('teams')
        .updateOne({ _id: new ObjectId(teamId) }, { $addToSet: { members: memberId }, $set: { orgId: orgId.toHexString() } });
    });
    afterEach(async () => {
      const db = await getDb();
      await db.collection('teams').updateOne({ _id: new ObjectId(teamId) }, { $set: { admins: [authorUserId] } });
      await db.collection('org_members').deleteMany({ orgId: orgId.toHexString() });
    });
    afterAll(async () => {
      const db = await getDb();
      await db
        .collection('teams')
        .updateOne({ _id: new ObjectId(teamId) }, { $pull: { members: memberId }, $unset: { orgId: '' } } as never);
      await purgeUser(MEMBER.email);
    });

    const memberStarts = () => wormhole<{ id: string }>('huddle.startWorkday', { teamId, dateKey: today() }, memberJwt);
    const memberCanStart = async () =>
      (await wormhole<{ canStartStandup: boolean }>('huddle.conversations.list', { teamId }, memberJwt)).result
        .canStartStandup;

    it('refuses a member who is not an admin, and tells the client', async () => {
      const res = await memberStarts();
      expect(res.ok).toBe(false);
      expect(await openWorkdays()).toHaveLength(0);
      expect(await memberCanStart()).toBe(false);
    });

    it('lets an org admin on the team start one', async () => {
      const db = await getDb();
      await db.collection('org_members').insertOne({ orgId: orgId.toHexString(), userId: memberId, role: 'admin' });
      expect((await memberStarts()).ok).toBe(true);
      expect(await memberCanStart()).toBe(true);
    });

    it('lets any member start one when the team has no admins', async () => {
      const db = await getDb();
      await db.collection('teams').updateOne({ _id: new ObjectId(teamId) }, { $set: { admins: [] } });
      expect((await memberStarts()).ok).toBe(true);
      expect(await memberCanStart()).toBe(true);
    });

    it('tells a team admin they can start one', async () => {
      const res = await wormhole<{ canStartStandup: boolean }>('huddle.conversations.list', { teamId }, authorJwt);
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
    .updateOne({ _id: new ObjectId(workdayId) }, { $set: { closedAt: new Date(Date.now() - hoursAgo * 3_600_000) } });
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
    // Today's workday opens with the clock-in, so the older one below is closed.
    const clock = await wormhole<{ id: string }>('clock.start', { teamId, dateKey: today() }, authorJwt);
    expect(clock.ok).toBe(true);
    return clock.result.id;
  };

  it('a post into the open workday joins the shift', async () => {
    const eventId = await clockedInEvent();
    const res = await createPost();
    expect((await storedPost(res.result.id)).clockEventId).toBe(eventId);
  });

  it("a post into an older workday doesn't: its clock lines would follow it into that thread", async () => {
    const old = await startWorkday(shiftDay(today(), -1));
    await clockedInEvent();
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    expect((await storedPost(res.result.id)).conversationId).toBe(old.result.id);
    expect((await storedPost(res.result.id)).clockEventId).toBeUndefined();
  });
});

describe('a shift stays in the workday it started in (#866)', () => {
  const clockIn = () =>
    wormhole<{ id: string }>('clock.start', { teamId, dateKey: today() }, authorJwt);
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

  /** Clock in, then let a teammate's clock-in open the next day's workday. */
  async function overnight() {
    const shift = await clockIn();
    expect(shift.ok).toBe(true);
    const [day] = await openWorkdays();
    const next = await startWorkday(shiftDay(today(), 1));
    expect(next.ok).toBe(true);
    return { eventId: shift.result.id, dayId: day._id.toHexString(), nextId: next.result.id };
  }

  it("returns the shift's workday from clock.start", async () => {
    const shift = await wormhole<{ id: string; conversationId?: string }>(
      'clock.start',
      { teamId, dateKey: today() },
      authorJwt,
    );
    const [day] = await openWorkdays();
    expect(shift.result.conversationId).toBe(day._id.toHexString());
  });

  it('records the workday on the clock event', async () => {
    const { eventId, dayId } = await overnight();
    const db = await getDb();
    const event = await db.collection('clockevents').findOne({ _id: new ObjectId(eventId) });
    expect(event?.conversationId).toBe(dayId);
  });

  it("a post typed while clocked in goes to the shift's workday, closed or not, and joins the shift", async () => {
    const { eventId, dayId } = await overnight();
    const post = await storedPost((await createPost()).result.id);
    expect(post.conversationId).toBe(dayId);
    expect(post.clockEventId).toBe(eventId);
    expect(post.sessionUpdate).toBe(true);
  });

  it('naming the new workday posts there, outside the shift', async () => {
    const { nextId } = await overnight();
    const post = await storedPost((await createPost({ conversationId: nextId })).result.id);
    expect(post.conversationId).toBe(nextId);
    expect(post.clockEventId).toBeUndefined();
  });

  it("the shift's wrap-up still lands in its workday after clock-out", async () => {
    const { eventId, dayId } = await overnight();
    expect((await clockOut()).ok).toBe(true);
    const wrapUp = await storedPost((await createPost({ clockEventId: eventId })).result.id);
    expect(wrapUp.conversationId).toBe(dayId);
  });

  it("clocking out and back in makes a new shift in the open workday", async () => {
    const { eventId, dayId, nextId } = await overnight();
    expect((await clockOut()).ok).toBe(true);
    // No shift is running: a typed post follows the open workday.
    expect((await storedPost((await createPost()).result.id)).conversationId).toBe(nextId);

    const again = await wormhole<{ id: string }>(
      'clock.start',
      { teamId, dateKey: shiftDay(today(), 1) },
      authorJwt,
    );
    expect(again.ok).toBe(true);
    expect(again.result.id).not.toBe(eventId);
    const db = await getDb();
    const event = await db.collection('clockevents').findOne({ _id: new ObjectId(again.result.id) });
    expect(event?.conversationId).toBe(nextId);
    expect(event?.conversationId).not.toBe(dayId);
    const post = await storedPost((await createPost()).result.id);
    expect(post.conversationId).toBe(nextId);
    expect(post.clockEventId).toBe(again.result.id);
  });
});

describe('posting to a closed workday (the team window)', () => {
  afterAll(() => setWindowHours(null));

  it('a workday that just closed still takes the composer\'s post, two weeks by default', async () => {
    const old = await startWorkday(shiftDay(today(), -1));
    await startWorkday(today());
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    expect((await storedPost(res.result.id)).conversationId).toBe(old.result.id);
  });

  it('refuses a workday closed longer ago than the team allows', async () => {
    await setWindowHours(48);
    const old = await startWorkday(shiftDay(today(), -1));
    await startWorkday(today());
    await closedHoursAgo(old.result.id, 72);
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(false);
    await setWindowHours(null);
  });

  it('takes it again when the team allows a week', async () => {
    await setWindowHours(168);
    const old = await startWorkday(shiftDay(today(), -1));
    await startWorkday(today());
    await closedHoursAgo(old.result.id, 72);
    const res = await createPost({ conversationId: old.result.id });
    expect(res.ok).toBe(true);
    await setWindowHours(null);
  });

  it('sends a server-side post to the open workday, whatever the window', async () => {
    const old = await startWorkday(shiftDay(today(), -1));
    const open = await startWorkday(today());
    const res = await createPost();
    expect((await storedPost(res.result.id)).conversationId).toBe(open.result.id);
    expect(open.result.id).not.toBe(old.result.id);
  });
});

describe('posting to a named conversation', () => {
  it('the composer is refused a workday closed past the window (R5)', async () => {
    const old = await startWorkday(shiftDay(today(), -1));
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
    const old = await startWorkday(shiftDay(today(), -1));
    const plan = await createPost({ conversationId: old.result.id });
    await startWorkday(today());
    const res = await wormhole(
      'huddle.updatePost',
      { postId: plan.result.id, content: { text: 'Plan\n\nWrap-up: done', mentions: [] }, wrapUp: true },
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
    await startWorkday(shiftDay(today(), -1));
    const deliverAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const scheduled = await createPost({ deliverAt });
    expect(scheduled.ok).toBe(true);
    expect((await storedPost(scheduled.result.id)).conversationId).toBeUndefined();

    const current = await startWorkday(today());
    const sent = await wormhole('huddle.sendScheduledNow', { postId: scheduled.result.id }, authorJwt);
    expect(sent.ok).toBe(true);
    const delivered = await storedPost(scheduled.result.id);
    expect(delivered.deliveredAt).toBeTruthy();
    expect(delivered.conversationId).toBe(current.result.id);
  });
});
