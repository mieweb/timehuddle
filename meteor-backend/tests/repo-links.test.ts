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
  wormhole('repoLinks.create', { orgId, teamId, repoId: 42, confirmed: true, ...fields }, jwt[who]);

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

describe('a team with a legacy string id', () => {
  it('is listed with the others, and can be picked to link to', async () => {
    const db = await getDb();
    const legacyId = `Legacy${Date.now()}`;
    await db.collection('teams').insertOne({
      _id: legacyId as never,
      orgId,
      name: 'Legacy team',
      isPersonal: false,
      members: [id.owner],
      admins: [id.owner],
      createdAt: new Date(),
    });
    try {
      const res = await wormhole<{ teams: { id: string }[] }>(
        'repoLinks.list',
        { orgId },
        jwt.owner,
      );
      expect(res.ok).toBe(true);
      expect(res.result.teams.map((team) => team.id).sort()).toEqual([legacyId, teamId].sort());
      // Past the team check, the owner's GitHub connection is asked for.
      const linked = await create('owner', { teamId: legacyId });
      expect(linked.error).not.toMatch(/Pick one of this organization/);
      expect(linked.error).toMatch(/Connect GitHub/);
    } finally {
      await db.collection('teams').deleteOne({ _id: legacyId as never });
    }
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

  it('needs the owner to confirm who will see the issues', async () => {
    const res = await create('owner', { confirmed: undefined });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Confirm that the team may see/);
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

describe('unlinking', () => {
  const remove = (who: string, linkId: string, removeDetails: unknown) =>
    wormhole<{ tickets: number }>('repoLinks.remove', { orgId, linkId, removeDetails }, jwt[who]);

  /** A link with one synced ticket for issue #482, plus copies of its title in other records. */
  async function seedLink(repo: string, title: string) {
    const db = await getDb();
    const { insertedId: link } = await db.collection('repo_links').insertOne({
      orgId,
      teamId,
      repoId: Math.floor(Math.random() * 1e9),
      fullName: repo,
      installationId: 1,
      createdBy: id.owner,
      createdAt: new Date(),
    });
    const linkId = link.toHexString();
    const ticket = new ObjectId();
    const ticketId = ticket.toHexString();
    const url = `https://github.com/${repo}/issues/482`;
    await db.collection('tickets').insertOne({
      _id: ticket,
      teamId,
      number: 1,
      title,
      github: url,
      linkIsIssue: true,
      repoLinkId: linkId,
      repoIssueUrl: url,
      status: 'open',
      createdBy: id.owner,
      createdAt: new Date(),
    });
    const entry = new ObjectId();
    await db
      .collection('workitems')
      .insertOne({ _id: entry, userId: id.owner, ticketId, date: '2026-12-10' });
    await db.collection('huddlePosts').insertOne({
      _id: new ObjectId(),
      teamId,
      userId: id.owner,
      content: {
        text: `*Worked 2h on [payroll-482: ${title}](/app/tickets/${ticketId})*`,
        mentions: [],
      },
      createdAt: new Date(),
    });
    await db.collection('activities').insertOne({
      _id: new ObjectId(),
      teamId,
      type: 'ticket.updated',
      payload: { ticketId, ticketTitle: title, teamId },
      occurredAt: new Date(),
    });
    await db.collection('notifications').insertOne({
      _id: new ObjectId(),
      userId: id.owner,
      title: 'Huddle',
      body: `Ada assigned you "${title}"`,
      data: { type: 'ticket-assigned', ticketId, ticketTitle: title, teamId },
      read: false,
      createdAt: new Date(),
    });
    await db.collection('timesheetchangerequests').insertOne({
      _id: new ObjectId(),
      teamId,
      userId: id.owner,
      kind: 'timer',
      action: 'update',
      targetId: entry.toHexString(),
      baseline: { ticketId },
      payload: { note: 'moved' },
      label: `${title} — 2026-12-10`,
      status: 'pending',
    });
    return { linkId, ticket, ticketId, entryId: entry.toHexString() };
  }

  async function cleanUp() {
    const db = await getDb();
    for (const name of ['tickets', 'huddlePosts', 'activities', 'timesheetchangerequests']) {
      await db.collection(name).deleteMany({ teamId });
    }
    await db.collection('workitems').deleteMany({ userId: id.owner });
    await db.collection('notifications').deleteMany({ userId: id.owner });
  }

  beforeEach(cleanUp);
  afterAll(cleanUp);

  it('is for org owners only', async () => {
    const { linkId } = await seedLink('acme/payroll', 'Fix payroll export');
    const res = await remove('admin', linkId, false);
    expect(res.ok).toBe(false);
    const db = await getDb();
    expect(await db.collection('repo_links').countDocuments({ _id: new ObjectId(linkId) })).toBe(1);
  });

  it('keeping details stops sync and leaves the ticket as it is', async () => {
    const { linkId, ticket } = await seedLink('acme/payroll', 'Fix payroll export');
    const res = await remove('owner', linkId, false);
    expect(res.ok).toBe(true);
    expect(res.result.tickets).toBe(1);
    const db = await getDb();
    expect(await db.collection('repo_links').countDocuments({ _id: new ObjectId(linkId) })).toBe(0);
    const kept = await db.collection('tickets').findOne({ _id: ticket });
    expect(kept).toMatchObject({
      title: 'Fix payroll export',
      github: 'https://github.com/acme/payroll/issues/482',
    });
    expect(kept?.repoLinkId).toBeUndefined();
  });

  it('removing details leaves only #482 everywhere, for that link’s ticket only', async () => {
    const gone = await seedLink('acme/payroll', 'Fix payroll export');
    const other = await seedLink('acme/billing', 'Billing stays');
    const res = await remove('owner', gone.linkId, true);
    expect(res.ok).toBe(true);
    const db = await getDb();

    const ticket = await db.collection('tickets').findOne({ _id: gone.ticket });
    expect(ticket).toMatchObject({ title: '#482', github: '' });
    expect(ticket?.linkIsIssue).toBeUndefined();
    const post = await db
      .collection('huddlePosts')
      .findOne({ 'content.text': { $regex: gone.ticketId } });
    expect(post?.content.text).toBe(`*Worked 2h on [#482](/app/tickets/${gone.ticketId})*`);
    const activity = await db
      .collection('activities')
      .findOne({ 'payload.ticketId': gone.ticketId });
    expect(activity?.payload.ticketTitle).toBe('#482');
    const notice = await db.collection('notifications').findOne({ 'data.ticketId': gone.ticketId });
    expect(notice).toMatchObject({
      body: 'Ada assigned you "#482"',
      data: { ticketTitle: '#482' },
    });
    const request = await db
      .collection('timesheetchangerequests')
      .findOne({ targetId: gone.entryId });
    expect(request?.label).toBe('#482 — 2026-12-10');

    // The other repository's #482 is untouched.
    const untouched = await db.collection('tickets').findOne({ _id: other.ticket });
    expect(untouched).toMatchObject({ title: 'Billing stays', repoLinkId: other.linkId });
    const otherPost = await db
      .collection('huddlePosts')
      .findOne({ 'content.text': { $regex: other.ticketId } });
    expect(otherPost?.content.text).toContain('Billing stays');
  });

  it('removing details also clears it from edited updates’ earlier versions', async () => {
    const { linkId, ticketId } = await seedLink('acme/payroll', 'Fix payroll export');
    const db = await getDb();
    const linked = `*Worked 2h on [payroll-482: Fix payroll export](/app/tickets/${ticketId})*`;
    const sent = new Date(Date.now() - 60_000);
    // Its current text no longer names the ticket: only its history does.
    const { insertedId } = await db.collection('huddlePosts').insertOne({
      teamId,
      userId: id.owner,
      content: { text: 'Took the ticket off', mentions: [] },
      revisions: [
        { text: linked, time: sent },
        { text: 'Unrelated wording', time: new Date(sent.getTime() + 1000) },
      ],
      createdAt: sent,
      updatedAt: new Date(),
    });
    expect((await remove('owner', linkId, true)).ok).toBe(true);
    const post = await db.collection('huddlePosts').findOne({ _id: insertedId });
    expect(post?.revisions).toEqual([
      { text: `*Worked 2h on [#482](/app/tickets/${ticketId})*`, time: sent },
      { text: 'Unrelated wording', time: new Date(sent.getTime() + 1000) },
    ]);
  });

  it('removing details also clears a title GitHub renamed since it was copied', async () => {
    const { linkId, ticketId, entryId } = await seedLink('acme/payroll', 'Old payroll name');
    const db = await getDb();
    // Sync renamed the ticket after the copies were written.
    await db
      .collection('tickets')
      .updateOne({ repoLinkId: linkId }, { $set: { title: 'New payroll name' } });
    // A deletion request, approved: its entry is gone and only the ticket id names it.
    await db.collection('workitems').deleteOne({ _id: new ObjectId(entryId) });
    await db
      .collection('timesheetchangerequests')
      .updateOne(
        { targetId: entryId },
        {
          $set: { action: 'delete', payload: { notifyAdmins: true, ticketId }, status: 'approved' },
        },
      );

    expect((await remove('owner', linkId, true)).ok).toBe(true);
    const notice = await db.collection('notifications').findOne({ 'data.ticketId': ticketId });
    expect(notice?.body).toBe('Ada assigned you "#482"');
    const request = await db.collection('timesheetchangerequests').findOne({ targetId: entryId });
    expect(request?.label).toBe('#482 — 2026-12-10');
  });

  it('leaves a moved entry’s request to the ticket it was moved from', async () => {
    const from = await seedLink('acme/payroll', 'Moved from here');
    const to = await seedLink('acme/billing', 'Moved to here');
    const db = await getDb();
    // Asked on `from`'s entry, moving it to `to`.
    await db
      .collection('timesheetchangerequests')
      .updateOne({ targetId: from.entryId }, { $set: { 'payload.ticketId': to.ticketId } });

    expect((await remove('owner', to.linkId, true)).ok).toBe(true);
    const request = await db
      .collection('timesheetchangerequests')
      .findOne({ targetId: from.entryId });
    expect(request?.label).toBe('Moved from here — 2026-12-10');
  });

  it('still clears the copies of a ticket whose link a member replaced, and keeps the new link', async () => {
    const { linkId, ticket, ticketId } = await seedLink('acme/payroll', 'Fix payroll export');
    const db = await getDb();
    // Through the ticket's Link editor: the sync no longer shows it as the issue.
    const edited = await wormhole(
      'tickets.update',
      { ticketId, github: 'https://example.com/elsewhere', linkIsIssue: false },
      jwt.owner,
    );
    expect(edited.ok).toBe(true);
    expect((await db.collection('tickets').findOne({ _id: ticket }))?.repoLinkId).toBe(linkId);

    expect((await remove('owner', linkId, true)).ok).toBe(true);
    const kept = await db.collection('tickets').findOne({ _id: ticket });
    expect(kept).toMatchObject({ title: '#482', github: 'https://example.com/elsewhere' });
    expect(kept?.repoLinkId).toBeUndefined();
    expect(kept?.repoIssueUrl).toBeUndefined();
    const post = await db
      .collection('huddlePosts')
      .findOne({ 'content.text': { $regex: ticketId } });
    expect(post?.content.text).toBe(`*Worked 2h on [#482](/app/tickets/${ticketId})*`);
    const notice = await db.collection('notifications').findOne({ 'data.ticketId': ticketId });
    expect(notice?.body).toBe('Ada assigned you "#482"');
  });

  it('two unlinks at once both clear their titles from an update naming both', async () => {
    const payroll = await seedLink('acme/payroll', 'Payroll secret');
    const billing = await seedLink('acme/billing', 'Billing secret');
    const db = await getDb();
    const { insertedId } = await db.collection('huddlePosts').insertOne({
      teamId,
      userId: id.owner,
      content: {
        text:
          `*Worked on [payroll-482: Payroll secret](/app/tickets/${payroll.ticketId}) and ` +
          `[billing-482: Billing secret](/app/tickets/${billing.ticketId})*`,
        mentions: [],
      },
      createdAt: new Date(),
    });

    const [a, b] = await Promise.all([
      remove('owner', payroll.linkId, true),
      remove('owner', billing.linkId, true),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const post = await db.collection('huddlePosts').findOne({ _id: insertedId });
    expect(post?.content.text).toBe(
      `*Worked on [#482](/app/tickets/${payroll.ticketId}) and [#482](/app/tickets/${billing.ticketId})*`,
    );
  });

  it('never syncs a link whose unlink stopped partway, and finishes it when run again', async () => {
    const { linkId, ticket } = await seedLink('acme/payroll', 'Fix payroll export');
    const db = await getDb();
    await db
      .collection('repo_links')
      .updateOne({ _id: new ObjectId(linkId) }, { $set: { unlinkingSince: new Date() } });

    const sync = await wormhole('repoLinks.syncNow', { orgId, linkId }, jwt.owner);
    expect(sync.result).toEqual({ busy: true });
    const list = await wormhole<{ links: { id: string; unlinkingSince: string | null }[] }>(
      'repoLinks.list',
      { orgId },
      jwt.owner,
    );
    expect(list.result.links.find((link) => link.id === linkId)?.unlinkingSince).toBeTruthy();

    expect((await remove('owner', linkId, true)).ok).toBe(true);
    expect((await db.collection('tickets').findOne({ _id: ticket }))?.title).toBe('#482');
    expect(await db.collection('repo_links').countDocuments({ _id: new ObjectId(linkId) })).toBe(0);
  });

  it('never syncs a link whose team was deleted', async () => {
    const db = await getDb();
    const { insertedId } = await db.collection('repo_links').insertOne({
      orgId,
      teamId: new ObjectId().toHexString(),
      repoId: Math.floor(Math.random() * 1e9),
      fullName: 'acme/gone',
      installationId: 1,
      createdBy: id.owner,
      createdAt: new Date(),
    });
    const res = await wormhole<{ teamGone?: boolean }>(
      'repoLinks.syncNow',
      { orgId, linkId: insertedId.toHexString() },
      jwt.owner,
    );
    expect(res.result).toEqual({ teamGone: true });
    await db.collection('repo_links').deleteOne({ _id: insertedId });
  });

  it('resuming a link that became private is for an owner who confirms the warning again', async () => {
    const { linkId } = await seedLink('acme/payroll', 'Fix payroll export');
    const db = await getDb();
    await db
      .collection('repo_links')
      .updateOne(
        { _id: new ObjectId(linkId) },
        { $set: { isPrivate: false, madePrivateAt: new Date() } },
      );
    const confirm = (who: string, confirmed: unknown) =>
      wormhole('repoLinks.confirmPrivate', { orgId, linkId, confirmed }, jwt[who]);

    const byAdmin = await confirm('admin', true);
    expect(byAdmin.error).toMatch(/Only an organization owner/);
    const unconfirmed = await confirm('owner', undefined);
    expect(unconfirmed.error).toMatch(/Confirm that the team may see/);
    // Not until the owner's own GitHub connection reads the repository.
    const unconnected = await confirm('owner', true);
    expect(unconnected.ok).toBe(false);
    const link = await db.collection('repo_links').findOne({ _id: new ObjectId(linkId) });
    expect(link).toMatchObject({ isPrivate: false });
    expect(link?.madePrivateAt).toBeTruthy();
  });

  it('needs an explicit keep or remove', async () => {
    const { linkId } = await seedLink('acme/payroll', 'Fix payroll export');
    const res = await remove('owner', linkId, undefined);
    expect(res.ok).toBe(false);
  });
});
