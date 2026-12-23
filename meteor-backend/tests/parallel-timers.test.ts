/**
 * Parallel ticket timers (#981) — wormhole REST tests.
 *
 * With the organization's `parallelTimers` setting on, starting a ticket keeps
 * the others running, a break stops and resumes every one of them, and
 * clock-out closes them all. With it off, starting a ticket still switches.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const USER = {
  name: 'Parallel Timer User',
  email: 'wh-parallel-timers@test.dev',
  password: 'Password1!',
};
const CODE = 'WHPARTMR';

let jwt: string;
let userId: string;
let orgId: ObjectId;
let teamId: string;
const ticketIds: string[] = [];

type Session = { id: string; workItemId: string };

async function start(ticketId: string) {
  const res = await wormhole<{ entry: { id: string }; session: Session }>(
    'timers.createEntry',
    { ticketId, date: new Date().toISOString().split('T')[0], startNow: true, notifyAdmins: false },
    jwt,
  );
  expect(res.ok).toBe(true);
  return res.result.session;
}

async function running() {
  const res = await wormhole<{ session: Session | null; sessions: Session[]; parallel: boolean }>(
    'timers.getRunning',
    {},
    jwt,
  );
  expect(res.ok).toBe(true);
  return res.result;
}

async function setParallel(on: boolean) {
  const db = await getDb();
  await db
    .collection('organizations')
    .updateOne({ _id: orgId }, { $set: { 'settings.parallelTimers': on } });
}

beforeAll(async () => {
  await purgeUser(USER.email);
  jwt = (await createUserAndGetJwt(USER)).jwt;
  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);

  orgId = new ObjectId();
  await db.collection('organizations').insertOne({
    _id: orgId,
    name: 'WH Parallel Timers Org',
    slug: 'wh-parallel-timers-org',
    settings: {},
    createdAt: new Date(),
  });
  const team = {
    _id: new ObjectId(),
    orgId: orgId.toHexString(),
    name: 'WH Parallel Timers Team',
    members: [userId],
    admins: [userId],
    code: CODE,
    isPersonal: false,
    settings: { requirePlanForClock: false },
    createdAt: new Date(),
  };
  await db.collection('teams').insertOne(team);
  teamId = team._id.toHexString();

  for (const title of ['Parallel A', 'Parallel B']) {
    const ticket = {
      _id: new ObjectId(),
      teamId,
      title,
      status: 'open',
      priority: 'medium',
      createdBy: userId,
      assignedTo: userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('tickets').insertOne(ticket);
    ticketIds.push(ticket._id.toHexString());
  }
});

afterEach(async () => {
  await wormhole('clock.stop', { teamId }, jwt);
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('organizations').deleteOne({ _id: orgId });
  await db.collection('teams').deleteMany({ code: CODE });
  await db.collection('tickets').deleteMany({ teamId });
  await db.collection('workitems').deleteMany({ userId });
  await db.collection('timers').deleteMany({ userId });
  await db.collection('clockevents').deleteMany({ teamId });
  await purgeUser(USER.email);
  await closeDb();
});

describe('parallel timers on', () => {
  it('keeps every timer running, through a break, until clock-out', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);

    const a = await start(ticketIds[0]);
    const b = await start(ticketIds[1]);
    // Starting a ticket already running gives back its session.
    expect((await start(ticketIds[0])).id).toBe(a.id);

    const before = await running();
    expect(before.sessions.map((s) => s.id)).toEqual([b.id, a.id]);
    expect(before.session?.id).toBe(b.id);
    expect(before.parallel).toBe(true);

    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
    expect((await running()).sessions).toEqual([]);

    expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    const resumed = await running();
    expect(resumed.sessions.map((s) => s.workItemId).sort()).toEqual(
      [a.workItemId, b.workItemId].sort(),
    );

    expect((await wormhole('clock.stop', { teamId }, jwt)).ok).toBe(true);
    expect((await running()).sessions).toEqual([]);
  });

  it('gives back one timer when two devices start the same ticket at once', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const [first, second] = await Promise.all([start(ticketIds[1]), start(ticketIds[1])]);
    expect(first.id).toBe(second.id);
    expect((await running()).sessions.map((s) => s.id)).toEqual([first.id]);
    expect((await wormhole('clock.stop', { teamId }, jwt)).ok).toBe(true);
  });

  it('gives back a ticket’s timer still running from an earlier day', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const a = await start(ticketIds[0]);
    // Past midnight: the running timer's work item is yesterday's.
    const db = await getDb();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .collection('workitems')
      .updateOne({ _id: new ObjectId(a.workItemId) }, { $set: { date: yesterday } });

    expect((await start(ticketIds[0])).id).toBe(a.id);
    expect((await running()).sessions.map((s) => s.id)).toEqual([a.id]);
    expect((await wormhole('clock.stop', { teamId }, jwt)).ok).toBe(true);
  });
});

describe('parallel timers off', () => {
  it('switches: starting a ticket stops the one running', async () => {
    await setParallel(false);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);

    await start(ticketIds[0]);
    const b = await start(ticketIds[1]);

    const now = await running();
    expect(now.sessions.map((s) => s.id)).toEqual([b.id]);
    expect(now.parallel).toBe(false);
  });
});

describe('Work week totals', () => {
  it('count the time of timers that ran side by side once', async () => {
    const db = await getDb();
    const date = '2026-01-05';
    await db.collection('timers').deleteMany({ userId });
    const at = Date.UTC(2026, 0, 5, 9);
    await db.collection('timers').insertMany([
      {
        userId,
        workItemId: 'w1',
        date,
        startTime: at,
        endTime: at + 600_000,
        durationSeconds: 600,
      },
      // Edited down to five minutes after it ran: its duration is what counts.
      {
        userId,
        workItemId: 'w2',
        date,
        startTime: at + 300_000,
        endTime: at + 1_200_000,
        durationSeconds: 300,
      },
    ]);

    const res = await wormhole<{ days: { date: string; totalSeconds: number }[] }>(
      'timers.getWeek',
      { date },
      jwt,
    );
    expect(res.ok).toBe(true);
    expect(res.result.days[0]).toEqual({ date, totalSeconds: 600 });
  });
});
