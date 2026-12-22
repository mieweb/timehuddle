/**
 * Sending a session period's time log to Redmine (#981): one entry per ticket
 * with minutes and a Redmine issue, under the activity, comment and Billable
 * status the user confirmed.
 *
 * **Irreversible, like every Redmine send.** It runs under the same push lock
 * and through the same per-entry checks as the push dialog (`sendRow`), and
 * each entry lands in the same ledger, carrying the period's `timeLogId` and
 * the ticket's own timer seconds. So the push dialog never offers that time
 * again, and the time it already sent is never sent from here: a ticket-day
 * the dialog sent after the session started is skipped (`sent-from-panel`).
 *
 * The first send freezes the entries (`sendStartedAt`). Anything that fails
 * stays unsent and is retried by sending again, which skips what already went.
 */
import { Meteor } from 'meteor/meteor';

import { requireIdentity } from './auth-bridge';
import { RedmineTimeSyncs } from './collections';
import {
  accountLimiter,
  enforceRedmineLimit,
  requireBillableValue,
  requireComment,
  requireShownBillable,
  sendRow,
  withPushLock,
} from './redmine';
import { requireRedmineAccount } from './redmine-account';
import { bustUserCaches } from './redmine-cache';
import { loadPeriod, redmineRowsFor, sentKeys, timeLogs, writeEntries } from './time-log';

/** What the user confirmed for each ticket, by key, checked before anything is sent. */
function requireChoices(sends) {
  if (!Array.isArray(sends)) throw new Meteor.Error('bad-request', 'sends must be a list.');
  return new Map(
    sends.map((send) => {
      if (send?.activityId != null && !Number.isInteger(send.activityId)) {
        throw new Meteor.Error('bad-request', 'The activity must be an id.');
      }
      return [
        send?.key,
        {
          comment: requireComment(send?.comment),
          activityId: send?.activityId ?? undefined,
          billable: requireShownBillable(send?.billable),
          billableValue: requireBillableValue(send?.billableValue),
        },
      ];
    }),
  );
}

/**
 * The ticket-days the push dialog (or the prompt when a timer stopped) sent
 * after the session started, as `issueId|date`: they may hold this session's
 * time already.
 */
async function sentOutsideLog(userId, session, rows) {
  if (!rows.length) return new Set();
  const found = await RedmineTimeSyncs.find(
    {
      userId,
      timeLogId: { $exists: false },
      redmineTimeEntryId: { $type: 'number' },
      lastAttemptAt: { $gte: new Date(session.startTime) },
      $or: rows.map((row) => ({ ticketId: row.ticketId, date: row.date })),
    },
    { fields: { ticketId: 1, date: 1 } },
  ).fetchAsync();
  return new Set(found.map((row) => `${row.ticketId}|${row.date}`));
}

Meteor.methods({
  /**
   * Send a period's entries to Redmine. `entries` are saved first, as
   * `timeLog.save` would, unless a send already froze them. `sends` holds, per
   * ticket `key`, the `comment`, `activityId`, the `billable` value shown and
   * any `billableValue` picked.
   * @returns {{results: object[], sentToRedmineAt: number|null}} one result per
   *   entry tried, with its `key`; `sentToRedmineAt` once nothing is left
   */
  async 'timeLog.send'({ clockEventId, cutAt = null, entries, sends = [] } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    const choices = requireChoices(sends);
    const account = await requireRedmineAccount(userId);

    return withPushLock(userId, async (stillHeld) => {
      const period = await loadPeriod(userId, clockEventId, cutAt);
      if (period.row?.sentToRedmineAt != null) {
        throw new Meteor.Error('already-sent', 'This time has already been sent to Redmine');
      }
      const now = Date.now();
      const log =
        period.row?.sendStartedAt != null
          ? period.row
          : await writeEntries(userId, period, entries, { savedAt: now, sendStartedAt: now });

      const timeLogId = log._id.toHexString();
      const sent = await sentKeys(timeLogId);
      const rows = await redmineRowsFor(
        userId,
        account,
        period.worked,
        log.entries.filter((entry) => entry.minutes > 0 && !sent.has(entry.key)),
      );
      const elsewhere = await sentOutsideLog(userId, period.session, [...rows.values()]);

      const results = [];
      for (const [key, row] of rows) {
        if (elsewhere.has(`${row.ticketId}|${row.date}`)) {
          results.push({
            key,
            ticketId: row.ticketId,
            date: row.date,
            ok: false,
            reason: 'sent-from-panel',
          });
          continue;
        }
        const ticket = period.worked.find((each) => each.key === key);
        const outcome = await sendRow(
          userId,
          account,
          row,
          stillHeld,
          choices.get(key) ?? { comment: '' },
          { timeLogId, ticketKey: key, otherDays: ticket.days.slice(1) },
        );
        results.push({ key, ...outcome });
      }

      // Done once every entry went (an entry that exists but read back wrong
      // went too) or can't go from here because the dialog sent its time.
      const left = results.some(
        (result) => !result.ok && result.entryId == null && result.reason !== 'sent-from-panel',
      );
      const sentToRedmineAt = left ? null : Date.now();
      if (sentToRedmineAt) {
        await timeLogs().updateOne({ _id: log._id }, { $set: { sentToRedmineAt } });
      }
      // Logged time is one of the relevant list's signals.
      bustUserCaches(userId);
      return { results, sentToRedmineAt };
    });
  },
});
