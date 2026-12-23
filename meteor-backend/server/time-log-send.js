/**
 * Sending a session period's time log to Redmine (#981): one entry per ticket
 * with minutes and a Redmine issue, under the activity, comment and Billable
 * status the user confirmed.
 *
 * **Irreversible, like every Redmine send.** It runs under the same push lock
 * and through the same per-entry checks as the push dialog (`sendRow`), and
 * each entry lands in the same ledger, carrying the period's `timeLogId` and
 * the ticket's own timer seconds. So the push dialog never offers that time
 * again, and the time it already sent or marked "Never send" is never sent
 * from here: it is left out of the log, and a ticket-day the dialog handles
 * after a log was frozen is skipped (`sent-from-panel`, `discarded-from-panel`).
 *
 * The first send freezes the entries (`sendStartedAt`). Anything that fails
 * stays unsent and is retried by sending again, which skips what already went.
 *
 * A mid-session send goes by period (`timeLog.send`); clocked-out sessions go
 * by day (`timeLog.sendDay`), one entry per ticket for the whole day. A ticket
 * worked across midnight goes as one entry per day it ran on.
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
import {
  coverZeroShares,
  datedShares,
  handledShares,
  loadDay,
  loadPeriod,
  redmineRowsFor,
  shareKey,
  startDaySend,
  timeLogDays,
  timeLogs,
  writeEntries,
} from './time-log';

/** Why an entry can't go from a log: the push dialog already handled its time. */
const HANDLED_BY_DIALOG = new Set(['sent-from-panel', 'discarded-from-panel']);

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
 * The ticket-days the push dialog sent or marked "Never send" since the log
 * was frozen (`since`), as `issueId|date` → `sent-from-panel` or
 * `discarded-from-panel`: their time may be in this log's frozen entries.
 * What the dialog handled before then is already left out of the log
 * (`loadPeriod`).
 */
async function handledOutsideLog(userId, since, rows) {
  if (!rows.length) return new Map();
  const after = new Date(since);
  const found = await RedmineTimeSyncs.find(
    {
      userId,
      timeLogId: { $exists: false },
      $and: [
        {
          $or: [
            { redmineTimeEntryId: { $type: 'number' }, lastAttemptAt: { $gte: after } },
            { discardedAt: { $gte: after } },
          ],
        },
        { $or: rows.map((row) => ({ ticketId: row.ticketId, date: row.date })) },
      ],
    },
    { fields: { ticketId: 1, date: 1, discardedAt: 1 } },
  ).fetchAsync();
  return new Map(
    found.map((row) => [
      `${row.ticketId}|${row.date}`,
      row.discardedAt ? 'discarded-from-panel' : 'sent-from-panel',
    ]),
  );
}

/**
 * Sends a frozen log's entries not sent yet: one Redmine entry per ticket and
 * day with minutes (a ticket worked across midnight is shared across its days,
 * `datedShares`), each through `sendRow` into the ledger under the log's
 * `_id`. Once nothing is left, its ticket-days with no minutes are covered in
 * the ledger (`coverZeroShares`). Run under the push lock.
 * @returns {{results: object[], sentToRedmineAt: number|null}} one result per
 *   entry tried, with its `key`; `sentToRedmineAt` once nothing is left
 */
async function sendLog(userId, account, stillHeld, { log, worked, choices }) {
  const timeLogId = log._id.toHexString();
  // As frozen at the first send; a log frozen before shares were kept works them out.
  const shares = log.shares ?? datedShares(account, worked, log.entries);
  const handled = await handledShares(timeLogId);
  const toSend = shares.filter((share) => share.minutes > 0 && !handled.has(shareKey(share)));
  const { byShare } = await redmineRowsFor(userId, account, toSend);
  const elsewhere = await handledOutsideLog(userId, log.sendStartedAt, [...byShare.values()]);

  const results = [];
  for (const share of toSend) {
    const row = byShare.get(shareKey(share));
    const handledBy = elsewhere.get(`${row.ticketId}|${row.date}`);
    if (handledBy) {
      results.push({
        key: share.key,
        ticketId: row.ticketId,
        date: row.date,
        ok: false,
        reason: handledBy,
      });
      continue;
    }
    const outcome = await sendRow(
      userId,
      account,
      row,
      stillHeld,
      choices.get(share.key) ?? { comment: '' },
      { timeLogId, ticketKey: share.key },
    );
    results.push({ key: share.key, ...outcome });
  }

  // Done once every entry went (an entry that exists but read back wrong
  // went too) or can't go from here because the dialog handled its time.
  const left = results.some(
    (result) => !result.ok && result.entryId == null && !HANDLED_BY_DIALOG.has(result.reason),
  );
  if (left) return { results, sentToRedmineAt: null };
  const sentToRedmineAt = Date.now();
  await coverZeroShares(userId, timeLogId, shares, sentToRedmineAt);
  return { results, sentToRedmineAt };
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
          : await writeEntries(userId, period, entries, {
              savedAt: now,
              sendStartedAt: now,
              // Frozen with the entries: what each ticket-day is sent as on every retry.
              shares: datedShares(account, period.worked, Array.isArray(entries) ? entries : []),
            });

      const { results, sentToRedmineAt } = await sendLog(userId, account, stillHeld, {
        log,
        worked: period.worked,
        choices,
      });
      if (sentToRedmineAt) {
        await timeLogs().updateOne({ _id: log._id }, { $set: { sentToRedmineAt } });
      }
      // Logged time is one of the relevant list's signals.
      bustUserCaches(userId);
      return { results, sentToRedmineAt };
    });
  },

  /**
   * Send a day's clocked-out sessions to Redmine: one entry per ticket for the
   * day, `entries` and `sends` as for `timeLog.send`, with the `clockEventIds`
   * and `budget` the prompt showed (a day that changed since is refused). The first send writes
   * the day's row and freezes its entries; sending again retries what failed.
   * @returns {{results: object[], sentToRedmineAt: number|null}}
   */
  async 'timeLog.sendDay'({ date, entries, sends = [], clockEventIds, budget } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    const choices = requireChoices(sends);
    const account = await requireRedmineAccount(userId);

    return withPushLock(userId, async (stillHeld) => {
      const now = Date.now();
      const day = await loadDay(userId, date, now);
      const log =
        day.row ?? (await startDaySend(userId, day, entries, now, { clockEventIds, budget }));
      const { results, sentToRedmineAt } = await sendLog(userId, account, stillHeld, {
        log,
        worked: day.worked,
        choices,
      });
      if (sentToRedmineAt) {
        await timeLogDays().updateOne({ _id: log._id }, { $set: { sentToRedmineAt } });
      }
      bustUserCaches(userId);
      return { results, sentToRedmineAt };
    });
  },
});
