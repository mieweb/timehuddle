/**
 * Notifications — reactive inbox publication for the current user.
 *
 * During Fastify coexistence, Fastify remains the notification *writer* (team
 * invites, messages, shift reminders) and owns push fan-out. This module only
 * replaces the `/v1/notifications/ws` SSE-style stream with an oplog-backed DDP
 * publication, mirroring `clock.liveForTeams` and `timers.liveForUser`.
 *
 * Publishing the user's recent inbox (newest first, capped) lets the frontend
 * react to every new notification — whether written by Fastify, the Meteor
 * agenda processor, or mongosh — without polling. Mutations (mark read, delete,
 * invite/shift responses) stay on Fastify REST for now.
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { isShippedAppId } from '@timehuddle/app-links';
import { Notifications } from './collections';
import { rawDb } from './collections';
import { requireIdentity } from './auth-bridge.js';
import { deleteNotifications, sendToUser, syncBadge } from './push';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

// Safe ObjectId conversion — only converts 24-char hex strings
function toId(id) {
  return /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : id;
}

const INBOX_LIMIT = 200;
const UNREAD_LIMIT = 1000;
const MARK_MANY_LIMIT = 200;

// Serves the unread count, which asks for one user's unread rows.
async function ensureNotificationIndexes() {
  await rawDb().collection('notifications').createIndex({ userId: 1, read: 1 }, { name: 'unread_by_user' });
}

Meteor.startup(async () => {
  try {
    await ensureNotificationIndexes();
  } catch (error) {
    console.error('[notifications] failed to create indexes:', error);
  }
});

// Stamps readAt only on the first read, so reopening a notification keeps its read time.
// Returns the time stamped on the rows that were still unread, and refreshes
// the phone's app icon badge when that changed the user's unread count.
async function markRead(userId, filter = {}) {
  const readAt = new Date();
  const { modifiedCount } = await rawDb().collection('notifications').updateMany(
    { ...filter, userId, read: { $ne: true } },
    { $set: { read: true, readAt } }
  );
  if (modifiedCount > 0) syncBadge(userId);
  return readAt;
}

Meteor.publish('notifications.liveForUser', function () {
  if (!this.userId) return this.ready();
  const userId = this.userId;
  return Notifications.find(
    { userId: userId },
    { sort: { createdAt: -1 }, limit: INBOX_LIMIT }
  );
});

// ─── Meteor Methods ───────────────────────────────────────────────────────────

Meteor.methods({
  // The newest INBOX_LIMIT, and with `withUnread` also every older one still unread (up to
  // UNREAD_LIMIT in all), so Catch up can show what the unread count counts.
  async 'notifications.getInbox'({ withUnread } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const notifications = rawDb().collection('notifications');
    const newest = await notifications
      .find({ userId })
      .sort({ createdAt: -1 })
      .limit(INBOX_LIMIT)
      .toArray();
    // A shift's unanswered reminder is wanted however old or read: the pop-up and the Clock
    // reminders topic are built from it while the shift is open. It is fetched on its own, so
    // the limit on the ordinary rows can never leave it out.
    const openShifts = withUnread
      ? await rawDb()
          .collection('clockevents')
          .find({ userId, endTime: null, shiftReminderResponse: null, autoClockoutAgreed: { $ne: true } })
          .project({ _id: 1 })
          .toArray()
      : [];
    const [ordinary, reminders] = withUnread
      ? await Promise.all([
          notifications
            .find({
              userId,
              $or: [{ _id: { $in: newest.map((n) => n._id) } }, { read: { $ne: true } }],
            })
            .sort({ createdAt: -1 })
            .limit(UNREAD_LIMIT)
            .toArray(),
          openShifts.length === 0
            ? []
            : notifications
                .find({
                  userId,
                  'data.type': 'shift-end-reminder',
                  'data.clockEventId': { $in: openShifts.map((e) => String(e._id)) },
                })
                .toArray(),
        ])
      : [newest, []];
    const seen = new Set(ordinary.map((n) => String(n._id)));
    const docs = [...ordinary, ...reminders.filter((n) => !seen.has(String(n._id)))].sort(
      (a, b) => b.createdAt - a.createdAt
    );
    return {
      notifications: docs.map((n) => ({
        id: n._id.toHexString ? n._id.toHexString() : String(n._id),
        userId: n.userId,
        title: n.title,
        body: n.body,
        data: n.data ?? n.notificationData ?? {},
        read: n.read ?? false,
        readAt: n.readAt instanceof Date ? n.readAt.toISOString() : null,
        createdAt: n.createdAt instanceof Date
          ? n.createdAt.toISOString() : String(n.createdAt),
      }))
    };
  },

  async 'notifications.markOneRead'({ notificationId }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!notificationId) throw new Meteor.Error('bad-request', 'notificationId required');
    const _id = toId(notificationId);
    await markRead(userId, { _id });
    // Return what is stored: if another device read it first, that earlier time stands.
    const doc = await rawDb().collection('notifications').findOne({ _id, userId }, { projection: { readAt: 1 } });
    return { ok: true, readAt: doc?.readAt instanceof Date ? doc.readAt.toISOString() : null };
  },

  async 'notifications.markAllRead'() {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const readAt = await markRead(userId);
    return { ok: true, readAt: readAt.toISOString() };
  },

  async 'notifications.markManyRead'({ ids }) {
    const identity = await requireIdentity(this);
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MARK_MANY_LIMIT) {
      throw new Meteor.Error('bad-request', `ids must be 1 to ${MARK_MANY_LIMIT} notification ids`);
    }
    const objectIds = ids.map(toId);
    const readAt = await markRead(identity.userId, { _id: { $in: objectIds } });
    // What is stored, per id: rows another device read first keep their earlier time.
    const stored = await rawDb()
      .collection('notifications')
      .find({ _id: { $in: objectIds }, userId: identity.userId }, { projection: { readAt: 1 } })
      .toArray();
    const readAts = {};
    for (const doc of stored) {
      if (doc.readAt instanceof Date) readAts[String(doc._id)] = doc.readAt.toISOString();
    }
    return { ok: true, readAt: readAt.toISOString(), readAts };
  },

  // The user's unread total and its split by team, exact even past the 200 the inbox loads.
  async 'notifications.unreadCount'() {
    const identity = await requireIdentity(this);
    const groups = await rawDb().collection('notifications').aggregate([
      { $match: { userId: identity.userId, read: { $ne: true } } },
      { $group: { _id: '$data.teamId', count: { $sum: 1 } } },
    ]).toArray();
    const byTeam = {};
    let total = 0;
    for (const { _id: teamId, count } of groups) {
      total += count;
      if (teamId) byTeam[teamId] = count;
    }
    return { total, byTeam };
  },

  async 'notifications.deleteMany'({ ids }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Meteor.Error('bad-request', 'ids array required');
    }
    const objectIds = ids.map((id) => toId(id));
    const result = await deleteNotifications({ _id: { $in: objectIds }, userId });
    return { deletedCount: result.deletedCount };
  },

  async 'notifications.getInvitePreview'({ notificationId }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!notificationId) throw new Meteor.Error('bad-request', 'notificationId required');
    const notification = await rawDb().collection('notifications')
      .findOne({ _id: toId(notificationId), userId });
    if (!notification) throw new Meteor.Error('not-found', 'Notification not found');
    const teamId = notification.data?.teamId ?? notification.notificationData?.teamId;
    if (!teamId) throw new Meteor.Error('bad-request', 'No teamId in notification');
    const team = await rawDb().collection('teams').findOne({ _id: teamId });
    if (!team) throw new Meteor.Error('not-found', 'Team not found');
    const inviterId = notification.data?.inviterId ?? notification.notificationData?.inviterId;
    let inviter = null;
    if (inviterId) {
      const u = await rawDb().collection('users').findOne({ _id: String(inviterId) });
      if (u) inviter = { id: inviterId, name: u.profile?.name, email: u.emails?.[0]?.address };
    }
    const memberIds = [...(team.members ?? []), ...(team.admins ?? [])];
    const members = await Promise.all(memberIds.slice(0, 5).map(async (uid) => {
      const u = await rawDb().collection('users').findOne({ _id: String(uid) });
      return u ? { id: uid, name: u.profile?.name, email: u.emails?.[0]?.address } : null;
    }));
    const alreadyMember = memberIds.includes(userId);
    return {
      notificationId,
      teamId,
      teamName: team.name,
      teamDescription: team.description ?? '',
      inviter,
      members: members.filter(Boolean),
      admins: [],
      alreadyMember,
    };
  },

  async 'notifications.respondToInvite'({ notificationId, action }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!notificationId) throw new Meteor.Error('bad-request', 'notificationId required');
    if (!['join', 'ignore'].includes(action)) throw new Meteor.Error('bad-request', 'action must be join or ignore');
    const notification = await rawDb().collection('notifications')
      .findOne({ _id: toId(notificationId), userId });
    if (!notification) throw new Meteor.Error('not-found', 'Notification not found');
    const teamId = notification.data?.teamId ?? notification.notificationData?.teamId;
    if (action === 'join' && teamId) {
      await rawDb().collection('teams').updateOne(
        { _id: teamId },
        { $addToSet: { members: userId } }
      );
    }
    await markRead(userId, { _id: toId(notificationId) });
    return { ok: true };
  },

  async 'notifications.testPush'() {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    // Insert a test notification for the current user
    const notificationId = new ObjectId();
    await rawDb().collection('notifications').insertOne({
      _id: notificationId,
      userId,
      title: 'Test Push',
      body: 'This is a test push notification',
      read: false,
      data: { type: 'test' },
      createdAt: new Date(),
    });
    // Send actual push notification to all user's devices
    await sendToUser(userId, {
      title: 'Test Push',
      body: 'This is a test push notification',
      data: { type: 'test', notificationId: notificationId.toHexString() },
    });
    return { ok: true };
  },

  async 'notifications.pushSubscribe'({ type, token, platform, appId, endpoint, keys, expirationTime }) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!type) throw new Meteor.Error('bad-request', 'type required (native or webpush)');

    if (type === 'native') {
      if (!token || !platform) throw new Meteor.Error('bad-request', 'token and platform required');
      // Upsert: add token to user's device token list (dedup by token value)
      await rawDb().collection('devicetokens').updateOne(
        { userId },
        {
          $set: { userId, updatedAt: new Date() },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );
      // Remove any existing entry with same token, then add fresh
      await rawDb().collection('devicetokens').updateOne(
        { userId },
        { $pull: { tokens: { token } } }
      );
      await rawDb().collection('devicetokens').updateOne(
        { userId },
        {
          $push: {
            tokens: {
              token,
              platform,
              // Which app the token belongs to, so APNs delivers to it (push.js); a token
              // without one goes to APNS_BUNDLE_ID, as every token did before.
              ...(isShippedAppId(appId) ? { appId } : {}),
              addedAt: new Date(),
            },
          },
        }
      );
      console.log(`[push] registered ${platform} token for user ${userId}`);
      // A new phone shows the right number at once, not only after the next push or read.
      if (platform === 'ios') syncBadge(userId);
    } else if (type === 'webpush') {
      if (!endpoint || !keys) throw new Meteor.Error('bad-request', 'endpoint and keys required');
      // Upsert by endpoint to avoid duplicates
      await rawDb().collection('pushsubscriptions').updateOne(
        { userId, endpoint },
        {
          $set: { userId, type: 'webpush', endpoint, keys, expirationTime: expirationTime ?? null, updatedAt: new Date() },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );
      console.log(`[push] registered webpush for user ${userId}`);
    } else {
      throw new Meteor.Error('bad-request', 'type must be native or webpush');
    }

    return { ok: true };
  },

  async 'notifications.pushUnsubscribe'() {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const [devResult, webResult] = await Promise.all([
      rawDb().collection('devicetokens').deleteMany({ userId }),
      rawDb().collection('pushsubscriptions').deleteMany({ userId }),
    ]);
    console.log(`[push] unsubscribed user ${userId}: ${devResult.deletedCount} device docs, ${webResult.deletedCount} web subs`);
    return { ok: true };
  },});