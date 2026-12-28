/**
 * Receipts for the Redmine time on a list of timer sessions (#916): the ticket
 * page's Activity and the timesheet show, beside a session, what of its day's
 * time reached Redmine. See `redmine-receipts-core.js` for the shape.
 *
 * Only the caller's own: a receipt names entries in their Redmine, under their key.
 */
import { RedmineTimeSyncs } from './collections';
import { findRedmineAccount } from './redmine-account';
import { onDefaultRedmine } from './redmine-client';
import { roundingStepsFor } from './redmine';
import { ticketDayKey } from './redmine-net-hours';
import { buildReceipts, redmineIssueOfSession } from './redmine-receipts-core';
import { pushLedgerFor } from './redmine-time-sync';
import { redmineTicketDaysFor } from './timer-core';

/**
 * The receipt for each session's issue-day, in the sessions' order: null for a
 * running session, one whose time never goes to Redmine, or a user with no
 * Redmine account.
 *
 * @param {string} userId whose sessions they are
 * @param {Array<{session: object, workItem?: object|null}>} items each session
 *   with its work item, when the caller has it (a Redmine-sourced one names the issue)
 */
export async function redmineReceiptsFor(userId, items) {
  const none = items.map(() => null);
  const closed = items.filter(({ session }) => session.endTime != null);
  if (!closed.length) return none;
  const account = await findRedmineAccount(userId).catch(() => null);
  if (!account) return none;

  const includeLinked = onDefaultRedmine(account);
  const issueIds = items.map(({ session, workItem }) =>
    session.endTime == null ? null : redmineIssueOfSession(session, workItem, { includeLinked }),
  );
  const days = [
    ...new Map(
      items
        .map(({ session }, i) => issueIds[i] && { issueId: issueIds[i], date: session.date })
        .filter(Boolean)
        .map((day) => [ticketDayKey(day.issueId, day.date), day]),
    ).values(),
  ];
  if (!days.length) return none;

  // Each day read on its own: a page shows a handful, and the whole history
  // would grow with every day the person has worked.
  const perDay = await Promise.all(
    days.map((day) => {
      const only = { ticketId: day.issueId, date: day.date };
      return Promise.all([redmineTicketDaysFor(userId, { includeLinked, only }), pushLedgerFor(userId, only)]);
    }),
  );
  const totals = perDay.flatMap(([dayTotals]) => dayTotals);
  const ledger = new Map(perDay.flatMap(([, dayLedger]) => [...dayLedger]));
  const syncRows = await RedmineTimeSyncs.find(
    {
      userId,
      ticketId: { $in: [...new Set(days.map((day) => day.issueId))] },
      date: { $in: [...new Set(days.map((day) => day.date))] },
    },
    { fields: { ticketId: 1, date: 1, redmineTimeEntryId: 1, syncedHours: 1, discardedAt: 1 } },
  ).fetchAsync();

  const steps = await roundingStepsFor(totals, account);
  const receipts = buildReceipts(days, syncRows, totals, ledger, account.baseUrl, steps);
  return items.map(({ session }, i) =>
    issueIds[i] ? (receipts.get(ticketDayKey(issueIds[i], session.date)) ?? null) : null,
  );
}

/**
 * Add `redmine`, the receipt, to each ticket session of a timesheet
 * (`ticketSessionsForClockEvents`), in place.
 */
export async function addRedmineReceipts(userId, sessionsByEvent) {
  const rows = [...sessionsByEvent.values()].flat();
  const receipts = await redmineReceiptsFor(
    userId,
    rows.map((row) => ({ session: row, workItem: { source: row.source, ticketId: row.ticketId } })),
  );
  rows.forEach((row, i) => {
    row.redmine = receipts[i];
  });
}
