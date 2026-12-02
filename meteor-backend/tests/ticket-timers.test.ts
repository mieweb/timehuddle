/**
 * Ticket timers setting (#915) — wormhole REST integration tests.
 *
 * Fixture: an org with one team; the team's admin and a member, both clocked in.
 * Turning ticket timers off is refused while someone clocked into the team has
 * one running, from the team or from the org; once off, no timer starts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const ADMIN = { name: 'TT Admin', email: 'wh-tt-admin@test.dev', password: 'Password1!' };
const MEMBER = { name: 'TT Grace', email: 'wh-tt-member@test.dev', password: 'Password1!' };

let adminJwt: string;
let memberJwt: string;
let adminId: string;
let memberId: string;
const orgId = new ObjectId();
const teamId = new ObjectId();
const ticketId = new ObjectId();
const today = () => new Date().toISOString().split('T')[0];

const startTimer = () =>
  wormhole<{ session: { id: string } | null }>(
    'timers.createEntry',
    { ticketId: ticketId.toHexString(), date: today(), startNow: true, notifyAdmins: false },
    memberJwt,
  );

const setTeamTimers = (value: boolean | null) =>
  wormhole('teams.updateSettings', { teamId: teamId.toHexString(), ticketTimers: value }, adminJwt);

const setOrgTimers = (value: boolean | null) =>
  wormhole(
    'orgs.updateSettings',
    { orgId: orgId.toHexString(), settings: { ticketTimers: value } },
    adminJwt,
  );

async function stopRunning() {
  const db = await getDb();
  await db
    .collection('timers')
    .updateMany({ userId: memberId, endTime: null }, { $set: { endTime: Date.now() } });
}

beforeAll(async () => {
  await Promise.all([purgeUser(ADMIN.email), purgeUser(MEMBER.email)]);
  adminJwt = (await createUserAndGetJwt(ADMIN)).jwt;
  memberJwt = (await createUserAndGetJwt(MEMBER)).jwt;
  const db = await getDb();
  const idOf = async (email: string) =>
    String((await db.collection('users').findOne({ 'emails.address': email }))!._id);
  adminId = await idOf(ADMIN.email);
  memberId = await idOf(MEMBER.email);

  await db.collection('organizations').insertOne({
    _id: orgId,
    name: 'WH TT Org',
    slug: `wh-tt-org-${orgId.toHexString()}`,
    owners: [adminId],
    admins: [],
    settings: {},
    settingsLocks: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.collection('org_members').insertOne({
    _id: new ObjectId(),
    orgId: orgId.toHexString(),
    userId: adminId,
    role: 'owner',
    auto: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.collection('teams').insertOne({
    _id: teamId,
    orgId: orgId.toHexString(),
    name: 'WH TT Team',
    members: [adminId, memberId],
    admins: [adminId],
    code: 'WHTTIMERS',
    isPersonal: false,
    settings: { requirePlanForClock: false },
    createdAt: new Date(),
  });
  await db.collection('tickets').insertOne({
    _id: ticketId,
    teamId: teamId.toHexString(),
    title: 'TT Ticket',
    status: 'open',
    priority: 'medium',
    createdBy: adminId,
    assignedTo: memberId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  for (const jwt of [adminJwt, memberJwt]) {
    expect((await wormhole('clock.start', { teamId: teamId.toHexString() }, jwt)).ok).toBe(true);
  }
});

afterEach(async () => {
  await stopRunning();
  const db = await getDb();
  await db.collection('teams').updateOne({ _id: teamId }, { $unset: { 'settings.ticketTimers': '' } });
  await db
    .collection('organizations')
    .updateOne({ _id: orgId }, { $unset: { 'settings.ticketTimers': '' } });
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('clockevents').deleteMany({ userId: { $in: [adminId, memberId] } });
  await db.collection('workitems').deleteMany({ userId: memberId });
  await db.collection('timers').deleteMany({ userId: memberId });
  await db.collection('tickets').deleteMany({ _id: ticketId });
  await db.collection('teams').deleteMany({ _id: teamId });
  await db.collection('organizations').deleteMany({ _id: orgId });
  await db.collection('org_members').deleteMany({ orgId: orgId.toHexString() });
  await Promise.all([purgeUser(ADMIN.email), purgeUser(MEMBER.email)]);
  await closeDb();
});

describe('ticket timers setting (wormhole)', () => {
  it('lets a manager turn timers off while members are only clocked in', async () => {
    const res = await setTeamTimers(false);
    expect(res.ok).toBe(true);
  });

  it('refuses turning timers off while a member has one running, naming them', async () => {
    expect((await startTimer()).ok).toBe(true);
    const res = await setTeamTimers(false);
    expect(res.ok).toBe(false);
    expect(res.error).toBe(
      'TT Grace has a ticket timer running. Ticket timers can be turned off once they stop them.',
    );

    await stopRunning();
    expect((await setTeamTimers(false)).ok).toBe(true);
  });

  it('refuses an org turning timers off for a team with one running', async () => {
    expect((await startTimer()).ok).toBe(true);
    const res = await setOrgTimers(false);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/TT Grace has a ticket timer running/);
  });

  it('lets timers be turned back on whatever is running', async () => {
    expect((await setTeamTimers(false)).ok).toBe(true);
    expect((await setTeamTimers(true)).ok).toBe(true);
  });

  it('refuses a ticket-timer start while timers are off', async () => {
    expect((await setTeamTimers(false)).ok).toBe(true);
    const res = await startTimer();
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Ticket timers are turned off for this team');
  });

  it('publishes the resolved setting with the team', async () => {
    expect((await setTeamTimers(false)).ok).toBe(true);
    const res = await wormhole<{
      teams: Array<{ id: string; resolvedSettings: { ticketTimers: { value: boolean } } }>;
    }>('teams.list', {}, memberJwt);
    const team = res.result.teams.find((t) => t.id === teamId.toHexString())!;
    expect(team.resolvedSettings.ticketTimers).toMatchObject({ value: false, source: 'team' });
  });
});
