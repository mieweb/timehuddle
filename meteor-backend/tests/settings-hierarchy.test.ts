/**
 * Hierarchical settings write APIs — wormhole REST integration tests, #607.
 *
 * Fixture: enterprise > org > team, with an enterprise admin, an org owner, a
 * team admin and a plain team member.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  createUserAndGetJwt,
  wormhole,
  getDb,
  closeDb,
  purgeUser,
  ObjectId,
  DDPConnection,
  type SettingValue,
} from './helpers';
import { METEOR_URL } from './setup';

const USERS = {
  entAdmin: { name: 'Set Ent Admin', email: 'wh-set-ent-admin@test.dev', password: 'Password1!' },
  orgOwner: { name: 'Set Org Owner', email: 'wh-set-org-owner@test.dev', password: 'Password1!' },
  teamAdmin: {
    name: 'Set Team Admin',
    email: 'wh-set-team-admin@test.dev',
    password: 'Password1!',
  },
  member: { name: 'Set Member', email: 'wh-set-member@test.dev', password: 'Password1!' },
};

type Settings = {
  requirePlanForClock: SettingValue;
  autoAcceptJoins: SettingValue;
  pulseInApp: SettingValue;
  pulseClockInOut: SettingValue;
  pulseSharedDevice: SettingValue;
};
type TeamsList = {
  teams: Array<{ id: string; settings: Record<string, boolean>; resolvedSettings: Settings }>;
};

const jwts = {} as Record<keyof typeof USERS, string>;
const ids = {} as Record<keyof typeof USERS, string>;
const enterpriseId = new ObjectId();
const orgId = new ObjectId();
const teamId = new ObjectId();
const ownValueTeamId = new ObjectId();

async function teamSettings(): Promise<Settings> {
  const res = await wormhole<TeamsList>('teams.list', {}, jwts.teamAdmin);
  return res.result.teams.find((t) => t.id === teamId.toHexString())!.resolvedSettings;
}

beforeAll(async () => {
  const emails = Object.values(USERS).map((u) => u.email);
  await Promise.all(emails.map((email) => purgeUser(email)));
  for (const key of Object.keys(USERS) as Array<keyof typeof USERS>) {
    jwts[key] = (await createUserAndGetJwt(USERS[key])).jwt;
  }

  const db = await getDb();
  for (const key of Object.keys(USERS) as Array<keyof typeof USERS>) {
    ids[key] = String(
      (await db.collection('users').findOne({ 'emails.address': USERS[key].email }))!._id,
    );
  }

  const now = new Date();
  await db.collection('enterprises').insertOne({
    _id: enterpriseId,
    name: 'Settings Enterprise',
    slug: `settings-ent-${enterpriseId.toHexString()}`,
    owners: [ids.entAdmin],
    admins: [],
    settings: {},
    settingsLocks: {},
    createdAt: now,
    updatedAt: now,
  });
  await db.collection('organizations').insertOne({
    _id: orgId,
    enterpriseId: enterpriseId.toHexString(),
    name: 'Settings Org',
    slug: `settings-org-${orgId.toHexString()}`,
    owners: [ids.orgOwner],
    admins: [],
    settings: {},
    settingsLocks: {},
    createdAt: now,
    updatedAt: now,
  });
  await db.collection('org_members').insertOne({
    _id: new ObjectId(),
    orgId: orgId.toHexString(),
    userId: ids.orgOwner,
    role: 'owner',
    auto: false,
    createdAt: now,
    updatedAt: now,
  });
  await db.collection('teams').insertOne({
    _id: teamId,
    orgId: orgId.toHexString(),
    name: 'Settings Team',
    members: [ids.teamAdmin, ids.member],
    admins: [ids.teamAdmin],
    code: 'WHSETT01',
    isPersonal: false,
    createdAt: now,
  });
  await db.collection('teams').insertOne({
    _id: ownValueTeamId,
    orgId: orgId.toHexString(),
    name: 'Settings Team With Own Value',
    members: [ids.teamAdmin, ids.member],
    admins: [ids.teamAdmin],
    code: 'WHSETT02',
    isPersonal: false,
    settings: { requirePlanForClock: false },
    createdAt: now,
  });
}, 60000);

afterAll(async () => {
  const db = await getDb();
  await db.collection('teams').deleteMany({ _id: { $in: [teamId, ownValueTeamId] } });
  await db.collection('organizations').deleteMany({ _id: orgId });
  await db.collection('enterprises').deleteMany({ _id: enterpriseId });
  await db.collection('org_members').deleteMany({ orgId: orgId.toHexString() });
  await Promise.all(Object.values(USERS).map((u) => purgeUser(u.email)));
  await closeDb();
});

beforeEach(async () => {
  const db = await getDb();
  await db
    .collection('enterprises')
    .updateOne({ _id: enterpriseId }, { $set: { settings: {}, settingsLocks: {} } });
  await db
    .collection('organizations')
    .updateOne({ _id: orgId }, { $set: { settings: {}, settingsLocks: {} } });
  await db.collection('teams').updateOne({ _id: teamId }, { $unset: { settings: '' } });
  await db
    .collection('teams')
    .updateOne({ _id: ownValueTeamId }, { $set: { settings: { requirePlanForClock: false } } });
  await db.collection('notifications').deleteMany({ userId: { $in: [ids.member, ids.teamAdmin] } });
});

describe('org defaults', () => {
  it('a team with no value inherits the org default', async () => {
    const res = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
    expect((await teamSettings()).requirePlanForClock).toEqual({
      value: false,
      source: 'org',
      sourceId: orgId.toHexString(),
      locked: false,
    });
  });

  it('an org inherits the enterprise default, and so does its team', async () => {
    const res = await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { autoAcceptJoins: true } },
      jwts.entAdmin,
    );
    expect(res.ok).toBe(true);
    expect((await teamSettings()).autoAcceptJoins).toMatchObject({
      value: true,
      source: 'enterprise',
    });

    const org = await wormhole<{
      organization: { allowAutoJoin: boolean; effectiveSettings: Record<string, SettingValue> };
    }>('orgs.get', { orgId: orgId.toHexString() }, jwts.orgOwner);
    expect(org.result.organization.allowAutoJoin).toBe(true);
    expect(org.result.organization.effectiveSettings.autoAcceptJoins).toMatchObject({
      value: true,
      source: 'enterprise',
    });
  });

  it('the old allowAutoJoin call still works', async () => {
    const res = await wormhole<{ organization: { allowAutoJoin: boolean; settings: object } }>(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), allowAutoJoin: false },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
    expect(res.result.organization.allowAutoJoin).toBe(false);
    expect(res.result.organization.settings).toEqual({ allowAutoJoin: false });
  });
});

describe('locks', () => {
  it('an org lock blocks a team write, and the value stays', async () => {
    const lock = await wormhole(
      'orgs.updateSettings',
      {
        orgId: orgId.toHexString(),
        settings: { autoAcceptJoins: false },
        locks: { autoAcceptJoins: true },
      },
      jwts.orgOwner,
    );
    expect(lock.ok).toBe(true);

    const write = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), autoAcceptJoins: true },
      jwts.teamAdmin,
    );
    expect(write.ok).toBe(false);
    expect(write.error).toMatch(/locked by the organization/);
    expect((await teamSettings()).autoAcceptJoins).toMatchObject({
      value: false,
      source: 'org',
      locked: true,
    });
  });

  it('an enterprise lock blocks an org write', async () => {
    await wormhole(
      'enterprises.updateSettings',
      {
        enterpriseId: enterpriseId.toHexString(),
        settings: { requirePlanForClock: true },
        locks: { requirePlanForClock: true },
      },
      jwts.entAdmin,
    );

    const write = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.orgOwner,
    );
    expect(write.ok).toBe(false);
    expect(write.error).toMatch(/locked by the enterprise/);
  });

  it('refuses to lock a setting that has no value', async () => {
    const res = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), locks: { autoAcceptJoins: true } },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/needs a value/);
  });
});

describe('reset to inherited', () => {
  it('null removes the team value so the org default shows again', async () => {
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.orgOwner,
    );
    await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), requirePlanForClock: true },
      jwts.teamAdmin,
    );
    expect((await teamSettings()).requirePlanForClock).toMatchObject({
      value: true,
      source: 'team',
    });

    const reset = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), requirePlanForClock: null },
      jwts.teamAdmin,
    );
    expect(reset.ok).toBe(true);
    expect((await teamSettings()).requirePlanForClock).toMatchObject({
      value: false,
      source: 'org',
    });

    const db = await getDb();
    const team = await db.collection('teams').findOne({ _id: teamId });
    expect(team?.settings).not.toHaveProperty('requirePlanForClock');
  });
});

describe('Pulse settings on a team', () => {
  const PULSE_KEYS = ['pulseInApp', 'pulseClockInOut', 'pulseSharedDevice'] as const;

  it('a team carries all three, off, when no level sets them', async () => {
    const settings = await teamSettings();
    for (const key of PULSE_KEYS) {
      expect(settings[key]).toEqual({ value: false, source: 'system', locked: false });
    }
  });

  it('a team admin saves each one on the team, and null resets it to the org default', async () => {
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { pulseInApp: true } },
      jwts.orgOwner,
    );
    expect((await teamSettings()).pulseInApp).toMatchObject({ value: true, source: 'org' });

    const save = await wormhole<{
      team: { settings: Record<string, boolean>; resolvedSettings: Settings };
    }>(
      'teams.updateSettings',
      {
        teamId: teamId.toHexString(),
        pulseInApp: false,
        pulseClockInOut: true,
        pulseSharedDevice: true,
      },
      jwts.teamAdmin,
    );
    expect(save.ok).toBe(true);
    // The saved team comes back with the new values; the plain-boolean copy leaves them out.
    expect(save.result.team.resolvedSettings.pulseClockInOut).toMatchObject({
      value: true,
      source: 'team',
    });
    expect(save.result.team.settings).not.toHaveProperty('pulseInApp');

    const saved = await teamSettings();
    expect(saved.pulseInApp).toMatchObject({ value: false, source: 'team' });
    expect(saved.pulseClockInOut).toMatchObject({ value: true, source: 'team' });
    expect(saved.pulseSharedDevice).toMatchObject({ value: true, source: 'team' });

    const db = await getDb();
    expect((await db.collection('teams').findOne({ _id: teamId }))?.settings).toEqual({
      pulseInApp: false,
      pulseClockInOut: true,
      pulseSharedDevice: true,
    });

    const reset = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), pulseInApp: null, pulseClockInOut: null },
      jwts.teamAdmin,
    );
    expect(reset.ok).toBe(true);
    const after = await teamSettings();
    expect(after.pulseInApp).toMatchObject({ value: true, source: 'org' });
    expect(after.pulseClockInOut).toMatchObject({ value: false, source: 'system' });
    expect(after.pulseSharedDevice).toMatchObject({ value: true, source: 'team' });
  });

  it('a plain member cannot save them on the team', async () => {
    const res = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), pulseInApp: true },
      jwts.member,
    );
    expect(res.ok).toBe(false);
    expect((await teamSettings()).pulseInApp).toMatchObject({ value: false, source: 'system' });
  });
});

describe('how long a closed workday takes posts', () => {
  const closedWorkdayHours = async () =>
    (await wormhole<TeamsList>('teams.list', {}, jwts.teamAdmin)).result.teams.find(
      (t) => t.id === teamId.toHexString(),
    )!.resolvedSettings as unknown as { huddleClosedWorkdayHours: { value: number; source: string } };

  it('is two weeks until a team admin picks one of the choices, and can be reset', async () => {
    expect((await closedWorkdayHours()).huddleClosedWorkdayHours).toMatchObject({
      value: 336,
      source: 'system',
    });
    const set = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), huddleClosedWorkdayHours: 48 },
      jwts.teamAdmin,
    );
    expect(set.ok).toBe(true);
    expect((await closedWorkdayHours()).huddleClosedWorkdayHours).toMatchObject({
      value: 48,
      source: 'team',
    });
    await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), huddleClosedWorkdayHours: null },
      jwts.teamAdmin,
    );
    expect((await closedWorkdayHours()).huddleClosedWorkdayHours.value).toBe(336);
  });

  it('refuses a value that is not a choice, and a member changing it', async () => {
    const odd = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), huddleClosedWorkdayHours: 100 },
      jwts.teamAdmin,
    );
    expect(odd.ok).toBe(false);
    const byMember = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), huddleClosedWorkdayHours: 48 },
      jwts.member,
    );
    expect(byMember.ok).toBe(false);
  });
});

describe('permissions', () => {
  it('a plain member cannot change org settings', async () => {
    const res = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { autoAcceptJoins: true } },
      jwts.member,
    );
    expect(res.ok).toBe(false);
  });

  it('an org owner who is not an enterprise admin cannot change enterprise settings', async () => {
    const res = await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { autoAcceptJoins: true } },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/enterprise owner or admin/);
  });

  it('a plain member cannot change enterprise settings', async () => {
    const res = await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { autoAcceptJoins: true } },
      jwts.member,
    );
    expect(res.ok).toBe(false);
  });
});

describe('plan requirement notifications', () => {
  async function planNotifiedTeamIds(userId: string): Promise<string[]> {
    const db = await getDb();
    const rows = await db
      .collection('notifications')
      .find({ userId, 'data.type': 'team-setting-change' })
      .toArray();
    return rows.map((row) => row.data.teamId);
  }

  async function orgSets(requirePlanForClock: boolean) {
    const res = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock } },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
  }

  it('an org default turning on notifies an inheriting team but not one with its own value', async () => {
    await orgSets(false);
    expect(await planNotifiedTeamIds(ids.member)).toEqual([]);

    await orgSets(true);
    expect(await planNotifiedTeamIds(ids.member)).toEqual([teamId.toHexString()]);
    expect(await planNotifiedTeamIds(ids.teamAdmin)).toEqual([teamId.toHexString()]);
  });

  it('turning the default off, or leaving it on, notifies nobody', async () => {
    await orgSets(true);
    await orgSets(false);
    await orgSets(false);
    expect(await planNotifiedTeamIds(ids.member)).toEqual([]);
  });

  it('an enterprise default turning on reaches the teams below it', async () => {
    await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.entAdmin,
    );
    const res = await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { requirePlanForClock: true } },
      jwts.entAdmin,
    );
    expect(res.ok).toBe(true);
    expect(await planNotifiedTeamIds(ids.member)).toEqual([teamId.toHexString()]);
  });

  it('a team switching its own value on notifies its members except the admin', async () => {
    await orgSets(false);
    const res = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), requirePlanForClock: true },
      jwts.teamAdmin,
    );
    expect(res.ok).toBe(true);
    expect(await planNotifiedTeamIds(ids.member)).toEqual([teamId.toHexString()]);
    expect(await planNotifiedTeamIds(ids.teamAdmin)).toEqual([]);
  });

  it('a lock turning the requirement on overrides a team that had it off', async () => {
    const res = await wormhole(
      'orgs.updateSettings',
      {
        orgId: orgId.toHexString(),
        settings: { requirePlanForClock: true },
        locks: { requirePlanForClock: true },
      },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
    expect(await planNotifiedTeamIds(ids.member)).toContain(ownValueTeamId.toHexString());
  });
});

describe('teams.byUser publication', () => {
  let ddp: DDPConnection;

  const published = (id: ObjectId) => ddp.docs.get('teams')?.get(id.toHexString());

  async function waitForPublished(check: () => boolean) {
    for (let i = 0; i < 50 && !check(); i += 1) await new Promise((r) => setTimeout(r, 100));
    expect(check()).toBe(true);
  }

  beforeEach(async () => {
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.orgOwner,
    );
    ddp = new DDPConnection(METEOR_URL.replace('http://', 'ws://') + '/websocket');
    await ddp.connect();
    await ddp.login(USERS.member.email, USERS.member.password);
    await ddp.subscribe('teams.byUser');
  });

  afterEach(() => ddp.close());

  it('publishes resolved settings instead of the stored ones', async () => {
    expect(published(teamId)?.resolvedSettings).toMatchObject({
      requirePlanForClock: { value: false, source: 'org', locked: false },
      autoAcceptJoins: { value: false, source: 'system', locked: false },
    });
    expect(published(teamId)?.settings).toEqual({
      requirePlanForClock: false,
      autoStartFirstTicket: false,
      autoAcceptJoins: false,
    });
    expect(published(ownValueTeamId)?.resolvedSettings).toMatchObject({
      requirePlanForClock: { value: false, source: 'team' },
    });
  });

  it('pushes an org change to a subscriber without a resubscribe', async () => {
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: true } },
      jwts.orgOwner,
    );
    await waitForPublished(
      () =>
        (published(teamId)?.resolvedSettings as { requirePlanForClock: SettingValue } | undefined)
          ?.requirePlanForClock.value === true,
    );
    expect(published(teamId)?.resolvedSettings).toMatchObject({
      requirePlanForClock: { value: true, source: 'org' },
    });
  });

  it("publishes the org's ticket prefix, and pushes a change to it (#689)", async () => {
    expect(published(teamId)?.ticketPrefix).toBe('TH');
    const res = await wormhole(
      'orgs.setTicketPrefix',
      { orgId: orgId.toHexString(), ticketPrefix: 'TJ' },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
    await waitForPublished(() => published(teamId)?.ticketPrefix === 'TJ');
    const db = await getDb();
    await db
      .collection('organizations')
      .updateOne({ _id: orgId }, { $unset: { ticketPrefix: '' } });
  });

  it("publishes the org's named servers, and pushes a change to them (#689)", async () => {
    expect(published(teamId)?.sourcePrefixes).toEqual([]);
    const servers = [
      { host: 'redmine.example.com', prefix: 'PM', type: 'redmine', baseUrl: 'https://redmine.example.com' },
    ];
    const res = await wormhole(
      'orgs.setSourcePrefixes',
      { orgId: orgId.toHexString(), sourcePrefixes: servers },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);
    await waitForPublished(
      () => JSON.stringify(published(teamId)?.sourcePrefixes) === JSON.stringify(servers),
    );
    const db = await getDb();
    await db
      .collection('organizations')
      .updateOne({ _id: orgId }, { $unset: { sourcePrefixes: '' } });
  });

  it('pushes a change another instance wrote straight to the database', async () => {
    const db = await getDb();
    await db
      .collection('organizations')
      .updateOne({ _id: orgId }, { $set: { 'settings.requirePlanForClock': true } });
    await waitForPublished(
      () =>
        (published(teamId)?.resolvedSettings as { requirePlanForClock: SettingValue } | undefined)
          ?.requirePlanForClock.value === true,
    );
  });

  it('pushes a change to the team as resolved settings', async () => {
    await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), requirePlanForClock: true },
      jwts.teamAdmin,
    );
    await waitForPublished(
      () =>
        (published(teamId)?.resolvedSettings as { requirePlanForClock: SettingValue } | undefined)
          ?.requirePlanForClock.source === 'team',
    );
    expect(published(teamId)?.resolvedSettings).toMatchObject({
      requirePlanForClock: { value: true, source: 'team' },
    });
  });
});

describe('sub-teams', () => {
  const parentId = new ObjectId();
  const childId = new ObjectId();

  beforeAll(async () => {
    const db = await getDb();
    const base = {
      orgId: orgId.toHexString(),
      members: [ids.teamAdmin],
      admins: [ids.teamAdmin],
      isPersonal: false,
      createdAt: new Date(),
    };
    await db.collection('teams').insertMany([
      {
        ...base,
        _id: parentId,
        name: 'Settings Parent',
        code: 'WHSETP01',
        settings: { autoAcceptJoins: true, requirePlanForClock: false },
      },
      {
        ...base,
        _id: childId,
        name: 'Settings Child',
        code: 'WHSETP02',
        members: [ids.teamAdmin, ids.member],
        parentTeamId: parentId.toHexString(),
      },
    ]);
  });

  afterAll(async () => {
    const db = await getDb();
    await db.collection('teams').deleteMany({ _id: { $in: [parentId, childId] } });
  });

  it('a sub-team inherits its parent team before the org', async () => {
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { autoAcceptJoins: false } },
      jwts.orgOwner,
    );
    const res = await wormhole<TeamsList>('teams.list', {}, jwts.teamAdmin);
    const child = res.result.teams.find((t) => t.id === childId.toHexString());
    expect(child?.resolvedSettings.autoAcceptJoins).toEqual({
      value: true,
      source: 'parentTeam',
      sourceId: parentId.toHexString(),
      locked: false,
    });
  });

  it('notifies the members of a sub-team when its parent turns the plan requirement on', async () => {
    const db = await getDb();
    await db
      .collection('teams')
      .updateOne({ _id: parentId }, { $set: { 'settings.requirePlanForClock': false } });
    await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { requirePlanForClock: false } },
      jwts.orgOwner,
    );
    await db.collection('notifications').deleteMany({ userId: ids.member });

    const res = await wormhole(
      'teams.updateSettings',
      { teamId: parentId.toHexString(), requirePlanForClock: true },
      jwts.teamAdmin,
    );
    expect(res.ok).toBe(true);

    const rows = await db
      .collection('notifications')
      .find({ userId: ids.member, 'data.type': 'team-setting-change' })
      .toArray();
    expect(rows.map((row) => row.data.teamId)).toEqual([childId.toHexString()]);
  });
});

describe('org edits and inherited auto-join', () => {
  const orgName = 'Settings Inherit Create Org';

  beforeEach(async () => {
    await wormhole(
      'enterprises.updateSettings',
      { enterpriseId: enterpriseId.toHexString(), settings: { allowAutoJoin: false } },
      jwts.entAdmin,
    );
  });

  afterEach(async () => {
    const db = await getDb();
    await db.collection('organizations').deleteMany({ name: orgName });
  });

  it('a name-only edit that echoes the effective value keeps inheriting', async () => {
    const res = await wormhole(
      'orgs.update',
      { orgId: orgId.toHexString(), name: 'Settings Org Renamed', allowAutoJoin: false },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const org = await db.collection('organizations').findOne({ _id: orgId });
    expect(org?.settings).toEqual({});
    await db
      .collection('organizations')
      .updateOne({ _id: orgId }, { $set: { name: 'Settings Org' } });
  });

  it('creating an org with the effective value does not pin it', async () => {
    const res = await wormhole<{ organization: { id: string } }>(
      'orgs.create',
      { enterpriseId: enterpriseId.toHexString(), name: orgName, allowAutoJoin: false },
      jwts.entAdmin,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const org = await db
      .collection('organizations')
      .findOne({ _id: new ObjectId(res.result.organization.id) });
    expect(org?.settings).toEqual({});
  });

  it('keeps the legacy top-level field in step for servers still draining', async () => {
    const set = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { allowAutoJoin: true } },
      jwts.orgOwner,
    );
    expect(set.ok).toBe(true);
    const db = await getDb();
    expect((await db.collection('organizations').findOne({ _id: orgId }))?.allowAutoJoin).toBe(
      true,
    );

    const reset = await wormhole(
      'orgs.updateSettings',
      { orgId: orgId.toHexString(), settings: { allowAutoJoin: null } },
      jwts.orgOwner,
    );
    expect(reset.ok).toBe(true);
    expect(await db.collection('organizations').findOne({ _id: orgId })).not.toHaveProperty(
      'allowAutoJoin',
    );
  });

  it('a value that differs from the effective one is stored', async () => {
    const res = await wormhole(
      'orgs.update',
      { orgId: orgId.toHexString(), allowAutoJoin: true },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const org = await db.collection('organizations').findOne({ _id: orgId });
    expect(org?.settings).toEqual({ allowAutoJoin: true });
  });
});

describe('org creation under an enterprise lock', () => {
  const orgName = 'Settings Locked Create Org';

  beforeEach(async () => {
    await wormhole(
      'enterprises.updateSettings',
      {
        enterpriseId: enterpriseId.toHexString(),
        settings: { allowAutoJoin: true },
        locks: { allowAutoJoin: true },
      },
      jwts.entAdmin,
    );
  });

  afterEach(async () => {
    const db = await getDb();
    await db.collection('organizations').deleteMany({ name: orgName });
  });

  it('refuses a value that conflicts with the lock', async () => {
    const res = await wormhole(
      'orgs.create',
      { enterpriseId: enterpriseId.toHexString(), name: orgName, allowAutoJoin: false },
      jwts.entAdmin,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/locked by the enterprise/);
  });

  it('accepts the locked value without storing it', async () => {
    const res = await wormhole<{ organization: { id: string } }>(
      'orgs.create',
      { enterpriseId: enterpriseId.toHexString(), name: orgName, allowAutoJoin: true },
      jwts.entAdmin,
    );
    expect(res.ok).toBe(true);

    const db = await getDb();
    const org = await db
      .collection('organizations')
      .findOne({ _id: new ObjectId(res.result.organization.id) });
    expect(org?.settings).toEqual({});
  });

  it('refuses an update that conflicts with the lock', async () => {
    const res = await wormhole(
      'orgs.update',
      { orgId: orgId.toHexString(), allowAutoJoin: false },
      jwts.orgOwner,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/locked by the enterprise/);
  });
});

describe('only an org owner can edit ticket IDs (#689)', () => {
  type Org = { organization: { role: string; canManage: boolean; canEditTicketIds: boolean } };
  const getOrg = (jwt: string) => wormhole<Org>('orgs.get', { orgId: orgId.toHexString() }, jwt);

  it('lets an org owner edit them', async () => {
    const res = await getOrg(jwts.orgOwner);
    expect(res.result.organization.canEditTicketIds).toBe(true);
  });

  it('does not let an enterprise owner who is an org admin, though they can manage the org', async () => {
    const db = await getDb();
    const membership = {
      _id: new ObjectId(),
      orgId: orgId.toHexString(),
      userId: ids.entAdmin,
      role: 'admin',
      auto: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('org_members').insertOne(membership);
    try {
      const res = await getOrg(jwts.entAdmin);
      expect(res.result.organization.canManage).toBe(true);
      expect(res.result.organization.canEditTicketIds).toBe(false);
      const save = await wormhole(
        'orgs.setTicketPrefix',
        { orgId: orgId.toHexString(), ticketPrefix: 'EO' },
        jwts.entAdmin,
      );
      expect(save.ok).toBe(false);
    } finally {
      await db.collection('org_members').deleteOne({ _id: membership._id });
    }
  });
});
