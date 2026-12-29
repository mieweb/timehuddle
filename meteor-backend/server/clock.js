/**
 * Clock — full port of backend/src/services/clock.service.ts onto Meteor.
 *
 * This is the M1 clock cutover: Meteor becomes the clock/timer/notification
 * writer for the clock domain. Every method mirrors a ClockService method,
 * including the side-effect pipeline (Agenda reminders, admin/self
 * notifications, activity log, timer close-out/restart). Break math is shared
 * with the Agenda jobs via clock-core so accumulatedTime stays consistent.
 *
 * Reactive delivery: writes hit the shared collections (oplog) so the
 * `clock.liveForTeams` / `timers.liveForUser` / `notifications.liveForUser`
 * publications fan out automatically — no WebSocket/SSE broadcast needed.
 */
import { clockStartTime, clockStopTime, pendingPostTime } from './clock-time-core.js';
import { settleSessionPost } from './session-post-settle';
import { Meteor } from 'meteor/meteor';
import { Mongo, MongoInternals } from 'meteor/mongo';
import { ClockEvents, ClockBreaks, Teams, isValidId, rawDb } from './collections';
import { requireIdentity, findUserById } from './auth-bridge';
import { requireTeamMembership } from './permissions';
import { localAllocationsFor } from './local-time-log';
import { resolveSettings } from './settings';
import {
  CLOSE_LEASE_MS,
  acquireCloseLease,
  completeClose,
  newCloseLeaseToken,
  releaseCloseLease,
  renewCloseLease,
  toPublicClockEvent,
  breakSignature,
  classifyBreak,
  computeDeductedBreakSeconds,
  computeWorkSeconds,
  computeTotalBreakSeconds,
  findBreaksForEvent,
  findBreaksForEvents,
  findSessionPost,
  toBreakEntries,
  normalizeBreakEntries,
} from './clock-core';
import {
  announceBreakTimers,
  closeAllForUser,
  restartBreakTimers,
  ticketSessionsForClockEvents,
  withTimerTransition,
} from './timer-core';
import {
  notifyClockAdmins,
  notifyClockIn,
  notifyClockOut,
  notifyClockOutClaimed,
  userDisplayName,
} from './notify-core';
import { carryOverPins } from './carry-over';
import { addRedmineReceipts } from './redmine-receipts';
import { endSnoozeUntilClockIn } from './notification-prefs';
import { deleteNotifications } from './push';
import { emitActivity, ActivityType } from './activity-core';
import { openFirstStandup } from './conversations';
import { requiresApproval, findTeamById, submitChangeRequest } from './timesheet-change-requests';
import {
  scheduleClockJobs,
  scheduleClockInNotice,
  scheduleClockOutNotice,
  rescheduleClockJobs,
  scheduleAutoClockout,
  cancelClockJobs,
  cancelClockJobsByName,
} from './agenda';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const oid = (hex) => new Mongo.ObjectID(hex);

/** Load one team the user belongs to (member or admin), or null. */
async function findUserTeam(userId, teamId) {
  if (!isValidId(teamId)) return null;
  return Teams.findOneAsync({
    _id: oid(teamId),
    $or: [{ members: userId }, { admins: userId }],
  });
}

// ─── Mutations ───────────────────────────────────────────────────────────────
// Extracted from the methods below so an approved change request can replay the
// exact same write the direct path would have made. `actorId` is the person the
// change is attributed to, which is the requester even when an admin approves.
// `notifyAdmins` is off on that path: the admins asked for the change to happen,
// so telling them it happened is noise — and it reached the approver as "someone
// else edited this", which reads like a different event entirely.

/**
 * Whether a manual entry for this range could be inserted right now.
 *
 * Run both before queueing a change request and again on replay: checking only
 * at replay lets an entry that can never be applied sit in the review queue,
 * and checking only at submission lets an overlap appear while it waits.
 */
export async function assertManualRangeUsable({ userId, startTime, endTime }) {
  const now = Date.now();
  if (startTime > now || endTime > now) {
    throw new Meteor.Error('invalid-range', 'Times must be in the past');
  }
  if (endTime <= startTime) throw new Meteor.Error('invalid-range', 'End is before start');

  const overlapping = await ClockEvents.findOneAsync({
    userId,
    startTime: { $lt: endTime },
    $or: [{ endTime: null }, { endTime: { $gt: startTime } }],
  });
  if (overlapping) {
    throw new Meteor.Error('overlap', 'This entry overlaps an existing clock session');
  }
}

/**
 * The times an update would leave the event with, or a throw if they're not a
 * range. Shared with the gate so an impossible edit is refused outright rather
 * than queued as a change no approval could ever apply.
 */
export function effectiveRangeFor(event, { startTime, endTime }) {
  const effectiveStart = typeof startTime === 'number' ? startTime : event.startTime;
  const effectiveEnd =
    endTime === null ? null : typeof endTime === 'number' ? endTime : event.endTime;
  if (effectiveEnd !== null && effectiveEnd < effectiveStart) {
    throw new Meteor.Error('invalid-range', 'End is before start');
  }
  return { effectiveStart, effectiveEnd };
}

/**
 * Apply new times/breaks to an existing clock event.
 *
 * `onCommit` fires immediately before the first write, so a caller replaying
 * this can tell a validation refusal from a failure part-way through.
 */
