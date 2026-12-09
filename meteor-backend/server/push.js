/**
 * Push — port of backend/src/services/push.service.ts.
 *
 * Sends notifications to a user's devices across three transports:
 *   iOS device tokens     → APNs (@parse/node-apn)
 *   Android device tokens → FCM (firebase-admin)
 *   Web push subscriptions → VAPID (web-push)
 *
 * Reads the SAME `pushsubscriptions` / `devicetokens` collections and the same
 * env vars (VAPID_*, APNS_*, FIREBASE_SERVICE_ACCOUNT) as the Fastify backend,
 * so either backend can deliver pushes against shared Mongo. Native driver only
 * (no reactivity needed) — plain async functions, no Meteor types.
 */
import { MongoInternals } from 'meteor/mongo';
import webpush from 'web-push';
import apn from '@parse/node-apn';
// Meteor's bundler does not honor firebase-admin's `exports` map, so the public
// subpaths (firebase-admin/app, firebase-admin/messaging) fail to resolve. The
// root entry exposes the app lifecycle API (initializeApp/getApps/cert); the
// messaging API is pulled from its concrete file path instead.
import { initializeApp, getApps, cert } from 'firebase-admin';
import { getMessaging } from 'firebase-admin/lib/messaging';
import { rawDb } from './collections';
import { createKeyedQueue } from './keyed-queue-core';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

function pushSubscriptions() {
  return rawDb().collection('pushsubscriptions');
}
function deviceTokens() {
  return rawDb().collection('devicetokens');
}

/** What the app icon badge shows: the user's unread notifications. */
export function unreadTotal(userId) {
  return rawDb().collection('notifications').countDocuments({ userId, read: { $ne: true } });
}

// ─── APNs init ────────────────────────────────────────────────────────────────

// One provider per Apple environment: TestFlight and App Store builds hold production tokens,
// builds run from Xcode sandbox ones, and one server (timecore-dev) gets both.
const apnsProviders = new Map();

function apnsProvider(production) {
  if (apnsProviders.has(production)) return apnsProviders.get(production);
  const key = process.env.APNS_KEY;
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  if (!key || !keyId || !teamId) {
    console.warn('[push] APNs not configured — set APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID');
    return null;
  }
  try {
    const provider = new apn.Provider({
      token: { key: Buffer.from(key, 'base64').toString('utf8'), keyId, teamId },
      production,
    });
    apnsProviders.set(production, provider);
    console.log(`[push] APNs provider initialized ok (environment: ${production ? 'PRODUCTION' : 'SANDBOX'})`);
    return provider;
  } catch (err) {
    console.warn('[push] APNs init failed:', err.message);
    return null;
  }
}

/** The environment tried first: the one APNS_PRODUCTION names. */
function prefersProduction() {
  return process.env.APNS_PRODUCTION === 'true';
}

// ─── FCM init ────────────────────────────────────────────────────────────────

let _fcmInitPromise = null;

function ensureFcm() {
  if (!_fcmInitPromise) _fcmInitPromise = _initFcm();
  return _fcmInitPromise;
}

async function _initFcm() {
  const encoded = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!encoded) {
    console.warn('[push] FIREBASE_SERVICE_ACCOUNT not set — Android FCM disabled');
    return false;
  }
  if (getApps().length > 0) return true;
  try {
    const json = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    initializeApp({ credential: cert(json) });
    console.log('[push] Firebase Admin initialized ok');
    return true;
  } catch (err) {
    console.warn('[push] Firebase Admin init failed:', err.message);
    _fcmInitPromise = null;
    return false;
  }
}

// ─── VAPID init ───────────────────────────────────────────────────────────────

let vapidInitialized = false;

function ensureVapid() {
  if (vapidInitialized) return;
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT ?? 'mailto:admin@timehuddle.app';
  if (!publicKey || !privateKey) {
    console.warn('[push] VAPID keys not configured — web push disabled');
    return;
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);
  vapidInitialized = true;
  console.log('[push] VAPID initialized ok');
}

// ─── Senders ──────────────────────────────────────────────────────────────────

/** Remove a specific device token for a user (stale-token cleanup). */
async function removeDeviceToken(userId, token) {
  await deviceTokens().updateOne({ userId }, { $pull: { tokens: { token } } });
}

async function sendFcm(userId, token, payload) {
  if (!(await ensureFcm())) return;
  try {
    console.log(`[push] sending FCM to token ${token.slice(0, 16)}…`);
    await getMessaging().send({
      token,
      notification: { title: payload.title, body: payload.body },
      android: {
        notification: {
          sound: 'default',
          notificationCount: payload.badge,
          ...(payload.tag ? { tag: payload.tag } : {}),
        },
      },
      data: payload.data
        ? Object.fromEntries(Object.entries(payload.data).map(([k, v]) => [k, String(v)]))
        : undefined,
    });
    console.log('[push] FCM sent ok');
  } catch (err) {
    const code = err?.errorInfo?.code ?? err?.code ?? '';
    console.error(`[push] FCM error code=${code} message=${err.message}`);
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      await removeDeviceToken(userId, token);
      console.log('[push] removed stale FCM token');
    }
  }
}

/**
 * Sends `note` to one iOS token, to the app the token belongs to (tokens from builds that don't
 * say go to APNS_BUNDLE_ID). Tries the environment APNS_PRODUCTION names, then the other when
 * Apple answers that the token isn't from there; a token both refuse is dropped.
 */
