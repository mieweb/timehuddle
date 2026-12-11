/**
 * Tickets — PoC port of the core of backend/src/services/ticket.service.ts.
 *
 * Scope (deliberate): membership-checked reads/writes on the shared `tickets`
 * collection only. Authorization uses the CASL ability port in
 * ./permissions.js for parity with the Fastify backend. Other side effects
 * (activity log, notifications) still run in Fastify; oplog reactivity means
 * Fastify-written changes appear live through the publication below.
 */
import { Meteor } from 'meteor/meteor';
import { Mongo } from 'meteor/mongo';
import { MongoInternals } from 'meteor/mongo';
import { Tickets, Teams, isValidId, isObjectIdHex, rawDb } from './collections';
import { requireIdentity } from './auth-bridge';
import { requireTeamMembership, requireTicketPermission } from './permissions';
import { createNotification, userDisplayName } from './notify-core';
import { addBoardEntryIfRoom } from './my-board';
import { isHttpsUrl, linkedIssueIdOf } from './ticket-link-core';
import { assertUnlocked, findLockHoldersFor } from './ticket-lock';
import { nextTicketNumber } from './ticket-ids';
import { HUDDLE } from './ticket-refs';
import { keepReferencedUploads } from './uploads';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

const ALL_STATUSES = ['open', 'in-progress', 'blocked', 'reviewed', 'closed', 'deleted'];
const ALL_PRIORITIES = ['low', 'medium', 'high', 'critical'];

/** Mirror of backend activity.service.ts getActor(). */
async function getActor(userId) {
  const user = isValidId(userId)
    ? await rawDb()
        .collection('users')
        .findOne({ _id: String(userId) })
    : null;
  return {
    id: userId,
    name: user?.profile?.name ?? user?.emails?.[0]?.address?.split('@')[0] ?? 'Someone',
  };
}

/**
 * Mirror of backend emitActivity(): fire-and-forget insert into the shared
 * `activities` collection. Errors are swallowed — activity logging must never
 * break callers.
 */
export async function emitTicketActivity(userId, teamId, type, payload) {
  try {
    const actor = await getActor(userId);
    await rawDb().collection('activities').insertOne({
      _id: new ObjectId(),
      userId,
      teamId,
      type,
      actor,
      payload,
      occurredAt: new Date(),
      source: 'timehuddle',
    });
  } catch {
    // intentionally silent
  }
}

/** Convert a stored ticket document into the API/DDP shape (hex id). */
export function toPublicTicket(doc) {
  const { _id, ...rest } = doc;
  return { id: _id.toHexString ? _id.toHexString() : String(_id), ...rest };
}

/**
 * Validate a set of assignee ids for a team: every id must be a user id and a
 * member or admin of the team. Shared by `tickets.create` and `tickets.assign`.
 */
async function requireTeamAssignees(teamId, assignedToUserIds) {
  if (!Array.isArray(assignedToUserIds) || !assignedToUserIds.every((id) => isValidId(id))) {
    throw new Meteor.Error('validation-error', 'assignedToUserIds must be an array of user ids');
  }
  const team = await Teams.findOneAsync(new Mongo.ObjectID(teamId));
  if (!team) throw new Meteor.Error('forbidden', 'Team not found');
  const allMembers = new Set([...(team.members ?? []), ...(team.admins ?? [])]);
  if (!assignedToUserIds.every((uid) => allMembers.has(uid))) {
    throw new Meteor.Error('validation-error', 'All assignees must be team members');
  }
}

/**
 * Tell newly added assignees they were given a ticket, skipping the requester.
 * createNotification also fires push, so there's a single delivery per user.
 */
async function notifyNewAssignees(requesterId, assigneeIds, { ticketId, ticketTitle, teamId }) {
  const recipients = assigneeIds.filter((uid) => uid !== requesterId);
  if (recipients.length === 0) return;
  const requesterName = await userDisplayName(requesterId);
  await Promise.all(
    recipients.map((uid) =>
      createNotification({
        userId: uid,
        title: 'Huddle',
        body: `${requesterName} assigned you "${ticketTitle}"`,
        data: {
          type: 'ticket-assigned',
          assignedBy: requesterId,
          assignedByName: requesterName,
          ticketId,
          ticketTitle,
          teamId,
          url: `/app/tickets`,
        },
      }).catch((err) => console.error(`[ticket] notify assignee ${uid} failed:`, err)),
    ),
  );
}

