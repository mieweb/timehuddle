/**
 * Who sees a ticket's title outside its team (#939) — wormhole REST
 * integration tests.
 *
 * A synced private repository's issue titles are only for the team it is
 * linked to. Two places showed them further:
 *
 * - A person's profile (work summary, activity log) is open to anyone who
 *   shares a team with them, and listed tickets from all their teams.
 * - An org owner blocked from the org keeps their `org_members` row and role,
 *   and the ticket reads took that role as access.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ObjectId, closeDb, createUserAndGetJwt, getDb, purgeUser, wormhole } from './helpers';

const ALICE = { name: 'Two Teams', email: 'wh-vis-alice@test.dev', password: 'Password1!' };
const BOB = { name: 'One Team', email: 'wh-vis-bob@test.dev', password: 'Password1!' };
const CAROL = { name: 'Blocked Owner', email: 'wh-vis-carol@test.dev', password: 'Password1!' };

const orgId = new ObjectId().toHexString();
const jwt: Record<string, string> = {};
const id: Record<string, string> = {};
let payrollTeam: string;
let mobileTeam: string;
let legacyTeam: string;
let formerTeam: string;
let formerTicket: string;
let privateTicket: string;
let sharedTicket: string;

/** A team; `legacyId` gives it a string id, as older teams have. */
async function addTeam(name: string, members: string[], legacyId?: string) {
  const db = await getDb();
  const _id = legacyId ?? new ObjectId();
  await db.collection('teams').insertOne({
    _id: _id as never,
    orgId,
    parentTeamId: null,
    name,
    code: `VIS${String(_id).slice(-6).toUpperCase()}`,
    isPersonal: false,
    members,
    admins: [],
    createdAt: new Date(),
  });
  return String(_id);
}

/** A ticket in `teamId` that Alice worked on just now, with an activity naming it. */
async function addWorkedTicket(teamId: string, title: string) {
  const db = await getDb();
  const ticket = new ObjectId();
  const ticketId = ticket.toHexString();
  await db.collection('tickets').insertOne({
    _id: ticket,
    teamId,
    number: 1,
    title,
    github: '',
    status: 'open',
    createdBy: id.alice,
    createdAt: new Date(),
  });
  const entry = new ObjectId();
  await db.collection('workitems').insertOne({
    _id: entry,
    userId: id.alice,
    ticketId,
    date: '2026-12-14',
    createdAt: new Date(),
  });
  await db.collection('timers').insertOne({
    _id: new ObjectId(),
    userId: id.alice,
    workItemId: entry.toHexString(),
    startTime: Date.now() - 60 * 60 * 1000,
    endTime: Date.now(),
  });
  await db.collection('activities').insertOne({
    _id: new ObjectId(),
    userId: id.alice,
    teamId,
    type: 'ticket.status_changed',
    actor: id.alice,
    payload: { ticketId, ticketTitle: title, teamId },
    occurredAt: new Date(),
  });
  return ticketId;
}