async function sendApnsNote(userId, entry, note) {
  const topic = entry.appId || process.env.APNS_BUNDLE_ID;
  if (!topic) {
    console.warn('[push] APNS_BUNDLE_ID not set — skipping');
    return;
  }
  note.topic = topic;
  const first = prefersProduction();
  let reason = 'unknown';
  for (const production of [first, !first]) {
    const provider = apnsProvider(production);
    if (!provider) return;
    const result = await provider.send(note, entry.token);
    if (result.failed.length === 0) {
      console.log(`[push] APNs sent ok to ${topic} (${production ? 'production' : 'sandbox'})`);
      return;
    }
    reason = result.failed[0]?.response?.reason ?? result.failed[0]?.error?.message ?? 'unknown';
    if (reason !== 'BadDeviceToken') break;
  }
  console.error(`[push] APNs failed reason=${reason} topic=${topic} token=${entry.token.slice(0, 16)}…`);
  if (reason === 'BadDeviceToken' || reason === 'Unregistered') {
    await removeDeviceToken(userId, entry.token);
    console.log('[push] removed stale APNs token');
  }
}

async function sendApns(userId, entry, payload) {
  const note = new apn.Notification();
  note.alert = { title: payload.title, body: payload.body };
  note.sound = 'default';
  note.badge = payload.badge;
  if (payload.tag) note.collapseId = payload.tag.slice(0, 64);
  if (payload.data) note.payload = payload.data;
  try {
    console.log(`[push] sending APNs to token ${entry.token.slice(0, 16)}…`);
    await sendApnsNote(userId, entry, note);
  } catch (err) {
    console.error('[push] APNs send error:', err.message);
  }
}

// Badge sends of one user run one after another, each counting only once the one before has
// gone out. Two run together could count 1 then 0, and arrive 0 then 1: a badge left at 1.
const inOrderForUser = createKeyedQueue();

/**
 * Set the app icon badge on the user's iPhones without showing anything: an
 * APNs push with only a badge. Best-effort, never throws, and a no-op without
 * APNs or an iOS device (Android keeps its count from the next push).
 */
export async function syncBadge(userId) {
  try {
    await inOrderForUser(userId, async () => {
      const doc = await deviceTokens().findOne({ userId });
      const iosTokens = (doc?.tokens ?? []).filter((t) => t.platform === 'ios');
      if (iosTokens.length === 0 || !apnsProvider(prefersProduction())) return;
      const badge = await unreadTotal(userId);
      await Promise.allSettled(
        iosTokens.map((entry) => {
          const note = new apn.Notification();
          note.badge = badge;
          return sendApnsNote(userId, entry, note);
        })
      );
    });
  } catch (err) {
    console.error('[push] syncBadge failed:', err.message);
  }
}

/**
 * Deletes notifications, then refreshes the app icon badge of everyone who lost an unread
 * one — a deleted unread row leaves the count just as a read one does.
 */
export async function deleteNotifications(filter) {
  const collection = rawDb().collection('notifications');
  const affected = await collection.distinct('userId', { ...filter, read: { $ne: true } });
  const result = await collection.deleteMany(filter);
  affected.forEach((userId) => syncBadge(userId));
  return result;
}

async function sendWebPush(sub, payloadStr) {
  if (!sub.endpoint || !sub.keys) {
    console.log(`[push] skip webpush sub ${sub._id} — missing endpoint or keys`);
    return;
  }
  try {
    console.log(`[push] sending webpush to ${sub.endpoint.slice(0, 60)}…`);
    await webpush.sendNotification(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        ...(sub.expirationTime != null ? { expirationTime: sub.expirationTime } : {}),
      },
      payloadStr
    );
    console.log('[push] webpush sent ok');
  } catch (err) {
    console.error(
      `[push] webpush error statusCode=${err?.statusCode} body=${err?.body} message=${err?.message}`
    );
    if (err?.statusCode === 410 || err?.statusCode === 404) {
      await pushSubscriptions().deleteOne({ _id: sub._id });
    }
  }
}

/**
 * Send a push notification to a user's devices (iOS APNs, Android FCM, web
 * VAPID). Mirrors PushService.sendToUser — best-effort, never throws.
 *
 * `devices` picks which kinds get it (#784): `desktop` is web push
 * subscriptions, `phone` is native device tokens. Both by default.
 */
export async function sendToUser(userId, payload, devices = { desktop: true, phone: true }) {
  ensureVapid();

  const [deviceDoc, webSubs] = await Promise.all([
    devices.phone ? deviceTokens().findOne({ userId }) : null,
    devices.desktop ? pushSubscriptions().find({ userId, type: 'webpush' }).toArray() : [],
  ]);

  const tokens = deviceDoc?.tokens ?? [];
  const totalTargets = tokens.length + webSubs.length;
  console.log(
    `[push] sendToUser userId=${userId} native=${tokens.length} web=${webSubs.length} title="${payload.title}"`
  );
  if (totalTargets === 0) return;

  // Counted after the notification was stored, so the badge includes it, and in order with the
  // user's other badge sends so an older count cannot arrive last.
  const tasks = [];
  if (tokens.length > 0) {
    tasks.push(
      inOrderForUser(userId, async () => {
        const nativePayload = { ...payload, badge: await unreadTotal(userId) };
        await Promise.allSettled(
          tokens.flatMap((entry) =>
            entry.platform === 'ios'
              ? [sendApns(userId, entry, nativePayload)]
              : entry.platform === 'android'
                ? [sendFcm(userId, entry.token, nativePayload)]
                : []
          )
        );
      })
    );
  }

  const payloadStr = JSON.stringify({
    title: payload.title,
    body: payload.body,
    tag: payload.tag,
    data: payload.data ?? {},
  });
  for (const sub of webSubs) {
    tasks.push(sendWebPush(sub, payloadStr));
  }

  await Promise.allSettled(tasks);
}

export const pushService = { sendToUser };
