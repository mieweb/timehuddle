/**
 * Huddle conversation topics (#866) — storage. The rules live in
 * conversations-core.js; this file owns the two collections, their indexes,
 * and the backfill that gives every existing post a conversation.
 *
 *   huddleConversations       one row per conversation (workday, group, direct)
 *   huddleConversationLabels  one row per person per conversation they renamed
 *
 * Posts point at a conversation with `huddlePosts.conversationId` (a hex id).
 */
import { Meteor } from 'meteor/meteor';
import { ObjectId } from 'mongodb';
import { localDate } from '@timehuddle/standup-schedule';

import { requireIdentity } from './auth-bridge';
import { HuddleConversations, rawDb } from './collections';
import { notifyStandupStarted } from './notify-core';
import { requireTeamMembership, resolveOrgRoleForTeam } from './permissions';
import { resolveSettings } from './settings';
import {
  canSee,
  checkStartDateKey,
  cleanLabel,
  directKey,
  displayLabel,
  acceptsPosts,
  isFreshStart,
  isOpen,
  RESTART_GUARD_MS,
  UNDO_GRACE_MS,
  UNDO_WINDOW_MS,
  isTeamMember,
  legacyDateKeyFor,
  runsTeam,
  startedBy,
  utcDateKey,
  visibleAtOf,
  withinUndoWindow,
} from './conversations-core';

const DUPLICATE_KEY = 11000;
const isDuplicateKey = (err) => err?.code === DUPLICATE_KEY;

export const conversationsCollection = () => rawDb().collection('huddleConversations');
export const conversationLabelsCollection = () => rawDb().collection('huddleConversationLabels');

/**
 * Create the indexes. Runs before the backfill, so the unique legacy index
 * already guards it when two servers start at once (#866 R14).
 */
export async function ensureConversationIndexes() {
  const conversations = conversationsCollection();
  await conversations.createIndex({ teamId: 1, kind: 1, closedAt: 1 });
  // A direct conversation's key began as the pair alone; it now names the team
  // too, so the same pair can talk on each team they share.
  await conversations.updateMany(
    { kind: 'direct', $expr: { $ne: [{ $indexOfBytes: ['$directKey', '$teamId'] }, 0] } },
    [{ $set: { directKey: { $concat: ['$teamId', ':', '$directKey'] } } }],
  );
  // One direct conversation per pair on a team.
  await conversations.createIndex(
    { directKey: 1 },
    { unique: true, partialFilterExpression: { kind: 'direct' } },
  );
  // One open workday per team. `open: true` is set while a workday is open and
  // removed when it closes: a partial index can rely on that, not on `closedAt: null`.
  await conversations.createIndex(
    { teamId: 1 },
    { unique: true, partialFilterExpression: { open: true }, name: 'one_open_workday_per_team' },
  );
  // One legacy workday per team and date, so the backfill is idempotent.
  await conversations.createIndex(
    { teamId: 1, dateKey: 1 },
    { unique: true, partialFilterExpression: { legacy: true }, name: 'one_legacy_workday_per_day' },
  );
  // Manual starts may still create extra standups on the same date (#998).
  await conversations.createIndex(
    { teamId: 1, dateKey: 1 },
    {
      unique: true,
      partialFilterExpression: { scheduled: true },
      name: 'one_scheduled_standup_per_day',
    },
  );
  await conversations.createIndex({ teamId: 1, startedAt: 1 });
  await conversationLabelsCollection().createIndex(
    { userId: 1, conversationId: 1 },
    { unique: true },
  );
}

/**
 * The id (hex) of the legacy workday for `teamId` on `dateKey`, made on first
 * use. Legacy workdays stand in for the Day threads posts had before #866: no
 * stand-up time is known, so `startedAt` stays null and the day counts as
 * closed at its latest post (`lastAt`).
 */
export async function legacyWorkdayFor(teamId, dateKey, lastAt = new Date()) {
  const key = { teamId: String(teamId), kind: 'workday', legacy: true, dateKey };
  // A legacy day that became today's open workday (openWorkday) is left alone:
  // the upsert then collides with it and the catch below returns it.
  const filter = { ...key, open: { $ne: true } };
  const update = {
    $setOnInsert: { startedAt: null, startedBy: null, createdBy: null, createdAt: new Date() },
    $max: { closedAt: lastAt },
  };
  try {
    const row = await conversationsCollection().findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: 'after',
      projection: { _id: 1 },
    });
    return row._id.toHexString();
  } catch (err) {
    // Two servers upserted the same day at once, or the day is open: use the row that's there.
    if (!isDuplicateKey(err)) throw err;
    const row = await conversationsCollection().findOne(key, { projection: { _id: 1 } });
    return row._id.toHexString();
  }
}

// ─── Workdays (#866 M2) ────────────────────────────────────────────────────

/** The team's open workday, or null. */
export function findOpenWorkday(teamId) {
  return conversationsCollection().findOne({ teamId: String(teamId), open: true });
}

