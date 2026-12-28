/**
 * Syncing a linked GitHub repository into its team's tickets (#939).
 *
 * Read through the GitHub App's installation, not any member's connection, so
 * the team sees the repo's open issues whether or not they connected GitHub.
 * The rules for what changes are in repo-sync-core.js.
 *
 * When GitHub stops giving the app the repository (the app was removed from it
 * or uninstalled, or the repo was deleted), sync pauses: nothing is deleted or
 * changed, the link is marked `accessRemovedAt`, and the org's owners are told
 * once. They decide what happens to the tickets. Reinstalling the app on the
 * repository resumes it at the next sync.
 *
 * A repository linked while public that GitHub now says is private is held
 * the same way (`madePrivateAt`): nothing more is copied until an org owner
 * who can read it confirms the team may see it (`repoLinks.confirmPrivate`),
 * since the owner who linked it agreed to share a public repository.
 *
 * A link being unlinked (`unlinkingSince`, repo-unlink.js) is never synced.
 */
import { MongoInternals } from 'meteor/mongo';

import { RepoLinks, Tickets, rawDb } from './collections';
import { GITHUB_HOST } from './github-client';
import { githubAppConfigured, installationFor, repoRequest } from './github-app';
import { createNotification, findTeam } from './notify-core';
import { carryLockId, withCarryLock } from './ticket-carry-core';
import { insertTicket } from './tickets';
import { isOrgOwner } from './organizations';
import { openIssuesOf, ownedElsewhere, planSync } from './repo-sync-core';

/**
 * At most this many pages of 100 open issues and PRs are read, newest first.
 * Older open issues past them are not synced.
 */
const MAX_ISSUE_PAGES = 10;
/** A sync left marked longer than this crashed, and another may start. */
const SYNC_STALE_MS = 10 * 60 * 1000;
/** GitHub's answers when the installation, or the repo within it, is gone. */
const ACCESS_GONE = new Set([401, 403, 404, 422]);
/** A rate-limited 403 means "wait", not "gone". */
const accessGone = (err) => ACCESS_GONE.has(err?.status) && !err?.rateLimited;

const SETTINGS_URL = '/app/settings?section=organization';
const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const links = () => RepoLinks.rawCollection();

/** The org's owners now: a blocked owner keeps their membership row, so is checked out. */
async function ownerIdsOf(orgId) {
  const rows = await rawDb()
    .collection('org_members')
    .find({ orgId, role: 'owner' }, { projection: { userId: 1 } })
    .toArray();
  const owners = [];
  for (const { userId } of rows) {
    if (await isOrgOwner(orgId, userId)) owners.push(userId);
  }
  return owners;
}

/**
 * Mark the link with `field` (now) and tell the owners `body(teamName)`, once:
 * a link already marked stays quiet.
 */
async function holdLink(link, field, body) {
  const { modifiedCount } = await links().updateOne(
    { _id: link._id, [field]: { $exists: false } },
    { $set: { [field]: new Date() } },
  );
  if (!modifiedCount) return;
  const team = await findTeam(link.teamId);
  for (const userId of await ownerIdsOf(link.orgId)) {
    await createNotification({
      userId,
      title: 'GitHub repository',
      body: body(team?.name ?? 'the team'),
      data: {
        type: 'repo-link-paused',
        orgId: link.orgId,
        teamId: link.teamId,
        linkId: link._id.toHexString(),
        url: `${SETTINGS_URL}&org=${encodeURIComponent(link.orgId)}`,
      },
    }).catch((err) => console.error('[repo-sync] notice failed:', err));
  }
}

async function pauseLink(link) {
  await holdLink(
    link,
    'accessRemovedAt',
    (team) =>
      `TimeHuddle can no longer read ${link.fullName} on GitHub. Its tickets in ` +
      `${team} stay as they are until you decide what to do with them.`,
  );
  return { paused: true };
}

async function holdNowPrivate(link) {
  await holdLink(
    link,
    'madePrivateAt',
    (team) =>
      `${link.fullName} is now private on GitHub, so its issues stop syncing to ${team}. ` +
      `An organization owner who can read it confirms in Settings before ${team} sees more of them.`,
  );
  return { madePrivate: true };
}

/**
 * The repository as GitHub gives it to the app now, and the installation that
 * gave it, or null when none does. The stored installation is tried first; a
 * reinstall makes a new one, found by the repository's name.
 */
async function reachRepo(link) {
  const read = (installationId) =>
    repoRequest({ installationId, repoId: link.repoId }, `/repositories/${link.repoId}`);
  try {
    return { repo: await read(link.installationId), installationId: link.installationId };
  } catch (err) {
    if (!accessGone(err)) throw err;
  }
  const installation = await installationFor(link.fullName);
  if (!installation || installation.id === link.installationId) return null;
  try {
    return { repo: await read(installation.id), installationId: installation.id };
  } catch (err) {
    if (accessGone(err)) return null;
    throw err;
  }
}