/**
 * Insert a new open ticket in team `teamId`, numbered in org `orgId`, and do
 * what every new ticket gets: a place on its creator's My Board, a
 * `ticket.created` activity and a notice to its assignees. `fields` are
 * already validated. Returns the stored document.
 *
 * `addToBoard: false` leaves My Board alone, for a caller that puts the ticket
 * there itself through the capacity-checked `myBoard.addMany`. `announce:
 * false` skips the activity, for tickets a linked repository's sync makes by
 * the hundred.
 */
export async function insertTicket(
  userId,
  { teamId, orgId },
  fields,
  { addToBoard = true, announce = true } = {},
) {
  const _id = await Tickets.insertAsync({
    teamId,
    number: await nextTicketNumber(rawDb(), orgId),
    github: '',
    ...fields,
    status: 'open',
    createdBy: userId,
    createdAt: new Date(),
  });
  const doc = await Tickets.findOneAsync(_id);
  const ticketId = doc._id.toHexString();
  // A new ticket starts on its creator's My Board. Best-effort: a full board,
  // or a failed write, must not fail the create.
  if (addToBoard) {
    await addBoardEntryIfRoom(userId, { sourceId: HUDDLE, ticketId }).catch((err) =>
      console.error('[ticket] add to My Board failed:', err),
    );
  }
  if (announce) {
    await emitTicketActivity(userId, teamId, 'ticket.created', {
      ticketId,
      ticketTitle: doc.title,
      teamId,
    });
  }
  await notifyNewAssignees(userId, doc.assignedTo ?? [], {
    ticketId,
    ticketTitle: doc.title,
    teamId,
  });
  return doc;
}

const LINKED_TO_REDMINE =
  'This ticket is linked to a Redmine issue. Remove that link before adding another one.';
// The link is rendered as an `href` for the whole team, so it is checked here
// as well as in the form: this method is callable without the form.
const LINK_MUST_BE_HTTPS = 'The link must be a full https:// address.';

/**
 * `linkIsIssue` says whether the link stands for the ticket's issue, so the
 * ticket goes by that issue's ID (`PM-233`), or is just a link and keeps its own
 * (`TH-223`). Absent on links saved before the choice existed: those go by the
 * issue's ID whenever the link names one, as they always have.
 */
function requireLinkIsIssue(linkIsIssue) {
  if (linkIsIssue !== undefined && typeof linkIsIssue !== 'boolean') {
    throw new Meteor.Error('validation-error', 'linkIsIssue must be a boolean');
  }
}

// Lists, the live feed and the dashboard summary all read one team's tickets.
Meteor.startup(async () => {
  try {
    await Tickets.createIndexAsync({ teamId: 1, createdAt: -1 });
  } catch (error) {
    console.error('[tickets] failed to create team index:', error);
  }
});

