/** Team standup settings (#998). The server owns every timestamp and revision. */
import { randomUUID } from 'node:crypto';
import { Meteor } from 'meteor/meteor';
import { nextStarts, upcomingStarts, validateRule } from '@timehuddle/standup-schedule';

import { getAgenda } from './agenda';
import { requireIdentity } from './auth-bridge';
import { rawDb } from './collections';
import { conversationsCollection, requireTeam, userRunsTeam } from './conversations';
import { replaceStandupJob } from './standup-job';

const conflict = () =>
  new Meteor.Error('conflict', 'The standup schedule changed. Refresh and try again.');

// Include dates still relevant in any IANA zone. Even when the admin
// moves the schedule across the date line, a used date stays used.
async function recentStarts(team, now) {
  const rows = await conversationsCollection()
    .find(
      {
        teamId: String(team._id),
        kind: 'workday',
        startedAt: { $gte: new Date(now.getTime() - 3 * 86_400_000) },
        $or: [{ startedBy: { $ne: null } }, { scheduled: true }],
      },
      { projection: { startedAt: 1, scheduled: 1, dateKey: 1 } },
    )
    .sort({ startedAt: -1 })
    .toArray();
  return {
    ...(rows.length && { lastStartedAt: rows[0].startedAt.toISOString() }),
    scheduledDates: rows.filter((row) => row.scheduled).map((row) => row.dateKey),
  };
}

async function scheduleState(team, canManage) {
  const now = new Date();
  return {
    schedule: team.standupSchedule ?? null,
    canManage,
    serverNow: now.toISOString(),
    ...(await recentStarts(team, now)),
  };
}

function checkedRule(rule) {
  try {
    validateRule(rule);
  } catch {
    throw new Meteor.Error(
      'bad-request',
      'Check the repeat days, interval, dates, time and time zone.',
    );
  }
  // Never accept client-supplied server fields, even through DDP.
  const { rrule, time, timeZone, startDate, endDate } = rule;
  return { rrule, time, timeZone, startDate, ...(endDate && { endDate }) };
}

async function applyChange(team, { action, rule, occurrence }, now) {
  const current = team.standupSchedule;
  const at = now.toISOString();
  // A skip preserves an overdue job. Keep any exceptions that job still
  // needs to check before it can advance past today.
  const cutoff =
    action === 'skip' && team.nextStandupAt < now ? team.nextStandupAt.toISOString() : at;
  const skipped = (current?.skipped ?? []).filter((instant) => instant >= cutoff);
  const revision = randomUUID();
  if (action === 'save') {
    return {
      ...checkedRule(rule),
      paused: current?.paused ?? false,
      activeFrom: at,
      skipped,
      revision,
    };
  }
  if (!current) throw conflict();
  if (action === 'disable') return null;
  if (action === 'pause' && !current.paused) return { ...current, paused: true, revision };
  if (action === 'resume' && current.paused) {
    return { ...current, activeFrom: at, skipped, paused: false, revision };
  }
  if (action === 'skip' && !current.paused) {
    // Compare the exact instant the admin confirmed. A late request must
    // never silently skip the following meeting instead.
    const [next] = upcomingStarts(current, now, await recentStarts(team, now), 1);
    if (!next || occurrence !== next.toISOString()) throw conflict();
    return { ...current, skipped: [...skipped, occurrence], revision };
  }
  throw new Meteor.Error('bad-request', 'Invalid standup schedule action.');
}

Meteor.methods({
  async 'huddle.standupSchedule.get'({ teamId } = {}) {
    const { userId } = await requireIdentity(this);
    const team = await requireTeam(userId, teamId);
    return scheduleState(team, await userRunsTeam(team, userId));
  },

  async 'huddle.standupSchedule.update'(change = {}) {
    const { userId } = await requireIdentity(this);
    const team = await requireTeam(userId, change.teamId);
    if (!(await userRunsTeam(team, userId))) {
      throw new Meteor.Error(
        'forbidden',
        'Only people who can start a standup can change its schedule.',
      );
    }
    const revision = team.standupSchedule?.revision ?? null;
    if (change.revision !== revision) throw conflict();
    const now = new Date();
    const schedule = await applyChange(team, change, now);
    // Skipping a future meeting cannot discard an earlier occurrence
    // that is already due but still awaiting delivery or recovery.
    const next =
      change.action === 'skip' && team.nextStandupAt <= now
        ? team.nextStandupAt
        : schedule && nextStarts(schedule, now, 1)[0];
    const updated = await rawDb()
      .collection('teams')
      .findOneAndUpdate(
        {
          _id: team._id,
          'standupSchedule.revision': revision,
          // A worker can commit a start and then advance the due date
          // without editing the rule. Reject a skip if either step won.
          ...(change.action === 'skip' && {
            lastScheduledStandupAt: team.lastScheduledStandupAt ?? null,
            nextStandupAt: team.nextStandupAt ?? null,
          }),
        },
        {
          $set: {
            updatedAt: now,
            ...(schedule && { standupSchedule: schedule }),
            ...(next && { nextStandupAt: next }),
          },
          $unset: {
            ...(!schedule && { standupSchedule: '' }),
            ...(!next && { nextStandupAt: '' }),
          },
        },
        { returnDocument: 'after' },
      );
    if (!updated) throw conflict();
    // The schedule is committed. The recovery job also handles a failed
    // enqueue, and stale jobs recheck the revision before doing any work.
    await replaceStandupJob(getAgenda(), updated, revision).catch((error) =>
      console.error('[standup] Could not update the queued start', team._id, error),
    );
    return scheduleState(updated, true);
  },
});