export async function applyClockUpdate(
  event,
  { startTime, endTime, breaks },
  actorId,
  { notifyAdmins = true, onCommit } = {}
) {
  const clockEventId = event._id.toHexString();
  const { effectiveStart, effectiveEnd } = effectiveRangeFor(event, { startTime, endTime });

  const existingBreaks = await findBreaksForEvent(clockEventId);
  const requestedBreaks = Array.isArray(breaks) ? toBreakEntries(breaks) : existingBreaks;
  const normalizedBreaks = normalizeBreakEntries(requestedBreaks, effectiveStart, effectiveEnd);

  const classifiedBreaks = normalizedBreaks.map((b) => {
    if (b.endTime === null || b.type !== undefined) return b;
    const durationSeconds = Math.floor((b.endTime - b.startTime) / 1000);
    return { ...b, ...classifyBreak(durationSeconds) };
  });

  onCommit?.();
  await ClockBreaks.removeAsync({ clockEventId });
  for (const b of classifiedBreaks) {
    await ClockBreaks.insertAsync({ clockEventId, ...b });
  }

  const $set = {};
  if (typeof startTime === 'number') $set.startTime = startTime;
  if (endTime === null) $set.endTime = null;
  else if (typeof endTime === 'number') $set.endTime = endTime;

  if (effectiveEnd !== null) {
    const now = Date.now();
    const deductedSeconds = computeDeductedBreakSeconds(classifiedBreaks, now);
    const spanSeconds = Math.max(0, Math.floor((effectiveEnd - effectiveStart) / 1000));
    $set.accumulatedTime = Math.max(0, spanSeconds - deductedSeconds);
  }

  if (Object.keys($set).length > 0) await ClockEvents.updateAsync(event._id, { $set });

  if (typeof startTime === 'number' && event.endTime === null) {
    rescheduleClockJobs(
      clockEventId,
      event.userId,
      event.teamId,
      startTime,
      event.autoClockoutAgreed === true
    ).catch((err) => console.error('[agenda] rescheduleClockJobs failed:', err));
  }

  const updated = await ClockEvents.findOneAsync(event._id);
  if (!updated) throw new Meteor.Error('not-found', 'Clock event not found');
  const updatedBreaks = await findBreaksForEvent(clockEventId);

  if (notifyAdmins) {
    notifyClockAdmins(actorId, event.teamId, updated.startTime, 'updated').catch((err) =>
      console.error('[clock] notify admins failed:', err)
    );
  }
  return toPublicClockEvent(updated, updatedBreaks);
}

/** Remove a clock event along with its breaks, attachments and pending jobs. */
export async function applyClockDelete(event, actorId, { notifyAdmins = true, onCommit } = {}) {
  const clockEventId = event._id.toHexString();
  onCommit?.();
  await ClockEvents.removeAsync(event._id);
  cancelClockJobs(clockEventId).catch((err) =>
    console.error('[agenda] cancelClockJobs on delete failed:', err)
  );
  await ClockBreaks.removeAsync({ clockEventId });
  await rawDb()
    .collection('attachments')
    .deleteMany({ 'attachedTo.kind': 'clock', 'attachedTo.id': clockEventId });

  if (notifyAdmins) {
    notifyClockAdmins(actorId, event.teamId, event.startTime, 'deleted').catch((err) =>
      console.error('[clock] notify admins failed:', err)
    );
  }
  return { ok: true };
}

/** Insert a completed clock event for a past range (manual backfill). */
export async function applyClockCreateManual({
  userId,
  teamId,
  startTime,
  endTime,
  notifyAdmins = true,
  onCommit,
}) {
  await assertManualRangeUsable({ userId, startTime, endTime });

  onCommit?.();
  const _id = await ClockEvents.insertAsync({
    userId,
    teamId,
    startTime,
    accumulatedTime: Math.floor((endTime - startTime) / 1000),
    endTime,
  });
  const created = await ClockEvents.findOneAsync(_id);
  if (notifyAdmins) {
    notifyClockAdmins(userId, teamId, startTime, 'added').catch((err) =>
      console.error('[clock] notify admins failed:', err)
    );
  }
  return toPublicClockEvent(created, []);
}

// History reads one user's events newest first; team status reads a team's day;
// every read then loads the breaks of the events it found.
Meteor.startup(async () => {
  try {
    await ClockEvents.createIndexAsync({ userId: 1, startTime: -1 });
    await ClockEvents.createIndexAsync({ teamId: 1, startTime: -1 });
    await ClockBreaks.createIndexAsync({ clockEventId: 1 });
  } catch (error) {
    console.error('[clock] failed to create indexes:', error);
  }
});

/** Change the break and all its timers in one transaction, then announce the change. */
async function changeBreak(userId, teamId, paused) {
  const event = await ClockEvents.findOneAsync({ userId, teamId, endTime: null });
  if (!event) throw new Meteor.Error('not-found', 'No active clock event');
  const clockEventId = event._id.toHexString();
  const collection = rawDb().collection('clockbreaks');
  const result = await withTimerTransition(userId, clockEventId, async (session, now) => {
    const breaks = await collection.find({ clockEventId }, { session }).sort({ startTime: 1 }).toArray();
    const open = breaks.find((b) => b.endTime === null);
    if (paused) {
      if (open) throw new Meteor.Error('already-paused', 'Already on a break');
      const next = { clockEventId, startTime: now, endTime: null };
      await collection.insertOne(next, { session });
      const timers = await closeAllForUser(userId, now, { session });
      return { breaks: [...breaks, next], timers, now };
    }
    if (!open) throw new Meteor.Error('not-paused', 'Not on a break');
    const end = { endTime: now, ...classifyBreak(Math.floor((now - open.startTime) / 1000)) };
    await collection.updateOne({ _id: open._id }, { $set: end }, { session });
    const timers = await restartBreakTimers(userId, clockEventId, open.startTime, now, session);
    return { breaks: breaks.map((b) => (b === open ? { ...b, ...end } : b)), timers, now };
  });
  await announceBreakTimers(result.timers, result.now, paused);
  return toPublicClockEvent(event, result.breaks);
}

