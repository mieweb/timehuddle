/**
 * Notification create + clock-admin fan-out, shared by the clock methods and
 * the Agenda jobs. Port of notificationService.create + ClockService
 * .notifyClockAdmins from the Fastify backend.
 *
 * Persists to the shared `notifications` collection (oplog → Meteor inbox
 * publication) and fires a web-push via push.js. The SSE broadcast the Fastify
 * version did is replaced by the reactive `notifications.liveForUser` pub.
 */
import { MongoInternals } from 'meteor/mongo';
import { ClockEvents, rawDb, isValidId, isObjectIdHex } from './collections';
import { sendToUser, syncBadge } from './push';
import { findUserById } from './auth-bridge';
import {
  DELIVER_EVERYWHERE,
  needsClockState,
  orgSettingForType,
  prefKeyForType,
  resolveDelivery,
} from './notification-prefs-core';
import { getPrefs } from './notification-prefs';
import { resolveSettings } from './settings';
import { isViewingTeam } from './presence';
import { emitClockOutActivity } from './activity-core';
import { huddleUrl } from './huddle-url-core';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

function notifications() {
  return rawDb().collection('notifications');
}

/** A team by hex or legacy string id, or null. */
export async function findTeam(teamId) {
  if (!isValidId(teamId)) return null;
  return rawDb()
    .collection('teams')
    .findOne({ _id: isObjectIdHex(teamId) ? new ObjectId(teamId) : teamId });
}

/**
 * The team setting that governs this notification (#784), resolved through the
 * settings hierarchy: `{ value, locked }`, or null when none applies.
 */
async function orgPolicyFor(data) {
  const setting = orgSettingForType(data.type);
  const teamId = data.teamId ? String(data.teamId) : null;
  if (!setting) return null;
  const team = await findTeam(teamId);
  return team ? (await resolveSettings(team))[setting] : null;
}

/**
 * Where the user wants this notification (#784). Types that aren't
 * configurable skip the preferences read entirely.
 */
async function deliveryFor(userId, data) {
  if (!prefKeyForType(data?.type)) return DELIVER_EVERYWHERE;
  const prefs = await getPrefs(userId);
  // Only quiet time needs the clock, so most users never pay for this read.
  const clockedIn = needsClockState(prefs)
    ? Boolean(await ClockEvents.findOneAsync({ userId, endTime: null }, { fields: { _id: 1 } }))
    : true;
  return resolveDelivery(prefs, {
    type: data.type,
    teamId: data.teamId,
    now: new Date(),
    clockedIn,
    viewingTeam: data.teamId ? isViewingTeam(userId, data.teamId) : false,
    orgPolicy: await orgPolicyFor(data),
  });
}

/**
 * Insert a notification and fire push, as the user's notification preferences
 * allow. Returns the inserted document, or null when the user has the event
 * turned off. Mirror of notificationService.create.
 */
export async function createNotification(notice) {
  const doc = await prepareNotification(notice);
  if (!doc) return null;
  await notifications().insertOne(doc);
  pushNotification(doc);
  return doc;
}

async function prepareNotification({ userId, title, body, data }) {
  const delivery = await deliveryFor(userId, data);
  if (!delivery.inbox) return null;
  return {
    _id: new ObjectId(),
    userId,
    title,
    body,
    ...(data ? { data } : {}),
    read: false,
    // Which pop-ups this notification was allowed (#784): an open app's own
    // desktop alert (src/main.tsx) follows it rather than alerting on every row.
    pushed: { desktop: delivery.desktop, phone: delivery.phone },
    createdAt: new Date(),
  };
}

function pushNotification(doc) {
  const { userId, title, body, data, pushed: delivery } = doc;
  // A phone alert carries the new badge itself. Without one (phone alerts off, quiet time, a
  // desktop-only type) the stored row still raises the unread count, so the icon is told apart.
  if (!delivery.phone) syncBadge(userId);
  if (delivery.desktop || delivery.phone) {
    // The push carries the row's id so tapping it can mark it read; the stored
    // row doesn't need it.
    // Tagged with its own id: a shared tag (the type) made each pop-up silently
    // replace the last one of its kind on desktop and phone.
    const notificationId = doc._id.toHexString();
    const pushData = { ...data, notificationId };
    sendToUser(userId, { title, body, tag: notificationId, data: pushData }, delivery).catch((err) =>
      console.error('[push] sendToUser failed:', err)
    );
  }
}

