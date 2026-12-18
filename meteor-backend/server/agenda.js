/**
 * Agenda — port of backend/src/services/agenda.service.ts.
 *
 * MongoDB-backed scheduler for time-sensitive clock events, persisted in the
 * SAME `agendajobs` collection the Fastify backend uses, with the SAME job
 * names and payload shape ({ clockEventId, userId, teamId }). Because the
 * collection and lock semantics are shared, jobs are writer-agnostic — whichever
 * backend's processor grabs the lock runs it exactly once.
 *
 * Coexistence guard: during the Fastify→Meteor migration, Fastify remains the
 * clock writer and runs the processor. This module therefore DEFINES the jobs
 * and exposes the scheduling helpers, but only STARTS its processor loop when
 * METEOR_AGENDA_ENABLED=true — so the two backends never double-process. M1
 * flips the flag when Meteor becomes the clock writer.
 */
import { MongoInternals } from 'meteor/mongo';
import { Agenda } from 'agenda';
import { MongoBackend, MongoChangeStreamNotificationChannel } from '@agendajs/mongo-backend';
import { ClockEvents, rawDb, isValidId } from './collections';
import {
  acquireCloseLease,
  claimAutoClockout,
  completeClose,
  computeWorkSeconds,
  findBreaksForEvent,
  findSessionPost,
  releaseCloseLease,
  renewCloseLease,
  settleClosedClock,
} from './clock-core';
import {
  createNotification,
  findTeam,
  notifyClockIn,
  notifyClockOut,
  notifyClockOutClaimed,
  notifyStandupStarted,
} from './notify-core';
import { huddleUrl } from './huddle-url-core';
import { syncAllLinks } from './repo-sync';
import {
  deliverScheduledPost,
  isPostStillAwaitingDelivery,
  retryMentionNotifications,
} from './huddle-delivery';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

const POST_DELIVERY_JOB = 'huddle-post-deliver';
const MENTION_RETRY_JOB = 'huddle-mention-retry';
const MENTION_RETRY_DELAY_MS = 60_000; // 1 minute, backed off per attempt
const MENTION_RETRY_MAX_ATTEMPTS = 5;
const POST_SWEEP_JOB = 'huddle-post-sweep';
const REPO_SYNC_JOB = 'repo-links-sync'; // #939: linked GitHub repositories → team tickets
const POST_SWEEP_GRACE_MS = 60_000; // leave on-time delivery to the post's own job
const POST_SWEEP_BATCH = 100; // posts per tick; any remainder waits for the next one
const CLOCK_IN_NOTICE_JOB = 'clock-in-notice';
const CLOCK_OUT_NOTICE_JOB = 'clock-out-notice';
const STANDUP_ANNOUNCE_JOB = 'standup-announce'; // #967: held until the starter's undo window has passed
// How long a clock action waits for its plan or wrap-up before its notices go
// out without it (#959).
const POST_NOTICE_WAIT_MS = 2 * 60_000;

const FOUR_HOURS_MS = 4 * 3600_000;
const SHIFT_END_MS = 27_900_000; // 7h 45m
const AUTO_CLOCKOUT_MS = 8 * 3600_000;

const SHIFT_END_WORK_SECS = 7.75 * 3600; // 7h 45m in work seconds
const AUTO_CLOCKOUT_WORK_SECS = 8 * 3600; // 8h in work seconds

let _agenda;

export function getAgenda() {
  return _agenda;
}

/** Load an open clock event by hex id, or null if missing/closed. */
async function findOpenEvent(clockEventId) {
  if (!isValidId(clockEventId)) return null;
  return ClockEvents.findOneAsync({ _id: new ObjectId(clockEventId), endTime: null });
}

/**
 * Insert a notification (Fastify `notifications` shape) and fire push.
 * The reactive inbox delivery that Fastify did over SSE is replaced by the
 * Meteor notifications publication in M1; here we persist + push only.
 */
async function notifyUser(userId, { title, body, data }) {
  return createNotification({ userId, title, body, data });
}

const AUTO_CLOCKOUT_RETRY_MS = 60_000;

/** The 8h clock-out for a session still open: only while its answers are as the job expects. */
const AGREED_ONLY_IF = { autoClockoutAgreed: true };
const MISSED_ONLY_IF = {
  autoClockoutAgreed: { $ne: true },
  shiftReminderResponse: { $ne: 'disagreed' },
};

