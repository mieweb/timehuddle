/**
 * Linking GitHub repositories to teams (#939) — wormhole REST integration tests.
 *
 * Focus: who may list, link and sync. Only an owner of the organization that
 * contains the team: not a team admin, not a member, not the owner of another
 * organization, not a blocked owner. These checks come before anything is
 * asked of GitHub, so they need no GitHub; the backend needs a GitHub App
 * configured (any GITHUB_APP_ID and private key will do).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ObjectId, closeDb, createUserAndGetJwt, getDb, purgeUser, wormhole } from './helpers';

const OWNER = { name: 'Repo Owner', email: 'wh-repo-owner@test.dev', password: 'Password1!' };
const ADMIN = { name: 'Repo Team Admin', email: 'wh-repo-admin@test.dev', password: 'Password1!' };
const OTHER = { name: 'Other Org Owner', email: 'wh-repo-other@test.dev', password: 'Password1!' };

const orgId = new ObjectId().toHexString();
const otherOrgId = new ObjectId().toHexString();
const jwt: Record<string, string> = {};
const id: Record<string, string> = {};
let teamId: string;
let personalTeamId: string;
let otherTeamId: string;

async function addOrg(_id: string, owner: string) {
  const db = await getDb();
  const now = new Date();
  await db.collection('organizations').insertOne({
    _id: new ObjectId(_id),
    name: `Repo Links ${_id}`,
    slug: `repo-links-${_id}`,
    owners: [owner],
    admins: [],
    settings: {},
    settingsLocks: {},
    createdAt: now,
    updatedAt: now,
  });
  await db.collection('org_members').insertOne({
    _id: new ObjectId(),
    orgId: _id,
    userId: owner,
    role: 'owner',
    auto: false,
    createdAt: now,
    updatedAt: now,
  });
}

async function addTeam(
  inOrg: string,
  fields: { members: string[]; admins: string[]; isPersonal?: boolean },
) {
  const db = await getDb();
  const _id = new ObjectId();
  await db.collection('teams').insertOne({
    _id,
    orgId: inOrg,
    parentTeamId: null,
    name: `Team ${_id.toHexString().slice(-4)}`,
    code: `RL${_id.toHexString().slice(-6).toUpperCase()}`,
    isPersonal: false,
    createdAt: new Date(),
    ...fields,
  });
  return _id.toHexString();
}

beforeAll(async () => {
  await Promise.all([OWNER, ADMIN, OTHER].map((user) => purgeUser(user.email)));
  const [owner, admin, other] = await Promise.all(
    [OWNER, ADMIN, OTHER].map((user) => createUserAndGetJwt(user)),
  );
  Object.assign(jwt, { owner: owner.jwt, admin: admin.jwt, other: other.jwt });
  Object.assign(id, { owner: owner.userId, admin: admin.userId, other: other.userId });
  await addOrg(orgId, id.owner);
  await addOrg(otherOrgId, id.other);
  const db = await getDb();
  await db.collection('org_members').insertOne({
    _id: new ObjectId(),
    orgId,
    userId: id.admin,
    role: 'member',
    auto: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  teamId = await addTeam(orgId, { members: [id.owner, id.admin], admins: [id.owner, id.admin] });
  personalTeamId = await addTeam(orgId, {
    members: [id.owner],
    admins: [id.owner],
    isPersonal: true,
  });
  otherTeamId = await addTeam(otherOrgId, { members: [id.other], admins: [id.other] });
}, 30000);

afterAll(async () => {
  const db = await getDb();
  await db.collection('teams').deleteMany({ orgId: { $in: [orgId, otherOrgId] } });
  await db.collection('repo_links').deleteMany({ orgId: { $in: [orgId, otherOrgId] } });
  await db
    .collection('organizations')
    .deleteMany({ _id: { $in: [new ObjectId(orgId), new ObjectId(otherOrgId)] } });
  await db.collection('org_members').deleteMany({ orgId: { $in: [orgId, otherOrgId] } });
  await Promise.all([OWNER, ADMIN, OTHER].map((user) => purgeUser(user.email)));
  await closeDb();
});

beforeEach(async () => {
  const db = await getDb();
  await db.collection('users').updateOne({ _id: id.owner as never }, { $unset: { blocked: '' } });
  await db.collection('repo_links').deleteMany({ orgId: { $in: [orgId, otherOrgId] } });
});

const create = (who: string, fields: Record<string, unknown>) =>
  wormhole('repoLinks.create', { orgId, teamId, repoId: 42, ...fields }, jwt[who]);

describe('who may see linked repositories', () => {
  it('is the org owner, and the server says it has a GitHub App', async () => {
    const res = await wormhole<{ configured: boolean; links: unknown[]; teams: { id: string }[] }>(
      'repoLinks.list',
      { orgId },
      jwt.owner,
    );
    expect(res.ok).toBe(true);
    expect(res.result.configured).toBe(true);
    expect(res.result.links).toEqual([]);
    // Shared teams only: a personal team can't have a repository.
    expect(res.result.teams.map((team) => team.id)).toEqual([teamId]);
  });

  it('is not a team admin who does not own the org', async () => {
    const res = await wormhole('repoLinks.list', { orgId }, jwt.admin);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Only an organization owner/);
  });

  it('is not the owner of another organization', async () => {
    const res = await wormhole('repoLinks.list', { orgId }, jwt.other);
    expect(res.ok).toBe(false);
  });

  it('is not an owner blocked from the org', async () => {
    const db = await getDb();
    await db
      .collection('users')
      .updateOne({ _id: id.owner as never }, { $set: { blocked: [{ orgId }] } });
    const res = await wormhole('repoLinks.list', { orgId }, jwt.owner);
    expect(res.ok).toBe(false);
  });
});

describe('who may link a repository', () => {
  it('refuses a team admin and another org’s owner, before asking GitHub', async () => {
    for (const who of ['admin', 'other']) {
      const res = await create(who, {});
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Only an organization owner/);
    }
  });

  it('refuses a personal team, or another organization’s team', async () => {
    for (const team of [personalTeamId, otherTeamId]) {
      const res = await create('owner', { teamId: team });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/this organization’s teams/);
    }
  });

  it('needs the owner’s own GitHub connection to read the repository', async () => {
    const res = await create('owner', {});
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Connect GitHub/);
    const db = await getDb();
    expect(await db.collection('repo_links').countDocuments({ orgId })).toBe(0);
  });

  it('refuses a repository id that isn’t one', async () => {
    const res = await create('owner', { repoId: 'acme/payroll' });
    expect(res.ok).toBe(false);
  });
});

describe('who may sync a link', () => {
  it('is only an owner of the org the link belongs to', async () => {
    const db = await getDb();
    const { insertedId } = await db.collection('repo_links').insertOne({
      orgId: otherOrgId,
      teamId: otherTeamId,
      repoId: 7,
      fullName: 'acme/other',
      installationId: 1,
      createdBy: id.other,
      createdAt: new Date(),
    });
    const linkId = insertedId.toHexString();
    // The owner of this org can't reach a link in another org through it.
    const viaOwnOrg = await wormhole('repoLinks.syncNow', { orgId, linkId }, jwt.owner);
    expect(viaOwnOrg.ok).toBe(false);
    expect(viaOwnOrg.error).toMatch(/isn’t linked here/);
    const viaOtherOrg = await wormhole(
      'repoLinks.syncNow',
      { orgId: otherOrgId, linkId },
      jwt.owner,
    );
    expect(viaOtherOrg.ok).toBe(false);
    expect(viaOtherOrg.error).toMatch(/Only an organization owner/);
  });
});