/**
 * Open a workday for `teamId` dated `dateKey`, the one way a workday ever
 * opens (startWorkday, and a post that finds none open). If one is already
 * open — another request got there first (#866 R1, R3) — that one is returned
 * instead; this never fails on the race.
 *
 * A legacy day for the same date (made by the backfill from today's posts
 * before the first huddle start) is reopened rather than duplicated, so the
 * inbox never shows two threads for one day.
 *
 * @param {string} teamId
 * @param {string} dateKey  YYYY-MM-DD, the starter's (or poster's) local date
 * @param {string | null} startedBy  null when a post opened it
 */
export async function openWorkday(teamId, dateKey, startedBy) {
  return (await openWorkdayOwned(teamId, dateKey, startedBy)).workday;
}

/** openWorkday, also saying whether this call opened it (`opened`) or found another's. */
async function openWorkdayOwned(
  teamId,
  dateKey,
  startedBy,
  now = new Date(),
  { scheduled, session } = {},
) {
  const conversations = conversationsCollection();
  const opened = {
    open: true,
    closedAt: null,
    startedAt: now,
    startedBy,
    ...(scheduled && { scheduled }),
  };
  try {
    // Only a legacy day never started: one a start already adopted and a later
    // start closed (#957 allows several a day) stays closed as it was.
    const reopened = await conversations.findOneAndUpdate(
      {
        teamId: String(teamId),
        kind: 'workday',
        legacy: true,
        dateKey,
        open: { $ne: true },
        startedAt: null,
      },
      { $set: opened },
      { returnDocument: 'after', session },
    );
    if (reopened) return { workday: reopened, opened: true };
    const row = {
      _id: new ObjectId(),
      teamId: String(teamId),
      kind: 'workday',
      dateKey,
      ...opened,
      createdBy: startedBy,
      createdAt: now,
    };
    await conversations.insertOne(row, { session });
    return { workday: row, opened: true };
  } catch (err) {
    // Transactions must retry the whole operation on a duplicate key.
    if (session || !isDuplicateKey(err)) throw err;
    const winner = await findOpenWorkday(teamId);
    if (winner) return { workday: winner, opened: false };
    throw err;
  }
}

/**
 * Close `workday` if it is still open and still as it was read: same starter,
 * same start. Does nothing if someone else already closed it (#866 R1).
 *
 * @returns {Promise<Date | null>} when it closed: `now`, or the time a
 *   concurrent close stored, so whoever opens the next one starts it at that
 *   instant. Null when it is still open but someone claimed or restarted it
 *   since it was read (#957): the caller starts over rather than close a
 *   standup just started.
 */
async function closeWorkday(workday, now = new Date()) {
  const conversations = conversationsCollection();
  const { modifiedCount } = await conversations.updateOne(
    {
      _id: workday._id,
      open: true,
      startedBy: workday.startedBy ?? null,
      startedAt: workday.startedAt ?? null,
    },
    { $set: { closedAt: now }, $unset: { open: '' } },
  );
  if (modifiedCount === 1) return now;
  const row = await conversations.findOne(
    { _id: workday._id },
    { projection: { closedAt: 1, open: 1 } },
  );
  if (row?.open) return null;
  return row?.closedAt instanceof Date ? row.closedAt : now;
}

/**
 * The standup another start closed a moment ago, if its replacement isn't open
 * yet (that start is between its close and its open), else null: this start
 * then opens the new one at that close's instant, leaving no gap.
 */
async function justClosed(teamId, now, session) {
  const closed = await conversationsCollection().findOne(
    {
      teamId,
      kind: 'workday',
      startedAt: { $ne: null },
      closedAt: { $gte: new Date(now.getTime() - RESTART_GUARD_MS) },
    },
    { sort: { closedAt: -1 }, projection: { closedAt: 1 }, session },
  );
  return closed?.closedAt instanceof Date ? closed : null;
}

/** Remember the standup this start closed, so Undo can reopen it as it was (#967). */
async function recordReplaced(workday, replaced) {
  if (!replaced) return workday;
  await conversationsCollection().updateOne(
    { _id: workday._id },
    { $set: { replacesId: replaced._id } },
  );
  return { ...workday, replacesId: replaced._id };
}

/** How many times a start that lost a claim race starts over (#957). */
const MAX_START_ATTEMPTS = 3;

/**
 * Start the team's standup: close the open workday and open one for `dateKey`.
 * A team may start more than one a day (#957); a start within RESTART_GUARD_MS
 * of a manual or scheduled start returns that standup, whatever date it carries (two
 * admins in different time zones), so a double press makes one.
 * Who may start one is the caller's to check (userRunsTeam).
 *
 * @returns {Promise<{ workday: { _id: ObjectId }, started: boolean }>} `started` only for
 *   the one request that opened it, so only that one announces it.
 */
