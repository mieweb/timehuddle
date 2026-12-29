/**
 * Everyone starts in their own space: signing up joins no organization, anyone
 * can create an enterprise, and nothing lets a stranger into, or see the people
 * of, somebody else's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeDb, createUserAndGetJwt, getDb, purgeUser, wormhole } from './helpers';

const FOUNDER = { name: 'Fay Founder', email: 'wh-own-founder@test.dev', password: 'Password1!' };
const STRANGER = { name: 'Sam Stranger', email: 'wh-own-stranger@test.dev', password: 'Password1!' };
const SLUG = `own-space-${Date.now()}`;

let founder: { jwt: string; userId: string };
let stranger: { jwt: string; userId: string };
let enterpriseId: string;
let orgId: string;

const membershipsOf = async (userId: string) =>
  (await getDb()).collection('org_members').countDocuments({ userId });
const namesFound = async (method: string, params: Record<string, unknown>) => {
  const res = await wormhole<{ users: { name: string }[] }>(method, params, founder.jwt);
  return res.result.users.map((user) => user.name);
};

beforeAll(async () => {
  await Promise.all([FOUNDER, STRANGER].map((user) => purgeUser(user.email)));
  [founder, stranger] = await Promise.all([FOUNDER, STRANGER].map(createUserAndGetJwt));
}, 30000);

afterAll(async () => {
  const db = await getDb();
  const userIds = [founder.userId, stranger.userId];
  await db.collection('enterprises').deleteMany({ owners: founder.userId });
  await db.collection('organizations').deleteMany({ owners: founder.userId });
  await db.collection('org_members').deleteMany({ userId: { $in: userIds } });
  await db.collection('teams').deleteMany({ members: { $in: userIds } });
  await Promise.all([FOUNDER, STRANGER].map((user) => purgeUser(user.email)));
  await closeDb();
});

describe('a new user', () => {
  it('gets a Personal team and no organization', async () => {
    const personal = await wormhole<{ team: { isPersonal: boolean } }>('teams.ensurePersonal', {}, founder.jwt);
    expect(personal.result.team.isPersonal).toBe(true);
    // Anything a sign-in hook did would land after the login call returned.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await membershipsOf(founder.userId)).toBe(0);
  });

  it('cannot create a team without an organization, and is not given one', async () => {
    expect((await wormhole('teams.create', { name: 'Nowhere' }, founder.jwt)).ok).toBe(false);
    expect(await membershipsOf(founder.userId)).toBe(0);
  });
});

describe('creating an enterprise', () => {
  it('makes the creator its owner, under their own name', async () => {
    const res = await wormhole<{
      enterprise: { id: string; role: string; members: { id: string; name: string; role: string }[] };
    }>('enterprises.create', { name: 'Own Space', slug: SLUG }, founder.jwt);
    expect(res.ok).toBe(true);
    enterpriseId = res.result.enterprise.id;
    expect(res.result.enterprise.members).toEqual([
      expect.objectContaining({ id: founder.userId, name: FOUNDER.name, role: 'owner' }),
    ]);
  });

  it('reports and refuses a taken slug, even when two people race for one', async () => {
    const check = (slug: string) =>
      wormhole<{ available: boolean }>('enterprises.checkSlug', { slug }, stranger.jwt);
    expect((await check(SLUG)).result.available).toBe(false);
    expect((await check(`${SLUG}-free`)).result.available).toBe(true);
    const race = await Promise.all(
      [1, 2].map(() => wormhole('enterprises.create', { name: 'Race', slug: `${SLUG}-race` }, founder.jwt)),
    );
    expect(race.filter((res) => res.ok)).toHaveLength(1);
    expect(race.find((res) => !res.ok)!.error).toMatch(/taken/i);
  });

  it('lets only its owner add an organization and a team', async () => {
    const org = { enterpriseId, name: 'Own Org', slug: SLUG };
    expect((await wormhole('orgs.create', org, stranger.jwt)).ok).toBe(false);
    const created = await wormhole<{ organization: { id: string } }>('orgs.create', org, founder.jwt);
    orgId = created.result.organization.id;
    expect((await wormhole('teams.create', { name: 'Theirs', orgId }, stranger.jwt)).ok).toBe(false);
    expect((await wormhole('teams.create', { name: 'Ours', orgId }, founder.jwt)).ok).toBe(true);
  });
});

describe('a stranger', () => {
  it('cannot join by organization id, not even with a Personal team stored there', async () => {
    const teams = (await getDb()).collection('teams');
    expect((await wormhole('orgs.join', { orgId }, stranger.jwt)).ok).toBe(false);
    const { insertedId } = await teams.insertOne({
      orgId, name: 'Personal', members: [stranger.userId], admins: [], code: SLUG, isPersonal: true, createdAt: new Date(),
    });
    expect((await wormhole('orgs.join', { orgId }, stranger.jwt)).ok).toBe(false);
    await teams.deleteOne({ _id: insertedId });
  });

  it('is not listed to the owner until they are on one of its teams', async () => {
    const searches = [
      ['enterprises.searchUsers', { enterpriseId }],
      ['orgs.searchUsers', { orgId }],
    ] as const;
    for (const [method, params] of searches) {
      expect(await namesFound(method, { ...params, q: '' })).toEqual([FOUNDER.name]);
      expect(await namesFound(method, { ...params, q: STRANGER.email })).toEqual([]);
    }
    await (await getDb()).collection('teams').updateOne({ orgId, name: 'Ours' }, { $addToSet: { members: stranger.userId } as never });
    for (const [method, params] of searches) {
      expect(await namesFound(method, { ...params, q: 'stranger' })).toEqual([STRANGER.name]);
    }
    expect((await wormhole('orgs.join', { orgId }, stranger.jwt)).ok).toBe(true);
  });
});