function autoClockoutBody(event) {
  return event.autoClockoutAgreed
    ? 'You were automatically clocked out after 8 hours, as you agreed.'
    : 'You were automatically clocked out after 8 hours because the shift-end reminder was not answered.';
}

/**
 * What an automatic clock-out leaves after the session is closed: end its
 * timers and break, replace the shift-end reminder with the outcome (so the
 * user's inbox keeps one entry per session), and tell the user and the team's
 * admins. Every step is safe to run again, and the session stays
 * `autoClockoutPending` until all of it is done, so a failure part-way is
 * picked up by the job's retry.
 */
async function finishAutoClockOut(event, token) {
  const clockEventId = event._id.toHexString();
  const { userId, teamId } = event;
  const stillOwned = () => renewCloseLease(event._id, token);
  await stillOwned();
  await settleClosedClock(event);

  const notices = rawDb().collection('notifications');
  await stillOwned();
  await notices.deleteMany({
    userId,
    'data.clockEventId': clockEventId,
    'data.type': 'shift-end-reminder',
  });
  const sessionPost = await findSessionPost(teamId, userId, clockEventId);
  const alreadyTold = await notices.findOne({
    userId,
    'data.clockEventId': clockEventId,
    'data.type': 'auto-clock-out',
  });
  if (!alreadyTold) {
    await stillOwned();
    await notifyUser(userId, {
      title: 'Huddle — Auto Clock-Out',
      body: autoClockoutBody(event),
      data: {
        type: 'auto-clock-out',
        clockEventId,
        teamId,
        url: huddleUrl({ teamId, postId: sessionPost?._id.toHexString() }),
      },
    });
  }

  const team = await findTeam(teamId);
  if (team) {
    await stillOwned();
    await notifyClockOut({
      userId,
      teamId,
      clockEventId,
      team,
      accumulatedTime: event.accumulatedTime,
      sessionPost,
      auto: true,
    });
  }
  await completeClose(event._id, token, 'autoClockoutPending');
}

/**
 * Close the session at 8h, or finish a clock-out an earlier run left half done.
 * The claim is scoped to this job's own session (`_id`) and to `onlyIf`, what
 * the session must still say, so an answer saved while the job runs, or another
 * session started meanwhile, is never touched. A failure after the claim
 * reschedules the job to resume.
 */
async function runAutoClockOut(job, { onlyIf, now }) {
  const { clockEventId, userId, teamId } = job.attrs.data;
  const retryLater = () => job.schedule(new Date(Date.now() + AUTO_CLOCKOUT_RETRY_MS)).save();
  let owned = null; // { event, token } once this run owns finishing the session
  try {
    const pending = await ClockEvents.findOneAsync({
      _id: new ObjectId(clockEventId),
      autoClockoutPending: true,
    });
    if (pending) {
      // Another run (this session's other 8h job, or an earlier try) may be
      // finishing it right now; only one may, so this one comes back later.
      const token = await acquireCloseLease(pending._id, 'autoClockoutPending');
      if (!token) {
        await retryLater();
        return;
      }
      owned = { event: pending, token };
    } else {
      // A fresh claim holds the lease from the same write.
      const claimed = await claimAutoClockout(userId, teamId, now, {
        ...onlyIf,
        _id: new ObjectId(clockEventId),
      });
      if (claimed) owned = claimed;
    }
    if (owned) await finishAutoClockOut(owned.event, owned.token);
    await job.remove(); // one-shot: remove so it doesn't re-fire
  } catch (err) {
    console.error('[agenda] auto clock-out failed, will resume:', err);
    if (owned) await releaseCloseLease(owned.event._id, owned.token).catch(() => {});
    await retryLater();
  }
}

