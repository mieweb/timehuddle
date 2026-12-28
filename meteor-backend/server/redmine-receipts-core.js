/**
 * What happened to a day's time on a Redmine issue, for a person looking it up
 * afterwards (#916): the entries TimeHuddle created in Redmine for it, whether
 * some of it was marked "Never send", and how much is still waiting.
 *
 * Pure, so it is unit-tested without a database; `redmine-receipts.js` reads
 * the rows and calls it.
 */
import { ticketDayKey } from './redmine-net-hours';
import { hoursToSend, isPushable, unsentTotals } from './redmine-time-entries';

/**
 * The Redmine issue a session's time goes to: the issue its ticket was linked
 * to when it started (`redmineStampFor`), or the issue itself for a work item
 * on a Redmine issue. Null when its time never goes to Redmine.
 *
 * `includeLinked: false` is an account on another Redmine than the
 * deployment's, where a linked issue's number names a different issue; the
 * push leaves that time out, so it has no receipt either.
 */
export function redmineIssueOfSession(session, workItem, { includeLinked = true } = {}) {
  if (session.redmineIssueId) return includeLinked ? String(session.redmineIssueId) : null;
  return workItem?.source === 'redmine' ? String(workItem.ticketId) : null;
}

/**
 * Redmine's spent-time list filtered to one issue, one day and the person
 * viewing it: every entry sent for that day, read-only. (Redmine shows a single
 * entry only on its edit form, which needs edit permission.)
 */
export function dayLogUrl(baseUrl, issueId, date) {
  const base = String(baseUrl).replace(/\/+$/, '');
  // Redmine's spent-time list, filtered: it has no time-entry list under an issue.
  const query = new URLSearchParams({
    set_filter: '1',
    issue_id: String(issueId),
    user_id: 'me',
    spent_on: date,
  });
  return `${base}/time_entries?${query}`;
}

/**
 * One receipt per issue-day.
 *
 * @param {Array<{issueId: string, date: string}>} days the issue-days asked about
 * @param {Array<{ticketId: string, date: string, redmineTimeEntryId: number|null, syncedHours?: number, discardedAt?: Date}>} syncRows
 *   that user's `redmine_time_syncs` rows for those days (others are ignored)
 * @param {Array<{ticketId: string, date: string, seconds: number}>} totals
 *   `redmineTicketDaysFor` rows for those days
 * @param {Map} ledger `pushLedgerFor` for those days
 * @param {string} baseUrl the user's Redmine, for the day's link
 * @param {Map<string, number>} [steps] the Send's rounding steps by `ticketDayKey`
 * @returns {Map<string, {issueId: string, date: string, url: string, entries: Array<{id: number, hours: number}>, discarded: boolean, unsentSeconds: number}>}
 *   keyed by `ticketDayKey`; a day with nothing sent, discarded or waiting is left out
 */
export function buildReceipts(days, syncRows, totals, ledger, baseUrl, steps = new Map()) {
  // Waiting only when the Send would offer it: time Redmine already holds,
  // covered by an earlier entry rounded up, is not waiting.
  const unsent = new Map(
    unsentTotals(totals, ledger, steps)
      .filter((row) => isPushable(hoursToSend(row)))
      .map((row) => [ticketDayKey(row.ticketId, row.date), row.seconds]),
  );
  const receipts = new Map();
  for (const { issueId, date } of days) {
    const key = ticketDayKey(issueId, date);
    if (receipts.has(key)) continue;
    const rows = syncRows.filter((row) => ticketDayKey(row.ticketId, row.date) === key);
    const entries = rows
      .filter((row) => typeof row.redmineTimeEntryId === 'number')
      .map((row) => ({ id: row.redmineTimeEntryId, hours: row.syncedHours ?? 0 }));
    const discarded = rows.some((row) => row.redmineTimeEntryId == null && row.discardedAt);
    const unsentSeconds = unsent.get(key) ?? 0;
    if (!entries.length && !discarded && !unsentSeconds) continue;
    receipts.set(key, {
      issueId: String(issueId),
      date,
      url: dayLogUrl(baseUrl, issueId, date),
      entries,
      discarded,
      unsentSeconds,
    });
  }
  return receipts;
}
