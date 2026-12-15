/**
 * Shared Mongo collections — bound to the SAME database the Fastify backend uses.
 *
 * idGeneration 'MONGO' makes Meteor generate/expect ObjectId _ids, matching the
 * documents already created by the Fastify backend (native driver + Mongoose).
 *
 * Because Meteor tails the oplog of this shared database, writes made by the
 * Fastify backend appear reactively in any publication backed by these cursors.
 */
import { Mongo } from 'meteor/mongo';

export const Tickets = new Mongo.Collection('tickets', { idGeneration: 'MONGO' });
export const ClockEvents = new Mongo.Collection('clockevents', { idGeneration: 'MONGO' });
export const ClockBreaks = new Mongo.Collection('clockbreaks', { idGeneration: 'MONGO' });
export const Teams = new Mongo.Collection('teams', { idGeneration: 'MONGO' });
export const Organizations = new Mongo.Collection('organizations', { idGeneration: 'MONGO' });
export const Timers = new Mongo.Collection('timers', { idGeneration: 'MONGO' });
export const Notifications = new Mongo.Collection('notifications', { idGeneration: 'MONGO' });
export const TeamJoinRequests = new Mongo.Collection('teamjoinrequests', { idGeneration: 'MONGO' });
export const WorkItems = new Mongo.Collection('workitems', { idGeneration: 'MONGO' });
export const OrgMembers = new Mongo.Collection('org_members', { idGeneration: 'MONGO' });
export const HuddlePosts = new Mongo.Collection('huddlePosts', { idGeneration: 'MONGO' });
export const HuddleConversations = new Mongo.Collection('huddleConversations', { idGeneration: 'MONGO' });
export const TimesheetChangeRequests = new Mongo.Collection('timesheetchangerequests', {
  idGeneration: 'MONGO',
});

// One row per TimeHuddle user who has linked a personal Redmine account.
// The personal API key is stored encrypted at rest (see redmine-crypto.js) and
// is never returned to the client.
export const RedmineLinks = new Mongo.Collection('redmine_links', { idGeneration: 'MONGO' });
// One row per TimeHuddle user who has connected GitHub in Settings → Sources
// (github-connect.js): their OAuth token, encrypted like a Redmine key, and the
// accounts they bring issues from. Separate from sign-in's `services.github`,
// which keeps no token.
export const GithubLinks = new Mongo.Collection('github_links', { idGeneration: 'MONGO' });
// One row per GitHub repository an org owner linked to a team (#939, repo-links.js):
// { orgId, teamId, repoId, fullName, installationId, createdBy, createdAt,
//   lastSyncedAt?, accessRemovedAt? }. The repo's open issues are kept as that
// team's tickets (repo-sync.js), read through the GitHub App's installation.
export const RepoLinks = new Mongo.Collection('repo_links', { idGeneration: 'MONGO' });
// One row per (user, ticket) a user has added to their personal "My Board".
// Identity only — { userId, sourceId, ticketId, addedAt } — no title/status
// snapshot. Display fields are resolved client-side against already-fetched
// unified tickets (Core Model Data Discipline).
export const MyBoard = new Mongo.Collection('my_board', { idGeneration: 'MONGO' });
// One row per time entry TimeHuddle has created in Redmine, or per stretch of
// time the user chose never to send (row shape: redmine-time-sync.js).
//
// Deliberately NOT a field on WorkItems: `timers.copyPrevious` dedupes on a
// signature that includes `note` and `sortOrder`, so sibling WorkItem rows for
// the same user + source + ticket + date legitimately exist, and what has been
// sent has to be totalled per ticket-day across them.
export const RedmineTimeSyncs = new Mongo.Collection('redmine_time_syncs', { idGeneration: 'MONGO' });
// One row per (user, Redmine issue) the user has pinned or dismissed — TimeHuddle's
// own opinion about a Redmine issue, which Redmine has no field for.
//
// Ids, a state, a boolean and a date — never a subject or description: issue
// content must not land in TimeHuddle, and a cached title here would be both a
// PHI store and a stale one (row shape and expiry: redmine-prefs.js).
export const RedmineIssuePrefs = new Mongo.Collection('redmine_issue_prefs', {
  idGeneration: 'MONGO',
});

/** Raw native-driver handle for collections we only read ad hoc (sessions, users). */
export function rawDb() {
  return Tickets.rawDatabase();
}

export function isValidId(id) {
  if (typeof id !== 'string') return false;
  return /^[0-9a-f]{24}$/i.test(id) || /^[a-zA-Z0-9]{7,32}$/.test(id);
}

/**
 * Narrower than `isValidId`, which also accepts legacy Meteor ids. Use this
 * before `new Mongo.ObjectID(id)`: that constructor throws on anything but
 * 24 hex characters, turning a bad link into a server error.
 */
export function isObjectIdHex(id) {
  return typeof id === 'string' && /^[0-9a-f]{24}$/i.test(id);
}

/** A document's id as a string: legacy documents (teams, say) have string ids, not ObjectIds. */
export function idOf(doc) {
  return typeof doc._id === 'string' ? doc._id : doc._id.toHexString();
}

/** Mongo's error code for a write that violates a unique index. */
export const DUPLICATE_KEY_ERROR_CODE = 11000;