export async function initAgenda() {
  // Reuse Meteor's already-open MongoDB connection instead of opening a second
  // client — avoids a duplicate pool and the eager-connect failures that would
  // otherwise crash the server (the agenda client cannot tolerate a transient
  // DNS miss the way Meteor's retrying driver can).
  //
  // notificationChannel watches `agendajobs` via a MongoDB change stream (our
  // replica set already has one — Meteor's own live queries require it).
  // processEvery is still what discovers a job at all: on each tick Agenda
  // looks for anything due within the next processEvery window and, once
  // found, times its exact delivery with a per-job setTimeout — so ordinary
  // future schedules (minutes to months out) were already delivered with
  // sub-second precision, just discovered up to one processEvery tick in
  // advance. The change stream closes the one real gap in that: a job whose
  // due time already falls inside the window the moment it's written or
  // rescheduled (e.g. a reschedule to a few seconds out) would otherwise sit
  // until the next periodic tick to even be noticed; the change stream
  // notifies for it immediately instead.
  const notificationChannel = new MongoChangeStreamNotificationChannel({
    db: rawDb(),
    collection: 'agendajobs',
  });
  notificationChannel.on('error', (err) =>
    console.error(
      '[agenda] change-stream notification channel error (falling back to polling):',
      err,
    ),
  );
  _agenda = new Agenda({
    backend: new MongoBackend({ mongo: rawDb(), collection: 'agendajobs' }),
    processEvery: '30 seconds',
    defaultLockLifetime: 10_000,
    notificationChannel,
  });

  // ── Job: 4h "Take a Break" reminder ──────────────────────────────────────
  _agenda.define('shift-4h-reminder', async (job) => {
    const { clockEventId, userId, teamId } = job.attrs.data;
    const event = await findOpenEvent(clockEventId);
    if (!event) {
      await job.remove();
      return;
    } // already clocked out — nothing to do
    await notifyUser(userId, {
      title: 'Huddle',
      body: 'Take a break. You have worked for 4 hours.',
      data: { type: 'break-reminder-4h', teamId, clockEventId, url: '/app/clock' },
    });
    await job.remove(); // one-shot: remove so it doesn't re-fire
  });

  // ── Job: 7h45m shift-end reminder ────────────────────────────────────────
  _agenda.define('shift-end-reminder', async (job) => {
    const { clockEventId, userId, teamId } = job.attrs.data;
    const event = await findOpenEvent(clockEventId);
    if (!event) return; // already clocked out
    if (event.autoClockoutAgreed) return; // already agreed — no need to prompt again
    if (event.notifiedAt7h45m) return; // reminder already sent — prevent duplicates

    const breaks = await findBreaksForEvent(clockEventId);
    const now = Date.now();
    const workSeconds = computeWorkSeconds(event, breaks, now);

    if (workSeconds < SHIFT_END_WORK_SECS) {
      const remainingSecs = SHIFT_END_WORK_SECS - workSeconds;
      await job.schedule(new Date(now + remainingSecs * 1000)).save();
      return;
    }

    const reminder = await notifyUser(userId, {
      title: 'Huddle',
      body: 'You are approaching 8 hours. Would you like to continue working or clock out?',
      data: { type: 'shift-end-reminder', clockEventId, teamId, url: '/app/clock' },
    });
    // No reminder means the organization turned shift-end reminders off (#784).
    // Without a prompt there is nothing to miss, so no automatic clock-out either.
    if (!reminder) {
      await job.remove();
      return;
    }

    await ClockEvents.updateAsync(
      { _id: event._id, endTime: null },
      { $set: { notifiedAt7h45m: now } },
    );

    await scheduleMissedClockout(clockEventId, userId, teamId, event.startTime);
    await job.remove(); // one-shot: remove so it doesn't re-fire
  });

  // ── Job: 8h auto-clockout (agreed) ───────────────────────────────────────
  _agenda.define('shift-auto-clockout', async (job) => {
    const { clockEventId } = job.attrs.data;
    const event = await findOpenEvent(clockEventId);
    if (!event) return runAutoClockOut(job, { onlyIf: AGREED_ONLY_IF, now: Date.now() }); // finishes an interrupted one
    if (!event.autoClockoutAgreed) return; // user changed their mind

    const breaks = await findBreaksForEvent(clockEventId);
    const now = Date.now();
    const workSeconds = computeWorkSeconds(event, breaks, now);

    if (workSeconds < AUTO_CLOCKOUT_WORK_SECS) {
      const remainingSecs = AUTO_CLOCKOUT_WORK_SECS - workSeconds;
      await job.schedule(new Date(now + remainingSecs * 1000)).save();
      return;
    }

    await runAutoClockOut(job, { onlyIf: AGREED_ONLY_IF, now });
  });

  // ── Job: 8h missed auto-clockout ─────────────────────────────────────────
  _agenda.define('shift-missed-clockout', async (job) => {
    const { clockEventId } = job.attrs.data;
    const event = await findOpenEvent(clockEventId);
    if (!event) return runAutoClockOut(job, { onlyIf: MISSED_ONLY_IF, now: Date.now() }); // finishes an interrupted one
    if (event.shiftReminderResponse === 'disagreed') return; // respected "Continue Working"
    if (event.autoClockoutAgreed) return; // agreed path handled by shift-auto-clockout

    const breaks = await findBreaksForEvent(clockEventId);
    const now = Date.now();
    const workSeconds = computeWorkSeconds(event, breaks, now);

    if (workSeconds < AUTO_CLOCKOUT_WORK_SECS) {
      const remainingSecs = AUTO_CLOCKOUT_WORK_SECS - workSeconds;
      await job.schedule(new Date(now + remainingSecs * 1000)).save();
      return;
    }

    await runAutoClockOut(job, { onlyIf: MISSED_ONLY_IF, now });
  });

  // ── Job: clock-in notice for a plan that never landed (#959) ─────────────
  // A clock-in waiting for its plan tells admins when the plan lands, linking
  // it; this sends the notice without one if it hasn't by now.
  _agenda.define(CLOCK_IN_NOTICE_JOB, async (job) => {
    const { clockEventId, userId, teamId } = job.attrs.data;
    await notifyClockIn({ userId, teamId, clockEventId, claimed: true });
    await job.remove();
  });
  // The same for a clock-out's notices and its wrap-up: linking the plan instead.
  _agenda.define(CLOCK_OUT_NOTICE_JOB, async (job) => {
    const { clockEventId, userId, teamId } = job.attrs.data;
    const sessionPost = await findSessionPost(teamId, userId, clockEventId);
    await notifyClockOutClaimed({
      userId,
      teamId,
      clockEventId,
      postId: sessionPost?._id.toHexString(),
    });
    await job.remove();
  });

  // ── Job: tell the team a standup started, once its undo window is over (#967) ─
  _agenda.define(STANDUP_ANNOUNCE_JOB, async (job) => {
    const { teamId, conversationId, starterId } = job.attrs.data;
    // Claim the announcement: only while the standup is open and not announced,
    // and an Undo only closes one that is not. Whichever claims first wins, so
    // an Undo in flight is never announced and an announced standup is never
    // undone. An undone standup is gone, so it is never announced.
    const workday = await rawDb()
      .collection('huddleConversations')
      .findOneAndUpdate(
        { _id: new ObjectId(conversationId), open: true, announcedAt: { $exists: false } },
        { $set: { announcedAt: new Date() } },
        { returnDocument: 'after' },
      );
    const team = workday ? await findTeam(teamId) : null;
    if (team) await notifyStandupStarted(team, starterId, workday);
    await job.remove();
  });

  // ── Job: deliver a scheduled Huddle post (#596) ──────────────────────────
  _agenda.define(POST_DELIVERY_JOB, async (job) => {
    const postId = String(job.attrs.data.postId);
    if (!(await deliverPost(postId)) && (await isPostStillAwaitingDelivery(postId))) {
      // A reschedule moved deliverAt later while this run was already
      // dequeued, upserting the SAME job row onto the new time. Removing it
      // now would delete that reschedule along with this stale run. Agenda's
      // own end-of-run state write can still null the row's new nextRunAt;
      // the POST_SWEEP_JOB below delivers the post if that happens.
      return;
    }
    await job.remove(); // one-shot: remove so it doesn't re-fire
  });

  // ── Job: deliver overdue scheduled Huddle posts (#596) ──────────────────
  // Backstop for a post whose delivery job can no longer fire — e.g. Agenda
  // nulled the row's nextRunAt when a reschedule landed mid-run. Delivery is
  // atomic, so racing the post's own job, "Send now", a reschedule or a
  // delete is harmless: at most one of them delivers, and only the post's
  // current deliverAt counts as due.
  _agenda.define(POST_SWEEP_JOB, async () => {
    const overdue = await rawDb()
      .collection('huddlePosts')
      .find(
        { deliveredAt: null, deliverAt: { $lte: new Date(Date.now() - POST_SWEEP_GRACE_MS) } },
        { projection: { _id: 1 } },
      )
      .sort({ deliverAt: 1 })
      .limit(POST_SWEEP_BATCH)
      .toArray();
    for (const { _id } of overdue) {
      const postId = _id.toHexString();
      try {
        await deliverPost(postId);
        // Delivered or deleted (an author who left the team) is final — such
        // a post can't be rescheduled — so its job row can only be dead.
        if (!(await isPostStillAwaitingDelivery(postId))) await cancelPostDelivery(postId);
      } catch (err) {
        console.error(`[huddle] sweep failed to deliver post ${postId}:`, err);
      }
    }
  });

  // ── Job: sync every linked GitHub repository with its team (#939) ──────
  _agenda.define(REPO_SYNC_JOB, async () => {
    await syncAllLinks();
  });

  // ── Job: retry a delivery's failed mention notifications (#596) ─────────
  _agenda.define(MENTION_RETRY_JOB, async (job) => {
    const { postId, recipientIds, attempt = 1 } = job.attrs.data;
    const stillFailed = recipientIds?.length
      ? await retryMentionNotifications(postId, recipientIds)
      : [];
    if (!stillFailed.length) {
      await job.remove();
      return;
    }
    if (attempt >= MENTION_RETRY_MAX_ATTEMPTS) {
      console.error(
        `[huddle] giving up on mention notifications for post ${postId}, recipients: ${stillFailed.join(', ')}`,
      );
      await job.remove();
      return;
    }
    job.attrs.data = { postId, recipientIds: stillFailed, attempt: attempt + 1 };
    await job.schedule(new Date(Date.now() + MENTION_RETRY_DELAY_MS * attempt)).save();
  });

  // Processor loop is opt-in during coexistence (see file header).
  if (process.env.METEOR_AGENDA_ENABLED === 'true') {
    await _agenda.start();
    await _agenda.every('1 minute', POST_SWEEP_JOB);
    await _agenda.every('10 minutes', REPO_SYNC_JOB);
    console.log(
      '[agenda] processor started — jobs: shift-4h-reminder, shift-end-reminder, shift-auto-clockout, shift-missed-clockout, clock-in-notice, clock-out-notice, huddle-post-deliver, huddle-mention-retry, huddle-post-sweep, repo-links-sync',
    );
  } else {
    console.log(
      '[agenda] jobs defined; processor disabled (set METEOR_AGENDA_ENABLED=true to run in Meteor)',
    );
  }
}

