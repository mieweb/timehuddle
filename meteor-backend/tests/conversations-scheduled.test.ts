/** Exercise the rollover against real Mongo transactions without waiting for Agenda (#998). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection, type Db } from 'mongodb';
import { closeDb, getDb, ObjectId } from './helpers';
import {
  currentWorkday,
  ensureConversationIndexes,
  hasStandupOn,
  startScheduledStandup,
  startWorkday,
  undoStart,
} from '../server/conversations';
import { sendToUser } from '../server/push';
import { startStandupRecovery } from '../server/standup-job';
import '../server/standup-schedule';

// Keep due fixtures out of the live scheduler's collection, including on restart.
let db: Db;
const prefix = `test_${new ObjectId()}_`;
const collection = (name: string) => db.collection(prefix + name);
vi.mock('../server/collections', () => ({ rawDb: () => ({ client: db.client, collection }) }));
const methods = vi.hoisted(() => ({}) as Record<string, (change: object) => Promise<unknown>>);
vi.mock('meteor/meteor', () => ({
  Meteor: {
    methods: (handlers: object) => Object.assign(methods, handlers),
    Error,
    publish() {},
    startup() {},
  },
}));
vi.mock('meteor/mongo', async () => ({
  MongoInternals: { NpmModules: { mongodb: { module: await import('mongodb') } } },
}));
vi.mock('../server/auth-bridge', () => ({ requireIdentity: async () => ({ userId: 'admin' }) }));
vi.mock('../server/agenda', () => ({ getAgenda: () => ({ cancel: vi.fn() }) }));
vi.mock('../server/permissions', () => ({}));
vi.mock('../server/settings', () => ({}));
vi.mock('../server/activity-core', () => ({}));
vi.mock('../server/notification-prefs', () => ({ getPrefs: async () => null }));
vi.mock('../server/presence', () => ({ isViewingTeam: () => false }));
vi.mock('../server/push', () => ({ sendToUser: vi.fn(async () => {}), syncBadge: vi.fn() }));

const team = {
  _id: new ObjectId(),
  name: 'Standup crew',
  admins: ['admin'],
  standupSchedule: { revision: 'original' },
  nextStandupAt: new Date(Date.now() - 60_000),
};
const teamId = String(team._id);
const today = new Date().toISOString().slice(0, 10);
const run = () => startScheduledStandup(team, today, 'UTC');
const rows = () => collection('huddleConversations');
const notices = () => collection('notifications');

beforeAll(async () => {
  db = await getDb();
  await ensureConversationIndexes();
});
beforeEach(async () => {
  vi.clearAllMocks();
  await rows().deleteMany({});
  await notices().deleteMany({});
  await collection('teams').replaceOne({ _id: team._id }, team, { upsert: true });
});
afterAll(async () => {
  for (const name of [
    'huddleConversations',
    'huddleConversationLabels',
    'teams',
    'notifications',
  ]) {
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
    expect(await notices().countDocuments({ 'data.conversationId': String(live._id) })).toBe(1);
    expect(sendToUser).toHaveBeenCalledOnce();
  });

  it('skips a manual start until it is undone', async () => {
    const { workday } = await startWorkday('admin', team, today);
    await run();
    expect(await rows().countDocuments()).toBe(1);
    expect(sendToUser).not.toHaveBeenCalled();
    await undoStart('admin', workday._id.toHexString());
    await run();
    expect(await rows().countDocuments({ scheduled: true, open: true })).toBe(1);
    expect(sendToUser).toHaveBeenCalledOnce();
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
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it.each(['rollover', 'advance'])('rejects a skip that loses a race with %s', async (race) => {
    const due = new Date('2027-01-04T09:00:00Z');
    const schedule = {
      ...team.standupSchedule,
      rrule: 'FREQ=DAILY',
      startDate: '2027-01-04',
      endDate: '2027-01-04',
      time: '09:00',
      timeZone: 'UTC',
    };
    const original = { ...team, nextStandupAt: due, standupSchedule: schedule };
    await collection('teams').replaceOne({ _id: team._id }, original);
    // Validate just before the deadline, then let the worker commit between
    // reading the current schedule and writing the skip.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(due.getTime() - 1);
    const write = Collection.prototype.findOneAndUpdate;
    const delayed = vi
      .spyOn(Collection.prototype, 'findOneAndUpdate')
      .mockImplementationOnce(async function (this: Collection, ...args) {
        vi.setSystemTime(due);
        if (race === 'rollover') {
          await startScheduledStandup(original, schedule.startDate, schedule.timeZone);
        } else {
          await collection('teams').updateOne({ _id: team._id }, { $unset: { nextStandupAt: '' } });
        }
        return write.apply(this, args);
      });
    try {
      const skip = {
        teamId,
        action: 'skip',
        revision: schedule.revision,
        occurrence: due.toISOString(),
      };
      await expect(methods['huddle.standupSchedule.update'](skip)).rejects.toThrow('conflict');
      expect((await collection('teams').findOne({ _id: team._id }))?.standupSchedule).toEqual(
        schedule,
      );
      expect(await rows().countDocuments({ scheduled: true })).toBe(race === 'rollover' ? 1 : 0);
    } finally {
      delayed.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rolls back the announcement on a partial inbox failure and retries every recipient once', async () => {
    await collection('teams').updateOne(
      { _id: team._id },
      { $set: { members: ['admin', 'member'] } },
    );
    // Force the second write to fail after the first inbox row was inserted.
    const index = await notices().createIndex({ 'data.conversationId': 1 }, { unique: true });
    try {
      await expect(run()).rejects.toMatchObject({ code: 11000 });
      expect(await rows().countDocuments({ open: true, announcedAt: { $exists: false } })).toBe(1);
      expect(await notices().countDocuments()).toBe(0);
      expect(sendToUser).not.toHaveBeenCalled();
    } finally {
      await notices().dropIndex(index);
    }
    await Promise.all([run(), run(), run()]);
    await run();
    expect(await rows().countDocuments({ scheduled: true, announcedAt: { $exists: true } })).toBe(
      1,
    );
    const delivered = await notices().find().sort({ userId: 1 }).toArray();
    expect(delivered.map((doc) => doc.userId)).toEqual(['admin', 'member']);
    expect(sendToUser).toHaveBeenCalledTimes(2);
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
    expect(sendToUser).toHaveBeenCalledOnce();
    const extra = await startWorkday('admin', team, today);
    expect(extra.started).toBe(true);
    await run();
    expect((await currentWorkday(teamId))._id).toEqual(extra.workday._id);
    expect(await rows().countDocuments({ scheduled: true })).toBe(1);
    expect(sendToUser).toHaveBeenCalledOnce();
  });

  it('recovers a live announcement after midnight even if scheduling has since been disabled', async () => {
    const yesterday = new Date(Date.now() - 86_400_000);
    const prior = {
      teamId,
      kind: 'workday',
      scheduled: true,
      startedBy: null,
      startedAt: yesterday,
      dateKey: yesterday.toISOString().slice(0, 10),
    };
    const { insertedId } = await rows().insertOne({ ...prior, open: true });
    // Recovery must never announce a superseded standup.
    await rows().insertOne({ ...prior, dateKey: '2000-01-01', closedAt: yesterday });
    await collection('teams').updateOne(
      { _id: team._id },
      { $unset: { nextStandupAt: '', standupSchedule: '' } },
    );
    const agenda = { every: vi.fn() };
    await Promise.all([startStandupRecovery(agenda), startStandupRecovery(agenda)]);
    await startStandupRecovery(agenda);
    const delivered = await notices().find().toArray();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].data.conversationId).toBe(String(insertedId));
    expect(sendToUser).toHaveBeenCalledOnce();
    expect(await rows().countDocuments()).toBe(2);
  });

  it('keeps one winner when manual and scheduled starts race', async () => {
    const [manual] = await Promise.all([startWorkday('admin', team, today), run()]);
    const live = await currentWorkday(teamId);
    expect(manual.workday._id).toEqual(live._id);
    expect(await rows().countDocuments()).toBe(1);
    expect(sendToUser).toHaveBeenCalledTimes(manual.started ? 0 : 1);
  });

  it('keeps a shared clock boundary when a scheduled start wins between manual close and open', async () => {
    const yesterday = new Date(Date.now() - 86_400_000);
    const { insertedId } = await rows().insertOne({
      teamId,
      kind: 'workday',
      dateKey: yesterday.toISOString().slice(0, 10),
      startedBy: 'admin',
      startedAt: yesterday,
      open: true,
    });
    // The manual start has closed yesterday. Let the scheduler insert first
    // on a later clock tick so using its own "now" would leave a visible gap.
    const insert = Collection.prototype.insertOne;
    const paused = vi
      .spyOn(Collection.prototype, 'insertOne')
      .mockImplementationOnce(async function (this: Collection, doc, options) {
        const tick = Date.now();
        await vi.waitUntil(() => Date.now() > tick, { interval: 1 });
        await run();
        return insert.call(this, doc, options);
      });
    const manual = await startWorkday('admin', team, today).finally(() => paused.mockRestore());
    const old = await rows().findOne({ _id: insertedId });
    const live = await rows().findOne({ open: true });
    expect(manual.started).toBe(false);
    expect(live).toMatchObject({ _id: manual.workday._id, scheduled: true });
    expect(old?.closedAt).toEqual(live?.startedAt);
    expect(await rows().countDocuments()).toBe(2);
    expect(await rows().countDocuments({ open: true })).toBe(1);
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