export async function startWorkday(userId, team, dateKey, attempt = 0) {
  const teamId = String(team._id);
  const now = new Date();
  const current = await findOpenWorkday(teamId);
  if (isFreshStart(current, now)) return { workday: current, started: false };
  // The schedule's calendar can already say tomorrow for an admin farther
  // west. Keep the real-date and server proximity checks for their extra start.
  const error = checkStartDateKey(
    dateKey,
    current?.scheduled ? null : (current?.dateKey ?? null),
    now,
  );
  if (error) throw new Meteor.Error('bad-request', error);
  // One instant ends the old standup and starts the new one, so a clock line
  // in between falls in one of them, not neither nor both (#957 D9). Two starts
  // at once both start the new one when the close that took effect ended the old.
  // The standup this start ends, whether it closed it or another start just did.
  let replaced = current;
  let boundary;
  if (current) boundary = await closeWorkday(current, now);
  else {
    replaced = await justClosed(teamId, now);
    boundary = replaced?.closedAt ?? now;
  }
  if (boundary === null) {
    // Someone claimed or started the open one since we read it: starting over,
    // the guard returns it as the fresh start it now is.
    if (attempt < MAX_START_ATTEMPTS) return startWorkday(userId, team, dateKey, attempt + 1);
    return { workday: (await findOpenWorkday(teamId)) ?? current, started: false };
  }
  const { workday, opened } = await openWorkdayOwned(teamId, dateKey, userId, boundary);
  if (workday.startedBy === null && !workday.scheduled) {
    // A post opened this one in the moment between our close and open (#866 R2):
    // it is the new workday, so the first start to claim it takes its date and name.
    const startedAt = boundary;
    // Only while it is still open: another start may already have closed it.
    const claimed = await conversationsCollection().updateOne(
      { _id: workday._id, startedBy: null, scheduled: { $ne: true }, open: true },
      { $set: { startedBy: userId, startedAt, dateKey } },
    );
    if (claimed.modifiedCount === 0) {
      // Another start claimed or closed it. Starting over settles on the one
      // standup open now: its start is fresh, so the guard returns it, or the
      // unique open index decides whose opens. Only that start announces it.
      if (attempt < MAX_START_ATTEMPTS) return startWorkday(userId, team, dateKey, attempt + 1);
      return { workday: (await findOpenWorkday(teamId)) ?? workday, started: false };
    }
    const claimedWorkday = { ...workday, startedBy: userId, startedAt, dateKey };
    return { workday: await recordReplaced(claimedWorkday, replaced), started: true };
  }
  if (opened) await recordReplaced(workday, replaced);
  return { workday, started: opened };
}

/**
 * Scheduled starts keep their original local date across schedule edits.
 * Also check start times in the current zone: a manual start's dateKey belongs
 * to its starter and a schedule edit may change the zone. Limit that search to
 * the three UTC dates that could overlap this local day, even across DST.
 * A first clock-in has no starter, and Undo removes a manual start entirely.
 */
async function standupOn(teamId, dateKey, timeZone, session) {
  const conversations = conversationsCollection();
  const scheduled = await conversations.findOne(
    { teamId, dateKey, scheduled: true },
    { session, projection: { teamId: 1, scheduled: 1, announcedAt: 1, open: 1 } },
  );
  if (scheduled) return scheduled;
  const midnight = Date.parse(`${dateKey}T00:00:00Z`);
  const day = 86_400_000;
  const candidates = await conversations
    .find(
      {
        teamId,
        kind: 'workday',
        $or: [{ startedBy: { $ne: null } }, { scheduled: true }],
        startedAt: { $gte: new Date(midnight - day), $lt: new Date(midnight + 2 * day) },
      },
      { session, projection: { startedAt: 1 } },
    )
    .toArray();
  return candidates.find((row) => localDate(row.startedAt, timeZone) === dateKey);
}

export async function hasStandupOn(teamId, dateKey, timeZone) {
  return !!(await standupOn(String(teamId), dateKey, timeZone));
}

/**
 * Start an eligible occurrence (#998). Writing the team in the same transaction
 * as the rollover makes a racing edit, pause or skip invalidate this attempt.
 * A retry after commit can still claim the announcement. Never send from
 * inside the transaction, which Mongo may run more than once.
 */
export async function startScheduledStandup(team, dateKey, timeZone) {
  const db = rawDb();
  const teamId = String(team._id);
  const start = async (session) => {
    const now = new Date();
    if (localDate(now, timeZone) !== dateKey || team.nextStandupAt > now) return null;
    const prior = await standupOn(teamId, dateKey, timeZone, session);
    if (prior) return prior.scheduled && prior.open && !prior.announcedAt ? prior : null;
    const claim = await db.collection('teams').updateOne(
      {
        _id: team._id,
        'standupSchedule.revision': team.standupSchedule.revision,
        nextStandupAt: team.nextStandupAt,
      },
      { $set: { lastScheduledStandupAt: now } },
      { session },
    );
    if (!claim.matchedCount) return null;
    const { matchedCount } = await conversationsCollection().updateOne(
      { teamId, open: true },
      { $set: { closedAt: now }, $unset: { open: '' } },
      { session },
    );
    // A manual start may have closed the live standup and still be opening
    // its replacement. Both contenders must use that same clock boundary.
    const boundary = matchedCount ? now : (await justClosed(teamId, now, session))?.closedAt ?? now;
    const { workday } = await openWorkdayOwned(teamId, dateKey, null, boundary, {
      scheduled: true,
      session,
    });
    return workday;
  };
  let workday;
  for (let attempt = 0; ; attempt++) {
    try {
      workday = await db.client.withSession((session) =>
        session.withTransaction(() => start(session)),
      );
      break;
    } catch (err) {
      // A manual start or first clock-in can win the unique open index
      // before our insert. Check eligibility again against that winner.
      if (!isDuplicateKey(err) || attempt >= MAX_START_ATTEMPTS) throw err;
    }
  }
  if (workday) await announceScheduledStandup(workday);
}

