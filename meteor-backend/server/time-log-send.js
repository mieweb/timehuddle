/**
 * Sending a session period's time log to Redmine (#981): one entry per ticket,
 * recorded issue and day with minutes, under the activity, comment and Billable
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
 * worked overnight goes as one entry per local day when its time zone is known.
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
  settleCreated,
  withPushLock,
} from './redmine';
import { requireRedmineAccount } from './redmine-account';
import { bustUserCaches } from './redmine-cache';
import { listIssueDayTimeEntries } from './redmine-client';
import { hoursAgree, PUSH_COMMENT } from './redmine-time-entries';
import {
  checkLocalSplit,
  coverZeroShares,
  datedShares,
  handledShares,
  loadDay,
  loadPeriod,
  redmineRowsFor,
  startDaySend,
  timeLogDays,
  timeLogs,
  writeEntries,
} from './time-log';
import { datedGithubComments, shareKey } from './time-log-core';

/** Why an entry can't go from a log: the push dialog already handled its time. */
const HANDLED_BY_DIALOG = new Set(['sent-from-panel', 'discarded-from-panel']);

/**
 * Outcomes that leave it unknown whether Redmine created the entry: the answer
 * was lost, or came back without an id. Anything else is a refusal or success.
 */
const UNKNOWN_OUTCOME = new Set(['unreachable', 'no-entry-id']);

/** How far Redmine's clock may differ from ours when matching a lost entry. */
const CLOCK_SKEW_MS = 10 * 60_000;

/**
 * What a share's send is about to post, kept on the log before the request is
 * made. If the answer never comes back, the next send reads it to look for the
 * entry in Redmine before posting again, even after a restart.
 */
async function recordAttempt(collection, log, attempt) {
  await collection.updateOne({ _id: log._id }, { $pull: { attempts: { share: attempt.share } } });
  await collection.updateOne({ _id: log._id }, { $push: { attempts: attempt } });
}

const clearAttempt = (collection, log, share) =>
  collection.updateOne({ _id: log._id }, { $pull: { attempts: { share } } });

/**
 * Looks in Redmine for the entry an earlier attempt may have created: the
 * caller's own entry on exactly that issue and day (a lookup by issue also
 * returns its subtasks') with the hours and comment that were posted, created
 * since the attempt began and not already in the ledger.
 *
 * It only ever answers when it can prove it. Anything unclear holds the share
 * back instead of posting again or recording an entry that may not be ours.
 * @returns {Promise<object|null>} the one entry that matches, null when Redmine
 *   has none, or `{reason}` when that can't be settled: Redmine couldn't give a
 *   complete, readable list (`send-check-failed`), or an entry can't be told
 *   from this attempt's: several match, or one has no creation time
 *   (`send-unconfirmed`)
 */
async function findLostEntry(userId, account, row, attempt) {
  let entries;
  try {
    entries = await listIssueDayTimeEntries(account, { issueId: row.ticketId, spentOn: row.date });
  } catch {
    return { reason: 'send-check-failed' };
  }
  const same = entries.filter(
    (entry) =>
      Number(entry.issue.id) === Number(row.ticketId) &&
      entry.spent_on === row.date &&
      hoursAgree(attempt.hours, Number(entry.hours)) &&
      (entry.comments ?? '') === attempt.comment,
  );
  const known = same.length
    ? await RedmineTimeSyncs.find(
        { userId, redmineTimeEntryId: { $in: same.map((entry) => entry.id) } },
        { fields: { redmineTimeEntryId: 1 } },
      ).fetchAsync()
    : [];
  const recorded = new Set(known.map((each) => each.redmineTimeEntryId));
  const unrecorded = same
    .filter((entry) => !recorded.has(entry.id))
    .map((entry) => ({ entry, at: Date.parse(entry.created_on) }));
  // An entry that can't be shown to be newer than the attempt can't be told
  // from an older one with the same hours.
  if (unrecorded.some(({ at }) => Number.isNaN(at))) return { reason: 'send-unconfirmed' };
  const since = attempt.at - CLOCK_SKEW_MS;
  const after = unrecorded.filter(({ at }) => at >= since);
  if (after.length === 1) return after[0].entry;
  return after.length ? { reason: 'send-unconfirmed' } : null;
}

/**
 * Settles a share whose earlier send ended without an answer, before anything
 * is posted again: records the entry Redmine kept, or holds the share back when
 * that can't be told. Null when Redmine has no such entry, so it can be sent.
 */
async function settleEarlierAttempt(userId, account, stillHeld, row, attempt, ledger) {
  const found = await findLostEntry(userId, account, row, attempt);
  if (found === null) return null;
  const failure = { ticketId: row.ticketId, date: row.date, ok: false };
  if (found.reason) return { ...failure, reason: found.reason };
  if (!(await stillHeld())) return { ...failure, reason: 'push-interrupted' };
  return settleCreated(userId, account, row, found, ledger);
}

