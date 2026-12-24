/**
 * The session time log (#981) — wormhole REST tests for `timeLog.*`.
 *
 * Sessions, breaks, work items and timers are written straight to the
 * database, so every time is known and the budget can be checked exactly.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const USER = { name: 'Time Log User', email: 'wh-time-log@test.dev', password: 'Password1!' };
const OTHER = {
  name: 'Time Log Other',
  email: 'wh-time-log-other@test.dev',
  password: 'Password1!',
};
const PR = 'https://github.com/mieweb/timehuddle/pull/981';
const MIN = 60_000;
const day = new Date(Date.now() - 24 * 60 * MIN);
const at = (h: number, m: number) =>
  Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m);
const date = new Date(at(0, 0)).toISOString().split('T')[0];

type Period = {
  start: number;
  end: number;
  final: boolean;
  interface: string;
  budget: number;
  workedMinutes: number;
  tickets: {
    key: string;
    title: string | null;
    timerSeconds: number;
    evenMinutes: number;
    github: { url: string }[];
  }[];
  entries: { key: string; minutes: number }[];
  savedAt: number | null;
};

let jwt: string;
let otherJwt: string;
let userId: string;
let teamId: string;
let ended: string;
let open: string;
const ticketIds: string[] = [];
const keys = () => ticketIds.map((id) => `huddle:${id}`);

async function addSession(startTime: number, endTime: number | null) {
  const db = await getDb();
  const { insertedId } = await db
    .collection('clockevents')
    .insertOne({
      userId,
      teamId,
      startTime,
      endTime,
      accumulatedTime: 0,
      createdAt: new Date(startTime),
    });
  return insertedId.toHexString();
}

async function addTimer(
  clockEventId: string,
  ticketId: string,
  startTime: number,
  endTime: number | null,
) {
  const db = await getDb();
  const { insertedId } = await db
    .collection('workitems')
    .insertOne({ userId, teamId, ticketId, date });
  await db.collection('timers').insertOne({
    workItemId: insertedId.toHexString(),
    userId,
    clockEventId,
    date,
    startTime,
    endTime,
    durationSeconds: endTime ? (endTime - startTime) / 1000 : null,
  });
}

beforeAll(async () => {
  await purgeUser(USER.email);
  await purgeUser(OTHER.email);
  jwt = (await createUserAndGetJwt(USER)).jwt;
  otherJwt = (await createUserAndGetJwt(OTHER)).jwt;
  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);
  const team = {
    _id: new ObjectId(),
    name: 'WH Time Log',
    members: [userId],
    admins: [userId],
    code: 'WHTIMELOG',
  };
  await db.collection('teams').insertOne(team);
  teamId = team._id.toHexString();
  for (const [title, description] of [
    ['Parallel timers', `Work: ${PR} and again ${PR}`],
    ['Session log', ''],
  ]) {
    const { insertedId } = await db
      .collection('tickets')
      .insertOne({
        teamId,
        title,
        description,
        status: 'open',
        createdBy: userId,
        createdAt: new Date(),
      });
    ticketIds.push(insertedId.toHexString());
  }

  // 8:12–4:47 with a 30-minute lunch: 8h 5m worked.
  ended = await addSession(at(8, 12), at(16, 47));
  await db.collection('clockbreaks').insertOne({
    clockEventId: ended,
    startTime: at(12, 0),
    endTime: at(12, 30),
    type: 'meal',
  });
  await addTimer(ended, ticketIds[0], at(8, 20), at(12, 0));
  await addTimer(ended, ticketIds[1], at(9, 0), at(16, 0));

  open = await addSession(Date.now() - 60 * MIN, null);
  await addTimer(open, ticketIds[0], Date.now() - 50 * MIN, null);
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('timelogs').deleteMany({ userId });
  await db.collection('timers').deleteMany({ userId });
  await db.collection('workitems').deleteMany({ userId });
  await db.collection('clockbreaks').deleteMany({ clockEventId: { $in: [ended, open] } });
  await db.collection('tickets').deleteMany({ teamId });
  await db.collection('teams').deleteMany({ code: 'WHTIMELOG' });
  await purgeUser(USER.email);
  await purgeUser(OTHER.email);
  await closeDb();
});

describe('timeLog.forPeriod', () => {
  it('shares an ended session’s worked time evenly across the tickets worked', async () => {
    const res = await wormhole<Period>('timeLog.forPeriod', { clockEventId: ended }, jwt);
    expect(res.ok).toBe(true);
    const period = res.result;
    expect(period).toMatchObject({
      start: at(8, 12),
      end: at(16, 47),
      final: true,
      interface: 'github',
    });
    expect(period.budget).toBe(485);
    expect(period.tickets.map((t) => t.key)).toEqual(keys());
    expect(period.tickets[0]).toMatchObject({ title: 'Parallel timers', timerSeconds: 220 * 60 });
    // Not a Redmine user: the GitHub card lists no linked work, so none is looked up.
    expect(period.tickets[0].github).toEqual([]);
    expect(period.entries.map((e) => e.minutes)).toEqual([243, 242]);
    expect(period.tickets.map((t) => t.evenMinutes)).toEqual([243, 242]);
    expect(period.savedAt).toBeNull();
  });

  it('has no final period while the session is open, and none for someone else', async () => {
    expect((await wormhole('timeLog.forPeriod', { clockEventId: open }, jwt)).ok).toBe(false);
    expect((await wormhole('timeLog.forPeriod', { clockEventId: ended }, otherJwt)).ok).toBe(false);
  });
});

describe('timeLog.save', () => {
  it('refuses entries over the budget or for tickets not worked', async () => {
    const [a, b] = keys();
    const over = await wormhole(
      'timeLog.save',
      {
        clockEventId: ended,
        entries: [
          { key: a, minutes: 300 },
          { key: b, minutes: 186 },
        ],
      },
      jwt,
    );
    expect(over.ok).toBe(false);
    const stranger = await wormhole(
      'timeLog.save',
      { clockEventId: ended, entries: [{ key: 'huddle:nope', minutes: 1 }] },
      jwt,
    );
    expect(stranger.ok).toBe(false);
    const githubOver = await wormhole(
      'timeLog.save',
      {
        clockEventId: ended,
        entries: [{ key: a, minutes: 10, github: [{ url: PR, minutes: 11 }] }],
      },
      jwt,
    );
    expect(githubOver.ok).toBe(false);
  });

  it('saves entries and reads them back', async () => {
    const [a, b] = keys();
    const entries = [
      { key: a, minutes: 300, github: [{ url: PR, minutes: 120 }] },
      { key: b, minutes: 185, github: [] },
    ];
    const saved = await wormhole<{ savedAt: number }>(
      'timeLog.save',
      { clockEventId: ended, entries },
      jwt,
    );
    expect(saved.ok).toBe(true);
    const period = (await wormhole<Period>('timeLog.forPeriod', { clockEventId: ended }, jwt))
      .result;
    expect(period.entries).toEqual(entries);
    expect(period.savedAt).toBe(saved.result.savedAt);
  });
});

describe('Send time so far: timeLog.cut and timeLog.cancelCut', () => {
  it('freezes a cut on the open session that can be read and dropped', async () => {
    const cut = await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId: open }, jwt);
    expect(cut.ok).toBe(true);
    const { cutAt } = cut.result;
    const period = (await wormhole<Period>('timeLog.forPeriod', { clockEventId: open, cutAt }, jwt))
      .result;
    expect(period).toMatchObject({ end: cutAt, final: false });
    expect(period.tickets.map((t) => t.key)).toEqual([keys()[0]]);
    expect(period.budget).toBe(60);

    const cancelled = await wormhole<{ cancelled: boolean }>(
      'timeLog.cancelCut',
      { clockEventId: open, cutAt },
      jwt,
    );
    expect(cancelled.result.cancelled).toBe(true);
    expect((await wormhole('timeLog.forPeriod', { clockEventId: open, cutAt }, jwt)).ok).toBe(
      false,
    );
  });

  it('can’t cut an ended session', async () => {
    expect((await wormhole('timeLog.cut', { clockEventId: ended }, jwt)).ok).toBe(false);
  });
});