export async function announceScheduledStandup(workday) {
  // A recovery sweep can have read the team well before this rollover.
  const currentTeam = await findTeam(workday.teamId);
  if (currentTeam) await notifyStandupStarted(currentTeam, null, workday);
}

/**
 * A team's first standup, opened by its first clock-in (#957 D7): only when the
 * team has never had one, so a clock-in never opens or closes a later one. It
 * is nobody's start, so nobody is told.
 */
export async function openFirstStandup(teamId, { dateKey, at = new Date() } = {}) {
  const any = await conversationsCollection().findOne(
    { teamId: String(teamId), kind: 'workday' },
    { projection: { _id: 1 } },
  );
  if (!any) await currentWorkday(String(teamId), { postDate: dateKey, at });
}

/**
 * The conversation a new post joins, checked (#866 M2).
 *
 * - `conversationId` given: it must be on this team, visible to the author,
 *   and open, or a workday closed within the team's window
 *   (`huddleClosedWorkdayHours`). A closed workday past it is refused with `conversation-closed` when
 *   `onClosed` is `'refuse'` (the composer, which keeps the draft and says
 *   why); otherwise the post goes to the open workday instead (#866 R7:
 *   server-side callers have no draft to give back).
 * - Not given: the team's open workday, opening one dated `postDate` if none is.
 *
 * @returns {Promise<object>} the conversation row
 */
export async function resolvePostConversation(
  userId,
  team,
  { conversationId, postDate, onClosed = 'redirect', at = new Date() } = {},
) {
  const teamId = String(team._id);
  if (conversationId !== undefined && conversationId !== null) {
    if (typeof conversationId !== 'string' || !/^[a-f0-9]{24}$/i.test(conversationId)) {
      throw new Meteor.Error('bad-request', 'Invalid conversationId');
    }
    const conversation = await conversationsCollection().findOne({
      _id: new ObjectId(conversationId),
    });
    if (!conversation || !canSee(conversation, userId, team)) {
      throw new Meteor.Error('forbidden', 'You cannot post to that conversation');
    }
    if (isOpen(conversation)) return conversation;
    // A recently closed workday still takes posts, as long as the team allows.
    if (conversation.kind === 'workday') {
      const windowHours = (await resolveSettings(team)).huddleClosedWorkdayHours.value;
      if (acceptsPosts(conversation, { windowHours, now: new Date(at) })) return conversation;
    }
    if (onClosed === 'refuse') {
      const open = await findOpenWorkday(teamId);
      throw new Meteor.Error(
        'conversation-closed',
        'That standup closed and no longer takes new posts',
        { openConversationId: open ? open._id.toHexString() : null },
      );
    }
  }
  return currentWorkday(teamId, { postDate, at });
}

/**
 * The team's open workday, opening one dated `postDate` (the poster's local
 * date; the UTC date when a server-side caller has none) if none is open.
 */
export async function currentWorkday(teamId, { postDate, at = new Date() } = {}) {
  const open = await findOpenWorkday(teamId);
  if (open) return open;
  // A date a start-huddle request would refuse (far off, or not real) must not
  // date the workday, or every later Start huddle would be refused too.
  const dateKey = checkStartDateKey(postDate, null, at) === null ? postDate : utcDateKey(at);
  return openWorkday(teamId, dateKey, null);
}

/** The team, if `userId` is on it; throws otherwise. */
export async function requireTeam(userId, teamId) {
  if (!teamId || typeof teamId !== 'string')
    throw new Meteor.Error('bad-request', 'teamId is required');
  const team = await findTeam(teamId);
  if (!team) throw new Meteor.Error('not-found', 'Team not found');
  if (!isTeamMember(team, userId)) throw new Meteor.Error('forbidden', 'Not a team member');
  return team;
}

/**
 * A conversation row as the API returns it. `displayLabel` is the name this
 * viewer sees (null for a workday: the client formats its `dateKey`).
 */
