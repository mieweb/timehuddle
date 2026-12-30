/**
 * The text for looking up time already worked on a ticket (#916): the total on
 * its page, the timer that continues it, and what of each day reached Redmine.
 *
 * The translation seam, like `ticketTimerStrings.ts`: components read this text
 * only from here. Durations come in already formatted (`formatDuration`).
 */

/** Redmine hours as Redmine shows them: up to two decimals, in the reader's locale. */
export function formatHours(hours: number): string {
  return hours.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export const timeLogText = {
  ticketSource: 'Ticket',
  allocated: (duration: string) => `${duration} allocated`,
  timerReference: (duration: string) => `Timer ${duration}`,
  /** The badge in a ticket page's header. */
  totalBadge: (duration: string) => `${duration} logged`,
  totalBadgeLabel: (duration: string) => `You have logged ${duration} on this ticket`,

  /** The timer of a ticket with time on it: starting it adds to that time. */
  resume: (duration: string) => `Resume · ${duration}`,
  addAndResume: (duration: string) => `Add & Resume · ${duration}`,
  resumeLabel: (label: string, duration: string) =>
    `Resume the timer on ${label}, ${duration} logged`,
  addAndResumeLabel: (label: string, duration: string) =>
    `Add ${label} to My Board and resume its timer, ${duration} logged`,

  /** What of a day's time reached Redmine. `hours` comes from `formatHours`. */
  sent: (hours: string) => `Sent ${hours} h to Redmine`,
  sentWaiting: (hours: string, waiting: string) =>
    `Sent ${hours} h to Redmine, ${waiting} not sent yet`,
  waiting: (waiting: string) => `${waiting} not sent to Redmine yet`,
  neverSend: 'Marked "Never send" for Redmine',
  /** The link to that day's time in Redmine. */
  viewInRedmine: 'View in Redmine',
  viewInRedmineLabel: (date: string) =>
    `View the time sent on ${date} in Redmine (opens in a new tab)`,

  /** The timesheet's source filter. `labels` are the picked identifiers, like `TH` or `RM0`. */
  sourceFilter: (labels: string[] | null) => (labels ? labels.join(', ') : 'All sources'),
  sourceFilterLabel: (labels: string[] | null) =>
    `Filter the timesheet by source: ${labels ? labels.join(', ') : 'all sources'}`,
  sourceFilterAll: 'All',
  /** Beside the session count while some sources are picked. */
  sourceTotal: (duration: string, labels: string[]) => `${duration} on ${labels.join(', ')}`,

  /** The timesheet's disclosure of a shift's tickets. */
  shiftTicketsToggle: (open: boolean, count: number) =>
    `${open ? 'Hide' : 'Show'} ${count} ticket${count === 1 ? '' : 's'} for this shift`,
};