Meteor.methods({
  /** The caller's active clock event in a team, or null. */
  async 'clock.active'({ teamId } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    await requireTeamMembership(userId, teamId);
    const event = await ClockEvents.findOneAsync({
      userId,
      teamId,
      endTime: null,
    });
    if (!event) return null;
    const breaks = await findBreaksForEvent(event._id.toHexString());
    return toPublicClockEvent(event, breaks);
  },

  /** The caller's active clock event across any team, or null (frontend getActive). */
  async 'clock.activeForUser'() {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const event = await ClockEvents.findOneAsync({ userId, endTime: null });
    if (!event) return null;
    const breaks = await findBreaksForEvent(event._id.toHexString());
    return toPublicClockEvent(event, breaks);
  },

  /** Live clock status for a team: { event, workSeconds, isPaused } or null. */
  async 'clock.status'({ teamId } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    await requireTeamMembership(userId, teamId);
    const event = await ClockEvents.findOneAsync({
      userId,
      teamId,
      endTime: null,
    });
    if (!event) return null;
    const breaks = await findBreaksForEvent(event._id.toHexString());
    const now = Date.now();
    return {
      event: toPublicClockEvent(event, breaks),
      workSeconds: computeWorkSeconds(event, breaks, now),
      isPaused: breaks.some((b) => b.endTime === null),
    };
  },

  /**
   * The caller's clock events, newest first. With no options: their whole history
   * (timesheet). `teamId`, `completed` and `limit` narrow it, e.g. to the last few
   * finished sessions on one team.
   */
  async 'clock.events'({ teamId, completed, limit } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) {
      throw new Meteor.Error('validation-error', 'limit must be an integer from 1 to 100');
    }
    const selector = {
      userId,
      ...(typeof teamId === 'string' && teamId ? { teamId } : {}),
      ...(completed ? { endTime: { $ne: null } } : {}),
    };
    const events = await ClockEvents.find(selector, {
      sort: { startTime: -1 },
      ...(limit ? { limit } : {}),
    }).fetchAsync();
    const eventIds = events.map((e) => e._id.toHexString());
    const allBreaks = await findBreaksForEvents(eventIds);
    const breaksByEventId = new Map();
    for (const b of allBreaks) {
      const arr = breaksByEventId.get(b.clockEventId) ?? [];
      arr.push(b);
      breaksByEventId.set(b.clockEventId, arr);
    }
    return events.map((e) =>
      toPublicClockEvent(e, breaksByEventId.get(e._id.toHexString()) ?? [])
    );
  },

  /**
   * Clock in: close any dangling open events, open a new one, fire
   * side-effects. The time is the server's (#959); a press time older apps
   * still send (`at`) is ignored. `planComing`: the plan is posted right after
   * and takes this clock-in's time. A `dateKey` older apps still send is
   * ignored: clocking in no longer starts a standup (#957).
   */
  async 'clock.start'({ teamId, planPostId, planComing, dateKey } = {}) {
    const identity = await requireIdentity(this);
    return clockStart(identity.userId, { teamId, planPostId, planComing, dateKey });
  },

  /**
   * Clock out: cancel jobs, close timers + open break, recompute, notify,
   * log. The time is the server's (#959); `at` from older apps is ignored.
   * `wrapUpComing`: the wrap-up is posted right after and takes this
   * clock-out's time.
   */
  async 'clock.stop'({ teamId, wrapUpComing } = {}) {
    const identity = await requireIdentity(this);
    return clockStop(identity.userId, { teamId, wrapUpComing });
  },

  /**
   * The caller's ended session in `teamId` still waiting for its wrap-up
   * (#959), or null: the Clock page offers to post it, and clocking in again
   * waits for it.
   */
  async 'clock.pendingWrapUp'({ teamId } = {}) {
    const identity = await requireIdentity(this);
    const event = await ClockEvents.findOneAsync(
      { userId: identity.userId, teamId, wrapUpPending: true },
      { sort: { endTime: -1 } }
    );
    return event ? toPublicClockEvent(event, await findBreaksForEvent(event._id.toHexString())) : null;
  },

  /** Pause (break start): close every running timer, open a break. */
  async 'clock.pause'({ teamId } = {}) {
    const { userId } = await requireIdentity(this);
    return changeBreak(userId, teamId, true);
  },

  /** Resume (break end): close + classify the open break, restart the timers it stopped. */
  async 'clock.resume'({ teamId } = {}) {
    const { userId } = await requireIdentity(this);
    return changeBreak(userId, teamId, false);
  },

  /** Update a clock event's timestamps and optional break intervals. */
  async 'clock.updateTimes'({
    clockEventId,
    startTime,
    endTime,
    breaks,
    description,
    videoUrl,
  } = {}) {
    const identity = await requireIdentity(this);
    const requesterId = identity.userId;
    if (!isValidId(clockEventId)) throw new Meteor.Error('not-found', 'Clock event not found');
    const event = await ClockEvents.findOneAsync(oid(clockEventId));
    if (!event) throw new Meteor.Error('not-found', 'Clock event not found');

    if (event.userId !== requesterId) {
      const adminTeam = await Teams.findOneAsync({ _id: oid(event.teamId), admins: requesterId });
      if (!adminTeam) throw new Meteor.Error('forbidden', 'Not allowed to edit this event');
    }

    // By id, not by membership: the owner is authorised above on ownership
    // alone, so resolving the team through `findUserTeam` would return null
    // once they leave it — and a null team needs no approval, which would let
    // a former member rewrite that team's payroll directly.
    const team = await findTeamById(event.teamId);
    if (requiresApproval(team, requesterId)) {
      // Refused now rather than queued: an end before the start is a change no
      // approval could ever apply.
      effectiveRangeFor(event, { startTime, endTime });
      const request = await submitChangeRequest({
        requesterId,
        team,
        kind: 'clock',
        action: 'update',
        targetId: clockEventId,
        payload: { startTime, endTime, breaks },
        baseline: {
          startTime: event.startTime,
          endTime: event.endTime ?? null,
          // Replay replaces every break, so a pause/resume during review has to
          // count as drift even when the session's range is untouched.
          breaks: breakSignature(await findBreaksForEvent(clockEventId)),
        },
        description,
        videoUrl,
      });
      return { pending: true, request };
    }

    return applyClockUpdate(event, { startTime, endTime, breaks }, requesterId);
  },

  /** Delete a clock event (owner or team admin). */
  async 'clock.deleteEvent'({ clockEventId, description, videoUrl } = {}) {
    const identity = await requireIdentity(this);
    const requesterId = identity.userId;
    if (!isValidId(clockEventId)) throw new Meteor.Error('not-found', 'Clock event not found');
    const event = await ClockEvents.findOneAsync(oid(clockEventId));
    if (!event) throw new Meteor.Error('not-found', 'Clock event not found');

    if (event.userId !== requesterId) {
      const adminTeam = await Teams.findOneAsync({ _id: oid(event.teamId), admins: requesterId });
      if (!adminTeam) throw new Meteor.Error('forbidden', 'Not allowed to delete this event');
    }

    const team = await findTeamById(event.teamId);
    if (requiresApproval(team, requesterId)) {
      const request = await submitChangeRequest({
        requesterId,
        team,
        kind: 'clock',
        action: 'delete',
        targetId: clockEventId,
        payload: {},
        description,
        videoUrl,
      });
      return { pending: true, request };
    }

    return applyClockDelete(event, requesterId);
  },

  /** Create a completed clock event for a past time range (manual backfill). */
  async 'clock.createManual'({ teamId, startTime, endTime, description, videoUrl } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const team = await findUserTeam(userId, teamId);
    if (!team) throw new Meteor.Error('forbidden', 'Not a member of this team');

    if (requiresApproval(team, userId)) {
      // Validated before queueing: an entry that overlaps or sits in the future
      // can never be applied, so it has no business reaching a reviewer.
      await assertManualRangeUsable({ userId, startTime, endTime });
      const request = await submitChangeRequest({
        requesterId: userId,
        team,
        kind: 'clock',
        action: 'create',
        payload: { teamId, startTime, endTime },
        description,
        videoUrl,
      });
      return { pending: true, request };
    }

    return applyClockCreateManual({ userId, teamId, startTime, endTime });
  },

  /** Timesheet data for a user over a date range (epoch-ms boundaries). */
  async 'clock.timesheet'({ userId, startMs, endMs } = {}) {
    const identity = await requireIdentity(this);
    const requesterId = identity.userId;
    const targetUserId = userId;

    if (requesterId !== targetUserId) {
      const sharedAdminTeam = await Teams.findOneAsync({
        admins: requesterId,
        $or: [{ members: targetUserId }, { admins: targetUserId }],
      });
      if (!sharedAdminTeam) throw new Meteor.Error('forbidden', 'Not allowed to view timesheet');
    }

    const events = await ClockEvents.find(
      { userId: targetUserId, startTime: { $gte: startMs, $lte: endMs } },
      { sort: { startTime: -1 } }
    ).fetchAsync();

    const eventIds = events.map((e) => e._id.toHexString());
    const allBreaks = await findBreaksForEvents(eventIds);
    const breaksByEventId = new Map();
    for (const b of allBreaks) {
      const arr = breaksByEventId.get(b.clockEventId) ?? [];
      arr.push(b);
      breaksByEventId.set(b.clockEventId, arr);
    }

    // Ticket timers that ran inside these shifts. A shift with none gets
    // an empty array, which the row renders exactly as it did before. An admin
    // reading someone else's sheet gets titles only for tickets they could open.
    const [ticketSessionsByEvent, allocations] = await Promise.all([
      ticketSessionsForClockEvents(targetUserId, eventIds, requesterId),
      localAllocationsFor(targetUserId, eventIds, requesterId),
    ]);
    // What of each session's day reached Redmine (#916): on your own sheet
    // only, since a receipt names entries in your own Redmine.
    if (requesterId === targetUserId) await addRedmineReceipts(targetUserId, ticketSessionsByEvent);

    const now = Date.now();
    const sessions = events
      .map((e) => ({
        ...toPublicClockEvent(e, breaksByEventId.get(e._id.toHexString()) ?? []),
        ticketSessions: ticketSessionsByEvent.get(e._id.toHexString()) ?? [],
        ticketAllocations: allocations.get(e._id.toHexString()),
      }))
      .sort((a, b) => b.startTime - a.startTime);

    const completed = sessions.filter((s) => s.endTime !== null);
    const totalSeconds = sessions.reduce((sum, s) => {
      if (!s.endTime) {
        const evBreaks = breaksByEventId.get(s.id) ?? [];
        return sum + computeWorkSeconds(s, evBreaks, now);
      }
      const accumulated = s.accumulatedTime ?? 0;
      if (accumulated > 0) return sum + accumulated;
      return sum + Math.max(0, Math.floor((s.endTime - s.startTime) / 1000));
    }, 0);
    const avgSeconds = completed.length > 0 ? totalSeconds / completed.length : 0;
    const totalBreakSeconds = sessions.reduce(
      (sum, s) => sum + computeTotalBreakSeconds(s.breaks, now),
      0
    );
    const uniqueDates = new Set(
      sessions.map((s) => new Date(s.startTime).toISOString().split('T')[0])
    );

    return {
      sessions,
      summary: {
        totalSeconds,
        totalBreakSeconds,
        totalSessions: sessions.length,
        completedSessions: completed.length,
        averageSessionSeconds: avgSeconds,
        workingDays: uniqueDates.size,
      },
    };
  },

  /** Mark the caller's active clock event as agreed to auto clock-out at 8h. */
  async 'clock.agreeAutoClockout'({ clockEventId } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!isValidId(clockEventId)) throw new Meteor.Error('not-found', 'Clock event not found');
    const event = await ClockEvents.findOneAsync(oid(clockEventId));
    if (!event) throw new Meteor.Error('not-found', 'Clock event not found');
    if (event.userId !== userId) throw new Meteor.Error('forbidden', 'Not your clock event');
    if (event.endTime !== null) throw new Meteor.Error('not-found', 'Already clocked out');

    // The reminder is answered by this too, so its response is recorded with the flag.
    await ClockEvents.updateAsync(event._id, {
      $set: { autoClockoutAgreed: true, shiftReminderResponse: 'agreed' },
    });
    scheduleAutoClockout(clockEventId, userId, event.teamId, event.startTime).catch((err) =>
      console.error('[agenda] scheduleAutoClockout failed:', err)
    );
    cancelClockJobsByName(clockEventId, 'shift-missed-clockout').catch(() => {});
    return { ok: true };
  },

  /**
   * Handle agree/disagree to a shift-end reminder. The reminder row may already
   * be gone (answered or cleared on another tab or device); `clockEventId` then
   * identifies the session, and the event's own ownership is what is checked.
   */
  async 'clock.respondShiftReminder'({ notificationId, clockEventId: givenEventId, action } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;

    const notifications = rawDb().collection('notifications');
    const notification = isValidId(notificationId)
      ? await notifications.findOne({ _id: new ObjectId(notificationId) })
      : null;

    let clockEventId = givenEventId;
    if (notification) {
      if (notification.userId !== userId) {
        throw new Meteor.Error('forbidden', 'Not your notification');
      }
      const data = notification.data ?? {};
      if (data.type !== 'shift-end-reminder') throw new Meteor.Error('bad-request', 'Wrong type');
      clockEventId = typeof data.clockEventId === 'string' ? data.clockEventId : '';
      if (!clockEventId || !isValidId(clockEventId)) {
        throw new Meteor.Error('bad-request', 'Missing clock event');
      }
    } else if (!isValidId(clockEventId)) {
      throw new Meteor.Error('not-found', 'Notification not found');
    }

    const event = await ClockEvents.findOneAsync(oid(clockEventId));
    if (!event) throw new Meteor.Error('not-found', 'Clock event not found');
    if (event.endTime !== null) throw new Meteor.Error('already-closed', 'Already clocked out');
    if (event.userId !== userId) throw new Meteor.Error('forbidden', 'Not your clock event');

    if (action === 'agree') {
      const modified = await ClockEvents.updateAsync(
        { _id: event._id, endTime: null },
        { $set: { shiftReminderResponse: 'agreed' } }
      );
      if (modified === 0) throw new Meteor.Error('already-closed', 'Already clocked out');
      cancelClockJobsByName(clockEventId, 'shift-missed-clockout').catch(() => {});
    } else {
      const modified = await ClockEvents.updateAsync(
        { _id: event._id, endTime: null },
        {
          $set: {
            shiftReminderResponse: 'disagreed',
            shiftAutoClockoutWorkSecs: null,
            // Withdraws an earlier "Agree to Clock Out", which the agreed job checks instead.
            autoClockoutAgreed: null,
          },
        }
      );
      if (modified === 0) throw new Meteor.Error('already-closed', 'Already clocked out');
      cancelClockJobsByName(clockEventId, 'shift-missed-clockout').catch(() => {});
      cancelClockJobsByName(clockEventId, 'shift-auto-clockout').catch(() => {});
    }

    if (notification) await deleteNotifications({ _id: notification._id, userId });
    return { ok: true };
  },

  /** Team-wide clock status: all member clock states + today's hours. */
  async 'clock.teamStatus'({ teamId } = {}) {
    try {
      console.log('[clock.teamStatus] called with teamId:', teamId);
      const identity = await requireIdentity(this);
      const userId = identity.userId;
      console.log('[clock.teamStatus] identity resolved:', userId);

      if (!isValidId(teamId)) throw new Meteor.Error('not-found', 'Team not found');

    const team = await Teams.findOneAsync(new Mongo.ObjectID(teamId));
    if (!team) throw new Meteor.Error('not-found', 'Team not found');

    const allMemberIds = Array.from(new Set([...(team.members ?? []), ...(team.admins ?? [])]));
    if (!allMemberIds.includes(userId)) {
      throw new Meteor.Error('forbidden', 'Forbidden');
    }

    // Get today's start (UTC midnight)
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const now = Date.now();

    // Get today's clock events for all members
    const clockEvents = await ClockEvents.find({
      userId: { $in: allMemberIds },
      teamId,
      startTime: { $gte: todayStartMs },
    }).fetchAsync();

    // Load all breaks for today's events
    const eventIds = clockEvents.map((e) => e._id.toHexString());
    const allBreaks = eventIds.length > 0 ? await findBreaksForEvents(eventIds) : [];
    const breaksByEventId = new Map();
    for (const b of allBreaks) {
      const arr = breaksByEventId.get(b.clockEventId) ?? [];
      arr.push(b);
      breaksByEventId.set(b.clockEventId, arr);
    }

    // Resolve display names using userDisplayName helper
    const namePromises = allMemberIds.map((memberId) => userDisplayName(memberId));
    const names = await Promise.all(namePromises);
    const nameMap = new Map();
    allMemberIds.forEach((memberId, i) => {
      nameMap.set(memberId, names[i]);
    });

    // All users are now in Meteor users collection
    const meteorUsers = allMemberIds.length > 0
      ? await rawDb().collection('users').find({ _id: { $in: allMemberIds } }).project({ image: 1, username: 1 }).toArray()
      : [];

    const meteorImageMap = new Map(meteorUsers.map((u) => [String(u._id), u.image ?? null]));
    const meteorUsernameMap = new Map(meteorUsers.map((u) => [String(u._id), u.username ?? null]));

    // Group clock events by userId
    const eventsByUser = new Map();
    for (const ev of clockEvents) {
      if (!eventsByUser.has(ev.userId)) eventsByUser.set(ev.userId, []);
      eventsByUser.get(ev.userId).push(ev);
    }

    const members = allMemberIds.map((memberId) => {
      const name = nameMap.get(memberId) ?? 'Unknown';
      const image = meteorImageMap.get(memberId) ?? null;
      const username = meteorUsernameMap.get(memberId) ?? null;

      const userEvents = eventsByUser.get(memberId) ?? [];
      const activeEvent = userEvents.find((e) => e.endTime === null) ?? null;
      const isClockedIn = activeEvent !== null;
      const activeBreaks = activeEvent
        ? (breaksByEventId.get(activeEvent._id.toHexString()) ?? [])
        : [];
      const isOnBreak = activeBreaks.some((b) => b.endTime === null);

      // Sum today's work seconds
      let todaySeconds = 0;
      for (const ev of userEvents) {
        const breaks = breaksByEventId.get(ev._id.toHexString()) ?? [];
        todaySeconds += computeWorkSeconds(ev, breaks, now);
      }

      return {
        userId: memberId,
        name,
        username,
        image,
        isClockedIn,
        isOnBreak,
        activeClockStart: activeEvent?.startTime ?? null,
        todaySeconds,
      };
    });

    console.log('[clock.teamStatus] returning', members.length, 'members');
    return { members };
    } catch (err) {
      console.error('[clock.teamStatus] ERROR:', err.message, err.stack);
      throw err;
    }
  },
});

