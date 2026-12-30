/**
 * Automatic Huddle updates for ticket timers: a one-line post on the person's
 * behalf when their timer starts, switches, stops or resumes (#681).
 *
 * An update is an ordinary Huddle post, written straight to `huddlePosts` so
 * the feed's publication carries it live like any other. It is deliberately
 * not tied to the clock session (`clockEventId`): a session's plan is its
 * first post, and an update must never be taken for one.
 *
 * Posting is best-effort everywhere. Nothing here throws: a timer starts or
 * stops whether or not its update could be written.
 */
import { MongoInternals } from 'meteor/mongo';
import { rawDb, isValidId, isObjectIdHex } from './collections';
import { optionalRedmineBaseUrl } from './redmine-client';
import { hostOf, ticketIdsForTeams } from './ticket-ids';
import { huddleTicketLabel, redmineIssueLabel } from './ticket-label';
import { normalizeSource } from './ticket-refs';
import { linkedGithubWork } from './github-work';
import {
  OPENS_STINT,
  PlanUpdate,
  linkedGithubText,
  planUpdateText,
  timerUpdateText,
} from './timer-updates-core';
import { conversationExists, currentWorkday } from './conversations';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

const hex = (id) => (typeof id === 'string' ? id : id?.toHexString?.());

/**
 * Whether the person is on the team now. A work item outlives membership, and
 * someone who has left a team must not go on posting to its Huddle. A team's
 * id is a string or, for older teams, an ObjectId.
 */
async function isOnTeam(teamId, userId) {
  const ids = isObjectIdHex(teamId) ? [teamId, new ObjectId(teamId)] : [teamId];
  const team = await rawDb()
    .collection('teams')
    .findOne(
      { _id: { $in: ids }, $or: [{ members: userId }, { admins: userId }] },
      { projection: { _id: 1 } },
    );
  return team !== null;
}

/**
 * Where an update goes, and how it names its ticket given the team's ticket
 * IDs. A Huddle ticket's update goes to the ticket's team. A Redmine issue has
 * no team, so its update goes to the team of the shift the session runs inside.
 */
async function audienceFor(session, workItem) {
  if (normalizeSource(workItem.source) === 'huddle') {
    if (!isValidId(workItem.ticketId)) return null;
    const row = await rawDb()
      .collection('tickets')
      .findOne(
        { _id: new ObjectId(workItem.ticketId) },
        {
          projection: {
            teamId: 1,
            title: 1,
            number: 1,
            github: 1,
            linkIsIssue: 1,
            linkedIssue: 1,
            description: 1,
          },
        },
      );
    if (!row?.teamId) return null;
    const linked = row.linkedIssue?.source === 'redmine' ? row.linkedIssue : null;
    return {
      teamId: String(row.teamId),
      label: (ids, redmineHost) => huddleTicketLabel(row, ids, redmineHost),
      work: {
        description: row.description ?? null,
        redmineIssue: linked ? { id: linked.id, host: linked.host ?? null } : null,
      },
    };
  }

  if (!isValidId(session.clockEventId)) return null;
  const shift = await rawDb()
    .collection('clockevents')
    .findOne({ _id: new ObjectId(session.clockEventId) }, { projection: { teamId: 1 } });
  if (!shift?.teamId) return null;
  return {
    teamId: String(shift.teamId),
    label: (ids, redmineHost) => redmineIssueLabel(workItem.ticketId, ids.sourcePrefixes, redmineHost),
    work: { redmineIssue: { id: String(workItem.ticketId) } },
  };
}

/** One tracker budget for the whole action, including a multi-timer resume. */
const GITHUB_WORK_BUDGET_MS = 3000;

