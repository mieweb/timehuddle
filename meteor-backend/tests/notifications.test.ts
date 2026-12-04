/**
 * Notifications — wormhole REST integration tests.
 *
 * Focus: notifications.testPush, and the read time saved on first read (#804)
 * Tests push notification creation and delivery.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createUserAndGetJwt,
  wormhole,
  getDb,
  closeDb,
  purgeUser,
  ObjectId,
} from './helpers';

const TEST_USER = { name: 'Push Test User', email: 'wh-push@test.dev', password: 'Password1!' };

let userJwt: string;
let userId: string;

beforeAll(async () => {
  await purgeUser(TEST_USER.email);
  const user = await createUserAndGetJwt(TEST_USER);
  userJwt = user.jwt;

  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': TEST_USER.email }))!._id);
}, 30000);

afterAll(async () => {
  await purgeUser(TEST_USER.email);
  await closeDb();
});

// ─── notifications.testPush ───────────────────────────────────────────────────

describe('notifications.testPush', () => {
  it('creates a test notification in the database', async () => {
    const db = await getDb();
    
    // Clear existing test notifications
    await db.collection('notifications').deleteMany({
      userId,
      title: 'Test Push',
    });

    // Call testPush
    const res = await wormhole<{ ok: boolean }>(
      'notifications.testPush',
      {},
      userJwt,
    );
    expect(res.ok).toBe(true);
    expect(res.result.ok).toBe(true);

    // Verify notification was created
    const notification = await db.collection('notifications').findOne({
      userId,
      title: 'Test Push',
      body: 'This is a test push notification',
    });
    expect(notification).toBeTruthy();
    expect(notification!.read).toBe(false);
    expect(notification!.data).toEqual({ type: 'test' });
    expect(notification!.createdAt).toBeInstanceOf(Date);
  });

  it('requires authentication', async () => {
    const res = await wormhole<{ ok: boolean }>(
      'notifications.testPush',
      {},
      'invalid-jwt-token',
    );
    expect(res.ok).toBe(false);
  });

  it('creates notification for the authenticated user only', async () => {
    const db = await getDb();
    
    // Clear existing test notifications for this user
    await db.collection('notifications').deleteMany({
      userId,
      title: 'Test Push',
    });

    // Call testPush
    await wormhole<{ ok: boolean }>(
      'notifications.testPush',
      {},
      userJwt,
    );

    // Count notifications with test title
    const count = await db.collection('notifications').countDocuments({
      userId,
      title: 'Test Push',
    });
    expect(count).toBe(1);

    // Verify it's for the correct user
    const notification = await db.collection('notifications').findOne({
      userId,
      title: 'Test Push',
    });
    expect(notification!.userId).toBe(userId);
  });

  it('can be called multiple times', async () => {
    const db = await getDb();
    
    // Clear existing
    await db.collection('notifications').deleteMany({
      userId,
      title: 'Test Push',
    });

    // Call twice
    await wormhole<{ ok: boolean }>('notifications.testPush', {}, userJwt);
    await wormhole<{ ok: boolean }>('notifications.testPush', {}, userJwt);

    // Should have 2 notifications
    const count = await db.collection('notifications').countDocuments({
      userId,
      title: 'Test Push',
    });
    expect(count).toBe(2);
  });
});

// ─── Read time (#804) ─────────────────────────────────────────────────────────

describe('notification read time', () => {
  const FIRST_READ = new Date('2026-11-01T16:49:00.000Z');

  // Inserts rows for the test user, cleared before each test that uses them.
  async function seed(rows: Array<{ title: string; read: boolean; readAt?: Date }>) {
    const db = await getDb();
    await db.collection('notifications').deleteMany({ userId, 'data.type': 'read-time-test' });
    const docs = rows.map((r) => ({
      ...r,
      _id: new ObjectId(),
      userId,
      body: '',
      data: { type: 'read-time-test' },
      createdAt: new Date(),
    }));
    await db.collection('notifications').insertMany(docs);
    return docs.map((d) => String(d._id));
  }
  const readAtOf = async (id: string) =>
    (await (await getDb()).collection('notifications').findOne({ _id: new ObjectId(id) }))!.readAt;

  it('markOneRead saves the first read time and keeps it when opened again', async () => {
    const [id] = await seed([{ title: 'unread', read: false }]);
    const first = await wormhole<{ readAt: string }>('notifications.markOneRead', { notificationId: id }, userJwt);
    const saved = await readAtOf(id);
    expect(saved).toBeInstanceOf(Date);
    expect(first.result.readAt).toBe(saved.toISOString());

    const again = await wormhole<{ readAt: string }>('notifications.markOneRead', { notificationId: id }, userJwt);
    expect(await readAtOf(id)).toEqual(saved);
    expect(again.result.readAt).toBe(saved.toISOString());
  });

  it('markOneRead returns the stored time for a row already read elsewhere, or null if none', async () => {
    const [readElsewhere, legacy] = await seed([
      { title: 'read on phone', read: true, readAt: FIRST_READ },
      { title: 'read before #804', read: true },
    ]);
    const a = await wormhole<{ readAt: string | null }>('notifications.markOneRead', { notificationId: readElsewhere }, userJwt);
    expect(a.result.readAt).toBe(FIRST_READ.toISOString());
    const b = await wormhole<{ readAt: string | null }>('notifications.markOneRead', { notificationId: legacy }, userJwt);
    expect(b.result.readAt).toBeNull();
    expect(await readAtOf(legacy)).toBeUndefined();
  });

  it('markAllRead stamps only unread rows', async () => {
    const [unread, readElsewhere, legacy] = await seed([
      { title: 'unread', read: false },
      { title: 'read on phone', read: true, readAt: FIRST_READ },
      { title: 'read before #804', read: true },
    ]);
    const res = await wormhole<{ readAt: string }>('notifications.markAllRead', {}, userJwt);
    expect((await readAtOf(unread)).toISOString()).toBe(res.result.readAt);
    expect(await readAtOf(readElsewhere)).toEqual(FIRST_READ);
    expect(await readAtOf(legacy)).toBeUndefined();
  });
});

// ─── markManyRead and unreadCount (#914) ──────────────────────────────────────

describe('notifications.markManyRead and unreadCount', () => {
  const OTHER_USER = { name: 'Other Reader', email: 'wh-other-reader@test.dev', password: 'Password1!' };
  const FIRST_READ = new Date('2026-11-01T16:49:00.000Z');
  let otherJwt: string;
  let otherId: string;

  beforeAll(async () => {
    await purgeUser(OTHER_USER.email);
    otherJwt = (await createUserAndGetJwt(OTHER_USER)).jwt;
    otherId = String(
      (await (await getDb()).collection('users').findOne({ 'emails.address': OTHER_USER.email }))!._id,
    );
  }, 30000);

  afterAll(() => purgeUser(OTHER_USER.email));

  async function seed(
    owner: string,
    rows: Array<{ read: boolean; readAt?: Date; teamId?: string }>,
  ) {
    const db = await getDb();
    await db.collection('notifications').deleteMany({ userId: owner, 'data.type': 'many-test' });
    const docs = rows.map(({ teamId, ...row }) => ({
      ...row,
      _id: new ObjectId(),
      userId: owner,
      title: 'many',
      body: '',
      data: { type: 'many-test', ...(teamId ? { teamId } : {}) },
      createdAt: new Date(),
    }));
    await db.collection('notifications').insertMany(docs);
    return docs.map((d) => String(d._id));
  }
  const stored = async (id: string) =>
    (await (await getDb()).collection('notifications').findOne({ _id: new ObjectId(id) }))!;

  it('marks the given ids read, and never touches another user’s', async () => {
    const [mine] = await seed(userId, [{ read: false }]);
    const [theirs] = await seed(otherId, [{ read: false }]);
    const res = await wormhole<{ readAt: string }>('notifications.markManyRead', { ids: [mine, theirs] }, userJwt);
    expect(res.ok).toBe(true);
    expect((await stored(mine)).read).toBe(true);
    expect((await stored(theirs)).read).toBe(false);
  });

  it('keeps the first read time of a row that was already read', async () => {
    const [unread, readElsewhere] = await seed(userId, [
      { read: false },
      { read: true, readAt: FIRST_READ },
    ]);
    const res = await wormhole<{ readAt: string; readAts: Record<string, string> }>('notifications.markManyRead', { ids: [unread, readElsewhere] }, userJwt);
    expect((await stored(unread)).readAt.toISOString()).toBe(res.result.readAt);
    expect((await stored(readElsewhere)).readAt).toEqual(FIRST_READ);
    // Each id comes back with the time stored for it, so a stale client shows the first read time.
    expect(res.result.readAts).toEqual({
      [unread]: res.result.readAt,
      [readElsewhere]: FIRST_READ.toISOString(),
    });
  });

  it('deleteMany removes only the caller’s rows, unread ones included', async () => {
    const [mine] = await seed(userId, [{ read: false }]);
    const [theirs] = await seed(otherId, [{ read: false }]);
    const res = await wormhole<{ deletedCount: number }>('notifications.deleteMany', { ids: [mine, theirs] }, userJwt);
    expect(res.result.deletedCount).toBe(1);
    expect(await stored(mine)).toBeNull();
    expect((await stored(theirs)).read).toBe(false);
  });

  it('rejects an empty list and more than 200 ids', async () => {
    expect((await wormhole('notifications.markManyRead', { ids: [] }, userJwt)).ok).toBe(false);
    const tooMany = Array.from({ length: 201 }, () => String(new ObjectId()));
    expect((await wormhole('notifications.markManyRead', { ids: tooMany }, userJwt)).ok).toBe(false);
  });

  it('counts unread rows in total and by team, ignoring read rows and other users', async () => {
    await (await getDb()).collection('notifications').deleteMany({ userId });
    await seed(userId, [
      { read: false, teamId: 't1' },
      { read: false, teamId: 't1' },
      { read: false, teamId: 't2' },
      { read: false },
      { read: true, teamId: 't1' },
    ]);
    const res = await wormhole<{ total: number; byTeam: Record<string, number> }>('notifications.unreadCount', {}, userJwt);
    expect(res.result).toEqual({ total: 4, byTeam: { t1: 2, t2: 1 } });
  });

  it('getInbox returns the newest 200, and with withUnread the older unread ones too', async () => {
    const db = await getDb();
    await db.collection('notifications').deleteMany({ userId });
    const day = 24 * 3600 * 1000;
    const read = Array.from({ length: 205 }, (_, i) => ({
      _id: new ObjectId(), userId, title: 'new', body: '', read: true,
      data: { type: 'many-test' }, createdAt: new Date(Date.now() - i * 1000),
    }));
    const oldUnread = { ...read[0], _id: new ObjectId(), title: 'old unread', read: false, createdAt: new Date(Date.now() - 30 * day) };
    await db.collection('notifications').insertMany([...read, oldUnread]);

    const titles = async (params: object) =>
      (await wormhole<{ notifications: { title: string }[] }>('notifications.getInbox', params, userJwt))
        .result.notifications.map((n) => n.title);
    const plain = await titles({});
    expect(plain).toHaveLength(200);
    expect(plain).not.toContain('old unread');
    const withUnread = await titles({ withUnread: true });
    expect(withUnread).toHaveLength(201);
    expect(withUnread).toContain('old unread');
  });

  it('withUnread also brings the unanswered reminder of an open shift, however old or read', async () => {
    const db = await getDb();
    await db.collection('notifications').deleteMany({ userId });
    await db.collection('clockevents').deleteMany({ userId, teamId: 'many-test-team' });
    const { insertedId } = await db.collection('clockevents').insertOne({
      userId, teamId: 'many-test-team', startTime: Date.now() - 9 * 3600 * 1000, accumulatedTime: 0, endTime: null,
    });
    const reminder = {
      _id: new ObjectId(), userId, title: 'reminder', body: '', read: true,
      data: { type: 'shift-end-reminder', clockEventId: String(insertedId) },
      createdAt: new Date(Date.now() - 30 * 24 * 3600 * 1000),
    };
    // More newer unread rows than the 1000 the ordinary rows are limited to.
    const newer = Array.from({ length: 1005 }, (_, i) => ({
      _id: new ObjectId(), userId, title: 'new', body: '', read: false,
      data: { type: 'many-test' }, createdAt: new Date(Date.now() - i * 1000),
    }));
    await db.collection('notifications').insertMany([...newer, reminder]);
    const titles = async () =>
      (await wormhole<{ notifications: { title: string }[] }>('notifications.getInbox', { withUnread: true }, userJwt))
        .result.notifications.map((n) => n.title);
    expect(await titles()).toContain('reminder');

    // Answered: it is just an old read row again.
    await db.collection('clockevents').updateOne({ _id: insertedId }, { $set: { shiftReminderResponse: 'agreed' } });
    expect(await titles()).not.toContain('reminder');
    await db.collection('clockevents').deleteMany({ userId, teamId: 'many-test-team' });
  });
});