/**
 * Reactive live-shift stream for one or more teams ("who is clocked in now").
 * Replaces the /v1/clock/ws WebSocket fan-out: oplog-backed cursor pushes
 * clock-ins/outs from ANY writer (Meteor, Agenda auto-clockout).
 */
Meteor.publish('clock.liveForTeams', async function (teamIds) {
  if (!this.userId) return this.ready();
  const userId = this.userId;
  if (!Array.isArray(teamIds) || teamIds.length === 0) return this.ready();

  const memberTeams = await Teams.find({
    _id: { $in: teamIds.filter(isValidId).map((id) => new Mongo.ObjectID(id)) },
    $or: [{ members: userId }, { admins: userId }],
  }).fetchAsync();
  const allowedIds = memberTeams.map((t) => t._id.toHexString());
  if (!allowedIds.length) return this.ready();

  return ClockEvents.find({ teamId: { $in: allowedIds }, endTime: null }, PLAN_HIDDEN);
});

/**
 * A session's plan items are read through `clock.plan`, which checks the
 * reader's access; a published event carries only `planRev`, to say it changed.
 */
const PLAN_HIDDEN = { fields: { planItems: 0 } };

/**
 * Real-time clock events for a specific user's timesheet.
 * Publishes ALL clock events (completed and active) for the target user.
 * Used by personal TimesheetPage and AdminTimesheetPanel.
 */
