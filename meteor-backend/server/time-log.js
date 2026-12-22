/**
 * The session time log (#981): how a clock session's worked time is shared
 * across the tickets worked in it, one period at a time (see time-log-core.js).
 *
 * One `timelogs` row per period, unique on `userId` + `clockEventId` + `cutAt`:
 *   userId, clockEventId, teamId
 *   cutAt            null for the final period (up to clock-out); otherwise the
 *                    server time "Send time so far" was pressed
 *   entries          [{ key, minutes, github: [{ url, minutes }] }], null until saved;
 *                    `key` is the ticket's `source:ticketId`
 *   savedAt          when the entries were last saved
 *   sendStartedAt    when sending to Redmine began (time-log-send.js): the
 *                    entries are frozen from then, and a cut sent is where the
 *                    session's next period starts
 *   sentToRedmineAt  when every entry for a Redmine issue had gone
 *   createdAt
 *
 * The Redmine entries a send created are ledger rows (redmine-time-sync.js)
 * carrying this row's `_id` as `timeLogId`.
 *
 * Titles, budgets, defaults and timer totals are worked out at read time, never
 * stored. Every time written here is the server's, read once per call.
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';

import { requireIdentity } from './auth-bridge';
import { findBreaksForEvent } from './clock-core';
import { isValidId, rawDb } from './collections';
import { findRedmineAccount } from './redmine-account';
import { issueDetails, roundingStepByShift } from './redmine';
import { onDefaultRedmine } from './redmine-client';
import { buildPushRows, wholeMinutes } from './redmine-time-entries';
import { RedmineTimeSyncs } from './collections';
import { normalizeSource, refKey, resolveTicketRefs, HUDDLE, REDMINE } from './ticket-refs';
import {
  earlierSends,
  entriesProblem,
  evenSplit,
  githubWork,
  periodBounds,
  periodBudget,
  periodTickets,
  sentMinutesBefore,
  workedSeconds,
} from './time-log-core';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

export const timeLogs = () => rawDb().collection('timelogs');
const clockEvents = () => rawDb().collection('clockevents');
const timers = () => rawDb().collection('timers');
const workItems = () => rawDb().collection('workitems');
const tickets = () => rawDb().collection('tickets');

const ERRORS = {
  'unknown-ticket': 'Only tickets worked in this period can be logged.',
  'bad-minutes': 'Times must be whole, non-negative minutes.',
  'bad-github': 'GitHub work must be a pull request or issue link.',
  'github-over': 'A ticket’s GitHub work adds up to more than the ticket.',
  'over-budget': 'The tickets add up to more than the session.',
  'bad-request': 'entries must be a list.',
};

const toObjectIds = (ids) => [...new Set(ids)].filter(isValidId).map((id) => new ObjectId(id));

/** The caller's own clock session, or a hard stop. */
async function ownSession(userId, clockEventId) {
  const session = isValidId(clockEventId)
    ? await clockEvents().findOne({ _id: new ObjectId(clockEventId), userId })
    : null;
  if (!session) throw new Meteor.Error('not-found', 'Clock session not found');
  return session;
}

/** `cutAt` as given: null for the final period, else a time. */
function cutTime(cutAt) {
  if (cutAt == null) return null;
  if (!Number.isFinite(cutAt)) throw new Meteor.Error('bad-request', 'cutAt must be a time');
  return cutAt;
}

/** The ticket key (`source:ticketId`) each work item stands for, by work item id. */
async function keysByWorkItem(workItemIds) {
  const rows = await workItems()
    .find({ _id: { $in: toObjectIds(workItemIds) } }, { projection: { source: 1, ticketId: 1 } })
    .toArray();
  return new Map(
    rows.map((row) => [
      row._id.toHexString(),
      refKey(normalizeSource(row.source), String(row.ticketId)),
    ]),
  );
}

/** The GitHub work linked in each TimeHuddle ticket's description, by key. */
async function githubByKey(keys) {
  const huddleIds = keys
    .filter((key) => key.startsWith(`${HUDDLE}:`))
    .map((key) => key.slice(HUDDLE.length + 1));
  if (!huddleIds.length) return new Map();
  const rows = await tickets()
    .find({ _id: { $in: toObjectIds(huddleIds) } }, { projection: { description: 1 } })
    .toArray();
  return new Map(
    rows.map((row) => [refKey(HUDDLE, row._id.toHexString()), githubWork([row.description])]),
  );
}

/**
 * Everything about one period: its bounds, budget and tickets, and its saved
 * row if any. Throws when the period can't exist (an open session's final
 * period, or a cut that isn't pending or sent).
 */
