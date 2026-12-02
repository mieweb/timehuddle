/**
 * One line saying what of a day's time reached Redmine (#916), built from a
 * `RedmineReceipt`, for the ticket page's Activity and the timesheet.
 */
import type { RedmineReceipt } from '../../lib/api';
import { formatDuration } from '../../lib/timeUtils';

import { formatHours, timeLogText } from './timeLogStrings';

export interface ReceiptLine {
  /** `sent` covers the day; `waiting` has time still to send; `never` was discarded. */
  state: 'sent' | 'waiting' | 'never';
  text: string;
  /** The entries in Redmine, oldest first. */
  links: { href: string; text: string; label: string }[];
}

export function receiptLine(receipt: RedmineReceipt): ReceiptLine {
  const links = receipt.entries.map((entry) => ({
    href: entry.url,
    text: timeLogText.entry(entry.id),
    label: timeLogText.entryLabel(entry.id),
  }));
  const hours = formatHours(receipt.entries.reduce((sum, entry) => sum + entry.hours, 0));
  const waiting = receipt.unsentSeconds > 0 ? formatDuration(receipt.unsentSeconds) : null;

  if (links.length) {
    return waiting
      ? { state: 'waiting', text: timeLogText.sentWaiting(hours, waiting), links }
      : { state: 'sent', text: timeLogText.sent(hours), links };
  }
  if (waiting) return { state: 'waiting', text: timeLogText.waiting(waiting), links };
  return { state: 'never', text: timeLogText.neverSend, links };
}

/** One receipt per issue-day, in first-seen order: sessions on the same day share one. */
export function distinctReceipts(
  receipts: (RedmineReceipt | null | undefined)[],
): RedmineReceipt[] {
  const byDay = new Map<string, RedmineReceipt>();
  for (const receipt of receipts) {
    if (receipt) byDay.set(`${receipt.issueId}|${receipt.date}`, receipt);
  }
  return [...byDay.values()];
}
