import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { rawDb, isObjectIdHex, isValidId } from './collections';
import { requireIdentity } from './auth-bridge';
import { readableTeamIds, requireTeamMembership } from './permissions';
import { requireProfileAccess } from './profile-access';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;

function toPublic(doc) {
  return {
    id: doc._id.toHexString ? doc._id.toHexString() : String(doc._id),
    userId: doc.userId,
    teamId: doc.teamId,
    type: doc.type,
    actor: doc.actor,
    payload: doc.payload ?? {},
    occurredAt: doc.occurredAt instanceof Date ? doc.occurredAt.toISOString() : String(doc.occurredAt),
    source: doc.source,
  };
}

async function getLog(userId, limit = 50, before) {
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const filter = { userId };
  if (before) {
    const ts = new Date(before);
    if (!isNaN(ts.getTime())) filter.occurredAt = { $lt: ts };
  }
  const docs = await rawDb()
    .collection('activities')
    .find(filter)
    .sort({ occurredAt: -1 })
    .limit(safeLimit)
    .toArray();
  const events = docs.map(toPublic);
  const nextCursor =
    docs.length === safeLimit
      ? (docs[docs.length - 1].occurredAt instanceof Date
          ? docs[docs.length - 1].occurredAt.toISOString()
          : String(docs[docs.length - 1].occurredAt))
      : null;
  return { events, nextCursor };
}

/**
 * `events` without those about a ticket in a team `viewerId` can't read: their
 * payload names the ticket, and sharing one team with this person doesn't
 * show another team's tickets (#939).
 */
async function onlyReadableTickets(viewerId, events) {
  const ticketIds = [...new Set(events.map((e) => e.payload.ticketId).filter(isObjectIdHex))];
  const tickets = ticketIds.length
    ? await rawDb()
        .collection('tickets')
        .find({ _id: { $in: ticketIds.map((id) => new ObjectId(id)) } }, { projection: { teamId: 1 } })
        .toArray()
    : [];
  const ticketTeam = new Map(tickets.map((t) => [t._id.toHexString(), t.teamId]));
  const teamOf = (e) => ticketTeam.get(e.payload.ticketId) ?? e.payload.teamId ?? e.teamId;
  const aboutTickets = events.filter((e) => e.payload.ticketId);
  const readable = await readableTeamIds(viewerId, aboutTickets.map(teamOf).filter(Boolean));
  return events.filter((e) => !e.payload.ticketId || readable.has(teamOf(e)));
}

// The log reads one user's (or one ticket's) activity, newest first. A session
// gets one clock.out entry however many times its clock-out is finished.
Meteor.startup(async () => {
  try {
    const activities = rawDb().collection('activities');
    await activities.createIndex({ userId: 1, occurredAt: -1 });
    await activities.createIndex({ 'payload.ticketId': 1, occurredAt: -1 });
    await activities.createIndex(
      { type: 1, 'payload.clockEventId': 1 },
      {
        unique: true,
        partialFilterExpression: { type: 'clock.out', 'payload.clockEventId': { $exists: true } },
      }
    );
  } catch (error) {
    console.error('[activity] failed to create indexes:', error);
  }
});

Meteor.methods({
  async 'activity.log'({ limit, before } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    return getLog(userId, limit, before);
  },

  async 'activity.userLog'({ userId: targetUserId, limit, before } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (typeof targetUserId !== 'string' || !targetUserId) {
      throw new Meteor.Error('bad-request', 'userId is required');
    }

    // Reading another user's work event log requires profile access.
    await requireProfileAccess(
      userId,
      targetUserId,
      'You can only view activity of teammates.',
    );

    const log = await getLog(targetUserId, limit, before);
    if (targetUserId === userId) return log;
    return { ...log, events: await onlyReadableTickets(userId, log.events) };
  },

  async 'activity.ticketActivity'({ ticketId, limit } = {}) {
    const identity = await requireIdentity(this);
    const userId = identity.userId;
    if (typeof ticketId !== 'string' || !ticketId) {
      throw new Meteor.Error('bad-request', 'ticketId is required');
    }

    if (isValidId(ticketId)) {
      const ticket = await rawDb()
        .collection('tickets')
        .findOne({ _id: new ObjectId(ticketId) });
      if (!ticket) throw new Meteor.Error('not-found', 'Ticket not found');
      await requireTeamMembership(userId, ticket.teamId);
    }

    const safeLimit = Math.min(Math.max(1, limit ?? 50), 100);
    const docs = await rawDb()
      .collection('activities')
      .find({ 'payload.ticketId': ticketId })
      .sort({ occurredAt: -1 })
      .limit(safeLimit)
      .toArray();
    return { events: docs.map(toPublic) };
  },
});