async function openWorkFor(userId, updates) {
  const tickets = updates.map(({ key, audience }) => ({ key, ...audience.work }));
  const lookup = linkedGithubWork(userId, tickets, { timeoutMs: GITHUB_WORK_BUDGET_MS }).catch(
    () => new Map(),
  );
  let timer;
  const giveUp = new Promise((resolve) => {
    timer = setTimeout(() => resolve(new Map()), GITHUB_WORK_BUDGET_MS);
  });
  try {
    return await Promise.race([lookup, giveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Write an update post: an ordinary Huddle post on the person's behalf, which
 * the feed's publication carries live like any other.
 * @returns {Promise<string>} the post's id
 */
export async function insertUpdatePost({ teamId, userId, text, at }) {
  const now = at === undefined ? new Date() : new Date(at);
  const post = {
    _id: new ObjectId(),
    teamId,
    userId,
    // #866: written straight to huddlePosts, so it picks its standup here: the
    // one open now (#957).
    conversationId: (await currentWorkday(teamId, { at: now }))._id.toHexString(),
    content: { text, mentions: [] },
    attachments: [],
    likes: [],
    commentCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  await rawDb().collection('huddlePosts').insertOne(post);
  // An undo of that standup's start (#967) may have removed it meanwhile: the
  // post follows to the standup open now.
  if (!(await conversationExists(post.conversationId))) {
    const open = await currentWorkday(teamId, { at: now });
    await rawDb()
      .collection('huddlePosts')
      .updateOne({ _id: post._id }, { $set: { conversationId: open._id.toHexString() } });
  }
  return post._id.toHexString();
}

/**
 * How a team names its tickets in an update, by id: `Map<ticketId, label>`
 * (ticket-label.js). A ticket gone from the team is left out.
 */
export async function teamTicketLabels(teamId, ticketIds) {
  const ids = ticketIds.filter(isValidId);
  if (!ids.length) return new Map();
  const team = String(teamId);
  const [rows, naming] = await Promise.all([
    rawDb()
      .collection('tickets')
      .find(
        {
          _id: { $in: ids.map((id) => new ObjectId(id)) },
          // A team's id is a string or, for older teams, an ObjectId.
          teamId: { $in: isObjectIdHex(team) ? [team, new ObjectId(team)] : [team] },
        },
        { projection: { title: 1, number: 1, github: 1, linkIsIssue: 1, linkedIssue: 1 } },
      )
      .toArray(),
    ticketIdsForTeams(rawDb(), [team]),
  ]);
  const redmineHost = hostOf(optionalRedmineBaseUrl());
  const teamIds = naming.get(team);
  return new Map(
    rows.map((row) => [row._id.toHexString(), huddleTicketLabel(row, teamIds, redmineHost)]),
  );
}

/**
 * Post an update for a timer session. An update that opens a session (started,
 * switched, resumed) is remembered on it, so it can be discarded if the stint
 * turns out to be a slip (`discardTimerUpdate`).
 *
 * @param {string} action one of `TimerUpdate`
 * @param {{ _id: unknown, userId: string, workItemId: string, clockEventId?: string | null }} session
 * @param {{ remember?: boolean, at?: number }} [options]
 *   `at` is when it happened (epoch ms), for an update that must read before
 *   something else stamped at the same moment; the default is now.
 * @returns {Promise<{ postId: string, teamId: string } | null>}
 *   null when nothing was posted
 */
export async function postTimerUpdate(action, session, options) {
  const [post] = await postTimerUpdates(action, [session], options);
  return post ?? null;
}

/**
 * One person's timer action. Check membership before looking up linked work,
 * batch the tracker requests, then write in timer order. A missing ticket or
 * failed post must not prevent the other timers from being announced.
 */
export async function postTimerUpdates(action, sessions, { remember = false, at } = {}) {
  const userId = sessions[0]?.userId;
  const updates = [];
  for (const session of sessions) {
    if (!userId || session?.userId !== userId || !isObjectIdHex(session.workItemId)) continue;
    try {
      const item = await rawDb()
        .collection('workitems')
        .findOne({ _id: new ObjectId(session.workItemId), userId });
      if (!item) continue;
      const audience = await audienceFor(session, item);
      if (!audience || !(await isOnTeam(audience.teamId, userId))) continue;
      updates.push({ key: hex(session._id), audience });
    } catch (err) {
      console.error('[timer-updates] could not prepare the update:', err);
    }
  }
  if (!updates.length) return [];
  let naming;
  try {
    naming = await ticketIdsForTeams(rawDb(), updates.map(({ audience }) => audience.teamId));
  } catch (err) {
    console.error('[timer-updates] could not load ticket labels:', err);
    return [];
  }
  const work = OPENS_STINT.has(action) ? await openWorkFor(userId, updates) : new Map();
  const posts = [];
  for (const { key, audience } of updates) {
    try {
      const { teamId } = audience;
      const label = audience.label(naming.get(teamId), hostOf(optionalRedmineBaseUrl()));
      const postId = await insertUpdatePost({
        teamId,
        userId,
        text: timerUpdateText(action, label) + linkedGithubText(work.get(key) ?? []),
        at,
      });
      if (remember) {
        await rawDb()
          .collection('timers')
          .updateOne({ _id: new ObjectId(key), userId }, { $set: { huddlePostId: postId } });
      }
      posts.push({ postId, teamId });
    } catch (err) {
      console.error('[timer-updates] could not post the update:', err);
    }
  }
  return posts;
}

/**
 * @typedef {{ teamId: string, ticketId: string, seconds: number }} CheckedOff
 * a ticket a switch checked off today's plan, on the plan's team
 */

/**
 * A check-off as its own update on the plan's team (touch and go, M4).
 * @param {string} userId
 * @param {CheckedOff | null | undefined} checkedOff
 * @param {{ at?: number }} [options] `at` is when it happened (epoch ms); the default is now.
 */
export async function postCheckedOff(userId, checkedOff, { at } = {}) {
  try {
    if (!checkedOff || !(await isOnTeam(checkedOff.teamId, userId))) return;
    const label = (await teamTicketLabels(checkedOff.teamId, [checkedOff.ticketId])).get(
      checkedOff.ticketId,
    );
    if (!label) return;
    await insertUpdatePost({
      teamId: checkedOff.teamId,
      userId,
      text: planUpdateText(PlanUpdate.CHECKED, { label }, checkedOff.seconds),
      at,
    });
  } catch (err) {
    console.error('[timer-updates] could not post the check-off:', err);
  }
}

/**
 * Remove the update a session opened with, when its owner chose to discard it,
 * along with any replies to it (as `huddle.deletePost` does).
 */
export async function discardTimerUpdate(userId, session) {
  try {
    if (!isValidId(session?.huddlePostId)) return;
    const removed = await rawDb()
      .collection('huddlePosts')
      .deleteOne({ _id: new ObjectId(session.huddlePostId), userId });
    if (removed.deletedCount) {
      await rawDb().collection('huddleComments').deleteMany({ postId: session.huddlePostId });
    }
  } catch (err) {
    console.error('[timer-updates] could not discard the update:', err);
  }
}
