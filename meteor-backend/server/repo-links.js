/**
 * Linking a GitHub repository to a team (#939).
 *
 * A repo's owner installs TimeHuddle's GitHub App on it, which only makes it
 * available. An owner of the TimeHuddle organization then links it to one of
 * the organization's teams, and its open issues are kept as that team's
 * tickets (repo-sync.js). Linking the same repo to another team is a link of
 * its own.
 *
 * Only an org owner links, and only a repo they can read on GitHub themselves,
 * with their own connection (Settings → Sources): installing the app on a repo
 * must not let the owner of some other organization on this server link it.
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';

import { requireIdentity } from './auth-bridge';
import {
  DUPLICATE_KEY_ERROR_CODE,
  RepoLinks,
  Teams,
  Tickets,
  idOf,
  isValidId,
} from './collections';
import { githubRequest } from './github-client';
import {
  githubAppConfigured,
  githubAppInstallUrl,
  installationFor,
  installedRepos,
} from './github-app';
import { findTeam } from './notify-core';
import { requireOrgOwner } from './organizations';
import { syncLink } from './repo-sync';
import { unlinkRepo } from './repo-unlink';
import { githubRepoIds } from './sources/github-hooks';
import { driverFor } from './sources/registry';

const { ObjectId } = MongoInternals.NpmModules.mongodb.module;
const OWNERS_ONLY = 'Only an organization owner can link GitHub repositories';

Meteor.startup(async () => {
  try {
    await RepoLinks.createIndexAsync(
      { teamId: 1, repoId: 1 },
      { unique: true, name: 'unique_repo_link_team_repo' },
    );
    await RepoLinks.createIndexAsync({ orgId: 1 }, { name: 'repo_links_org' });
    // The sync looks tickets up by their GitHub address within a team.
    await Tickets.createIndexAsync(
      { teamId: 1, github: 1 },
      { name: 'tickets_team_github', partialFilterExpression: { github: { $type: 'string' } } },
    );
  } catch (error) {
    console.error('[repo-links] failed to create indexes:', error);
  }
});

function notSetUp() {
  return new Meteor.Error(
    'not-configured',
    'GitHub repositories are not set up on this TimeHuddle.',
  );
}

/** The org's shared team `teamId`; personal teams and other orgs' teams are refused. */
async function requireOrgTeam(orgId, teamId) {
  const team = await findTeam(teamId);
  if (!team || team.orgId !== orgId || team.isPersonal) {
    throw new Meteor.Error('not-found', 'Pick one of this organization’s teams.');
  }
  return team;
}

/** The repository `repoId` as the caller's own GitHub connection reads it, or a refusal. */
async function readableRepo(userId, repoId) {
  try {
    const repo = await githubRequest(`/repositories/${repoId}`, userId);
    if (repo?.id === repoId && repo.full_name) return repo;
  } catch (err) {
    if (err?.status === 401) {
      throw new Meteor.Error('not-connected', 'Connect GitHub in Settings → Sources first.');
    }
    if (err?.status !== 404 && err?.status !== 403) throw err;
  }
  throw new Meteor.Error('forbidden', 'Your GitHub account can’t read that repository.');
}

/** Refused unless the owner saw who will see the issues (Settings' warning) and agreed. */
function requireConfirmed(confirmed) {
  if (confirmed !== true) {
    throw new Meteor.Error(
      'confirmation-required',
      'Confirm that the team may see this repository’s issue titles, numbers and links.',
    );
  }
}

/** Sync `linkId` right after the owner agreed to share it; a failure is reported, not thrown. */
function firstSync(linkId) {
  return syncLink(linkId).catch((err) => {
    console.error('[repo-links] first sync failed:', err?.message ?? err);
    return { failed: true };
  });
}

/** Link `linkId`, if it belongs to org `orgId`. */
async function requireOrgLink(orgId, linkId) {
  const link = isValidId(linkId)
    ? await RepoLinks.rawCollection().findOne({ _id: new ObjectId(linkId), orgId })
    : null;
  if (!link) throw new Meteor.Error('not-found', 'That repository isn’t linked here.');
  return link;
}

async function publicLinks(orgId) {
  const links = await RepoLinks.find({ orgId }, { sort: { createdAt: 1 } }).fetchAsync();
  const teams = await Teams.find(
    { orgId, isPersonal: { $ne: true } },
    { fields: { name: 1 }, sort: { name: 1 } },
  ).fetchAsync();
  const teamName = new Map(teams.map((team) => [idOf(team), team.name]));
  return {
    teams: teams.map((team) => ({ id: idOf(team), name: team.name })),
    links: await Promise.all(
      links.map(async (link) => {
        const id = link._id.toHexString();
        return {
          id,
          teamId: link.teamId,
          teamName: teamName.get(link.teamId) ?? null,
          fullName: link.fullName,
          // Unknown on a link saved before it was recorded: warned about as private.
          isPrivate: link.isPrivate ?? null,
          lastSyncedAt: link.lastSyncedAt ?? null,
          accessRemovedAt: link.accessRemovedAt ?? null,
          madePrivateAt: link.madePrivateAt ?? null,
          unlinkingSince: link.unlinkingSince ?? null,
          ticketCount: await Tickets.find({
            repoLinkId: id,
            status: { $ne: 'deleted' },
          }).countAsync(),
        };
      }),
    ),
  };
}