Meteor.publish('clock.liveForUser', async function (targetUserId) {
  if (!this.userId) return this.ready();
  if (!isValidId(targetUserId)) return this.ready();

  // Allow viewing own timesheet, or if user is admin of any team the target is in
  if (this.userId === targetUserId) {
    return ClockEvents.find({ userId: targetUserId }, PLAN_HIDDEN);
  }

  // Check if current user is admin of any team that targetUser is in
  const targetUserTeams = await Teams.find({
    $or: [{ members: targetUserId }, { admins: targetUserId }],
  }).fetchAsync();
  const targetTeamIds = targetUserTeams.map((t) => t._id.toHexString());

  const adminTeams = await Teams.find({
    _id: { $in: targetUserTeams.map((t) => t._id) },
    admins: this.userId,
  }).fetchAsync();

  if (adminTeams.length === 0) return this.ready();

  // User is admin of at least one team that target user is in
  return ClockEvents.find({ userId: targetUserId }, PLAN_HIDDEN);
});

/**
 * Give plan post `postId` the time `at` (ms) of the clock-in it belongs to
 * (#959); nothing when `at` is null. `updatedAt` moves with it only while the
 * post is unedited, so it still doesn't read as edited.
 */
async function sharePlanTime(postId, at) {
  if (at === null) return;
  const posts = rawDb().collection('huddlePosts');
  const when = new Date(at);
  const { modifiedCount } = await posts.updateOne(
    { _id: postId, $expr: { $eq: ['$createdAt', '$updatedAt'] } },
    { $set: { createdAt: when, updatedAt: when } }
  );
  if (modifiedCount === 0) await posts.updateOne({ _id: postId }, { $set: { createdAt: when } });
}

