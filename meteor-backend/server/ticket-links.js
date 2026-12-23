/**
 * Linking a TimeHuddle ticket to a Redmine issue (#636).
 *
 * The ticket keeps `linkedIssue: { source: 'redmine', id, host }`: the issue's
 * number and the server it is on (#736), and nothing else. Its subject, status
 * and assignee are never stored: every viewer reads them from Redmine with
 * their own key (`redmine.issues.relevant` returns them as `linkedIssues`).
 *
 * Anyone who may edit the ticket may change its link. Linking is checked
 * against Redmine under the caller's own key, so a ticket can only be linked to
 * an issue the person linking it can see.
 */
import { Meteor } from 'meteor/meteor';
import { Mongo } from 'meteor/mongo';

import { requireIdentity } from './auth-bridge';
import { Teams, Tickets, Timers, WorkItems } from './collections';
import { linkedGithubWork } from './github-work';
import { requireTicketPermission } from './permissions';
import { createNotification, userDisplayName } from './notify-core';
import { createRateLimiter } from './rate-limit';
import { enforceRedmineLimit, toRedmineMeteorError } from './redmine';
import { requireRedmineAccount } from './redmine-account';
import { bustUserCaches } from './redmine-cache';
import { getIssue, onDefaultRedmine, optionalRedmineBaseUrl } from './redmine-client';
import { pushLedgerFor } from './redmine-time-sync';
import {
  linkAction,
  linkNotificationBody,
  linkedIssueIdOf,
  linkedTimeSummary,
  lockMessage,
  matchesExpectedLink,
  redmineLinkFor,
} from './ticket-link-core';
import { hostOf } from './ticket-ids';
import { assertUnlocked, findLockHolders, usersWithTimeOn } from './ticket-lock';
import { HUDDLE, isRedmineIssueId, sourceSelector } from './ticket-refs';
import { emitTicketActivity, toPublicTicket } from './tickets';
import { redmineTicketDaysFor } from './timer-core';

// Finds one person's time logged under a linked issue (`redmineTicketDaysFor`).
Meteor.startup(async () => {
  try {
    await Timers.createIndexAsync(
      { userId: 1, redmineIssueId: 1 },
      {
        name: 'linked_issue_sessions',
        partialFilterExpression: { redmineIssueId: { $type: 'string' } },
      },
    );
  } catch (error) {
    console.error('[ticket-links] failed to create the linked-session index:', error);
  }
  // `linkedRedmineIssueIds` runs on every relevant-list build: the linked
  // tickets of the caller's teams. Only linked tickets are indexed.
  try {
    await Tickets.createIndexAsync(
      { teamId: 1, 'linkedIssue.source': 1 },
      {
        name: 'linked_tickets_by_team',
        partialFilterExpression: { 'linkedIssue.source': { $exists: true } },
      },
    );
  } catch (error) {
    console.error('[ticket-links] failed to create the linked-ticket index:', error);
  }
});

/**
 * The caller's own time on a ticket, as the figures a link change puts at
 * stake. Other people's time is never read: a caller only ever learns how many
 * teammates have some.
 */
async function callerTimeOn(userId, ticket) {
  const items = await WorkItems.find(
    { userId, ticketId: ticket._id.toHexString(), ...sourceSelector(HUDDLE) },
    { fields: { _id: 1 } },
  ).fetchAsync();
  const sessions = items.length
    ? await Timers.find(
        { workItemId: { $in: items.map((item) => item._id.toHexString()) } },
        { fields: { redmineIssueId: 1, date: 1, endTime: 1, durationSeconds: 1 } },
      ).fetchAsync()
    : [];
  const issueId = linkedIssueIdOf(ticket);
  const [poolTotals, ledger] =
    issueId && sessions.length
      ? await Promise.all([redmineTicketDaysFor(userId), pushLedgerFor(userId)])
      : [[], new Map()];
  return linkedTimeSummary({ sessions, issueId, poolTotals, ledger });
}

/** Each link is one Redmine read; nobody links more than a few tickets a minute. */
const linkLimiter = createRateLimiter({ limit: 20, windowMs: 60 * 1000 });
/** A ticket page asks on load, on refocus and every few minutes while it is open. */
const lockStatusLimiter = createRateLimiter({ limit: 60, windowMs: 60 * 1000 });
/** Asked once each time a link dialog opens; it reads the caller's whole time history. */
const linkStatusLimiter = createRateLimiter({ limit: 20, windowMs: 60 * 1000 });
// The ticket page asks once when it opens; GitHub states are cached (github-work.js).
const githubWorkLimiter = createRateLimiter({ limit: 30, windowMs: 60 * 1000 });

const STALE_LINK = "This ticket's link was changed by someone else. Reload it and try again.";

/**
 * The relevant list is cached per user and carries the linked issues, so a link
 * change has to clear it for everyone who can see the ticket, not just the caller.
 */