export function toConversationShape(row, { displayLabel: shown = null, myLabel = null } = {}) {
  return {
    id: row._id.toHexString(),
    teamId: row.teamId,
    kind: row.kind,
    displayLabel: shown,
    myLabel,
    ...(row.kind === 'workday'
      ? {
          dateKey: row.dateKey,
          startedAt: row.startedAt ? row.startedAt.toISOString() : null,
          startedBy: row.startedBy ?? null,
          ...(row.scheduled && { scheduled: true }),
          closedAt: row.closedAt ? row.closedAt.toISOString() : null,
        }
      : {
          label: row.label ?? null,
          memberIds: row.memberIds ?? [],
          createdBy: row.createdBy ?? null,
        }),
  };
}

// ─── Team and direct conversations, names (#866 M3) ────────────────────────

/** Names (profile.name) for `userIds`, by id. */
async function userNames(userIds) {
  if (userIds.length === 0) return new Map();
  const users = await rawDb()
    .collection('users')
    .find({ _id: { $in: userIds } }, { projection: { 'profile.name': 1 } })
    .toArray();
  return new Map(users.map((u) => [String(u._id), u.profile?.name ?? null]));
}

/** Rows shaped for `userId`: their personal names and the names they see. Two queries, never one per row. */
async function shapeFor(userId, rows) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r._id.toHexString());
  const labels = await conversationLabelsCollection()
    .find({ userId, conversationId: { $in: ids } }, { projection: { conversationId: 1, label: 1 } })
    .toArray();
  const mine = new Map(labels.map((l) => [l.conversationId, l.label]));
  const others = [
    ...new Set(rows.filter((r) => r.kind === 'direct').flatMap((r) => r.memberIds ?? [])),
  ].filter((id) => id !== userId);
  const names = await userNames(others);
  return rows.map((row) => {
    const myLabel = mine.get(row._id.toHexString()) ?? null;
    return toConversationShape(row, {
      myLabel,
      displayLabel: displayLabel(row, userId, {
        personalLabel: myLabel,
        nameOf: (id) => names.get(id) ?? null,
      }),
    });
  });
}

/** The conversations `userId` can see on `team`: its workdays, and the team and direct conversations they are in. */
export async function listConversations(userId, team) {
  const rows = await conversationsCollection()
    .find({ teamId: String(team._id), $or: [{ kind: 'workday' }, { memberIds: userId }] })
    .sort({ createdAt: -1 })
    .toArray();
  return shapeFor(userId, rows);
}

/** Load a conversation `userId` can see, with its team; throws not-found otherwise (never reveals it exists). */
async function requireVisibleConversation(userId, conversationId) {
  if (typeof conversationId !== 'string' || !/^[a-f0-9]{24}$/i.test(conversationId)) {
    throw new Meteor.Error('bad-request', 'Invalid conversationId');
  }
  const row = await conversationsCollection().findOne({ _id: new ObjectId(conversationId) });
  const team = row ? await findTeam(row.teamId) : null;
  if (!row || !canSee(row, userId, team))
    throw new Meteor.Error('not-found', 'Conversation not found');
  return { row, team };
}

/**
 * Create a team conversation (`group`, named, with members) or a direct one
 * (`direct`, one other person). A direct conversation that already exists is
 * returned instead — insert first and read the winner on a duplicate key,
 * never look up then insert (#866 R17).
 *
 * @returns {Promise<{ row: object, created: boolean }>} `created` is false for
 *   an existing direct conversation, which has nothing to undo (#967).
 */
export async function createConversation(userId, team, { kind, label, memberIds } = {}) {
  if (kind !== 'group' && kind !== 'direct') {
    throw new Meteor.Error('bad-request', 'kind must be group or direct');
  }
  if (!Array.isArray(memberIds) || memberIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Meteor.Error('bad-request', 'memberIds must be a list of user ids');
  }
  const others = [...new Set(memberIds)].filter((id) => id !== userId);
  if (others.some((id) => !isTeamMember(team, id))) {
    throw new Meteor.Error('bad-request', 'Everyone in a conversation must be on the team');
  }
  const now = new Date();
  const base = { teamId: String(team._id), kind, createdBy: userId, createdAt: now };
  if (kind === 'direct') {
    if (others.length !== 1)
      throw new Meteor.Error(
        'bad-request',
        'A direct conversation is with exactly one other person',
      );
    const row = {
      _id: new ObjectId(),
      ...base,
      label: null,
      memberIds: [userId, others[0]],
      directKey: directKey(base.teamId, userId, others[0]),
    };
    // The winner of a duplicate can be undone before it is read: insert again.
    for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
      try {
        await conversationsCollection().insertOne(row);
        return { row, created: true };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        const existing = await conversationsCollection().findOne({
          kind: 'direct',
          directKey: row.directKey,
        });
        if (existing) return { row: existing, created: false };
      }
    }
    throw new Meteor.Error('conflict', 'Could not start the conversation. Try again.');
  }
  const { label: name, error } = cleanLabel(label);
  if (error) throw new Meteor.Error('bad-request', error);
  if (!name) throw new Meteor.Error('bad-request', 'A team conversation needs a name');
  if (others.length === 0)
    throw new Meteor.Error('bad-request', 'Add at least one other team member');
  const row = { _id: new ObjectId(), ...base, label: name, memberIds: [userId, ...others] };
  await conversationsCollection().insertOne(row);
  return { row, created: true };
}

