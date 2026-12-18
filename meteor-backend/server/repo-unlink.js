/**
 * Unlinking a GitHub repository from a team (#939). Either way, sync stops.
 *
 * - Keep details: the tickets stay as they are, no longer the link's.
 * - Remove details: each ticket stays, with its time, but is called only by
 *   its issue number (`#482`). Its title, repository name and GitHub address
 *   are cleared from the ticket and from every place that copied them as
 *   text: Huddle updates (and their earlier versions), activity,
 *   notifications and timesheet change requests. Only the tickets this link
 *   synced or took over are touched; tickets are told apart by their own ids,
 *   so two repositories' #482 never mix. A ticket whose link a member replaced since keeps that new link, but
 *   its copies are still cleared: `repoIssueUrl` says which issue it was
 *   synced from. The rewrites are in repo-unlink-core.js.
 *
 * An unlink marks the link `unlinkingSince` first, and sync skips it from then
 * on. One that fails partway leaves the mark, so no sync brings back a ticket
 * it already cleared, and running it again picks up where it stopped.
 */
import { MongoInternals } from 'meteor/mongo';

import { RepoLinks, Tickets, rawDb } from './collections';
import { bareNumberOf, labelWithout, postTextWithout, textWithout } from './repo-unlink-core';
import { claimSync } from './repo-sync';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const REDACTED_REPO = 'a repository';

/**
 * Rewrite each matching document's `field` with `rewrite(value, doc)`;
 * unchanged ones are left alone. Each write only lands on the value it was
 * worked out from: two unlinks rewriting one Huddle update (it named tickets
 * from both repositories) would otherwise each put back what the other took
 * out. A document changed meanwhile is read again and rewritten from that.
 */
async function rewriteEach(collection, selector, field, rewrite) {
  const docs = await rawDb().collection(collection).find(selector).toArray();
  for (let doc of docs) {
    while (doc) {
      const before = field.split('.').reduce((value, key) => value?.[key], doc);
      const after = rewrite(before, doc);
      if (after === before) break;
      const { matchedCount } = await rawDb()
        .collection(collection)
        .updateOne({ _id: doc._id, [field]: before }, { $set: { [field]: after } });
      if (matchedCount) break;
      doc = await rawDb().collection(collection).findOne({ _id: doc._id });
    }
  }
}

/**
 * Every title the ticket went by where it was copied: GitHub may have renamed
 * the issue since, and the copies keep the name they were written with.
 */
async function pastTitlesOf(id) {
  const [inActivity, inNotices] = await Promise.all([
    rawDb().collection('activities').distinct('payload.ticketTitle', { 'payload.ticketId': id }),
    rawDb().collection('notifications').distinct('data.ticketTitle', { 'data.ticketId': id }),
  ]);
  return [...inActivity, ...inNotices];
}

/**
 * Clear one ticket's details from every copy, then from the ticket itself.
 * The ticket goes last: until then it keeps its link and its address, so an
 * unlink that fails partway can be run again and finds it.
 */
