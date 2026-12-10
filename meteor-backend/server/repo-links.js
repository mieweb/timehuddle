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
import { Mongo, MongoInternals } from 'meteor/mongo';

import { requireIdentity } from './auth-bridge';
import { DUPLICATE_KEY_ERROR_CODE, RepoLinks, Teams, Tickets, isValidId } from './collections';
import { githubRequest } from './github-client';
import {
  githubAppConfigured,
  githubAppInstallUrl,
  installationFor,
  installedRepos,
} from './github-app';
import { requireOrgOwner } from './organizations';
import { syncLink } from './repo-sync';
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
  const team = isValidId(teamId) ? await Teams.findOneAsync(new Mongo.ObjectID(teamId)) : null;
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

async function publicLinks(orgId) {
  const links = await RepoLinks.find({ orgId }, { sort: { createdAt: 1 } }).fetchAsync();
  const teams = await Teams.find(
    { orgId, isPersonal: { $ne: true } },
    { fields: { name: 1 }, sort: { name: 1 } },
  ).fetchAsync();
  const teamName = new Map(teams.map((team) => [team._id.toHexString(), team.name]));
  return {
    teams: teams.map((team) => ({ id: team._id.toHexString(), name: team.name })),
    links: await Promise.all(
      links.map(async (link) => {
        const id = link._id.toHexString();
        return {
          id,
          teamId: link.teamId,
          teamName: teamName.get(link.teamId) ?? null,
          fullName: link.fullName,
          lastSyncedAt: link.lastSyncedAt ?? null,
          accessRemovedAt: link.accessRemovedAt ?? null,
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
   * Link repository `repoId` to team `teamId` and sync it right away. Checked
   * again here, not only in the list: the caller can read it, and the app is
   * installed on it. Returns `{ link, sync }`.
   */
  async 'repoLinks.create'({ orgId, teamId, repoId } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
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
    const sync = await syncLink(linkId).catch((err) => {
      console.error('[repo-links] first sync failed:', err?.message ?? err);
      return { failed: true };
    });
    const { links } = await publicLinks(orgId);
    return { link: links.find((link) => link.id === linkId), sync };
  },

  /** Sync one of the org's links now. Returns what `syncLink` did. */
  async 'repoLinks.syncNow'({ orgId, linkId } = {}) {
    const { userId } = await requireIdentity(this);
    await requireOrgOwner(orgId, userId, OWNERS_ONLY);
    const link = isValidId(linkId)
      ? await RepoLinks.rawCollection().findOne({ _id: new ObjectId(linkId), orgId })
      : null;
    if (!link) throw new Meteor.Error('not-found', 'That repository isn’t linked here.');
    return syncLink(linkId);
  },
});
