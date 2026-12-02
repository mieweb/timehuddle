/**
 * Pure parts of the ticket timers setting (#915). No Meteor imports, so it is
 * unit-testable (tests/ticket-timers-core.test.ts).
 */

/** How many people a "still running" message names before "and N more". */
const NAMED = 3;

/**
 * Why ticket timers can't be turned off yet: who still has one running.
 * "Grace, Alex, Lynn and 2 more have ticket timers running. …"
 * @param {string[]} names
 */
export function runningTimersMessage(names) {
  const shown = names.slice(0, NAMED);
  const more = names.length - shown.length;
  let who;
  if (more > 0) who = `${shown.join(', ')} and ${more} more`;
  else if (shown.length > 1) who = `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
  else who = shown[0];
  const have = names.length === 1 ? 'has a ticket timer' : 'have ticket timers';
  return `${who} ${have} running. Ticket timers can be turned off once they stop them.`;
}

/**
 * The teams whose ticket timers a change turns off: on before, off after.
 * `before` and `after` are resolved settings in the same order as `teams`.
 */
export function teamsTurningTimersOff(teams, before, after) {
  return teams.filter((_, i) => before[i].ticketTimers.value && !after[i].ticketTimers.value);
}