// ─── Undo a start (#967) ───────────────────────────────────────────────────

const hasPosts = async (conversationId) =>
  (await rawDb().collection('huddlePosts').countDocuments({ conversationId }, { limit: 1 })) > 0;

const POSTED = () =>
  new Meteor.Error(
    'undo-has-posts',
    "Can't undo: someone has already posted, so this start stands.",
  );
const SUPERSEDED = () =>
  new Meteor.Error('undo-superseded', "Can't undo: a newer standup has started since.");
const TOO_LATE = () => new Meteor.Error('undo-expired', 'Too late to undo.');
const ALREADY_UNDONE = () => new Meteor.Error('not-found', 'Already undone.');

/**
 * Put back a conversation undo removed but a post got into. A standup returns
 * open, or closed if another workday has opened since; a direct conversation
 * the pair has already started again stays gone.
 */
async function restoreConversation(row) {
  const conversations = conversationsCollection();
  try {
    await conversations.insertOne(row);
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    if (row.kind === 'direct') {
      // The pair started another in the meantime: the post moves into it.
      const survivor = await conversations.findOne({ kind: 'direct', directKey: row.directKey });
      if (survivor) {
        await rawDb()
          .collection('huddlePosts')
          .updateMany(
            { conversationId: row._id.toHexString() },
            { $set: { conversationId: survivor._id.toHexString() } },
          );
      }
      return;
    }
    const { open, ...closed } = row;
    await conversations.insertOne({ ...closed, closedAt: new Date() }).catch((e) => {
      if (!isDuplicateKey(e)) throw e;
    });
  }
}

/** Whether a conversation still exists: a post checks after it is stored, so undo and a racing post can't both win (#967). */
export async function conversationExists(conversationId) {
  return !!(await conversationsCollection().findOne(
    { _id: new ObjectId(conversationId) },
    { projection: { _id: 1 } },
  ));
}

