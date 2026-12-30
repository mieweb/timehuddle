/**
 * Every user-facing string about starting and stopping a ticket timer, for any
 * ticket (Huddle or Redmine) and every place a timer starts.
 *
 * The translation seam, like `tickets/redmine/suggestionStrings.ts`: components
 * read this text only from here, and anything built from values is a function.
 * A `label` is how a ticket is named in a sentence; see `timerLabel`.
 */
import type { TicketSourceId } from '../../lib/api';
import { huddleTicketRef } from '../tickets/sources/huddleSource';

/**
 * How a ticket is named in a timer message: a Redmine issue by its number,
 * which is how people refer to it, and a Huddle ticket by its title, since it
 * has no number (its short ref is the fallback when the title is unknown).
 */
export function timerLabel(source: TicketSourceId, id: string, title?: string | null): string {
  if (source === 'redmine') return `#${id}`;
  return title?.trim() || huddleTicketRef({ id });
}

export const ticketTimerText = {
  /** The timer button where it has room for words, and its name for one ticket. */
  start: 'Start timer',
  startLabel: (label: string) => `Start a timer on ${label}`,
  stopLabel: (label: string) => `Stop the timer on ${label}`,
  /** The time beside a "Working on …" update in Huddle. */
  workingTimeLabel: (label: string, running: boolean) =>
    running ? `Time on ${label}, running` : `Time on ${label}, stopped`,
  /**
   * The start button of a ticket that is not on My Board: starting puts it
   * there, so the button says so before it is pressed.
   */
  addAndStart: 'Add & Start',
  addAndStartLabel: (label: string) => `Add ${label} to My Board and start timer`,

  /** The toast: what happened to one ticket, and nothing else. */
  started: (label: string) => `Started ${label}`,
  stopped: (label: string) => `Stopped ${label}`,
  /** Opens the update the start or stop posted to Huddle. */
  viewPost: 'View post',

  /**
   * Asked when the user leaves a ticket after a very short stint: its update
   * in Huddle may be a slip not worth telling the team about.
   */
  shortStintTitle: 'Keep this update?',
  shortStintSwitch: (label: string) =>
    `You're switching away from ${label} after less than 2 minutes. Keep its update in Huddle, or discard it?`,
  shortStintStop: (label: string) =>
    `You're stopping ${label} after less than 2 minutes. Keep its update in Huddle, or discard it?`,
  keepUpdate: 'Keep update',
  discardUpdate: 'Discard update',
  promptTitle: 'Clock In Required',
  promptBody: 'You must be clocked in before starting a timer. Do you want to clock in now?',
  promptPlanBody: (label: string) =>
    `Your team asks for today's plan before you clock in. Write it on the Clock page, and the timer on ${label} starts as soon as you're clocked in.`,
  clockInNow: 'Clock In Now',
  writePlan: "Write today's plan",
  cancel: 'Cancel',
  selectTeamFirst: 'Select a team before clocking in.',
  clockInFailed: 'Could not clock in. Please try again.',

  /** Why a start or stop failed; see `timerErrorMessage`. */
  errorNoShift: 'Clock in to start a ticket timer.',
  errorNotConnected: 'Connect your Redmine account in Settings to time this issue.',
  errorUnreachable: 'Could not reach Redmine to start this timer.',
  errorStart: 'Could not start the timer. Please try again.',
  errorIssueUnavailable: "That Redmine issue doesn't exist, or you don't have access to it.",
  errorCarryBusy: 'This issue is being added already. Try again in a moment.',
  errorStop: 'Could not stop the timer. Please try again.',

  /** Why an old Redmine issue link couldn't open its ticket; see `RedmineIssueRedirect`. */
  errorOpen: 'Could not open this issue. Please try again.',
  errorOpenNotConnected: 'Connect your Redmine account in Settings to open this issue.',
  errorOpenUnreachable: 'Could not reach Redmine to open this issue.',
  errorOpenOtherServer:
    "Your Redmine account is on a different server from this TimeHuddle's, so this issue can't open here.",

  /** On the Clock page while a start waits for the clock-in. */
  pendingStart: (label: string) => `The timer on ${label} starts when you clock in.`,
  cancelPendingStart: 'Cancel',
  cancelPendingStartLabel: (label: string) => `Don't start the timer on ${label}`,
  /** Names every running timer (#981): "on A", "on A and B". */
  clockOutStopsTimer: (labels: string[]) =>
    labels.length === 1
      ? `Clocking out will stop the timer on ${labels[0]}.`
      : `Clocking out will stop the timers on ${new Intl.ListFormat(undefined, { type: 'conjunction' }).format(labels)}.`,

  /**
   * Asked when a timer on a Redmine issue ends (#688): the time is sent to
   * Redmine with the comment, or without one. `time` is `h:mm`.
   */
  redmineSendTitle: 'Send time to Redmine',
  redmineSendPermanent: 'A sent entry can only be changed in Redmine.',
  redmineSendActivityLabel: 'Activity',
  /** Shown in the activity field until the issue's activities have been read. */
  redmineSendActivityLoading: 'Loading activities…',
  /** The list could not be read, or is empty: Send still works, under the server's pick. */
  redmineSendActivityAuto: 'Chosen automatically',
  /** The activity list can be long (a project may allow dozens), so it filters as you type. */
  redmineSendActivitySearch: 'Search activities',
  redmineSendActivityNoMatch: 'No activity matches',
  redmineSendCommentLabel: 'Comment (optional)',
  /** Sends the time, with the comment when one was written. */
  redmineSend: 'Send',
  /** Closes the prompt; the time stays unsent, in the push dialog. */
  redmineSendLater: 'Later',
  /** The keys that do the same as the two buttons. */
  redmineSendShortcuts: 'Cmd/Ctrl+Enter sends · Esc dismisses',
  redmineSent: (time: string, issue: string, activity?: string | null) =>
    activity
      ? `Sent ${time} on ${issue} to Redmine as ${activity}`
      : `Sent ${time} on ${issue} to Redmine`,
  /** `reason` is a sentence fragment from `redminePushStrings`. */
  redmineNotSent: (issue: string, reason: string) =>
    `Time on ${issue} was not sent to Redmine: ${reason}. It is waiting on the Clock page.`,
  /**
   * Nothing was left by the time Send was pressed. It may have been sent from
   * another tab or the push dialog, or marked Never send, so this claims neither.
   */
  redmineNothingToSend: (issue: string) => `There is no time left to send on ${issue}.`,
  /**
   * Billable moved in Redmine since the prompt showed it. Nothing was sent; the
   * prompt stays open, with the comment, and shows the value now.
   */
  redmineBillableChanged:
    'Billable status changed in Redmine, so nothing was sent. Check it below, then press Send again.',
  /** The server's rounding moved the hours since the prompt showed them. Nothing was sent. */
  redmineHoursChanged:
    'The rounding for this Redmine server changed, so nothing was sent. Check the hours below, then press Send again.',
  /** The send itself could not be made; the prompt stays open. */
  redmineSendFailed:
    'Could not send the time to Redmine. Try again, or close this to send it later.',
  /** The entry exists, but its read-back did not confirm it. */
  redmineSentUnverified: (issue: string, reason: string) =>
    `Time on ${issue} went to Redmine, but: ${reason}. Check the entry in Redmine.`,
};

/** Settings → Ticket preferences (#915). */
export const ticketPrefsText = {
  autoStartTitle: 'Auto start first ticket when session starts',
  autoStartDescription: 'Clocking in with a plan starts the timer on its first ticket.',
  autoStartSwitchLabel: 'Toggle starting the first ticket in my plan when I clock in',
  ownChoice: 'Your choice',
  followingTeam: (team: string) => `Following ${team}'s setting`,
  followingDefault: 'Default',
  useTeamSetting: "Use team's setting",
  saveFailed: 'Could not save your ticket preferences. Try again.',
};
