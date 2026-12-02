/**
 * The ticket timers setting (#915). With it off, a team's members clock in and
 * out with no timer on any ticket: the server refuses every ticket-timer start
 * for a shift on that team. It can only be turned off while nobody clocked into
 * an affected team has a ticket timer running.
 */
import { Meteor } from 'meteor/meteor';
import { Mongo } from 'meteor/mongo';
import { ClockEvents, Teams, Timers, isObjectIdHex, isValidId } from './collections';
import { userDisplayName } from './notify-core';
import { idOf, resolveSettings, resolveSettingsForTeams, resolveSettingsForTeamsWith } from './settings';
import { touchesSetting, withUpdateApplied } from './settings/write';
import { runningTimersMessage, teamsTurningTimersOff } from './ticket-timers-core';

/** Whether `teamId`'s members may time tickets. A team that can't be found keeps them. */
export async function ticketTimersOn(teamId) {
  if (!isValidId(teamId)) return true;
  const team = await Teams.findOneAsync(isObjectIdHex(teamId) ? new Mongo.ObjectID(teamId) : teamId);
  if (!team) return true;
  return (await resolveSettings(team)).ticketTimers.value;
}

/** Refuses a ticket-timer start on a shift whose team has ticket timers off. */
export async function assertTicketTimersOn(teamId) {
  if (!(await ticketTimersOn(teamId))) {
    throw new Meteor.Error('ticket-timers-off', 'Ticket timers are turned off for this team');
  }
}

/** Names of the people clocked into one of `teamIds` with a ticket timer running. */
async function namesWithRunningTimers(teamIds) {
  const shifts = await ClockEvents.find(
    { teamId: { $in: teamIds }, endTime: null },
    { fields: { userId: 1 } },
  ).fetchAsync();
  const clockedIn = [...new Set(shifts.map((shift) => shift.userId))];
  if (clockedIn.length === 0) return [];
  const running = await Timers.find(
    { userId: { $in: clockedIn }, endTime: null },
    { fields: { userId: 1 } },
  ).fetchAsync();
  const userIds = [...new Set(running.map((timer) => timer.userId))];
  return Promise.all(userIds.map((userId) => userDisplayName(userId)));
}

/**
 * Refuses a settings `update` to the team, org or enterprise `changed`
 * (`{ collection, entity }`) that would turn ticket timers off for a team
 * from `teams()` while someone clocked into it has one running.
 */
export async function assertTicketTimersCanTurnOff({ update, teams, changed }) {
  if (!touchesSetting(update, 'ticketTimers')) return;
  const affected = await teams();
  if (affected.length === 0) return;
  const override = {
    collection: changed.collection,
    id: idOf(changed.entity._id),
    doc: withUpdateApplied(changed.entity, update),
  };
  const [before, after] = await Promise.all([
    resolveSettingsForTeams(affected),
    resolveSettingsForTeamsWith(affected, override),
  ]);
  const turningOff = teamsTurningTimersOff(affected, before, after);
  if (turningOff.length === 0) return;
  const names = await namesWithRunningTimers(turningOff.map((team) => idOf(team._id)));
  if (names.length > 0) {
    throw new Meteor.Error('ticket-timers-running', runningTimersMessage(names));
  }
}
