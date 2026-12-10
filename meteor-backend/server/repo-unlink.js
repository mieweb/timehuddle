/**
 * Unlinking a GitHub repository from a team (#939). Either way, sync stops.
 *
 * - Keep details: the tickets stay as they are, no longer the link's.
 * - Remove details: each ticket stays, with its time, but is called only by
 *   its issue number (`#482`). Its title, repository name and GitHub address
 *   are cleared from the ticket and from every place that copied them as
 *   text: Huddle updates, activity, notifications and timesheet change
 *   requests. Only the tickets this link synced or took over are touched;
 *   tickets are told apart by their own ids, so two repositories' #482 never
 *   mix. The rewrites are in repo-unlink-core.js.
 */
import { MongoInternals } from 'meteor/mongo';

import { RepoLinks, Tickets, rawDb } from './collections';
import { bareNumberOf, postTextWithout, textWithout } from './repo-unlink-core';
import { claimSync } from './repo-sync';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const REDACTED_REPO = 'a repository';

/** Rewrite each matching document's `field` with `rewrite(doc)`; unchanged ones are left alone. */
async function rewriteEach(collection, selector, field, rewrite) {
  const docs = await rawDb().collection(collection).find(selector).toArray();
  for (const doc of docs) {
    const before = field.split('.').reduce((value, key) => value?.[key], doc);
    const after = rewrite(before, doc);
    if (after !== before) {
      await rawDb()
        .collection(collection)
        .updateOne({ _id: doc._id }, { $set: { [field]: after } });
    }
  }
}

async function removeDetailsOf(ticket, fullName) {
  const id = ticket._id.toHexString();
  const name = bareNumberOf(ticket.github);
  // The address first: it holds the repository name, which is also cleared.
  const secrets = [ticket.github, ticket.title, fullName].filter(Boolean);
  const plain = (text) => (typeof text === 'string' ? textWithout(text, secrets, name) : text);

  await Tickets.updateAsync(ticket._id, {
    $set: { title: name, github: '', updatedAt: new Date() },
    $unset: { linkIsIssue: 1, repoLinkId: 1 },
  });
  await rewriteEach(
    'huddlePosts',
    { 'content.text': { $regex: `/app/tickets/${id}\\)` } },
    'content.text',
    (text) => postTextWithout(text, id, name),
  );
  await rawDb()
    .collection('activities')
    .updateMany(
      { 'payload.ticketId': id, 'payload.ticketTitle': { $exists: true } },
      { $set: { 'payload.ticketTitle': name } },
    );
  await rewriteEach('notifications', { 'data.ticketId': id }, 'body', plain);
  await rawDb()
    .collection('notifications')
    .updateMany(
      { 'data.ticketId': id, 'data.ticketTitle': { $exists: true } },
      { $set: { 'data.ticketTitle': name } },
    );
  const entries = await rawDb()
    .collection('workitems')
    .find({ ticketId: id }, { projection: { _id: 1 } })
    .toArray();
  await rewriteEach(
    'timesheetchangerequests',
    {
      $or: [
        { 'payload.ticketId': id },
        { targetId: { $in: entries.map((entry) => entry._id.toHexString()) } },
      ],
    },
    'label',
    plain,
  );
}

/**
 * Unlink `linkId`, keeping or removing its tickets' details. Holds the link's
 * sync claim throughout, so no sync adds a ticket halfway. Returns
 * `{ tickets }`, how many tickets were the link's, or `{ busy: true }` while a
 * sync of it is running.
 */
export async function unlinkRepo(linkId, { removeDetails }) {
  const link = await claimSync(linkId);
  if (!link) return { busy: true };
  const tickets = await Tickets.find(
    { repoLinkId: linkId },
    { fields: { title: 1, github: 1 } },
  ).fetchAsync();
  if (removeDetails) {
    for (const ticket of tickets) await removeDetailsOf(ticket, link.fullName);
    // The paused-sync notice named the repository.
    await rewriteEach('notifications', { 'data.linkId': linkId }, 'body', (body) =>
      textWithout(body, [link.fullName], REDACTED_REPO),
    );
  } else {
    await Tickets.updateAsync(
      { repoLinkId: linkId },
      { $unset: { repoLinkId: 1 } },
      { multi: true },
    );
  }
  await RepoLinks.rawCollection().deleteOne({ _id: new ObjectId(linkId) });
  return { tickets: tickets.length };
}