beforeAll(async () => {
  await Promise.all([ALICE, BOB, CAROL].map((user) => purgeUser(user.email)));
  const [alice, bob, carol] = await Promise.all(
    [ALICE, BOB, CAROL].map((user) => createUserAndGetJwt(user)),
  );
  Object.assign(jwt, { alice: alice.jwt, bob: bob.jwt, carol: carol.jwt });
  Object.assign(id, { alice: alice.userId, bob: bob.userId, carol: carol.userId });

  const db = await getDb();
  const now = new Date();
  await db.collection('organizations').insertOne({
    _id: new ObjectId(orgId),
    name: `Visibility ${orgId}`,
    slug: `visibility-${orgId}`,
    owners: [],
    admins: [],
    settings: {},
    settingsLocks: {},
    createdAt: now,
    updatedAt: now,
  });
  // Carol owned the org and was blocked: the row and its role stay.
  await db.collection('org_members').insertMany(
    [
      { userId: id.alice, role: 'member' },
      { userId: id.bob, role: 'member' },
      { userId: id.carol, role: 'owner' },
    ].map((row) => ({
      _id: new ObjectId(),
      orgId,
      auto: false,
      createdAt: now,
      updatedAt: now,
      ...row,
    })),
  );
  await db.collection('users').updateOne(
    { _id: id.carol as never },
    {
      $push: {
        blocked: { orgId, blockedBy: id.alice, blockedAt: now, removedFromTeams: [] },
      } as never,
    },
  );

  payrollTeam = await addTeam('Payroll', [id.alice]);
  mobileTeam = await addTeam('Mobile', [id.alice, id.bob]);
  legacyTeam = await addTeam('Legacy', [id.alice], `Legacy${Date.now()}`);
  privateTicket = await addWorkedTicket(payrollTeam, 'Fix payroll export for Client X');
  sharedTicket = await addWorkedTicket(mobileTeam, 'Mobile login');
  // Alice also worked in a team with a string id: the views must not fail on it.
  await addWorkedTicket(legacyTeam, 'Legacy work');
  // Alice worked in Former, then was taken off it, and no one else is on it.
  formerTeam = await addTeam('Former', []);
  formerTicket = await addWorkedTicket(formerTeam, 'Former team work');
}, 30000);

afterAll(async () => {
  const db = await getDb();
  await db
    .collection('tickets')
    .deleteMany({ teamId: { $in: [payrollTeam, mobileTeam, legacyTeam, formerTeam] } });
  await db.collection('activities').deleteMany({ userId: id.alice });
  await db.collection('workitems').deleteMany({ userId: id.alice });
  await db.collection('timers').deleteMany({ userId: id.alice });
  await db.collection('teams').deleteMany({ orgId });
  await db.collection('org_members').deleteMany({ orgId });
  await db.collection('organizations').deleteOne({ _id: new ObjectId(orgId) });
  await Promise.all([ALICE, BOB, CAROL].map((user) => purgeUser(user.email)));
  await closeDb();
});

describe('a teammate viewing a profile', () => {
  it('sees in the work summary only tickets of teams they share', async () => {
    const res = await wormhole<{ items: { id: string; title: string }[] }>(
      'timers.getUserWorkSummary',
      { userId: id.alice },
      jwt.bob,
    );
    expect(res.ok).toBe(true);
    expect(res.result.items.map((item) => item.id)).toEqual([sharedTicket]);
  });

  it('sees in the activity log only tickets of teams they share', async () => {
    const res = await wormhole<{ events: { payload: { ticketId?: string } }[] }>(
      'activity.userLog',
      { userId: id.alice },
      jwt.bob,
    );
    expect(res.ok).toBe(true);
    const tickets = res.result.events.map((event) => event.payload.ticketId);
    expect(tickets).toContain(sharedTicket);
    expect(tickets).not.toContain(privateTicket);
  });

  it('is not the person themselves, who still sees both', async () => {
    const summary = await wormhole<{ items: { id: string }[] }>(
      'timers.getUserWorkSummary',
      { userId: id.alice },
      jwt.alice,
    );
    const ids = summary.result.items.map((item) => item.id);
    expect(ids).toContain(privateTicket);
    expect(ids).toContain(sharedTicket);
    const log = await wormhole<{ events: { payload: { ticketId?: string } }[] }>(
      'activity.log',
      {},
      jwt.alice,
    );
    expect(log.result.events.map((event) => event.payload.ticketId)).toContain(privateTicket);
  });

  it('stops showing the person a team they were taken off', async () => {
    const summary = await wormhole<{ items: { id: string }[] }>(
      'timers.getUserWorkSummary',
      { userId: id.alice },
      jwt.alice,
    );
    expect(summary.result.items.map((item) => item.id)).not.toContain(formerTicket);
  });
});

describe('an org owner blocked from the org', () => {
  it('can no longer read its teams’ tickets', async () => {
    const list = await wormhole('tickets.list', { teamId: payrollTeam }, jwt.carol);
    expect(list.ok).toBe(false);
    const one = await wormhole('tickets.get', { ticketId: privateTicket }, jwt.carol);
    expect(one.ok).toBe(false);
  });
});