Meteor.methods({
  /**
   * The org's linked repositories and its teams, for Settings → Organization.
   * Org owners only. `configured` says whether this server has a GitHub App.
   */
  async 'repoLinks.list'({ orgId } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    return {
      configured: githubAppConfigured(),
      installUrl: githubAppInstallUrl(),
      ...(await publicLinks(orgId)),
    };
  },

  /**
   * The repositories the caller may link: the app is installed on them, and
   * the caller's own GitHub connection can read them. `{ id, fullName, private }`.
   */
  async 'repoLinks.available'({ orgId } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    if (!githubAppConfigured()) throw notSetUp();
    const driver = driverFor('github');
    let readable;
    try {
      const session = await driver.open(userId);
      readable = await githubRepoIds({ request: session.request, userId });
    } catch (err) {
      throw err instanceof Meteor.Error ? err : driver.toError(err);
    }
    const installed = await installedRepos();
    return installed
      .filter((repo) => !repo.private || readable.has(repo.id))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  },

  /**
   * Link repository `repoId` to team `teamId` and sync it right away, once
   * the owner `confirmed` the team may see its issues. Checked
   * again here, not only in the list: the caller can read it, and the app is
   * installed on it. Returns `{ link, sync }`.
   */
  async 'repoLinks.create'({ orgId, teamId, repoId, confirmed, warnedPrivate } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    requireConfirmed(confirmed);
    if (!githubAppConfigured()) throw notSetUp();
    await requireOrgTeam(orgId, teamId);
    if (!Number.isSafeInteger(repoId) || repoId <= 0) {
      throw new Meteor.Error('validation-error', 'repoId must be a GitHub repository id');
    }
    const repo = await readableRepo(userId, repoId);
    const installation = await installationFor(repo.full_name);
    if (!installation) {
      throw new Meteor.Error(
        'not-installed',
        `The TimeHuddle GitHub App isn’t installed on ${repo.full_name}. Its owner installs it on GitHub first.`,
      );
    }
    let insertedId;
    try {
      insertedId = await RepoLinks.insertAsync({
        orgId,
        teamId,
        repoId,
        fullName: repo.full_name,
        // Private only if the owner saw the private warning: one who saw the
        // public wording (the repo went private while Settings was open) agreed
        // to share a public repo, so sync holds it until an owner confirms.
        isPrivate: Boolean(repo.private) && warnedPrivate === true,
        installationId: installation.id,
        createdBy: userId,
        createdAt: new Date(),
      });
    } catch (err) {
      if (err?.code === DUPLICATE_KEY_ERROR_CODE) {
        throw new Meteor.Error('conflict', `${repo.full_name} is already linked to that team.`);
      }
      throw err;
    }
    const linkId = insertedId.toHexString();
    const sync = await firstSync(linkId);
    const { links } = await publicLinks(orgId);
    return { link: links.find((link) => link.id === linkId), sync };
  },

  /**
   * Resume a link held because its repository became private on GitHub,
   * once an owner who can read it now, with their own connection, `confirmed`
   * the team may see its issues. Returns what the sync then did.
   */
  async 'repoLinks.confirmPrivate'({ orgId, linkId, confirmed } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    requireConfirmed(confirmed);
    if (!githubAppConfigured()) throw notSetUp();
    const link = await requireOrgLink(orgId, linkId);
    const repo = await readableRepo(userId, link.repoId);
    await RepoLinks.rawCollection().updateOne(
      { _id: link._id },
      { $set: { isPrivate: Boolean(repo.private) }, $unset: { madePrivateAt: 1 } },
    );
    return firstSync(linkId);
  },

  /**
   * Unlink one of the org's links. Sync stops either way; `removeDetails`
   * also clears its tickets' titles, repository and address, leaving each
   * called by its issue number. Returns `{ tickets }`, or `{ busy: true }`
   * while it is syncing.
   */
  async 'repoLinks.remove'({ orgId, linkId, removeDetails } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    if (typeof removeDetails !== 'boolean') {
      throw new Meteor.Error('validation-error', 'removeDetails must be true or false');
    }
    await requireOrgLink(orgId, linkId);
    return unlinkRepo(linkId, { removeDetails });
  },

  /** Sync one of the org's links now. Returns what `syncLink` did. */
  async 'repoLinks.syncNow'({ orgId, linkId } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    await requireOrgLink(orgId, linkId);
    return syncLink(linkId);
  },
});