/**
 * Notify all team admins when a clock session is added, updated, or deleted.
 * Mirror of ClockService.notifyClockAdmins.
 */
export async function notifyClockAdmins(actorUserId, teamId, startTime, action) {
  if (!isValidId(teamId)) return;
  const team = await rawDb().collection('teams').findOne({ _id: new ObjectId(teamId) });
  if (!team || !team.admins || team.admins.length === 0) return;

  const profile = await rawDb()
    .collection('profiles')
    .findOne({ userId: actorUserId, app: 'timeharbor' });
  const actor = await findUserById(actorUserId);
  const actorName =
    profile?.displayName ||
    actor?.name ||
    'A team member';
  const date = new Date(startTime).toISOString().slice(0, 10);

  await Promise.all(
    team.admins.map((adminId) =>
      createNotification({
        userId: adminId,
        title: 'Timesheet Update',
        body: `${actorName} has ${action} a clock session for ${date} in ${team.name}`,
        data: {
          type: 'clock-session-changed',
          teamId,
          date,
          userId: actorUserId,
          url: `/app/dashboard?tab=timesheet&memberId=${actorUserId}&teamId=${teamId}`,
        },
      }).catch(() => {})
    )
  );
}

/**
 * Send `notice` at most once per recipient, type and `data[onceBy]`: finishing
 * a clock-out that was interrupted (and so runs again) never repeats a notice,
 * nor do two racing starts of the same standup.
 */
async function createNotificationOnce(notice, onceBy) {
  const sent = await notifications().findOne({
    userId: notice.userId,
    'data.type': notice.data.type,
    [`data.${onceBy}`]: notice.data[onceBy],
  });
  if (!sent) await createNotification(notice);
}

/**
 * A manual start notifies everyone except its starter (#957). A scheduled
 * start has no actor and goes to the whole team, including admins (#998).
 */
export async function notifyStandupStarted(team, starterId, workday) {
  const teamId = String(team._id);
  const conversationId = workday._id.toHexString();
  const title = starterId
    ? `Standup started by ${await userDisplayName(starterId)}`
    : 'Standup started';
  const recipients = new Set([...(team.members ?? []), ...(team.admins ?? [])]);
  recipients.delete(starterId);
  const notices = [...recipients].map((userId) => ({
    userId,
    title,
    body: `New updates in ${team.name} now go to this standup.`,
    data: {
      type: 'standup-started',
      teamId,
      conversationId,
      ...(starterId && { userId: starterId }),
      url: huddleUrl({ teamId, conversationId }),
    },
  }));
  if (workday.scheduled) {
    // Commit the claim and all eligible inbox rows together. A failed read or
    // write leaves the start unannounced for the next sweep, and only the
    // transaction that won the claim can send a push.
    const docs = (await Promise.all(notices.map(prepareNotification))).filter(Boolean);
    const db = rawDb();
    const claimed = await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const result = await db.collection('huddleConversations').updateOne(
          { _id: workday._id, teamId, open: true, scheduled: true, announcedAt: { $exists: false } },
          { $set: { announcedAt: new Date() } },
          { session },
        );
        if (!result.matchedCount) return false;
        if (docs.length) await notifications().insertMany(docs, { session });
        return true;
      }),
    );
    if (claimed) docs.forEach(pushNotification);
    return;
  }
  await Promise.all(
    notices.map((notice) =>
      createNotificationOnce(notice, 'conversationId').catch((err) =>
        console.error('[notify] standup-started failed:', err),
      ),
    ),
  );
}

/**
 * Tell a team's admins (and, for a manual clock-out, the member) that a
 * member clocked out. Links to the session's Huddle post when it has one,
 * else the team's Huddle. An `auto` clock-out skips the member's own
 * notice: the 8h job sends its own. Each notice carries the session's
 * `clockEventId` and goes out once, as does the member's activity-feed entry.
 * Returns the member's display name.
 */