export async function stopAgenda() {
  await _agenda?.stop();
  console.log('[agenda] stopped');
}

// ── Scheduling helpers ──────────────────────────────────────────────────────

/** Schedule the 4h break + 7h45m shift-end reminders for a new clock session. */
export async function scheduleClockJobs(clockEventId, userId, teamId, startTimeMs) {
  const data = { clockEventId, userId, teamId };
  const now = Date.now();
  const fourHourAt = new Date(startTimeMs + FOUR_HOURS_MS);
  const shiftEndAt = new Date(startTimeMs + SHIFT_END_MS);

  if (fourHourAt.getTime() > now) {
    await _agenda
      .create('shift-4h-reminder', data)
      .unique({ 'data.clockEventId': clockEventId, name: 'shift-4h-reminder' })
      .schedule(fourHourAt)
      .save();
  }

  if (shiftEndAt.getTime() > now) {
    await _agenda
      .create('shift-end-reminder', data)
      .unique({ 'data.clockEventId': clockEventId, name: 'shift-end-reminder' })
      .schedule(shiftEndAt)
      .save();
  }
}

/** Re-evaluate jobs after an admin edits a session's startTime. */
export async function rescheduleClockJobs(
  clockEventId,
  userId,
  teamId,
  newStartTimeMs,
  autoClockoutAgreed,
) {
  await cancelClockJobs(clockEventId);
  await scheduleClockJobs(clockEventId, userId, teamId, newStartTimeMs);
  if (autoClockoutAgreed) {
    await scheduleAutoClockout(clockEventId, userId, teamId, newStartTimeMs);
  }
}