export async function loadPeriod(userId, clockEventId, rawCutAt) {
  const cutAt = cutTime(rawCutAt);
  const session = await ownSession(userId, clockEventId);
  const [logs, breaks, sessionTimers, account] = await Promise.all([
    timeLogs().find({ userId, clockEventId }).toArray(),
    findBreaksForEvent(clockEventId),
    timers()
      .find(
        { userId, clockEventId },
        {
          projection: {
            workItemId: 1,
            startTime: 1,
            endTime: 1,
            date: 1,
            durationSeconds: 1,
            redmineIssueId: 1,
          },
        },
      )
      .toArray(),
    findRedmineAccount(userId),
  ]);
  const row = logs.find((log) => (log.cutAt ?? null) === cutAt) ?? null;
  // A cut not sent by clock-out is dropped: the clock-out prompt covers its time.
  const dropped = row?.sendStartedAt == null && session.endTime != null;
  if (cutAt != null && (!row || dropped)) {
    throw new Meteor.Error('not-found', 'That send was cancelled');
  }
  const bounds = periodBounds(session, logs, cutAt);
  if (!bounds) throw new Meteor.Error('session-open', 'Clock out to log this session');

  const keyOf = await keysByWorkItem(sessionTimers.map((timer) => timer.workItemId));
  const worked = periodTickets(sessionTimers, bounds.start, bounds.end, (timer) =>
    keyOf.get(timer.workItemId),
  );
  const step = account
    ? (await roundingStepByShift([clockEventId], account)).get(clockEventId)
    : undefined;
  const sentMinutes = sentMinutesBefore(logs, bounds.start);
  const budget = periodBudget({
    sessionWorkedSeconds: workedSeconds(session.startTime, bounds.end, breaks),
    step,
    sentMinutes,
  });
  return {
    clockEventId,
    session,
    logs,
    row,
    cutAt,
    bounds,
    breaks,
    worked,
    step,
    sentMinutes,
    budget,
    account,
  };
}

/** The entries to show: as saved, else the budget split evenly. */
function entriesOf(row, worked, even) {
  if (row?.entries) return row.entries;
  return worked.map((ticket, i) => ({ key: ticket.key, minutes: even[i], github: [] }));
}

/** The Redmine issue a period ticket's time goes to, or null for none. */
function redmineIssueOf(ticket, account) {
  const [source, ...id] = ticket.key.split(':');
  if (source === REDMINE) return id.join(':');
  // A link names an issue on the deployment's own Redmine (see `redmineStampFor`).
  return ticket.redmineIssueId && onDefaultRedmine(account) ? ticket.redmineIssueId : null;
}

/**
 * Each Redmine ticket's entry as the send dialog shows it, by ticket key: the
 * push dialog's row (`buildPushRows`) for its minutes, on its first day.
 * Tickets with no Redmine issue, or not in `entries`, are left out.
 */
export async function redmineRowsFor(userId, account, worked, entries) {
  const minutesOf = new Map(entries.map((entry) => [entry.key, entry.minutes]));
  const tickets = worked
    .map((ticket) => ({ ticket, issueId: redmineIssueOf(ticket, account) }))
    .filter(({ ticket, issueId }) => issueId && minutesOf.has(ticket.key));
  if (!tickets.length) return new Map();
  const { issuesById, resolveActivity } = await issueDetails(
    userId,
    account,
    tickets.map(({ issueId }) => issueId),
  );
  return new Map(
    tickets.map(({ ticket, issueId }) => {
      const [first] = ticket.days;
      const total = {
        ticketId: issueId,
        date: first.date,
        seconds: first.seconds,
        minutes: minutesOf.get(ticket.key),
      };
      return [ticket.key, buildPushRows([total], issuesById, resolveActivity)[0]];
    }),
  );
}

/** The ticket keys a period's send (its row id, hex) has already put in Redmine. */
export async function sentKeys(timeLogId) {
  if (!timeLogId) return new Set();
  const rows = await RedmineTimeSyncs.find(
    { timeLogId, redmineTimeEntryId: { $type: 'number' } },
    { fields: { ticketKey: 1 } },
  ).fetchAsync();
  return new Set(rows.map((row) => row.ticketKey));
}

/** Only the fields a log entry has, in whole minutes. */
const cleanEntries = (entries) =>
  entries.map((entry) => ({
    key: entry.key,
    minutes: entry.minutes,
    github: (entry.github ?? []).map((item) => ({ url: item.url, minutes: item.minutes })),
  }));

/**
 * Saves a period's entries after checking them against the period, with any
 * extra fields (`savedAt`, `sendStartedAt`). Refuses once a send has started:
 * from then the entries are what Redmine was told.
 * @returns the period's row as written
 */
export async function writeEntries(userId, period, entries, fields) {
  if (period.row?.sendStartedAt != null) {
    throw new Meteor.Error('already-sent', 'Sent entries can only be changed in Redmine');
  }
  const problem = entriesProblem(entries, {
    keys: period.worked.map((ticket) => ticket.key),
    budget: period.budget,
  });
  if (problem) throw new Meteor.Error(problem, ERRORS[problem]);
  return timeLogs().findOneAndUpdate(
    { userId, clockEventId: period.clockEventId, cutAt: period.cutAt },
    {
      $set: { entries: cleanEntries(entries), teamId: period.session.teamId, ...fields },
      $setOnInsert: { sentToRedmineAt: null, createdAt: Date.now() },
    },
    { upsert: true, returnDocument: 'after' },
  );
}

