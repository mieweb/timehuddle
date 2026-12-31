/** Standup settings over Wormhole with real Agenda jobs and a replica set (#998). */
import { nextStarts, type StandupSchedule } from '@timehuddle/standup-schedule';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { closeDb, createUserAndGetJwt, getDb, ObjectId, purgeUser, wormhole } from './helpers';

type State = { canManage: boolean; schedule: StandupSchedule | null; serverNow: string };
const _id = new ObjectId();
const teamId = String(_id);
const adminEmail = 'standup-admin@test.dev';
const memberEmail = 'standup-member@test.dev';
let admin: Awaited<ReturnType<typeof createUserAndGetJwt>>;
let member: typeof admin;
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const rule = {
  rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR',
  startDate: day(7),
  time: '09:00',
  timeZone: 'America/New_York',
};
const job = { name: 'standup-start', 'data.teamId': teamId };
const read = (jwt: string) => wormhole<State>('huddle.standupSchedule.get', { teamId }, jwt);
const change = (params: Record<string, unknown>, jwt = admin.jwt) =>
  wormhole<State>('huddle.standupSchedule.update', { teamId, revision: null, ...params }, jwt);
async function save(fields = {}) {
  const response = await change({ action: 'save', rule: { ...rule, ...fields } });
  expect(response.ok, response.error).toBe(true);
  return response.result.schedule!;
}

beforeAll(async () => {
  await purgeUser(adminEmail);
  await purgeUser(memberEmail);
  admin = await createUserAndGetJwt({
    name: 'Schedule Admin',
    email: adminEmail,
    password: 'Password1!',
  });
  member = await createUserAndGetJwt({
    name: 'Schedule Member',
    email: memberEmail,
    password: 'Password1!',
  });
});

async function clean() {
  const db = await getDb();
  await db.collection('teams').deleteOne({ _id });
  await db.collection('agendajobs').deleteMany({ 'data.teamId': teamId });
  await db.collection('huddleConversations').deleteMany({ teamId });
  await db.collection('huddlePosts').deleteMany({ teamId });
  await db.collection('notifications').deleteMany({ 'data.teamId': teamId });
  await db.collection('notificationPrefs').deleteMany({ userId: member.userId });
}

beforeEach(async () => {
  await clean();
  const db = await getDb();
  await db.collection('teams').insertOne({
    _id,
    name: 'Standup crew',
    code: 'SCHEDULE',
    admins: [admin.userId],
    members: [admin.userId, member.userId],
    isPersonal: false,
    createdAt: new Date(),
  });
});

afterAll(async () => {
  await clean();
  await purgeUser(adminEmail);
  await purgeUser(memberEmail);
  await closeDb();
});

it('starts off, limits reads to members, and checks Start Standup permission on every write', async () => {
  expect((await read(admin.jwt)).result).toMatchObject({ schedule: null, canManage: true });
  const schedule = await save();
  expect((await read(member.jwt)).result).toMatchObject({ schedule, canManage: false });
  for (const action of ['save', 'pause', 'resume', 'disable', 'skip']) {
    const result = await change({ action, revision: schedule.revision, rule }, member.jwt);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Only people who can start/);
  }
  const db = await getDb();
  await db.collection('teams').updateOne({ _id }, { $set: { admins: [] } });
  expect((await change({ action: 'pause', revision: schedule.revision }, member.jwt)).ok).toBe(
    true,
  );
  await db.collection('teams').updateOne({ _id }, { $set: { members: [admin.userId] } });
  expect((await read(member.jwt)).ok).toBe(false);
});

it('rejects invalid rules, times, zones, and reversed dates without scheduling anything', async () => {
  for (const fields of [
    { rrule: 'FREQ=WEEKLY;BYDAY=' },
    { rrule: 'FREQ=WEEKLY;INTERVAL=0;BYDAY=TU' },
    { rrule: 'FREQ=MONTHLY' },
    { rrule: 'FREQ=MONTHLY;BYMONTHDAY=32' },
    { rrule: 'FREQ=MONTHLY;INTERVAL=3;BYDAY=0MO' },
    { time: '24:00' },
    { timeZone: 'Unknown/Test' },
    { endDate: day(6) },
  ]) {
    expect((await change({ action: 'save', rule: { ...rule, ...fields } })).ok).toBe(false);
  }
  expect((await read(admin.jwt)).result.schedule).toBeNull();
  expect(await (await getDb()).collection('agendajobs').countDocuments(job)).toBe(0);
});