Meteor.methods({
  /**
   * List non-deleted tickets for a team (newest first). `brief` leaves out descriptions;
   * `assignedTo` + `activeOnly` narrow it to one person's tickets that are still open.
   */
  async 'tickets.list'({ teamId, brief, assignedTo, activeOnly } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    await requireTeamMembership(userId, teamId);
    const docs = await Tickets.find(
      {
        teamId,
        status: { $nin: activeOnly ? ['deleted', 'closed', 'reviewed'] : ['deleted'] },
        ...(typeof assignedTo === 'string' && assignedTo ? { assignedTo } : {}),
      },
      { sort: { createdAt: -1 }, ...(brief ? { fields: { description: 0 } } : {}) },
    ).fetchAsync();
    return docs.map(toPublicTicket);
  },

  /**
   * Ticket counts for the dashboard stat cards, so the page doesn't download
   * every ticket to count them. `since`/`until` bound "today" in the caller's
   * timezone (ms epoch), which only the client knows.
   */
  async 'tickets.dashboardSummary'({ teamId, since, until } = {}) {
    const { userId } = await requireIdentity(this);
    await requireTeamMembership(userId, teamId);
    if (!Number.isFinite(since) || !Number.isFinite(until)) {
      throw new Meteor.Error('validation-error', 'since and until are required');
    }

    const count = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
    // Older tickets store a single assignee as a string; one bad shape would fail every count.
    const assignees = {
      $switch: {
        branches: [
          { case: { $isArray: '$assignedTo' }, then: '$assignedTo' },
          {
            case: {
              $and: [{ $eq: [{ $type: '$assignedTo' }, 'string'] }, { $ne: ['$assignedTo', ''] }],
            },
            then: ['$assignedTo'],
          },
        ],
        default: [],
      },
    };
    const done = { $in: ['$status', ['closed', 'reviewed']] };
    const open = { $not: [done] };
    const highPriority = { $in: ['$priority', ['high', 'critical']] };
    const closedToday = {
      $and: [
        done,
        { $gte: ['$updatedAt', new Date(since)] },
        { $lt: ['$updatedAt', new Date(until)] },
      ],
    };
    const mine = { $in: [userId, assignees] };

    const [row] = await Tickets.rawCollection()
      .aggregate([
        { $match: { teamId, status: { $ne: 'deleted' } } },
        {
          $group: {
            _id: null,
            open: count(open),
            unassignedOpen: count({ $and: [open, { $eq: [{ $size: assignees }, 0] }] }),
            closedToday: count(closedToday),
            highPriorityOpen: count({ $and: [highPriority, open] }),
            myOpen: count({ $and: [mine, open] }),
            myClosedToday: count({ $and: [mine, closedToday] }),
            myHighPriorityOpen: count({ $and: [mine, highPriority, open] }),
          },
        },
        { $project: { _id: 0 } },
      ])
      .toArray();
    return (
      row ?? {
        open: 0,
        unassignedOpen: 0,
        closedToday: 0,
        highPriorityOpen: 0,
        myOpen: 0,
        myClosedToday: 0,
        myHighPriorityOpen: 0,
      }
    );
  },

  /**
   * Create a ticket. Mirrors TicketService.create: the creator is assigned
   * unless `assignedToUserIds` names the team members to assign instead.
   */
  async 'tickets.create'({
    teamId,
    title,
    description,
    github,
    linkIsIssue,
    priority,
    assignedToUserIds,
  } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const team = await requireTeamMembership(userId, teamId);
    if (typeof title !== 'string' || !title.trim()) {
      throw new Meteor.Error('validation-error', 'title is required');
    }
    const clearPriority = priority === 'none' || priority === '' || priority === null;
    if (priority !== undefined && !clearPriority && !ALL_PRIORITIES.includes(priority)) {
      throw new Meteor.Error(
        'validation-error',
        `priority must be one of ${ALL_PRIORITIES.join(', ')}, or none`,
      );
    }
    if (typeof github === 'string' && github.trim() && !isHttpsUrl(github.trim())) {
      throw new Meteor.Error('validation-error', LINK_MUST_BE_HTTPS);
    }
    requireLinkIsIssue(linkIsIssue);
    const assignees = assignedToUserIds === undefined ? [identity.userId] : assignedToUserIds;
    if (assignedToUserIds !== undefined) await requireTeamAssignees(teamId, assignees);
    // An upload a post dropped, waiting to be deleted, stays for the description.
    await keepReferencedUploads([description]);
    const doc = await insertTicket(userId, { teamId, orgId: team.orgId }, {
      title: title.trim(),
      ...(typeof description === 'string' ? { description } : {}),
      github: typeof github === 'string' ? github : '',
      ...(typeof github === 'string' && github.trim() && linkIsIssue !== undefined
        ? { linkIsIssue }
        : {}),
      ...(priority && !clearPriority ? { priority } : {}),
      assignedTo: assignees,
    });
    return toPublicTicket(doc);
  },

  /** Update a ticket's status (and optionally priority). Reviewed sets reviewedBy/At. */
  async 'tickets.updateStatus'({ ticketId, status, priority } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticket = await requireTicketPermission(userId, ticketId, 'update');
    await assertUnlocked(ticket, userId);
    if (status !== undefined && !ALL_STATUSES.includes(status)) {
      throw new Meteor.Error(
        'validation-error',
        `status must be one of ${ALL_STATUSES.join(', ')}`,
      );
    }
    const clearPriority = priority === 'none' || priority === '' || priority === null;
    if (priority !== undefined && !clearPriority && !ALL_PRIORITIES.includes(priority)) {
      throw new Meteor.Error(
        'validation-error',
        `priority must be one of ${ALL_PRIORITIES.join(', ')}, or none`,
      );
    }
    const $set = {
      ...(status !== undefined ? { status } : {}),
      ...(priority !== undefined && !clearPriority ? { priority } : {}),
      ...(status === 'reviewed' ? { reviewedBy: identity.userId, reviewedAt: new Date() } : {}),
      updatedBy: identity.userId,
      updatedAt: new Date(),
    };
    const update = { $set };
    if (clearPriority) {
      update.$unset = { priority: 1 };
    }
    await Tickets.updateAsync(new Mongo.ObjectID(ticketId), update);
    const updated = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));
    // Classify from what the caller supplied. Clearing uses 'none' in the
    // activity payload (feeds treat null as missing) while the DB still $unsets.
    const action =
      status && priority !== undefined
        ? 'status-priority-changed'
        : status
          ? 'status-changed'
          : 'priority-changed';
    await emitTicketActivity(identity.userId, updated.teamId, 'ticket.updated', {
      ticketId,
      ticketTitle: updated.title,
      teamId: updated.teamId,
      action,
      ...(status ? { status } : {}),
      ...(priority !== undefined ? { priority: clearPriority ? 'none' : priority } : {}),
    });
    return toPublicTicket(updated);
  },

  /** Edit a ticket's title / github / description. Mirrors TicketService.update. */
  async 'tickets.update'({ ticketId, title, github, linkIsIssue, description } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticket = await requireTicketPermission(userId, ticketId, 'update');
    await assertUnlocked(ticket, userId);
    const $set = { updatedAt: new Date(), updatedBy: identity.userId };
    const $unset = {};
    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim()) {
        throw new Meteor.Error('validation-error', 'title must be a non-empty string');
      }
      $set.title = title.trim();
    }
    if (github !== undefined) {
      if (typeof github !== 'string')
        throw new Meteor.Error('validation-error', 'github must be a string');
      if (github.trim() && !isHttpsUrl(github.trim())) {
        throw new Meteor.Error('validation-error', LINK_MUST_BE_HTTPS);
      }
      // A ticket has one link. The Redmine link is removed through
      // `tickets.unlink`, which tells the people it affects; it is never
      // dropped as a side effect of an edit.
      if (github.trim() && linkedIssueIdOf(ticket)) {
        throw new Meteor.Error('validation-error', LINKED_TO_REDMINE);
      }
      requireLinkIsIssue(linkIsIssue);
      $set.github = github;
      // A link changed by hand is no longer a linked repository's (#939).
      if (ticket.repoLinkId && github !== ticket.github) $unset.repoLinkId = '';
      if (!github.trim()) $unset.linkIsIssue = '';
      else if (linkIsIssue !== undefined) $set.linkIsIssue = linkIsIssue;
    }
    if (description !== undefined) {
      if (typeof description !== 'string') {
        throw new Meteor.Error('validation-error', 'description must be a string');
      }
      $set.description = description;
      // An upload a post dropped, waiting to be deleted, stays for it.
      await keepReferencedUploads([description]);
    }
    // The check above read the ticket a moment ago. Writing a GitHub URL only
    // while the ticket is still unlinked keeps a link made meanwhile from
    // leaving the ticket with both.
    const writesGithub = typeof $set.github === 'string' && $set.github.trim() !== '';
    const changed = await Tickets.updateAsync(
      {
        _id: new Mongo.ObjectID(ticketId),
        ...(writesGithub ? { linkedIssue: { $exists: false } } : {}),
      },
      Object.keys($unset).length ? { $set, $unset } : { $set },
    );
    if (!changed) throw new Meteor.Error('validation-error', LINKED_TO_REDMINE);
    const updated = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));
    await emitTicketActivity(identity.userId, updated.teamId, 'ticket.updated', {
      ticketId,
      ticketTitle: updated.title,
      teamId: updated.teamId,
      action: 'edited',
    });
    return toPublicTicket(updated);
  },

  /** Soft-delete a ticket (status: deleted). Mirrors TicketService.delete. */
  async 'tickets.delete'({ ticketId } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticket = await requireTicketPermission(userId, ticketId, 'delete');
    await assertUnlocked(ticket, userId);
    await Tickets.updateAsync(new Mongo.ObjectID(ticketId), {
      $set: { status: 'deleted', updatedAt: new Date() },
    });
    await emitTicketActivity(identity.userId, ticket.teamId, 'ticket.updated', {
      ticketId,
      ticketTitle: ticket.title,
      teamId: ticket.teamId,
      action: 'deleted',
    });
    return { ok: true };
  },

  /**
   * Reassign a ticket to a set of team members.
   * Mirrors TicketService.assign EXCEPT assignee push/in-app notifications,
   * which remain in the Fastify backend (notification fan-out not yet ported).
   */
  async 'tickets.assign'({ ticketId, assignedToUserIds } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticket = await requireTicketPermission(userId, ticketId, 'assign');
    await assertUnlocked(ticket, userId);
    await requireTeamAssignees(ticket.teamId, assignedToUserIds);

    // Newly added assignees (not previously assigned) — notify these only.
    const previousAssignees = ticket.assignedTo ?? [];
    const newAssignees = assignedToUserIds.filter((uid) => !previousAssignees.includes(uid));

    await Tickets.updateAsync(new Mongo.ObjectID(ticketId), {
      $set: { assignedTo: assignedToUserIds, updatedAt: new Date(), updatedBy: identity.userId },
    });
    const updated = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));

    // Assignee display names for the activity payload.
    const assigneeNames =
      assignedToUserIds.length > 0
        ? await rawDb()
            .collection('users')
            .find({ _id: { $in: assignedToUserIds } })
            .toArray()
            .then((users) =>
              users
                .map((u) => u.profile?.name ?? u.emails?.[0]?.address?.split('@')[0] ?? 'Unknown')
                .join(', '),
            )
        : '';

    await emitTicketActivity(identity.userId, updated.teamId, 'ticket.updated', {
      ticketId,
      ticketTitle: updated.title,
      teamId: updated.teamId,
      action: assignedToUserIds.length > 0 ? 'assigned' : 'unassigned',
      assigneeId: assignedToUserIds[0] ?? null,
      assigneeName: assigneeNames || undefined,
    });

    await notifyNewAssignees(identity.userId, newAssignees, {
      ticketId,
      ticketTitle: ticket.title,
      teamId: ticket.teamId,
    });

    return toPublicTicket(updated);
  },

  /** Batch status change for tickets within one team. Mirrors batchUpdateStatus. */
  async 'tickets.batchStatus'({ ticketIds, teamId, status } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    await requireTeamMembership(userId, teamId);
    if (!ALL_STATUSES.includes(status)) {
      throw new Meteor.Error(
        'validation-error',
        `status must be one of ${ALL_STATUSES.join(', ')}`,
      );
    }
    if (!Array.isArray(ticketIds)) {
      throw new Meteor.Error('validation-error', 'ticketIds must be an array');
    }
    const requestedIds = ticketIds.filter(isValidId).map((id) => new Mongo.ObjectID(id));
    // A linked ticket someone is timing is left as it is and reported back,
    // rather than failing the whole batch for the tickets that can change.
    // `lockedIds` is for callers of the API (agents, scripts): no screen in the
    // app changes status in bulk today, so there is nowhere in the UI to say it.
    const linked = await Tickets.find(
      { _id: { $in: requestedIds }, teamId, linkedIssue: { $exists: true } },
      { fields: { linkedIssue: 1, teamId: 1 } },
    ).fetchAsync();
    const holders = await findLockHoldersFor(linked.filter(linkedIssueIdOf));
    const lockedIds = [...holders].filter(([, held]) => held.length > 0).map(([id]) => id);
    const validIds = requestedIds.filter((id) => !lockedIds.includes(id.toHexString()));
    if (validIds.length === 0) return { modified: 0, lockedIds };
    const $set = {
      status,
      ...(status === 'reviewed' ? { reviewedBy: identity.userId, reviewedAt: new Date() } : {}),
      updatedBy: identity.userId,
      updatedAt: new Date(),
    };
    const modified = await Tickets.updateAsync(
      { _id: { $in: validIds }, teamId },
      { $set },
      { multi: true },
    );
    const updatedTickets = await Tickets.find({ _id: { $in: validIds }, teamId }).fetchAsync();
    await Promise.all(
      updatedTickets.map((t) =>
        emitTicketActivity(identity.userId, teamId, 'ticket.updated', {
          ticketId: t._id.toHexString(),
          ticketTitle: t.title,
          teamId,
          action: 'batch-status-changed',
          status,
        }),
      ),
    );
    return { modified, lockedIds };
  },

  /** Get a single ticket by ID. Mirrors TicketService.findOne. */
  async 'tickets.get'({ ticketId } = {}) {
    if (!ticketId) {
      throw new Meteor.Error('bad-request', 'ticketId is required');
    }
    const identity = await requireIdentity(this);
    const userId = identity.userId;

    // A malformed id is a link to nothing, not a server error.
    if (!isObjectIdHex(ticketId)) throw new Meteor.Error('not-found', 'Ticket not found');
    const ticket = await Tickets.findOneAsync(new Mongo.ObjectID(ticketId));
    if (!ticket) {
      throw new Meteor.Error('not-found', 'Ticket not found');
    }

    // Check team membership
    await requireTeamMembership(userId, ticket.teamId);

    return toPublicTicket(ticket);
  },
  async 'tickets.shareWithTimeharbor'({ ticketId, shared } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    const ticket = await requireTicketPermission(userId, ticketId, 'update');
    if (ticket === 'not-found') throw new Meteor.Error('not-found', 'Ticket not found');
    if (ticket === 'forbidden') throw new Meteor.Error('forbidden', 'Not authorized');
    const { MongoInternals } = require('meteor/mongo');
    const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
    await rawDb()
      .collection('tickets')
      .updateOne(
        { _id: new ObjectId(ticketId) },
        { $set: { sharedWithTimeharbor: shared, updatedAt: new Date() } },
      );
    return { ok: true };
  },

  async 'tickets.bulkShareWithTimeharbor'({ ticketIds, shared } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
      throw new Meteor.Error('bad-request', 'ticketIds is required');
    }
    const { MongoInternals } = require('meteor/mongo');
    const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
    // Verify user can update every ticket
    for (const ticketId of ticketIds) {
      const ticket = await requireTicketPermission(userId, ticketId, 'update');
      if (ticket === 'not-found')
        throw new Meteor.Error('not-found', `Ticket ${ticketId} not found`);
      if (ticket === 'forbidden')
        throw new Meteor.Error('forbidden', 'Not authorized for all tickets');
    }
    const validIds = ticketIds.filter((id) => /^[0-9a-f]{24}$/i.test(id));
    const result = await rawDb()
      .collection('tickets')
      .updateMany(
        { _id: { $in: validIds.map((id) => new ObjectId(id)) } },
        { $set: { sharedWithTimeharbor: shared, updatedAt: new Date() } },
      );
    return { modifiedCount: result.modifiedCount };
  },
});

/**
 * Reactive ticket stream for one or more teams.
 * Replaces the hand-built WebSocket fan-out in backend/src/routes/tickets-ws.ts:
 * the cursor is oplog-backed, so any write (Meteor, Fastify, or mongosh) is
 * pushed to subscribers automatically.
 */
Meteor.publish('tickets.byTeam', async function (teamIds) {
  if (!this.userId) return this.ready();
  const userId = this.userId;
  if (!Array.isArray(teamIds) || teamIds.length === 0) return this.ready();

  // Only publish teams the user actually belongs to.
  const memberTeams = await Teams.find({
    _id: { $in: teamIds.filter(isValidId).map((id) => new Mongo.ObjectID(id)) },
    $or: [{ members: userId }, { admins: userId }],
  }).fetchAsync();
  const allowedIds = memberTeams.map((t) => t._id.toHexString());
  if (!allowedIds.length) return this.ready();

  // Descriptions are left out: the table never shows them, and the edit form
  // fetches the full ticket when it opens.
  return Tickets.find(
    { teamId: { $in: allowedIds }, status: { $ne: 'deleted' } },
    { fields: { description: 0 } },
  );
});
