/**
 * Auto start first ticket (#915) — wormhole REST integration tests.
 *
 * Each person's own choice (`ticketPrefs.*`), and the team setting a manager
 * sets for them (`teams.updateSettings`), off unless someone turns it on.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const ADMIN = { name: 'TP Admin', email: 'wh-ticket-prefs-admin@test.dev', password: 'Password1!' };
const MEMBER = { name: 'TP Member', email: 'wh-ticket-prefs-member@test.dev', password: 'Password1!' };

type Prefs = { autoStartFirstTicket: boolean | null };
type TeamsList = {
  teams: Array<{ id: string; resolvedSettings: { autoStartFirstTicket: { value: boolean } } }>;
};

let adminJwt: string;
let memberJwt: string;
const teamId = new ObjectId();

beforeAll(async () => {
  await Promise.all([purgeUser(ADMIN.email), purgeUser(MEMBER.email)]);
  const admin = await createUserAndGetJwt(ADMIN);
  const member = await createUserAndGetJwt(MEMBER);
  adminJwt = admin.jwt;
  memberJwt = member.jwt;
  const db = await getDb();
  await db.collection('teams').insertOne({
    _id: teamId,
    name: 'WH Ticket Prefs Team',
    members: [admin.userId, member.userId],
    admins: [admin.userId],
    code: 'WHTPREFS',
    isPersonal: false,
    createdAt: new Date(),
  });
}, 30000);

afterAll(async () => {
  const db = await getDb();
  await db.collection('teams').deleteMany({ _id: teamId });
  await Promise.all([purgeUser(ADMIN.email), purgeUser(MEMBER.email)]);
  await closeDb();
});

const teamSetting = async (jwt: string) => {
  const res = await wormhole<TeamsList>('teams.list', {}, jwt);
  return res.result.teams.find((t) => t.id === teamId.toHexString())!.resolvedSettings
    .autoStartFirstTicket;
};

describe('auto start first ticket', () => {
  it("is off for a team nobody set it for, and the person follows their team's", async () => {
    expect(await teamSetting(memberJwt)).toMatchObject({ value: false, source: 'system' });
    const res = await wormhole<Prefs>('ticketPrefs.get', {}, memberJwt);
    expect(res.result).toEqual({ autoStartFirstTicket: null });
  });

  it('a manager turns it on for the team', async () => {
    const res = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), autoStartFirstTicket: true },
      adminJwt,
    );
    expect(res.ok).toBe(true);
    expect(await teamSetting(memberJwt)).toMatchObject({ value: true, source: 'team' });
  });

  it('a member cannot change the team setting', async () => {
    const res = await wormhole(
      'teams.updateSettings',
      { teamId: teamId.toHexString(), autoStartFirstTicket: false },
      memberJwt,
    );
    expect(res.ok).toBe(false);
  });

  it('each person chooses for themselves, and can go back to the team setting', async () => {
    const off = await wormhole<Prefs>('ticketPrefs.update', { autoStartFirstTicket: false }, memberJwt);
    expect(off.result).toEqual({ autoStartFirstTicket: false });
    expect((await wormhole<Prefs>('ticketPrefs.get', {}, memberJwt)).result).toEqual({
      autoStartFirstTicket: false,
    });
    // Only their own: the admin still follows the team.
    expect((await wormhole<Prefs>('ticketPrefs.get', {}, adminJwt)).result).toEqual({
      autoStartFirstTicket: null,
    });

    const reset = await wormhole<Prefs>('ticketPrefs.update', { autoStartFirstTicket: null }, memberJwt);
    expect(reset.result).toEqual({ autoStartFirstTicket: null });
  });

  it('refuses a value that is not true, false or null', async () => {
    const res = await wormhole('ticketPrefs.update', { autoStartFirstTicket: 'yes' }, memberJwt);
    expect(res.ok).toBe(false);
  });
});