/** Schedule the 8h auto-clockout (user clicked "Agree to Clock Out"). */
export async function scheduleAutoClockout(clockEventId, userId, teamId, startTimeMs) {
  const data = { clockEventId, userId, teamId };
  const autoClockoutAt = new Date(startTimeMs + AUTO_CLOCKOUT_MS);
  const fireAt =
    autoClockoutAt.getTime() > Date.now() ? autoClockoutAt : new Date(Date.now() + 5_000);

  await _agenda
    .create('shift-auto-clockout', data)
    .unique({ 'data.clockEventId': clockEventId, name: 'shift-auto-clockout' })
    .schedule(fireAt)
    .save();
}

/** Schedule the 8h missed-clockout for users who never respond to the reminder. */
export async function scheduleMissedClockout(clockEventId, userId, teamId, startTimeMs) {
  const data = { clockEventId, userId, teamId };
  const missedAt = new Date(startTimeMs + AUTO_CLOCKOUT_MS);
  const fireAt = missedAt.getTime() > Date.now() ? missedAt : new Date(Date.now() + 30_000);

  await _agenda
    .create('shift-missed-clockout', data)
    .unique({ 'data.clockEventId': clockEventId, name: 'shift-missed-clockout' })
    .schedule(fireAt)
    .save();
}