function bustTeamCaches(teamUserIds) {
  for (const uid of teamUserIds) bustUserCaches(uid);
}

/** The team's current members and admins: who the ticket's live feed reaches. */
async function currentTeamUserIds(teamId) {
  const team = await Teams.findOneAsync(new Mongo.ObjectID(teamId), {
    fields: { members: 1, admins: 1 },
  });
  return new Set([...(team?.members ?? []), ...(team?.admins ?? [])]);
}

/**
 * Tell teammates who logged time on the ticket that its link changed, since it
 * decides where their time goes from now on. The person who made the change
 * was told in the dialog, and someone who has since left the team is not told:
 * the notice carries the ticket's title.
 */
async function notifyLinkChange(actorId, ticket, change, teamUserIds) {
  const ticketId = ticket._id.toHexString();
  const recipients = (await usersWithTimeOn(ticketId)).filter(
    (uid) => uid !== actorId && teamUserIds.has(uid),
  );
  if (!recipients.length) return;
  const actorName = await userDisplayName(actorId);
  const body = linkNotificationBody({ actorName, ticketTitle: ticket.title, ...change });
  await Promise.all(
    recipients.map((uid) =>
      createNotification({
        userId: uid,
        title: 'Huddle',
        body,
        // Flat strings only: FCM stringifies every value.
        data: {
          type: 'ticket-link-changed',
          ticketId,
          teamId: ticket.teamId,
          action: change.action,
          url: `/app/tickets/${ticketId}`,
        },
      }).catch((err) => console.error(`[ticket] notify link change ${uid} failed:`, err)),
    ),
  );
}

/**
 * Refuse a Redmine account on any server but the deployment's own. A link is
 * shared by the team and names an issue by number alone, so it can only mean
 * an issue on the deployment's own Redmine: the same number on another server
 * is a different issue.
 */
export function assertOnDefaultRedmine(account) {
  if (!onDefaultRedmine(account)) {
    throw new Meteor.Error(
      'custom-instance',
      'Tickets can only be linked to issues on the Redmine server this TimeHuddle uses.',
    );
  }
}

/**
 * Read Redmine issue `issueId` with the caller's own key, for a ticket to be
 * linked to it. Refused unless the caller has connected Redmine on the
 * deployment's own server, and the issue exists for them. Returns the issue.
 */
export async function readLinkableIssue(userId, issueId) {
  const account = await requireRedmineAccount(userId);
  assertOnDefaultRedmine(account);
  let issue;
  try {
    issue = await getIssue(account, Number(issueId));
  } catch (err) {
    throw toRedmineMeteorError(err);
  }
  if (!issue) {
    throw new Meteor.Error(
      'issue-unavailable',
      "That Redmine issue doesn't exist, or you don't have access to it.",
    );
  }
  return issue;
}

/**
 * Write the link (`nextId`) or remove it (`nextId` null), provided the stored
 * link is still the one the caller saw. Records the change in the ticket's
 * activity, with ids only.
 */
async function writeLink(userId, ticket, nextId) {
  const previousId = linkedIssueIdOf(ticket);
  const stamp = { updatedAt: new Date(), updatedBy: userId };
  const changed = await Tickets.updateAsync(
    {
      _id: ticket._id,
      ...(previousId ? { 'linkedIssue.id': previousId } : { linkedIssue: { $exists: false } }),
    },
    // A ticket has one link: linking it to a Redmine issue replaces a GitHub URL.
    nextId
      ? {
          $set: {
            linkedIssue: redmineLinkFor(nextId, hostOf(optionalRedmineBaseUrl())),
            github: '',
            ...stamp,
          },
          $unset: { linkIsIssue: '' },
        }
      : { $unset: { linkedIssue: '' }, $set: stamp },
  );
  if (!changed) throw new Meteor.Error('stale-link', STALE_LINK);

  await announceLinkChange(userId, ticket, previousId, nextId);
  return toPublicTicket(await Tickets.findOneAsync(ticket._id));
}

/**
 * What follows a change to `ticket`'s link from `previousId` to `nextId`
 * (either null for none): the activity entry, with ids only, fresh Redmine
 * lists for the team, and a notice to teammates with time on the ticket.
 */
export async function announceLinkChange(userId, ticket, previousId, nextId) {
  const change = {
    action: linkAction(previousId, nextId),
    ...(nextId ? { issueId: nextId } : {}),
    ...(previousId ? { previousIssueId: previousId } : {}),
  };
  await emitTicketActivity(userId, ticket.teamId, 'ticket.updated', {
    ticketId: ticket._id.toHexString(),
    ticketTitle: ticket.title,
    teamId: ticket.teamId,
    ...change,
  });
  const teamUserIds = await currentTeamUserIds(ticket.teamId);
  bustTeamCaches(teamUserIds);
  await notifyLinkChange(userId, ticket, change, teamUserIds);
}