it('keeps one job, binds skips to instants, and rejects stale edits through pause, resume and disable', async () => {
  const db = await getDb();
  const queued = async () =>
    (await db.collection('agendajobs').find(job).toArray()).map((j) => j.nextRunAt);
  const schedule = await save();
  const [first, second] = nextStarts(schedule, new Date());
  expect(await queued()).toEqual([first]);
  const skip = { action: 'skip', revision: schedule.revision, occurrence: first.toISOString() };
  expect((await change({ ...skip, occurrence: second.toISOString() })).ok).toBe(false);
  const accepted = await change(skip);
  expect(accepted.ok, accepted.error).toBe(true);
  const skipped = accepted.result.schedule!;
  expect(await queued()).toEqual([second]);
  expect((await change(skip)).ok).toBe(false);
  const paused = (await change({ action: 'pause', revision: skipped.revision })).result.schedule!;
  expect(await queued()).toEqual([]);
  const edited = (
    await change({ action: 'save', revision: paused.revision, rule: { ...rule, endDate: day(50) } })
  ).result.schedule!;
  expect(edited.paused).toBe(true);
  expect(await queued()).toEqual([]);
  const resumed = (await change({ action: 'resume', revision: edited.revision })).result.schedule!;
  expect(resumed).toMatchObject({ ...rule, paused: false, skipped: [first.toISOString()] });
  expect(await queued()).toEqual([second]);
  const off = await change({ action: 'disable', revision: resumed.revision });
  expect(off.result.schedule).toBeNull();
  expect(await queued()).toEqual([]);
  expect(await db.collection('huddleConversations').countDocuments({ teamId })).toBe(0);
});

it('allows just one edit from a revision, including two admins enabling scheduling at once', async () => {
  const results = await Promise.all(
    ['08:00', '10:00'].map((time) => change({ action: 'save', rule: { ...rule, time } })),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(await (await getDb()).collection('agendajobs').countDocuments(job)).toBe(1);
});

// Move the saved pointer back to simulate downtime. Wake the real job without
// waiting for a clock boundary or exposing a client-controlled server clock.
async function overdue(fields = {}, skipNext = false) {
  const db = await getDb();
  const prior = day(-3);
  const schedule = await save({
    rrule: 'FREQ=DAILY',
    time: '00:00',
    timeZone: 'UTC',
    startDate: prior,
  });
  const due = new Date(prior + 'T00:00:00Z');
  await db.collection('teams').updateOne(
    { _id },
    {
      $set: {
        nextStandupAt: due,
        standupSchedule: { ...schedule, activeFrom: day(-4) + 'T00:00:00.000Z', ...fields },
      },
    },
  );
  if (skipNext) {
    const response = await change({
      action: 'skip',
      revision: schedule.revision,
      occurrence: day(1) + 'T00:00:00.000Z',
    });
    expect(response.ok, response.error).toBe(true);
  } else {
    await db.collection('agendajobs').updateOne(job, {
      $set: { 'data.dueAt': due.toISOString(), nextRunAt: new Date(), lockedAt: null },
    });
  }
  await expect
    .poll(async () => (await db.collection('teams').findOne({ _id }))?.nextStandupAt, {
      timeout: 10_000,
    })
    .not.toEqual(due);
}

it('catches up only today, notifies eligible members once, and directs new posts to that standup', async () => {
  const db = await getDb();
  await db.collection('notificationPrefs').insertOne({
    userId: member.userId,
    events: { standupStarted: { desktop: false, phone: false } },
  });
  await overdue();
  const starts = await db.collection('huddleConversations').find({ teamId }).toArray();
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({
    dateKey: day(0),
    open: true,
    scheduled: true,
    startedBy: null,
  });
  const notices = await db.collection('notifications').find({ 'data.teamId': teamId }).toArray();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    title: 'Standup started',
    userId: admin.userId,
    data: { type: 'standup-started' },
  });
  expect(notices[0].data.userId).toBeUndefined();
  const post = await wormhole<{ id: string }>(
    'huddle.createPost',
    { teamId, content: { text: 'After standup', mentions: [] } },
    member.jwt,
  );
  expect(post.ok).toBe(true);
  expect(
    (await db.collection('huddlePosts').findOne({ _id: new ObjectId(post.result.id) }))
      ?.conversationId,
  ).toBe(String(starts[0]._id));
  await expect
    .poll(async () =>
      db
        .collection('agendajobs')
        .countDocuments({ ...job, nextRunAt: new Date(day(1) + 'T00:00:00Z') }),
    )
    .toBe(1);
});