/** Put a closed standup back as open; leaves it closed if another workday has opened meanwhile. */
async function reopenWorkday(filter) {
  try {
    await conversationsCollection().updateOne(filter, { $set: { open: true, closedAt: null } });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
}

/**
 * Undo a standup, team conversation or direct conversation its starter just
 * started, if nobody has posted in it (#967). Each kind acts first and checks
 * afterwards, putting it back if a post got in. A post checks the other way
 * (createPost): once stored, it looks for its conversation and withdraws itself
 * if it is gone. Whichever comes second sees the other, so a post racing the
 * undo is never left in a deleted conversation.
 *
 * - standup: closes it (posts go to the open standup, so none can land here),
 *   deletes it, and reopens the standup its start closed, as it was.
 * - team or direct: deletes it, and the personal names given to it.
 *
 * Harmless twice: once undone, the row is gone.
 */
export async function undoStart(userId, conversationId) {
  const { row } = await requireVisibleConversation(userId, conversationId).catch((err) => {
    if (err.error === 'not-found') throw ALREADY_UNDONE();
    throw err;
  });
  if (startedBy(row) !== userId) {
    throw new Meteor.Error('forbidden', 'Only the person who started this can undo it');
  }
  if (!withinUndoWindow(row, new Date())) {
    throw TOO_LATE();
  }
  const conversations = conversationsCollection();
  const id = row._id.toHexString();

  if (row.kind === 'workday') {
    // Not once the team has been told (announcedAt): the announcement job
    // claims the standup the same way, so only one of the two gets it.
    const closed = await conversations.updateOne(
      {
        _id: row._id,
        open: true,
        startedBy: userId,
        startedAt: row.startedAt,
        announcedAt: { $exists: false },
      },
      { $set: { closedAt: new Date() }, $unset: { open: '' } },
    );
    if (closed.modifiedCount === 0) {
      const now = await conversations.findOne({ _id: row._id }, { projection: { announcedAt: 1 } });
      throw now?.announcedAt ? TOO_LATE() : SUPERSEDED();
    }
    if (await hasPosts(id)) {
      await reopenWorkday({ _id: row._id });
      // The announcement job may have skipped it while it was closed here.
      await announceStandupLater(await findTeam(row.teamId), userId, row, 0);
      throw POSTED();
    }
    await conversations.deleteOne({ _id: row._id });
    if (await hasPosts(id)) {
      await restoreConversation(row);
      // The job may have found it gone and finished: tell the team it stands.
      await announceStandupLater(await findTeam(row.teamId), userId, row, 0);
      throw POSTED();
    }
    if (row.replacesId)
      await reopenWorkday({ _id: row.replacesId, kind: 'workday', open: { $ne: true } });
  } else {
    if (await hasPosts(id)) throw POSTED();
    await conversations.deleteOne({ _id: row._id, createdBy: userId });
    if (await hasPosts(id)) {
      // A post got in before the delete took effect: the start stands.
      await restoreConversation(row);
      throw POSTED();
    }
    await conversationLabelsCollection().deleteMany({ conversationId: id });
  }
  return { conversationId: id, kind: row.kind };
}

/**
 * Announce a manual start once: claim it (`announcedAt`) only while
 * it is open and unannounced, and Undo only closes one that is not, so exactly
 * one of the two gets it (#967).
 */
export async function announceStandup(team, starterId, conversationId) {
  const workday = await conversationsCollection().findOneAndUpdate(
    {
      _id: new ObjectId(conversationId),
      open: true,
      scheduled: { $ne: true },
      announcedAt: { $exists: false },
    },
    { $set: { announcedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (workday) await notifyStandupStarted(team, starterId, workday);
}

/**
 * Tell the team a standup started, once its starter can no longer undo it. If
 * the job can't be scheduled the team is told at once rather than never.
 */
async function announceStandupLater(
  team,
  starterId,
  workday,
  delayMs = UNDO_WINDOW_MS + UNDO_GRACE_MS,
) {
  const at = new Date(Date.now() + delayMs);
  try {
    // Loaded here: agenda.js reaches this file through the delivery job.
    const { scheduleStandupAnnouncement } = await import('./agenda');
    await scheduleStandupAnnouncement(String(team._id), workday._id.toHexString(), starterId, at);
  } catch (err) {
    console.error('[huddle] could not hold the standup announcement:', err);
    await announceStandup(team, starterId, workday._id.toHexString());
  }
}

/** Whether `userId` runs `team` (#957): see runsTeam in conversations-core. */
export async function userRunsTeam(team, userId) {
  if ((team.admins ?? []).includes(userId)) return isTeamMember(team, userId);
  return runsTeam(team, userId, await resolveOrgRoleForTeam(userId, team));
}

/** Change a team conversation's shared name, once. Its creator and team admins only; the last rename wins (#866 R20). */
export async function renameConversation(userId, conversationId, label) {
  const { row, team } = await requireVisibleConversation(userId, conversationId);
  if (row.kind !== 'group') {
    throw new Meteor.Error(
      'bad-request',
      'Only a team conversation has a shared name; set your own name instead',
    );
  }
  if (row.createdBy !== userId && !(await userRunsTeam(team, userId))) {
    throw new Meteor.Error(
      'forbidden',
      'Only its creator or a team admin can rename it for everyone',
    );
  }
  const { label: name, error } = cleanLabel(label);
  if (error) throw new Meteor.Error('bad-request', error);
  if (!name) throw new Meteor.Error('bad-request', 'A team conversation needs a name');
  await conversationsCollection().updateOne({ _id: row._id }, { $set: { label: name } });
  return { ...row, label: name };
}

/**
 * Set (or with an empty name, clear) the name only `userId` sees. A name the
 * same as the one they would see anyway is cleared too. Two saves colliding
 * on the unique index retry once (#866 R19).
 */
export async function setMyLabel(userId, conversationId, label) {
  const { row } = await requireVisibleConversation(userId, conversationId);
  const { label: name, error } = cleanLabel(label);
  if (error) throw new Meteor.Error('bad-request', error);
  const key = { userId, conversationId: row._id.toHexString() };
  const other = row.kind === 'direct' ? (row.memberIds ?? []).find((id) => id !== userId) : null;
  const names = other ? await userNames([other]) : new Map();
  const shownAnyway = displayLabel(row, userId, { nameOf: (id) => names.get(id) ?? null });
  if (!name || name === shownAnyway) {
    await conversationLabelsCollection().deleteOne(key);
    return row;
  }
  const save = () =>
    conversationLabelsCollection().updateOne(
      key,
      { $set: { label: name, updatedAt: new Date() } },
      { upsert: true },
    );
  try {
    await save();
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    await save();
  }
  return row;
}

/** The team row by id, either id form. */
export function findTeam(teamId) {
  const id = String(teamId);
  return rawDb()
    .collection('teams')
    .findOne({ _id: /^[a-f0-9]{24}$/i.test(id) ? { $in: [id, new ObjectId(id)] } : id });
}

Meteor.methods({
  /** Start the team's standup (#866, #957): close the open one and open a new one. Team admins only. */
  async 'huddle.startWorkday'({ teamId, dateKey } = {}) {
    const identity = await requireIdentity(this);
    const team = await requireTeam(identity.userId, teamId);
    if (!(await userRunsTeam(team, identity.userId))) {
      throw new Meteor.Error('forbidden', 'Only team admins can start a standup');
    }
    const { workday, started } = await startWorkday(identity.userId, team, dateKey);
    // Only the request that opened it notifies: a double press or a retry
    // returns the same standup, and each person hears about it once.
    if (started) {
      announceStandupLater(team, identity.userId, workday).catch((err) =>
        console.error('[huddle] could not announce the standup:', err),
      );
    }
    const [shaped] = await shapeFor(identity.userId, [workday]);
    return started ? { ...shaped, undoWindowMs: UNDO_WINDOW_MS } : shaped;
  },

  /** The conversations the caller can see on a team, each with the name they see. */
  async 'huddle.conversations.list'({ teamId } = {}) {
    const identity = await requireIdentity(this);
    const team = await requireTeam(identity.userId, teamId);
    return {
      conversations: await listConversations(identity.userId, team),
      canStartStandup: await userRunsTeam(team, identity.userId),
    };
  },

  /** Create a team (`group`) or direct conversation. */
  async 'huddle.conversations.create'({ teamId, kind, label, memberIds } = {}) {
    const identity = await requireIdentity(this);
    const team = await requireTeam(identity.userId, teamId);
    const { row, created } = await createConversation(identity.userId, team, {
      kind,
      label,
      memberIds,
    });
    const [shaped] = await shapeFor(identity.userId, [row]);
    return created ? { ...shaped, undoWindowMs: UNDO_WINDOW_MS } : shaped;
  },

  /** Undo a standup or conversation the caller just started, while nobody has posted in it (#967). */
  async 'huddle.undoStart'({ conversationId } = {}) {
    const identity = await requireIdentity(this);
    const { conversationId: id, kind } = await undoStart(identity.userId, conversationId);
    if (kind === 'workday') {
      const { cancelStandupAnnouncement } = await import('./agenda');
      await cancelStandupAnnouncement(id).catch((err) =>
        console.error('[huddle] could not cancel the standup announcement:', err),
      );
    }
    return { id, undone: true };
  },

  /** Rename a team conversation for everyone. */
  async 'huddle.conversations.rename'({ conversationId, label } = {}) {
    const identity = await requireIdentity(this);
    const [shaped] = await shapeFor(identity.userId, [
      await renameConversation(identity.userId, conversationId, label),
    ]);
    return shaped;
  },

  /** Set or clear the caller's own name for a conversation. */
  async 'huddle.conversations.setMyLabel'({ conversationId, label } = {}) {
    const identity = await requireIdentity(this);
    const [shaped] = await shapeFor(identity.userId, [
      await setMyLabel(identity.userId, conversationId, label),
    ]);
    return shaped;
  },
});

/** Posts the backfill fills in: no conversation yet, and already visible (a scheduled post gets one at delivery). */
const POSTS_WITHOUT_CONVERSATION = {
  conversationId: { $exists: false },
  $or: [{ deliverAt: null }, { deliveredAt: { $ne: null } }],
};

/**
 * Give every post without a conversation one: grouped by team and day, each
 * group pointed at that day's legacy workday. Only ever fills in a missing
 * `conversationId` (#866 R15), so it is safe to run on every start and on two
 * servers at once.
 */
export async function backfillPostConversations() {
  const posts = rawDb().collection('huddlePosts');
  const cursor = posts.find(POSTS_WITHOUT_CONVERSATION, {
    projection: { teamId: 1, postDate: 1, createdAt: 1, deliverAt: 1, deliveredAt: 1 },
  });
  /** `${teamId}|${dateKey}` → { teamId, dateKey, ids, lastAt } */
  const groups = new Map();
  for await (const post of cursor) {
    const teamId = String(post.teamId);
    const dateKey = legacyDateKeyFor(post);
    const key = `${teamId}|${dateKey}`;
    const visibleAt = visibleAtOf(post);
    const group = groups.get(key) ?? { teamId, dateKey, ids: [], lastAt: visibleAt };
    group.ids.push(post._id);
    if (visibleAt > group.lastAt) group.lastAt = visibleAt;
    groups.set(key, group);
  }
  let updated = 0;
  for (const { teamId, dateKey, ids, lastAt } of groups.values()) {
    const conversationId = await legacyWorkdayFor(teamId, dateKey, lastAt);
    const { modifiedCount } = await posts.updateMany(
      { _id: { $in: ids }, conversationId: { $exists: false } },
      { $set: { conversationId } },
    );
    updated += modifiedCount;
  }
  return { updated, workdays: groups.size };
}

/**
 * A team's open standup, live (#957): its id alone, so everyone on Huddle
 * sees a new one start, and the old one close, as it happens, whatever their
 * notification settings. The client reloads its list when the id changes.
 */
Meteor.publish('huddle.openStandup', async function (teamId) {
  if (!this.userId || typeof teamId !== 'string') return this.ready();
  try {
    await requireTeamMembership(this.userId, teamId);
  } catch {
    return this.ready();
  }
  return HuddleConversations.find({ teamId, kind: 'workday', open: true }, { fields: { _id: 1 } });
});

Meteor.startup(async () => {
  try {
    await ensureConversationIndexes();
  } catch (error) {
    console.error('[conversations] failed to create indexes:', error);
    return; // the backfill relies on the unique index; try again on the next start
  }
  try {
    const { updated, workdays } = await backfillPostConversations();
    if (updated)
      console.log(`[conversations] gave ${updated} posts a conversation across ${workdays} days`);
  } catch (error) {
    console.error('[conversations] backfill failed:', error);
  }
});