Meteor.methods({
  /**
   * Link a ticket to a Redmine issue the caller can see, or move its link to a
   * different one. `expectedIssueId` is the link the caller last saw (null for
   * none); a mismatch is refused as `stale-link`.
   */
  async 'tickets.link'({ ticketId, issueId, expectedIssueId = null } = {}) {
    const { userId } = await requireIdentity(this);
    const ticket = await requireTicketPermission(userId, ticketId, 'update');
    if (!isRedmineIssueId(issueId)) {
      throw new Meteor.Error('validation-error', 'issueId must be a Redmine issue number');
    }
    const nextId = String(issueId);
    if (!matchesExpectedLink(ticket, expectedIssueId)) {
      throw new Meteor.Error('stale-link', STALE_LINK);
    }
    if (linkedIssueIdOf(ticket) === nextId) return toPublicTicket(ticket);
    // Refused even for a first link: a timer already running would be
    // recording time that belongs to no issue.
    await assertUnlocked(ticket, userId, { evenIfUnlinked: true });

    enforceRedmineLimit(linkLimiter, userId);
    await readLinkableIssue(userId, nextId);

    // Checked again: reading the issue takes a moment, and a timer started
    // meanwhile must not find the ticket linked underneath it.
    await assertUnlocked(ticket, userId, { evenIfUnlinked: true });
    return writeLink(userId, ticket, nextId);
  },

  /**
   * Remove a ticket's link. It carries on as a plain TimeHuddle ticket, and
   * nothing changes in Redmine. Needs no Redmine account.
   */
  async 'tickets.unlink'({ ticketId, expectedIssueId } = {}) {
    const { userId } = await requireIdentity(this);
    const ticket = await requireTicketPermission(userId, ticketId, 'update');
    if (!linkedIssueIdOf(ticket)) return toPublicTicket(ticket);
    if (!matchesExpectedLink(ticket, expectedIssueId)) {
      throw new Meteor.Error('stale-link', STALE_LINK);
    }
    enforceRedmineLimit(linkLimiter, userId);
    await assertUnlocked(ticket, userId);
    return writeLink(userId, ticket, null);
  },

  /**
   * Who is timing a ticket right now, for the page that shows it: `lock` is
   * null when nobody is, or when the ticket is not linked and so is not locked.
   * `message` is the sentence a refused change would carry, so the page and the
   * refusal read the same. Cheap enough to poll, unlike `tickets.linkStatus`.
   */
  async 'tickets.lockStatus'({ ticketId } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(lockStatusLimiter, userId);
    const ticket = await requireTicketPermission(userId, ticketId, 'read');
    const holders = linkedIssueIdOf(ticket) ? await findLockHolders(ticket) : [];
    return { lock: holders.length ? { holders, message: lockMessage(holders, userId) } : null };
  },

  /**
   * What a dialog needs to know before a ticket's link is changed: the lock
   * (as `tickets.lockStatus`), the caller's own time on the ticket (`myTime`,
   * see `linkedTimeSummary`) and how many teammates have logged time on it.
   *
   * Reads the ticket's and the caller's whole time history, so it is asked when
   * a dialog opens, not polled.
   */
  async 'tickets.linkStatus'({ ticketId } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(linkStatusLimiter, userId);
    const ticket = await requireTicketPermission(userId, ticketId, 'read');
    const ticketHexId = ticket._id.toHexString();
    const [holders, myTime, timed, teamUserIds] = await Promise.all([
      linkedIssueIdOf(ticket) ? findLockHolders(ticket) : [],
      callerTimeOn(userId, ticket),
      usersWithTimeOn(ticketHexId),
      currentTeamUserIds(ticket.teamId),
    ]);
    return {
      lock: holders.length ? { holders, message: lockMessage(holders, userId) } : null,
      myTime,
      // The same people `notifyLinkChange` tells, so the dialog's count is true.
      othersWithTime: timed.filter((uid) => uid !== userId && teamUserIds.has(uid)).length,
    };
  },

  /**
   * The open GitHub pull requests and issues a ticket links to (#981), in its
   * own description and its Redmine issue's.
   */
  async 'tickets.githubWork'({ ticketId } = {}) {
    const { userId } = await requireIdentity(this);
    enforceRedmineLimit(githubWorkLimiter, userId);
    const ticket = await requireTicketPermission(userId, ticketId, 'read');
    const linked = ticket.linkedIssue?.source === 'redmine' ? ticket.linkedIssue : null;
    const key = ticket._id.toHexString();
    const found = await linkedGithubWork(userId, [
      {
        key,
        description: ticket.description ?? null,
        redmineIssue: linked ? { id: linked.id, host: linked.host ?? null } : null,
      },
    ]);
    return { items: found.get(key) ?? [] };
  },
});