/**
 * Clock `userId` in to `teamId`: close any dangling open events, open a new
 * one, link the just-posted plan (plan-first flow), fire side-effects. Shared
 * by the `clock.start` method and server-side callers (a Pulse plan video).
 *
 * The time is the server's (#959), shared with the plan: a plan posted just
 * before (`planPostId`, from older apps and Pulse) gives the clock-in its time;
 * a plan still to come (`planComing`, the Clock page) takes the clock-in's.
 */
export async function clockStart(
  userId,
  { teamId, planPostId, planComing = false, reuseOpen = false, dateKey } = {}
) {
  const team = await findUserTeam(userId, teamId);
  if (!team) throw new Meteor.Error('forbidden', 'Not a member of this team');

  // Clocking out before the wrap-up had landed was allowed on the promise of
  // it (#959), so where the team requires one it comes before the next shift.
  const owed = await ClockEvents.findOneAsync(
    { userId, teamId, wrapUpPending: true },
    { fields: { _id: 1 } }
  );
  if (owed && (await resolveSettings(team)).requirePlanForClock.value) {
    throw new Meteor.Error(
      'wrap-up-pending',
      'Post the wrap-up for your last session before clocking in again',
      { clockEventId: owed._id.toHexString() }
    );
  }

  // The author's own plan in this team, posted before this clock-in.
  const named =
    planPostId && isValidId(planPostId)
      ? await rawDb()
          .collection('huddlePosts')
          .findOne(
            { _id: new ObjectId(planPostId), userId },
            { projection: { teamId: 1, createdAt: 1, clockEventId: 1 } }
          )
      : null;
  const planPost = named && String(named.teamId) === String(teamId) ? named : null;
  const waitsForPlan = planComing === true && !planPost;

  // Never overlapping the team's last session, nor before an open one it closes.
  const [lastClosed, open] = await Promise.all([
    ClockEvents.findOneAsync(
      { userId, teamId, endTime: { $ne: null } },
      { sort: { endTime: -1 }, fields: { endTime: 1 } }
    ),
    ClockEvents.find({ userId, teamId, endTime: null }, { fields: { startTime: 1 } }).fetchAsync(),
  ]);
  const now = clockStartTime(Date.now(), {
    // A plan already some other session's is not this one's.
    planPostedAt: planPost && !planPost.clockEventId ? planPost.createdAt : undefined,
    lastEndTime: lastClosed?.endTime ?? 0,
    openStartTimes: open.map((event) => event.startTime),
  });
  let created;
  if (reuseOpen) {
    // A plan that lands while this team's shift is already open (clocked in by
    // hand meanwhile) joins that shift. One upsert loads or opens it, so this
    // path never closes a shift a concurrent hand clock-in just opened.
    const { value: shift, lastErrorObject } = await ClockEvents.rawCollection().findOneAndUpdate(
      { userId, teamId, endTime: null },
      { $setOnInsert: { startTime: now, accumulatedTime: 0, autoClockoutAgreed: null } },
      { upsert: true, returnDocument: 'after', includeResultMetadata: true }
    );
    if (lastErrorObject?.updatedExisting) {
      if (planPostId && isValidId(planPostId)) {
        // Not `updatedAt` — linking a session isn't an edit (see below).
        await rawDb()
          .collection('huddlePosts')
          .updateOne(
            { _id: new ObjectId(planPostId), userId, teamId: String(teamId) },
            // A plan, never an update (SESSION_POST_FILTER).
            { $set: { clockEventId: shift._id.toHexString() }, $unset: { sessionUpdate: '' } }
          );
      }
      if (planPost && shift.planPending) {
        // The plan this shift has waited for (#959): it takes the clock-in's
        // time, as one posted for it would, and the shift stops waiting.
        await sharePlanTime(planPost._id, pendingPostTime(shift, {}, Date.now()));
        await settleSessionPost({ sessionId: shift._id, userId, teamId, postId: planPostId });
      }
      return toPublicClockEvent(shift, await findBreaksForEvent(shift._id.toHexString()));
    }
    created = shift;
  } else {
    await ClockEvents.updateAsync(
      { userId, teamId, endTime: null },
      { $set: { endTime: now } },
      { multi: true }
    );
    const _id = await ClockEvents.insertAsync({
      userId,
      teamId,
      startTime: now,
      accumulatedTime: 0,
      autoClockoutAgreed: null,
      endTime: null,
      // Until the plan lands (#959): it takes this time, and the admins' notice waits for it.
      ...(waitsForPlan ? { planPending: true, clockInNotifyPending: true } : {}),
    });
    created = await ClockEvents.findOneAsync(_id);
  }
  endSnoozeUntilClockIn(userId).catch((err) =>
    console.error('[notification-prefs] ending snooze on clock-in failed:', err)
  );

  // Plan-first flow: link the just-posted plan to this session so the
  // per-session clock-out gate can find it (one post per clock session).
  // Only the author's own post in *this* team qualifies — the admin deep link
  // below opens the team feed, which a post from elsewhere never appears in.
  if (planPost) {
    // Not `updatedAt` — the feed renders any post whose updatedAt differs
    // from createdAt as "edited", and linking a session is not an edit.
    await rawDb()
      .collection('huddlePosts')
      .updateOne(
        { _id: planPost._id },
        // A plan, never an update (SESSION_POST_FILTER).
        { $set: { clockEventId: created._id.toHexString() }, $unset: { sessionUpdate: '' } }
      );
  }

  // Clocking in never opens or closes a standup (#957): only a person starts
  // one. The plan, like every post, went to the standup open when it was posted.
  // The one exception is a team's very first clock-in, which opens its first.
  // Best effort: the clock-in is already saved, so a failure here must not
  // fail it or skip the reminders below; the first post opens one instead.
  await openFirstStandup(teamId, { dateKey, at: new Date(now) }).catch((err) =>
    console.error('[clock] openFirstStandup failed:', err)
  );
  const pub = toPublicClockEvent(created, []);

  const clockEventId = created._id.toHexString();
  // Schedule 4h break reminder + 7h45m shift-end reminder.
  scheduleClockJobs(clockEventId, userId, teamId, now).catch((err) =>
    console.error('[agenda] scheduleClockJobs failed:', err)
  );

  // Admins hear of it linked to the plan, which shows what this shift is for.
  // A plan still to come sends the notice when it lands, or the job does
  // without it if it never does (#959).
  if (waitsForPlan) {
    scheduleClockInNotice(clockEventId, userId, teamId).catch((err) =>
      console.error('[agenda] scheduleClockInNotice failed:', err)
    );
  } else {
    await notifyClockIn({ userId, teamId, clockEventId, planPostId: planPost ? planPostId : undefined });
  }

  const userName = await userDisplayName(userId);
  void emitActivity({
    userId,
    teamId,
    type: ActivityType.ClockIn,
    actor: { id: userId, name: userName },
    payload: { teamId, teamName: team.name },
  });

  return pub;
}

