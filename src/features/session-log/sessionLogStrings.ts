/**
 * The text of the session time log (#981). The translation seam, like
 * `timeLogStrings.ts`: components read this text only from here.
 */
import { formatDate, formatDuration, formatTime } from '../../lib/timeUtils';
import { formatHmm } from './durations';

const hm = (minutes: number) => formatDuration(minutes * 60);
const clock = (ms: number) => formatTime(new Date(ms));
/** A `YYYY-MM-DD` day as the user's own date, read as a local day. */
const dayText = (date: string) => formatDate(new Date(`${date}T00:00:00`));
const sessionsText = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`;

export const sessionLogText = {
  addMissedTicket: 'Add missed ticket',
  missedPlaceholder: 'Search by title, ticket ID or link',
  missedShortQuery: 'Type at least 3 letters or enter a ticket number.',
  missedSearching: 'Searching tickets…',
  missedAdding: 'Adding ticket…',
  missedNoResults: 'No matching tickets found.',
  missedAlreadyAdded: 'All matching tickets are already in this log.',
  missedSearchFailed: (source: string) => `Couldn’t search ${source}. Try again.`,
  missedAddFailed: 'Couldn’t add this ticket. Try again.',
  missedHuddle: 'TimeHuddle',
  missedRedmine: 'Redmine',
  missedHuddleLabel: (name: string, team?: string) => `${name} · ${team || 'TimeHuddle'}`,
  missedRedmineLabel: (id: number, subject: string, project?: string) =>
    `Redmine #${id} · ${subject}${project ? ` · ${project}` : ''}`,
  title: 'Log your session’s time',
  sessionLoadFailed: 'Couldn’t load the time log for this session.',
  retrySession: 'Try again',
  retrySessionLabel: 'Try again to load the session time log',
  header: (start: number, end: number, workedMinutes: number) =>
    `${formatDate(new Date(start))} · ${clock(start)}–${clock(end)} · ${hm(workedMinutes)} worked`,
  estimate:
    'When you multitask, the split is only an estimate. Review and adjust it. You’re responsible for the accuracy of the time you allocate to each ticket.',
  noTimers: 'No timers ran. Add the tickets you worked on to divide this time.',
  manualTicket: 'Added without a timer',
  remove: 'Remove',
  removeTicket: (ticket: string) => `Remove ${ticket} from this split`,
  review: 'Review for Redmine',
  explainGithub: 'This time log stays in TimeHuddle.',
  reviewHint: 'Review the Redmine entries before sending. Other tickets stay in TimeHuddle.',
  relinkedSplit:
    'A ticket changed Redmine issues. Its share is divided by the time recorded under each issue. Check each destination before sending.',
  destination: (label: string, issueId: string | null) =>
    issueId ? `#${issueId} · ${label}` : `TimeHuddle · ${label}`,
  defaultSplit:
    'Each session starts with an equal split, including time without a timer. Timer lengths don’t set the shares.',
  timerRef: (seconds: number) => `Timer ${formatDuration(seconds)}`,

  logged: (total: number, budget: number) => `${formatHmm(total)} of ${formatHmm(budget)} logged`,
  sliderHint:
    'Drag a slider or type a time like 1:30. The other tickets adjust to keep the total the same.',
  splitBarLabel: 'How the session is split across tickets',
  segment: (label: string, percent: number, minutes: number) =>
    `${label}: ${percent}% · ${formatHmm(minutes)}`,
  shareFor: (label: string) => `Share of the session for ${label}`,
  timeFor: (label: string) => `Time for ${label}`,
  badTime: 'Enter a time like 1:30',
  overSession: (by: number) => `The tickets add up to ${formatHmm(by)} more than the session.`,

  splitEvenly: 'Split evenly',
  save: 'Save time log',
  saved: 'Time log saved.',
  savedAt: (ms: number) => `Saved at ${clock(ms)}`,
  notSaved: 'Not saved yet',
  saveFailed: 'Couldn’t save the time log.',

  // The Send time to Redmine prompt (RedmineSendPrompt)
  dayHeader: (date: string, sessions: number, workedMinutes: number) =>
    `${dayText(date)} · ${sessionsText(sessions)} · ${hm(workedMinutes)} worked`,
  roundedDay: (worked: number, sessions: number, step: number, sent: number, budget: number) =>
    `${hm(worked)} worked over ${sessionsText(sessions)}, each rounded up to ${step}-minute steps${
      sent ? `, less ${formatHmm(sent)} already logged` : ''
    }: ${formatHmm(budget)} to share.`,
  dayLabel: 'Day',
  dayOption: (date: string, sessions: number) => `${dayText(date)} · ${sessionsText(sessions)}`,
  rounded: (worked: number, budget: number, step: number) =>
    `${hm(worked)} worked, rounded up once to ${formatHmm(budget)} (${step}-minute steps).`,
  roundedRunning: (worked: number, rounded: number, sent: number, budget: number, step: number) =>
    `Session so far: ${hm(worked)} worked, rounded up to ${formatHmm(rounded)} (${step}-minute steps). ${formatHmm(sent)} already logged, so ${formatHmm(budget)} is left to share.`,
  explainDraft:
    'Your clock and timers keep running. This sends the time up to the moment you pressed Send time so far; what comes after it is sent at clock-out or in your next send.',
  earlierSend: (minutes: number, sentAt: number) =>
    `${formatHmm(minutes)} logged at ${clock(sentAt)}`,
  earlierSendsLabel: 'Logged earlier in this session',
  unfinishedSend: (minutes: number, sentAt: number) =>
    `${formatHmm(minutes)} sent at ${clock(sentAt)}, but not every entry went to Redmine`,
  retrySend: 'Send again',
  retrySendLabel: (sentAt: number) => `Send again what didn’t go at ${clock(sentAt)}`,
  nothingLeft: 'You’ve already logged all the rounded time for this session.',
  sendSoFar: 'Send time so far',
  sendSoFarOnBreak: 'Resume from your break to send time so far',
  sendSoFarFailed: 'Couldn’t start sending time so far.',
  cutLoadFailed: (cutAt: number) => `Couldn’t load the time log up to ${clock(cutAt)}.`,
  cutLaterHint: 'Choose Later to review this time with the rest of your shift.',
  retryCutLabel: (cutAt: number) => `Try again to load the time log up to ${clock(cutAt)}`,
  overnight: 'For overnight work, Redmine gets a separate entry for each date with allocated time.',
  datedMinutes: (date: string, minutes: number, sent: boolean) =>
    `${dayText(date)} · ${formatHmm(minutes)}${sent ? ' · Sent' : ''}`,
  explainRedmine:
    'Share the session’s time across the tickets you worked. Each Redmine ticket goes as one entry.',
  entriesLabel: 'Entries to send',
  notRedmine: 'Not a Redmine issue: kept in TimeHuddle, not sent.',
  sentBadge: 'Sent',
  share: 'Share',
  linkedGithub: (n: number, assigned: number, of: number) =>
    `Linked GitHub work (${n}) · ${formatHmm(assigned)} of ${formatHmm(of)} assigned`,
  timeForGithub: (item: string, ticket: string) => `Time on ${item} under ${ticket}`,
  githubOver: 'Its GitHub items add up to more than the ticket.',
  activityFor: (label: string) => `Activity for ${label}`,
  commentFor: (label: string) => `Comment for ${label}`,
  send: (n: number, time: string) => `Send ${n} ${n === 1 ? 'entry' : 'entries'} · ${time}`,
  sent: (minutes: number, n: number) =>
    `Sent ${formatHmm(minutes)} to Redmine as ${n} ${n === 1 ? 'entry' : 'entries'}.`,
  /** Sent, but an entry needs a look (unconfirmed, other hours, sent from the Clock page). */
  sentToCheck: (checks: string[]) => `Sent to Redmine. To check: ${checks.join('; ')}.`,
  someNotSent: 'Some entries didn’t go to Redmine. Check them below, then send again.',
  checkSendStatus: 'Check send status',
  saveSplit: 'Save split',
  localSplitHint:
    'Saving locks this split and clears these timers from the queue. No entries will be sent to Redmine.',
  savedLocalSplit: 'Split saved in TimeHuddle. No entries sent to Redmine.',
  saveShortcuts: 'Cmd/Ctrl+Enter saves · Esc dismisses',
  finishSend: 'Finish send',
  finishSendHint:
    'TimeHuddle has a receipt for every Redmine entry. Finish the send to close this log without sending any entries again.',
  checkingSend: 'Checking whether your time was sent…',
  unknownSend:
    'We couldn’t confirm what reached Redmine. Check the send status before making changes or sending again.',
  sendNotStarted:
    'The send didn’t start. Your changes are still here. Try again when you’re ready.',
  sendIncomplete:
    'The send started but didn’t finish. The original split is locked. Review the remaining entries before sending again.',
  sendCompleted:
    'TimeHuddle marked this send complete. Check the entries in Redmine for any warnings you may have missed.',
  sendFailed: 'Couldn’t send the time to Redmine. Try again, or close this to send it later.',

  // The Clock page line for a Redmine user's unsent days
  daysLoadFailed: 'Couldn’t load time waiting to be sent to Redmine.',
  retryDays: 'Try again',
  notSentYet: (dates: string[]) =>
    dates.length === 1
      ? `Your time from ${dayText(dates[0])} hasn’t been sent to Redmine yet.`
      : `${dates.length} days of time haven’t been sent to Redmine yet.`,
};
