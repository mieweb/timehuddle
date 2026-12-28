/**
 * One line saying what of a day's time reached Redmine (#916), built from a
 * `RedmineReceipt`, for the ticket page's Activity and the timesheet.
 */
import type { RedmineReceipt } from '../../lib/api';
import { formatDate, formatDuration } from '../../lib/timeUtils';

import { formatHours, timeLogText } from './timeLogStrings';

export interface ReceiptLine {
  /** `sent` covers the day; `waiting` has time still to send; `never` was discarded. */
  state: 'sent' | 'waiting' | 'never';
  text: string;
  /** The day's time in Redmine, once some of it was sent. */
  link: { href: string; text: string; label: string } | null;
}

export function receiptLine(receipt: RedmineReceipt): ReceiptLine {
  const link = receipt.entries.length
    ? {
        href: receipt.url,
        text: timeLogText.viewInRedmine,
        label: timeLogText.viewInRedmineLabel(formatDay(receipt.date)),
      }
    : null;
  const hours = formatHours(receipt.entries.reduce((sum, entry) => sum + entry.hours, 0));
  const waiting = receipt.unsentSeconds > 0 ? formatDuration(receipt.unsentSeconds) : null;

  if (link) {
    return waiting
      ? { state: 'waiting', text: timeLogText.sentWaiting(hours, waiting), link }
      : { state: 'sent', text: timeLogText.sent(hours), link };
  }
  if (waiting) return { state: 'waiting', text: timeLogText.waiting(waiting), link };
  return { state: 'never', text: timeLogText.neverSend, link };
}

/** One receipt per issue-day, in first-seen order: sessions on the same day share one. */
/** A `YYYY-MM-DD` day read as a calendar day, so no time zone shifts it. */
function formatDay(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return formatDate(new Date(year, month - 1, day), true);
}

export function distinctReceipts(
  receipts: (RedmineReceipt | null | undefined)[],
): RedmineReceipt[] {
  const byDay = new Map<string, RedmineReceipt>();
  for (const receipt of receipts) {
    if (receipt) byDay.set(`${receipt.issueId}|${receipt.date}`, receipt);
  }
  return [...byDay.values()];
}