/**
 * Clock `userId` out of `teamId`: enforce the plan-first wrap-up gate, cancel
 * jobs, close timers and any open break, recompute, notify, log. Shared by the
 * `clock.stop` method and server-side callers (a Pulse wrap-up video).
 *
 * The time is the server's (#959), shared with the wrap-up: one posted just
 * before (older apps and Pulse) gives the clock-out its time; one still to
 * come (`wrapUpComing`, the Clock page) takes the clock-out's, and the next
 * clock-in waits for it.
 */
export async function clockStop(userId, { teamId, clockEventId, wrapUpComing = false } = {}) {
  // With `clockEventId`, only that session, and only while it is still open:
  // a wrap-up that lands after the person ended it by hand and started another
  // must not end the new one.
  const sessionFilter = clockEventId
    ? { _id: new ObjectId(clockEventId), userId, teamId }
    : { userId, teamId };
  const open = await ClockEvents.findOneAsync({ ...sessionFilter, endTime: null });
  // A clock-out that stopped after it had closed the session (see the claim
  // below) is finished by the next try instead of being refused as already closed.
  const interrupted = open
    ? null
    : await ClockEvents.findOneAsync({ ...sessionFilter, manualClockoutPending: true });
  const event = open ?? interrupted;
  if (!event) throw new Meteor.Error('not-found', 'No active clock event');

  const team = await findUserTeam(userId, teamId);

  // This session's Huddle post (one post per clock session, linked by
  // clockEventId — see clock-post-simple-plan.md). Drafts never count.
  // Used both by the plan-first clock-out gate and to deep-link the
  // clock-out notifications at the post showing the plan + wrap-up.
  const sessionPost = await findSessionPost(teamId, userId, event._id.toHexString());

  // Plan-first flow: when the team requires a plan, block clock-out until
  // THIS session's post has a wrap-up — or one is on its way, posted right
  // after (#959), which the next clock-in then waits for.
  const requiresPlan = team && (await resolveSettings(team)).requirePlanForClock.value;
  const wrapUpOwed = !sessionPost?.wrapUpAt;
  if (!interrupted && requiresPlan && wrapUpOwed && wrapUpComing !== true) {
    throw new Meteor.Error('plan-required', "Add a wrap-up to this session's post first");
  }
  // Ending before the wrap-up it promises (#959). A clock-out finished after
  // an interruption goes on as its first try began: holding its notices if
  // that try held them.
  const deferred = interrupted
    ? interrupted.clockOutNotifyPending === true
    : wrapUpComing === true && wrapUpOwed;

  const eventId = event._id.toHexString();
  const breaks = await findBreaksForEvent(eventId);
  const openBreak = breaks.find((b) => b.endTime === null);
  // Running ones, and this session's stopped ones: one stopped while the
  // wrap-up's files finished uploading ended after the press.
  const timers = await rawDb()
    .collection('timers')
    .find(
      { userId, $or: [{ endTime: null }, { clockEventId: eventId }] },
      { projection: { startTime: 1, endTime: 1 } }
    )
    .toArray();
  // Server time, or when its wrap-up was posted just before; never before what
  // it closes began or what already ended in it (clockStopTime), so no
  // duration comes out negative.
  const now =
    interrupted?.endTime ??
    clockStopTime(Date.now(), {
      wrapUpAt: sessionPost?.wrapUpAt,
      startTime: event.startTime,
      breakTimes: breaks.map((b) => b.endTime ?? b.startTime),
      timerTimes: timers.map((timer) => timer.endTime ?? timer.startTime),
    });

  // An open break counts the same open or closed at `now` (classifyBreak), so the
  // total is known before the session is claimed.
  const shiftSpan = Math.floor((now - event.startTime) / 1000);
  const finalAccumulatedTime = Math.max(0, shiftSpan - computeDeductedBreakSeconds(breaks, now));

  // Claim the end of this session before anything else: the 8h auto clock-out
  // may have closed it since it was read, and then neither its time may be
  // overwritten nor the clock-out reported a second time. The session stays
  // `manualClockoutPending` until the rest is done, so a failure part-way is
  // finished by the next try.
  let token;
  if (interrupted) {
    // Another stop may be finishing it right now; only one may.
    token = await acquireCloseLease(event._id, 'manualClockoutPending');
    if (!token) throw new Meteor.Error('in-progress', 'This clock-out is already being finished');
  } else {
    token = newCloseLeaseToken();
    const claimed = await ClockEvents.updateAsync(
      { _id: event._id, endTime: null, timerRevision: event.timerRevision ?? null },
      {
        $set: {
          endTime: now,
          accumulatedTime: finalAccumulatedTime,
          manualClockoutPending: true,
          closeLeaseUntil: Date.now() + CLOSE_LEASE_MS,
          closeLeaseToken: token,
          // Until the wrap-up lands (#959): it takes this time, and the
          // clock-out notices wait to link it.
          ...(deferred ? { wrapUpPending: true, clockOutNotifyPending: true } : {}),
        },
      }
    );
    if (claimed === 0) {
      // A timer or break changed after our snapshot. Recompute this shift's
      // close time and open break; never follow the user into a new shift.
      if (await ClockEvents.findOneAsync({ _id: event._id, endTime: null })) {
        return clockStop(userId, { teamId, clockEventId: eventId, wrapUpComing });
      }
      throw new Meteor.Error('not-found', 'No active clock event');
    }
    // A wrap-up that landed since the session post was read (Pulse, another
    // device) found no flag to clear; the session doesn't wait for it then.
    if (deferred) {
      const landed = await findSessionPost(teamId, userId, eventId);
      if (landed?.wrapUpAt) {
        await ClockEvents.updateAsync({ _id: event._id }, { $unset: { wrapUpPending: '' } });
      }
    }
  }

  // From here this stop owns finishing the session, and checks it still does
  // before each step; a failure hands the lease back.
  const stillOwned = () => renewCloseLease(event._id, token);
  try {
    await stillOwned();
    // Awaited: a clock-out notice job is scheduled below, after this.
    await cancelClockJobs(eventId).catch((err) =>
      console.error('[agenda] cancelClockJobs failed:', err)
    );

    // An interrupted clock-out may finish after the next shift has started.
    await stillOwned();
    await closeAllForUser(userId, now, { clockEventId: eventId });

    // Close any open break with auto-classification.
    if (openBreak) {
      await stillOwned();
      const durationSeconds = Math.floor((now - openBreak.startTime) / 1000);
      await ClockBreaks.updateAsync(openBreak._id, {
        $set: { endTime: now, ...classifyBreak(durationSeconds) },
      });
    }

    const closedBreaks = await findBreaksForEvent(eventId);
    const updated = await ClockEvents.findOneAsync(event._id);
    const pub = toPublicClockEvent(updated, closedBreaks);

    // Checked-off plan items leave Pinned; the rest stay for the next session.
    await stillOwned();
    await carryOverPins(userId, updated);

    if (team && !deferred) {
      await stillOwned();
      await notifyClockOut({
        userId,
        teamId,
        clockEventId: eventId,
        team,
        accumulatedTime: pub.accumulatedTime,
        sessionPost,
      });
    } else if (team) {
      // Held for the wrap-up (#959). One that landed meanwhile sends them now,
      // linked to it, unless its own landing already did; otherwise the job
      // sends them if it doesn't land in time.
      await stillOwned();
      if (updated.wrapUpPending) {
        await scheduleClockOutNotice(eventId, userId, teamId).catch((err) =>
          console.error('[agenda] scheduleClockOutNotice failed:', err)
        );
      } else {
        const landed = await findSessionPost(teamId, userId, eventId);
        await notifyClockOutClaimed({
          userId,
          teamId,
          clockEventId: eventId,
          postId: landed?._id.toHexString(),
        });
      }
    }

    await completeClose(event._id, token, 'manualClockoutPending');
    return pub;
  } catch (err) {
    await releaseCloseLease(event._id, token).catch(() => {});
    throw err;
  }
}
