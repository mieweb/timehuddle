/** Exercise the rollover against real Mongo transactions without waiting for Agenda (#998). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from 'mongodb';
import { closeDb, getDb, ObjectId } from './helpers';
import {
  currentWorkday,
  ensureConversationIndexes,
  hasStandupOn,
  startScheduledStandup,
  startWorkday,
  undoStart,
} from '../server/conversations';
import { notifyStandupStarted } from '../server/notify-core';

// Keep due fixtures out of the live scheduler's collection, including on restart.
let db: Db;
const prefix = `test_${new ObjectId()}_`;
const collection = (name: string) => db.collection(prefix + name);
vi.mock('../server/collections', () => ({ rawDb: () => ({ client: db.client, collection }) }));
vi.mock('meteor/meteor', () => ({ Meteor: { methods() {}, publish() {}, startup() {} } }));
vi.mock('../server/auth-bridge', () => ({}));
vi.mock('../server/permissions', () => ({}));
vi.mock('../server/settings', () => ({}));
vi.mock('../server/notify-core', () => ({ notifyStandupStarted: vi.fn() }));

const team = {
  _id: new ObjectId(),
  admins: ['admin'],
  standupSchedule: { revision: 'original' },
  nextStandupAt: new Date(Date.now() - 60_000),
};
const teamId = String(team._id);
const today = new Date().toISOString().slice(0, 10);
const run = () => startScheduledStandup(team, today, 'UTC');
const rows = () => collection('huddleConversations');

beforeAll(async () => {
  db = await getDb();
  await ensureConversationIndexes();
});
beforeEach(async () => {
  vi.clearAllMocks();
  await rows().deleteMany({});
  await collection('teams').replaceOne({ _id: team._id }, team, { upsert: true });
});
afterAll(async () => {
  for (const name of ['huddleConversations', 'huddleConversationLabels', 'teams']) {
    await collection(name).drop();
  }
  await closeDb();
});

describe('scheduled standup rollover', () => {
  it('uses the manual start instant in the team zone, including closed starts', async () => {
    await rows().insertOne({
      teamId,
      kind: 'workday',
      dateKey: '2026-11-01',
      startedBy: 'admin',
      startedAt: new Date('2026-11-01T03:59:59Z'),
      closedAt: new Date('2026-11-01T08:00:00Z'),
    });
    expect(await hasStandupOn(teamId, '2026-10-31', 'America/New_York')).toBe(true);
    expect(await hasStandupOn(teamId, '2026-11-01', 'America/New_York')).toBe(false);
  });

  it('keeps the scheduled date and checks the start in an edited time zone', async () => {
    await rows().insertOne({
      teamId,
      kind: 'workday',
      dateKey: '2026-10-31',
      scheduled: true,
      startedBy: null,
      startedAt: new Date('2026-11-01T03:59:59Z'),
    });
    expect(await hasStandupOn(teamId, '2026-10-31', 'UTC')).toBe(true);
    expect(await hasStandupOn(teamId, '2026-11-01', 'UTC')).toBe(true);
    expect(await hasStandupOn(teamId, '2026-11-02', 'UTC')).toBe(false);
  });

  it('replaces the auto-opened workday once, even with concurrent workers and a manual retry', async () => {
    const first = await currentWorkday(teamId);
    expect(await hasStandupOn(teamId, today, 'UTC')).toBe(false);
    await Promise.all([run(), run(), run()]);
    const live = await currentWorkday(teamId);
    const closed = await rows().findOne({ _id: first._id });
    expect(closed?.closedAt).toEqual(live.startedAt);
    expect(live).toMatchObject({ dateKey: today, scheduled: true, startedBy: null, open: true });
    expect(await hasStandupOn(teamId, today, 'UTC')).toBe(true);
    const press = await startWorkday('admin', team, today);
    expect(press.started).toBe(false);
    expect(press.workday._id).toEqual(live._id);
    expect(await rows().countDocuments()).toBe(2);
    expect(notifyStandupStarted).toHaveBeenCalledExactlyOnceWith(team, null, live);
  });

  it('skips a manual start until it is undone', async () => {
    const { workday } = await startWorkday('admin', team, today);
    await run();
    expect(await rows().countDocuments()).toBe(1);
    expect(notifyStandupStarted).not.toHaveBeenCalled();
    await undoStart('admin', workday._id.toHexString());
    await run();
    expect(await rows().countDocuments({ scheduled: true, open: true })).toBe(1);
    expect(notifyStandupStarted).toHaveBeenCalledOnce();
  });

  it('ignores stale jobs when a revision or the due instant has changed', async () => {
    await collection('teams').updateOne(
      { _id: team._id },
      { $set: { 'standupSchedule.revision': 'edited' } },
    );
    await run();
    await collection('teams').replaceOne(
      { _id: team._id },
      { ...team, nextStandupAt: new Date(Date.now() + 60_000) },
    );
    await run();
    expect(await rows().countDocuments()).toBe(0);
    expect(notifyStandupStarted).not.toHaveBeenCalled();
  });

  it('finishes an interrupted announcement once, then leaves later manual starts alone', async () => {
    await rows().insertOne({
      teamId,
      kind: 'workday',
      scheduled: true,
      dateKey: today,
      open: true,
      startedBy: null,
      startedAt: new Date(Date.now() - 120_000),
    });
    await Promise.all([run(), run()]);
    expect(notifyStandupStarted).toHaveBeenCalledOnce();
    const extra = await startWorkday('admin', team, today);
    expect(extra.started).toBe(true);
    await run();
    expect((await currentWorkday(teamId))._id).toEqual(extra.workday._id);
    expect(await rows().countDocuments({ scheduled: true })).toBe(1);
    expect(notifyStandupStarted).toHaveBeenCalledOnce();
  });

  it('keeps one winner when manual and scheduled starts race', async () => {
    const [manual] = await Promise.all([startWorkday('admin', team, today), run()]);
    const live = await currentWorkday(teamId);
    expect(manual.workday._id).toEqual(live._id);
    expect(await rows().countDocuments()).toBe(1);
    expect(notifyStandupStarted).toHaveBeenCalledTimes(manual.started ? 0 : 1);
  });

  it('allows an extra manual start behind the schedule’s local date after the guard', async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    await rows().insertOne({
      teamId,
      kind: 'workday',
      scheduled: true,
      dateKey: tomorrow,
      open: true,
      startedBy: null,
      startedAt: new Date(Date.now() - 120_000),
    });
    const extra = await startWorkday('admin', team, today);
    expect(extra.started).toBe(true);
    expect(await currentWorkday(teamId)).toMatchObject({ dateKey: today, startedBy: 'admin' });
  });
});