async function removeDetailsOf(ticket, fullName) {
  const id = ticket._id.toHexString();
  // A ticket synced before `repoIssueUrl` was kept still shows its issue.
  const issueUrl = ticket.repoIssueUrl ?? ticket.github;
  // A member replaced or cleared its link since: that link is theirs, and stays.
  const keepsOwnLink = ticket.github !== issueUrl;
  const name = bareNumberOf(issueUrl);
  const titles = [...new Set([ticket.title, ...(await pastTitlesOf(id))])]
    .filter((title) => typeof title === 'string' && title)
    .sort((a, b) => b.length - a.length);
  // The address first: it holds the repository name, which is also cleared.
  const secrets = [issueUrl, ...titles, fullName].filter(Boolean);
  const plain = (text) => (typeof text === 'string' ? textWithout(text, secrets, name) : text);

  const linksTicket = { $regex: `/app/tickets/${id}\\)` };
  await rewriteEach('huddlePosts', { 'content.text': linksTicket }, 'content.text', (text) =>
    postTextWithout(text, id, name),
  );
  // An edited update's earlier versions are shown too, from "(edited)",
  // including those of an update whose current text no longer names it.
  await rewriteEach('huddlePosts', { 'revisions.text': linksTicket }, 'revisions', (revisions) => {
    if (!Array.isArray(revisions)) return revisions;
    const cleared = revisions.map((revision) =>
      typeof revision?.text === 'string'
        ? { ...revision, text: postTextWithout(revision.text, id, name) }
        : revision,
    );
    return cleared.some((revision, i) => revision.text !== revisions[i]?.text) ? cleared : revisions;
  });
  // Notification text first: some notices keep no title of their own, so
  // their old title is known only from activity. Rewritten last, a retry
  // after a failure here would no longer know it.
  await rewriteEach('notifications', { 'data.ticketId': id }, 'body', plain);
  await rawDb()
    .collection('activities')
    .updateMany(
      { 'payload.ticketId': id, 'payload.ticketTitle': { $exists: true } },
      { $set: { 'payload.ticketTitle': name } },
    );
  await rawDb()
    .collection('notifications')
    .updateMany(
      { 'data.ticketId': id, 'data.ticketTitle': { $exists: true } },
      { $set: { 'data.ticketTitle': name } },
    );
  // A request's label names the ticket its entry was on when it was asked:
  // an update's `baseline`, a deletion's `payload` (older deletions name none,
  // so their entry, while it lasts, says which). An update's `payload.ticketId`
  // is where it moves to, so it is never matched.
  const entries = await rawDb()
    .collection('workitems')
    .find({ ticketId: id }, { projection: { _id: 1 } })
    .toArray();
  await rewriteEach(
    'timesheetchangerequests',
    {
      kind: 'timer',
      $or: [
        { action: 'update', 'baseline.ticketId': id },
        { action: 'delete', 'payload.ticketId': id },
        {
          action: 'delete',
          'payload.ticketId': { $exists: false },
          targetId: { $in: entries.map((entry) => entry._id.toHexString()) },
        },
      ],
    },
    'label',
    (label) => (typeof label === 'string' ? labelWithout(label, name) : label),
  );
  await Tickets.updateAsync(ticket._id, {
    $set: { title: name, updatedAt: new Date(), ...(keepsOwnLink ? {} : { github: '' }) },
    $unset: { repoLinkId: 1, repoIssueUrl: 1, ...(keepsOwnLink ? {} : { linkIsIssue: 1 }) },
  });
}

/**
 * Unlink `linkId`, keeping or removing its tickets' details. Marks the link
 * as unlinking, which sync never touches, so no sync adds a ticket halfway or
 * after a failure. Returns `{ tickets }`, how many tickets were the link's, or
 * `{ busy: true }` while a sync of it is running.
 */
export async function unlinkRepo(linkId, { removeDetails }) {
  const link = await claimSync(linkId, { unlink: true });
  if (!link) return { busy: true };
  try {
    return await unlinkClaimed(link, linkId, removeDetails);
  } catch (err) {
    // Let it be tried again now, not after the claim goes stale. The
    // unlinking mark stays: sync keeps away until an unlink finishes.
    await RepoLinks.rawCollection().updateOne({ _id: link._id }, { $unset: { syncingSince: 1 } });
    throw err;
  }
}

async function unlinkClaimed(link, linkId, removeDetails) {
  const tickets = await Tickets.find(
    { repoLinkId: linkId },
    { fields: { title: 1, github: 1, repoIssueUrl: 1 } },
  ).fetchAsync();
  if (removeDetails) {
    for (const ticket of tickets) {
      await removeDetailsOf(ticket, link.fullName);
    }
    // The paused-sync notice named the repository.
    await rewriteEach('notifications', { 'data.linkId': linkId }, 'body', (body) =>
      textWithout(body, [link.fullName], REDACTED_REPO),
    );
  } else {
    await Tickets.updateAsync(
      { repoLinkId: linkId },
      { $unset: { repoLinkId: 1, repoIssueUrl: 1 } },
      { multi: true },
    );
  }
  await RepoLinks.rawCollection().deleteOne({ _id: new ObjectId(linkId) });
  return { tickets: tickets.length };
}