/** Send a clock action's notices without its post if the post hasn't landed by then (#959). */
async function schedulePostNotice(name, clockEventId, userId, teamId) {
  await _agenda
    .create(name, { clockEventId, userId, teamId })
    .unique({ 'data.clockEventId': clockEventId, name })
    .schedule(new Date(Date.now() + POST_NOTICE_WAIT_MS))
    .save();
}

/** A clock-in's admin notice, if its plan hasn't landed in time (#959). */
export const scheduleClockInNotice = (clockEventId, userId, teamId) =>
  schedulePostNotice(CLOCK_IN_NOTICE_JOB, clockEventId, userId, teamId);

/** A clock-out's notices, if its wrap-up hasn't landed in time (#959). */
export const scheduleClockOutNotice = (clockEventId, userId, teamId) =>
  schedulePostNotice(CLOCK_OUT_NOTICE_JOB, clockEventId, userId, teamId);

/** Announce a started standup to its team at `at`, unless it is undone before then (#967). */
export async function scheduleStandupAnnouncement(teamId, conversationId, starterId, at) {
  if (!_agenda) throw new Error('Agenda is not initialised');
  await _agenda
    .create(STANDUP_ANNOUNCE_JOB, { teamId, conversationId, starterId })
    .unique({ 'data.conversationId': conversationId, name: STANDUP_ANNOUNCE_JOB })
    .schedule(at)
    .save();
}

/** Drop a standup's pending announcement (it was undone). */
export async function cancelStandupAnnouncement(conversationId) {
  if (!_agenda) return;
  await _agenda.cancel({ name: STANDUP_ANNOUNCE_JOB, 'data.conversationId': conversationId });
}

/** Cancel all pending jobs for a clock event (manual clock-out or delete). */
export async function cancelClockJobs(clockEventId) {
  await _agenda.cancel({ data: { clockEventId } });
}

/** (Re)schedule delivery of a scheduled Huddle post at `deliverAt`. `.unique()`
 *  upserts the job in place, so a reschedule can never leave the post with no
 *  delivery job (the cancel-then-create it replaces could, if the create step
 *  failed after the cancel succeeded). */
export async function schedulePostDelivery(postId, deliverAt) {
  if (!_agenda) throw new Error('Agenda is not initialised');
  await _agenda
    .create(POST_DELIVERY_JOB, { postId })
    .unique({ 'data.postId': postId, name: POST_DELIVERY_JOB })
    .schedule(deliverAt)
    .save();
}

/**
 * Deliver a due scheduled post and queue a retry for any mention it couldn't
 * send — the post is visible either way, so those recipients aren't dropped.
 * True when this call delivered it.
 */
async function deliverPost(postId) {
  const { delivered, failedRecipientIds } = await deliverScheduledPost(postId);
  if (delivered && failedRecipientIds?.length) scheduleMentionRetry(postId, failedRecipientIds);
  return delivered;
}

/** Drop a scheduled post's pending delivery (sent now, or deleted). */
export async function cancelPostDelivery(postId) {
  await _agenda?.cancel({ name: POST_DELIVERY_JOB, data: { postId } });
}

/**
 * Retry `recipientIds` whose mention notification a delivery couldn't send.
 * Fire-and-forget: scheduling failures are logged, not thrown, since the
 * post is already visible regardless of whether this succeeds.
 */
export function scheduleMentionRetry(postId, recipientIds) {
  if (!_agenda || !recipientIds?.length) return;
  _agenda
    .create(MENTION_RETRY_JOB, { postId, recipientIds, attempt: 1 })
    .schedule(new Date(Date.now() + MENTION_RETRY_DELAY_MS))
    .save()
    .catch((err) => console.error('[huddle] failed to schedule mention retry:', err));
}

/** Cancel a single named job for a clock event. */
export async function cancelClockJobsByName(clockEventId, name) {
  await _agenda.cancel({ name, data: { clockEventId } });
}
