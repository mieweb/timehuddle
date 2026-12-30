/**
 * The team owns the next due instant. Agenda wakes us up at that instant.
 * A stale wake-up cannot advance a different revision, and the indexed sweep
 * can recover a crash between saving the team and enqueueing its job (#998).
 */
import { localDate, nextStarts, occurrenceOn } from '@timehuddle/standup-schedule';

import { rawDb } from './collections';
import {
  announceScheduledStandup,
  conversationsCollection,
  findTeam,
  startScheduledStandup,
} from './conversations';

const START = 'standup-start';
const SWEEP = 'standup-start-sweep';
const teams = () => rawDb().collection('teams');

async function queueStandup(agenda, team) {
  const { nextStandupAt: at, standupSchedule: schedule } = team;
  if (!at || !schedule || schedule.paused) return;
  const data = { teamId: String(team._id), revision: schedule.revision, dueAt: at.toISOString() };
  // Give each occurrence its own job. Removing today's completed job must
  // never remove tomorrow's, even when an edit races an already running job.
  await agenda.create(START, data).unique({ name: START, data }).schedule(at).save();
}

export async function replaceStandupJob(agenda, team, oldRevision) {
  await queueStandup(agenda, team);
  if (oldRevision) {
    await agenda.cancel({ name: START, data: { teamId: String(team._id), revision: oldRevision } });
  }
}

async function runDue(agenda, team) {
  const { nextStandupAt, standupSchedule: schedule } = team;
  const now = new Date();
  if (!schedule || schedule.paused || !nextStandupAt || nextStandupAt > now) return;
  // The stored pointer could be days old after downtime. Only today's
  // occurrence can be made up. A skipped day or a future start is left alone.
  const today = localDate(now, schedule.timeZone);
  const due = occurrenceOn(schedule, today);
  if (due && due <= now) await startScheduledStandup(team, today, schedule.timeZone);

  const [next] = nextStarts(schedule, now, 1);
  const { matchedCount } = await teams().updateOne(
    { _id: team._id, 'standupSchedule.revision': schedule.revision, nextStandupAt },
    next ? { $set: { nextStandupAt: next } } : { $unset: { nextStandupAt: '' } },
  );
  if (matchedCount && next) await queueStandup(agenda, { ...team, nextStandupAt: next });
}

async function recoverDue(agenda) {
  const overdue = teams()
    .find({ nextStandupAt: { $lte: new Date() } })
    .sort({ nextStandupAt: 1 });
  for await (const team of overdue) {
    try {
      await runDue(agenda, team);
    } catch (error) {
      console.error('[standup] Could not recover a due standup', team._id, error);
    }
  }
  // A crash after rollover may outlive the scheduled date or the schedule
  // itself. The live conversation remains the record of unfinished delivery.
  const pending = conversationsCollection().find(
    { open: true, scheduled: true, announcedAt: { $exists: false } },
    { projection: { teamId: 1, scheduled: 1 } },
  );
  for await (const workday of pending) {
    try {
      await announceScheduledStandup(workday);
    } catch (error) {
      console.error('[standup] Could not recover an announcement', workday._id, error);
    }
  }
}

export function defineStandupJobs(agenda) {
  // Agenda locks up to 30 seconds before the due time. The shared 10-second
  // default would expire in the queue before the timer fires.
  const options = { lockLifetime: 60_000 };
  agenda.define(
    START,
    async (job) => {
      const { teamId, revision, dueAt } = job.attrs.data;
      const team = await findTeam(teamId);
      if (
        team?.standupSchedule?.revision === revision &&
        team.nextStandupAt?.toISOString() === dueAt
      ) {
        await runDue(agenda, team);
      }
      await job.remove();
    },
    options,
  );
  agenda.define(SWEEP, () => recoverDue(agenda), options);
}

export async function startStandupRecovery(agenda) {
  await teams().createIndex({ nextStandupAt: 1 }, { sparse: true });
  await conversationsCollection().createIndex(
    { announcedAt: 1 },
    { partialFilterExpression: { open: true, scheduled: true } },
  );
  await agenda.every('1 minute', SWEEP);
  await recoverDue(agenda);
}