async function openIssues(access) {
  const items = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
    const batch =
      (await repoRequest(
        { installationId: access.installationId, repoId: access.repo.id },
        `/repos/${access.repo.full_name}/issues?state=open&per_page=100&page=${page}`,
      )) ?? [];
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return openIssuesOf(items);
}

/** The team's live tickets displayed as any of `issues`, oldest first. */
function ticketsFor(teamId, issues) {
  return Tickets.find(
    {
      teamId,
      github: { $in: issues.map((issue) => issue.url) },
      linkIsIssue: { $ne: false },
      status: { $ne: 'deleted' },
    },
    { sort: { createdAt: 1 }, fields: { github: 1, title: 1, repoLinkId: 1, repoIssueUrl: 1 } },
  ).fetchAsync();
}

/**
 * The issue's ticket, made under the same lock a member's "add from search"
 * takes, so the two never make one each.
 */
async function createTicket(link, linkId, fullName, issue) {
  const ref = `${GITHUB_HOST}:${fullName}:${issue.number}`;
  await withCarryLock(
    rawDb().collection('carry_locks'),
    carryLockId(link.teamId, ref),
    async () => {
      const existing = (await ticketsFor(link.teamId, [issue])).find(
        (ticket) => !ownedElsewhere(ticket, linkId),
      );
      if (existing) {
        await Tickets.updateAsync(existing._id, {
          $set: { repoLinkId: linkId, repoIssueUrl: issue.url },
        });
        return;
      }
      await insertTicket(
        link.createdBy,
        { teamId: link.teamId, orgId: link.orgId },
        {
          title: issue.title,
          github: issue.url,
          linkIsIssue: true,
          assignedTo: [],
          repoLinkId: linkId,
          repoIssueUrl: issue.url,
        },
        { addToBoard: false, announce: false },
      );
    },
  );
}

/**
 * Mark link `linkId` as syncing and return it, or null while another sync (or
 * an unlink) holds it. A claim older than SYNC_STALE_MS crashed and is taken
 * over. With `unlink`, it is also marked as unlinking, for good: a sync never
 * claims a link marked so, only another unlink does.
 */
export async function claimSync(linkId, { unlink = false } = {}) {
  const now = new Date();
  return links().findOneAndUpdate(
    {
      _id: new ObjectId(linkId),
      ...(unlink ? {} : { unlinkingSince: { $exists: false } }),
      $or: [
        { syncingSince: { $exists: false } },
        { syncingSince: { $lt: new Date(now.getTime() - SYNC_STALE_MS) } },
      ],
    },
    { $set: { syncingSince: now, ...(unlink ? { unlinkingSince: now } : {}) } },
  );
}

/**
 * Bring one link's tickets in step with the repo's open issues. Returns
 * `{ created, updated }`, `{ paused: true }` when GitHub no longer gives the app
 * the repository, or `{ busy: true }` when another sync of it is running.
 */
export async function syncLink(linkId) {
  const link = await claimSync(linkId);
  if (!link) return { busy: true };
  try {
    // A deleted team's link stays until an owner unlinks it, but never syncs.
    const team = await findTeam(link.teamId);
    if (!team || team.orgId !== link.orgId) return { teamGone: true };
    const access = await reachRepo(link);
    if (!access) return await pauseLink(link);
    if (access.repo.private && link.isPrivate === false) return await holdNowPrivate(link);
    const issues = await openIssues(access);
    const plan = planSync(issues, await ticketsFor(link.teamId, issues), linkId);
    for (const issue of plan.create) {
      await createTicket(link, linkId, access.repo.full_name, issue);
    }
    for (const { ticketId, url } of plan.adopt) {
      await Tickets.updateAsync(ticketId, { $set: { repoLinkId: linkId, repoIssueUrl: url } });
    }
    for (const { ticketId, title } of plan.retitle) {
      await Tickets.updateAsync(ticketId, { $set: { title, updatedAt: new Date() } });
    }
    await links().updateOne(
      { _id: link._id },
      {
        $set: {
          lastSyncedAt: new Date(),
          installationId: access.installationId,
          fullName: access.repo.full_name,
          isPrivate: Boolean(access.repo.private),
        },
        $unset: { accessRemovedAt: 1, madePrivateAt: 1 },
      },
    );
    return { created: plan.create.length, updated: plan.retitle.length };
  } finally {
    await links().updateOne({ _id: link._id }, { $unset: { syncingSince: 1 } });
  }
}

/** Sync every link, paused ones included, so a reinstalled app is noticed. One failing doesn't stop the rest. */
export async function syncAllLinks() {
  if (!githubAppConfigured()) return;
  const all = await links()
    .find({}, { projection: { _id: 1 } })
    .toArray();
  for (const { _id } of all) {
    await syncLink(_id.toHexString()).catch((err) =>
      console.error(`[repo-sync] link ${_id.toHexString()} failed:`, err?.message ?? err),
    );
  }
}