it('ignores missed dates when today is outside the schedule', async () => {
  await overdue({ endDate: day(-1) });
  const db = await getDb();
  expect(await db.collection('huddleConversations').countDocuments({ teamId })).toBe(0);
  expect(await db.collection('notifications').countDocuments({ 'data.teamId': teamId })).toBe(0);
  expect((await db.collection('teams').findOne({ _id }))?.nextStandupAt).toBeUndefined();
});

it('advances past a skipped day after downtime without opening a conversation', async () => {
  await overdue({ skipped: [day(0) + 'T00:00:00.000Z'] });
  const db = await getDb();
  expect(await db.collection('huddleConversations').countDocuments({ teamId })).toBe(0);
  expect((await db.collection('teams').findOne({ _id }))?.nextStandupAt).toEqual(
    new Date(day(1) + 'T00:00:00Z'),
  );
});

it('keeps today skipped when an admin skips tomorrow before recovery runs', async () => {
  await overdue({ skipped: [day(0) + 'T00:00:00.000Z'] }, true);
  const db = await getDb();
  expect(await db.collection('huddleConversations').countDocuments({ teamId })).toBe(0);
  expect((await db.collection('teams').findOne({ _id }))?.nextStandupAt).toEqual(
    new Date(day(2) + 'T00:00:00Z'),
  );
});

it('leaves a manual start in place during recovery and does not send a scheduled notice', async () => {
  const manual = await wormhole<{ id: string }>(
    'huddle.startWorkday',
    { teamId, dateKey: day(0) },
    admin.jwt,
  );
  expect(manual.ok).toBe(true);
  await overdue();
  const db = await getDb();
  const rows = await db.collection('huddleConversations').find({ teamId }).toArray();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    _id: new ObjectId(manual.result.id),
    open: true,
    startedBy: admin.userId,
  });
  expect(
    await db
      .collection('notifications')
      .countDocuments({ 'data.teamId': teamId, title: 'Standup started' }),
  ).toBe(0);
});

it('anchors a quarterly weekday to the start month, then edits it to the last day of each month', async () => {
  const db = await getDb();
  const year = new Date().getUTCFullYear() + 1;
  const firstMonday = (month: number) => {
    const first = new Date(Date.UTC(year, month, 1, 9));
    first.setUTCDate(1 + ((8 - first.getUTCDay()) % 7));
    return first;
  };
  const queued = async () => (await db.collection('agendajobs').findOne(job))?.nextRunAt;
  const quarterly = {
    rrule: 'FREQ=MONTHLY;INTERVAL=3;BYDAY=1MO',
    timeZone: 'UTC',
    time: '09:00',
    startDate: year + '-01-01',
  };
  const schedule = await save(quarterly);
  expect(await queued()).toEqual(firstMonday(0));
  const skip = await change({
    action: 'skip',
    revision: schedule.revision,
    occurrence: firstMonday(0).toISOString(),
  });
  expect(skip.ok, skip.error).toBe(true);
  expect(await queued()).toEqual(firstMonday(3));
  const monthly = await change({
    action: 'save',
    revision: skip.result.schedule!.revision,
    rule: { ...quarterly, rrule: 'FREQ=MONTHLY;BYMONTHDAY=-1', startDate: year + '-02-01' },
  });
  expect(monthly.ok, monthly.error).toBe(true);
  expect(await queued()).toEqual(new Date(Date.UTC(year, 2, 0, 9)));
  expect(await db.collection('agendajobs').countDocuments(job)).toBe(1);
});