export async function notifyClockOut({
  userId,
  teamId,
  clockEventId,
  team,
  accumulatedTime,
  sessionPost,
  auto = false,
}) {
  const userName = await userDisplayName(userId);
  const totalSecs = accumulatedTime ?? 0;
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const durationText = h > 0 ? `${h}h ${m}m` : `${m}m`;
  const url = huddleUrl({ teamId, postId: sessionPost?._id.toHexString() });
  const adminBody = auto
    ? `${userName} was automatically clocked out of ${team.name} after 8 hours (${durationText})`
    : `${userName} clocked out of ${team.name} (${durationText})`;

  await Promise.all(
    (team.admins ?? [])
      .filter((id) => id !== userId)
      .map((adminId) =>
        createNotificationOnce({
          userId: adminId,
          title: 'Huddle',
          body: adminBody,
          data: {
            type: 'clock-out',
            userId,
            userName,
            teamName: team.name,
            teamId,
            clockEventId,
            duration: durationText,
            url,
          },
        }, 'clockEventId').catch(() => {})
      )
  );

  if (!auto) {
    createNotificationOnce({
      userId,
      title: 'Huddle',
      body: `You clocked out of ${team.name} (${durationText})`,
      data: {
        type: 'clock-out-self',
        teamName: team.name,
        teamId,
        clockEventId,
        duration: durationText,
        url,
      },
    }, 'clockEventId').catch(() => {});
  }

  await emitClockOutActivity({
    userId,
    userName,
    teamId,
    teamName: team.name,
    clockEventId,
    durationSeconds: accumulatedTime ?? undefined,
    auto,
  });
  return userName;
}

/**
 * Tell a team's admins that `userId` clocked in, linking the plan post when
 * there is one, else the team's Huddle. A clock-in waiting for its plan
 * (#959) has this sent once: by the plan when it lands, or by the fallback
 * job when it doesn't. With `claimed`, it goes out only if this call is the
 * one that clears the session's `clockInNotifyPending`.
 */
export async function notifyClockIn({ userId, teamId, clockEventId, planPostId, claimed = false }) {
  if (claimed) {
    const { modifiedCount } = await rawDb()
      .collection('clockevents')
      .updateOne(
        { _id: new ObjectId(clockEventId), clockInNotifyPending: true },
        { $unset: { clockInNotifyPending: '' } },
      );
    if (modifiedCount !== 1) return;
  }
  const team = await findTeam(teamId);
  if (!team) return;
  const userName = await userDisplayName(userId);
  const url = huddleUrl({ teamId, postId: planPostId });
  await Promise.all(
    (team.admins ?? [])
      .filter((id) => id !== userId)
      .map((adminId) =>
        createNotification({
          userId: adminId,
          title: 'Huddle',
          body: `${userName} clocked in to ${team.name}`,
          data: { type: 'clock-in', userId, userName, teamName: team.name, teamId, url },
        }).catch(() => {}),
      ),
  );
}

/**
 * The clock-out notices of a session that clocked out before its wrap-up
 * (#959), held so they link the wrap-up: sent once, by the wrap-up when it
 * lands (`postId`) or by the fallback job without it. Only the call that
 * clears the session's `clockOutNotifyPending` sends them.
 */
export async function notifyClockOutClaimed({ userId, teamId, clockEventId, postId }) {
  const sessions = rawDb().collection('clockevents');
  const { modifiedCount } = await sessions.updateOne(
    { _id: new ObjectId(clockEventId), clockOutNotifyPending: true },
    { $unset: { clockOutNotifyPending: '' } },
  );
  if (modifiedCount !== 1) return;
  const [team, event] = await Promise.all([
    findTeam(teamId),
    sessions.findOne({ _id: new ObjectId(clockEventId) }, { projection: { accumulatedTime: 1 } }),
  ]);
  if (!team) return;
  await notifyClockOut({
    userId,
    teamId,
    clockEventId,
    team,
    accumulatedTime: event?.accumulatedTime,
    sessionPost: postId ? { _id: new ObjectId(postId) } : null,
  });
}

/** Resolve a user's display name (better-auth `user` collection). */
export async function userDisplayName(userId) {
  const user = await findUserById(userId);
  return user?.name ?? user?.email?.split('@')[0] ?? 'Someone';
}