/** What the user confirmed for each ticket, by key, checked before anything is sent. */
function requireChoices(sends) {
  if (!Array.isArray(sends)) throw new Meteor.Error('bad-request', 'sends must be a list.');
  return new Map(
    sends.map((send) => {
      if (send?.activityId != null && !Number.isInteger(send.activityId)) {
        throw new Meteor.Error('bad-request', 'The activity must be an id.');
      }
      if (
        send?.generatedGithubComment != null &&
        typeof send.generatedGithubComment !== 'boolean'
      ) {
        throw new Meteor.Error('bad-request', 'The generated comment flag must be a boolean.');
      }
      return [
        send?.key,
        {
          comment: requireComment(send?.comment),
          generatedGithubComment: send?.generatedGithubComment === true && send.comment == null,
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
async function sendLog(userId, account, stillHeld, { log, worked, choices, localOnly, collection }) {
  const timeLogId = log._id.toHexString();
  // As frozen at the first send; a log frozen before shares were kept works them out.
  const shares = log.shares ?? datedShares(account, worked, log.entries);
  checkLocalSplit(localOnly, shares);
  // Derive comments from the frozen split, including already-sent dates.
  // Validate every comment before posting the first irreversible entry.
  const comments = new Map();
  for (const { key, github } of log.entries) {
    if (!choices.get(key)?.generatedGithubComment || !github?.length) continue;
    const days = shares.filter((share) => share.key === key);
    const parts = datedGithubComments(github, days);
    days.forEach((day, i) => comments.set(day, requireComment(parts[i])));
  }
  const handled = await handledShares(timeLogId);
  const toSend = shares.filter((share) => share.minutes > 0 && !handled.has(shareKey(share)));
  const { byShare } = await redmineRowsFor(userId, account, toSend);
  // The older dialog handles original work-item dates. An overnight entry
  // may represent runs from a different date, or several such runs at once.
  const sourceDays = toSend.flatMap((share) =>
    (share.coverage ?? [share]).map(({ date }) => ({ ticketId: share.issueId, date })),
  );
  const elsewhere = await handledOutsideLog(userId, log.sendStartedAt, sourceDays);

  const results = [];
  for (const share of toSend) {
    const row = byShare.get(shareKey(share));
    // The old panel only handles timer runs. A new run on the same issue
    // and date cannot cover an allocation made without a timer.
    const handledBy = (share.coverage ?? [share])
      .map(({ date, seconds }) => seconds > 0 && elsewhere.get(`${row.ticketId}|${date}`))
      .find(Boolean);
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
    const choice = choices.get(share.key) ?? { comment: '' };
    const comment = comments.get(share) ?? choice.comment;
    const ledger = { timeLogId, ticketKey: share.baseKey ?? share.key, coverage: share.coverage };
    const id = shareKey(share);
    // An earlier send of this share may have reached Redmine without an answer
    // coming back. Look there before posting it again.
    const earlier = log.attempts?.find((each) => each.share === id);
    if (earlier) {
      const settled = await settleEarlierAttempt(userId, account, stillHeld, row, earlier, ledger);
      if (settled) {
        if (settled.entryId != null) await clearAttempt(collection, log, id);
        results.push({ key: share.key, ...settled });
        continue;
      }
    }
    await recordAttempt(collection, log, {
      share: id,
      at: Date.now(),
      hours: row.hours,
      comment: comment || PUSH_COMMENT,
    });
    const outcome = await sendRow(
      userId,
      account,
      row,
      stillHeld,
      { ...choice, comment },
      ledger,
    );
    if (!UNKNOWN_OUTCOME.has(outcome.reason)) await clearAttempt(collection, log, id);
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
  async 'timeLog.send'({ clockEventId, cutAt = null, entries, sends = [], tz, localOnly } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    const choices = requireChoices(sends);
    const account = await requireRedmineAccount(userId);

    return withPushLock(userId, async (stillHeld) => {
      const period = await loadPeriod(userId, clockEventId, cutAt, { account });
      if (period.row?.sentToRedmineAt != null) {
        throw new Meteor.Error('already-sent', 'This time has already been sent to Redmine');
      }
      const now = Date.now();
      const log =
        period.row?.sendStartedAt != null
          ? period.row
          : await writeEntries(userId, period, entries, { savedAt: now, sendStartedAt: now }, tz, {
              localOnly,
              stillHeld,
            });

      const { results, sentToRedmineAt } = await sendLog(userId, account, stillHeld, {
        log,
        worked: period.worked,
        choices,
        localOnly,
        collection: timeLogs(),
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
  async 'timeLog.sendDay'({ date, entries, sends = [], clockEventIds, budget, localOnly } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(accountLimiter, userId);
    const choices = requireChoices(sends);
    const account = await requireRedmineAccount(userId);

    return withPushLock(userId, async (stillHeld) => {
      const now = Date.now();
      const day = await loadDay(userId, date, now, { account });
      // A later group of sessions may now be waiting under the same date.
      // Never use a previous prompt's confirmation to retry that other group.
      if (
        day.row &&
        clockEventIds != null &&
        (!Array.isArray(clockEventIds) ||
          clockEventIds.length !== day.row.clockEventIds.length ||
          !day.row.clockEventIds.every((id) => clockEventIds.includes(id)))
      ) {
        throw new Meteor.Error(
          'day-changed',
          'This day changed. Check the split again before sending.',
        );
      }
      const log =
        day.row ??
        (await startDaySend(
          userId,
          day,
          entries,
          now,
          { clockEventIds, budget, localOnly },
          stillHeld,
        ));
      const { results, sentToRedmineAt } = await sendLog(userId, account, stillHeld, {
        log,
        worked: day.worked,
        choices,
        localOnly,
        collection: timeLogDays(),
      });
      if (sentToRedmineAt) {
        await timeLogDays().updateOne({ _id: log._id }, { $set: { sentToRedmineAt } });
      }
      bustUserCaches(userId);
      return { results, sentToRedmineAt };
    });
  },
});