Meteor.startup(async () => {
  try {
    await timeLogs().createIndex({ userId: 1, clockEventId: 1, cutAt: 1 }, { unique: true });
  } catch (error) {
    console.error('[time-log] failed to create indexes:', error);
  }
});

Meteor.methods({
  /**
   * One period of a clock session, ready to log: its bounds, the interface
   * (`redmine` when the user has linked Redmine, else `github`), the budget and
   * how it was reached, the tickets worked with their titles, timer time,
   * linked GitHub work and even share (for Split evenly), and the entries as
   * saved or split evenly.
   */
  async 'timeLog.forPeriod'({ clockEventId, cutAt = null } = {}) {
    const { userId } = await requireIdentity(this);
    const period = await loadPeriod(userId, clockEventId, cutAt);
    const { session, logs, row, bounds, breaks, worked, step, sentMinutes, budget, account } =
      period;
    const keys = worked.map((ticket) => ticket.key);
    const even = evenSplit(budget, worked.length);
    const entries = entriesOf(row, worked, even);
    const [display, github, redmine, sent] = await Promise.all([
      resolveTicketRefs(
        userId,
        keys.map((key) => {
          const [source, ...id] = key.split(':');
          return { source, ticketId: id.join(':') };
        }),
      ),
      githubByKey(keys),
      account ? redmineRowsFor(userId, account, worked, entries) : new Map(),
      sentKeys(row?._id.toHexString()),
    ]);
    return {
      clockEventId,
      cutAt: period.cutAt,
      start: bounds.start,
      end: bounds.end,
      final: bounds.final,
      interface: account ? 'redmine' : 'github',
      step: step ?? null,
      workedMinutes: wholeMinutes(workedSeconds(bounds.start, bounds.end, breaks)),
      sessionWorkedMinutes: wholeMinutes(workedSeconds(session.startTime, bounds.end, breaks)),
      sentMinutes,
      budget,
      earlierSends: earlierSends(logs, bounds.start),
      tickets: worked.map((ticket, i) => ({
        key: ticket.key,
        timerSeconds: ticket.timerSeconds,
        evenMinutes: even[i],
        title: display.get(ticket.key)?.title ?? null,
        url: display.get(ticket.key)?.url ?? null,
        github: github.get(ticket.key) ?? [],
        redmine: redmine.get(ticket.key) ?? null,
        sent: sent.has(ticket.key),
      })),
      entries,
      savedAt: row?.savedAt ?? null,
      sendStartedAt: row?.sendStartedAt ?? null,
      sentToRedmineAt: row?.sentToRedmineAt ?? null,
    };
  },

  /**
   * "Send time so far": freezes a cut at now on the caller's open session. Any
   * earlier cut not yet sent is dropped; the clock and timers keep running.
   */
  async 'timeLog.cut'({ clockEventId } = {}) {
    const { userId } = await requireIdentity(this);
    const session = await ownSession(userId, clockEventId);
    if (session.endTime != null) throw new Meteor.Error('session-ended', 'This session has ended');
    const breaks = await findBreaksForEvent(clockEventId);
    if (breaks.some((b) => b.endTime == null)) {
      throw new Meteor.Error('on-break', 'Resume from your break to send time so far');
    }
    const now = Date.now();
    await timeLogs().deleteMany({
      userId,
      clockEventId,
      cutAt: { $ne: null },
      sendStartedAt: null,
    });
    await timeLogs().insertOne({
      userId,
      clockEventId,
      teamId: session.teamId,
      cutAt: now,
      entries: null,
      savedAt: null,
      sendStartedAt: null,
      sentToRedmineAt: null,
      createdAt: now,
    });
    return { cutAt: now };
  },

  /** The session's mid-session sends so far, oldest first: `{cutAt, sentAt, minutes}`. */
  async 'timeLog.sends'({ clockEventId } = {}) {
    const { userId } = await requireIdentity(this);
    await ownSession(userId, clockEventId);
    const logs = await timeLogs().find({ userId, clockEventId }).toArray();
    return { sends: earlierSends(logs, Infinity) };
  },

  /** Drops a cut that hasn't been sent ("Later" on Send time so far). */
  async 'timeLog.cancelCut'({ clockEventId, cutAt } = {}) {
    const { userId } = await requireIdentity(this);
    await ownSession(userId, clockEventId);
    const cut = cutTime(cutAt);
    if (cut == null) throw new Meteor.Error('bad-request', 'cutAt is required');
    const { deletedCount } = await timeLogs().deleteOne({
      userId,
      clockEventId,
      cutAt: cut,
      sendStartedAt: null,
    });
    return { cancelled: deletedCount === 1 };
  },

  /** Saves a period's entries after checking them against the period. */
  async 'timeLog.save'({ clockEventId, cutAt = null, entries } = {}) {
    const { userId } = await requireIdentity(this);
    const period = await loadPeriod(userId, clockEventId, cutAt);
    const now = Date.now();
    await writeEntries(userId, period, entries, { savedAt: now });
    return { savedAt: now };
  },
});
