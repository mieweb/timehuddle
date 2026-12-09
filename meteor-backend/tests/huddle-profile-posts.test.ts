import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, createUserAndGetJwt, getDb, ObjectId, purgeUser, wormhole } from './helpers';

const authorEmail = 'huddle-profile-author@test.dev';
const readerEmail = 'huddle-profile-reader@test.dev';
let author: Awaited<ReturnType<typeof createUserAndGetJwt>>;
let reader: typeof author;
const sharedTeam = new ObjectId();
const otherTeam = new ObjectId();
let personalTeamId: string;

interface Page {
  posts: { id: string; content: { text: string }; teamName: string; isPersonal: boolean }[];
  nextCursor: string | null;
}

function profile(jwt: string, cursor?: string) {
  return wormhole<Page>('huddle.getProfilePosts', { userId: author.userId, cursor }, jwt);
}

beforeAll(async () => {
  await Promise.all([purgeUser(authorEmail), purgeUser(readerEmail)]);
  author = await createUserAndGetJwt({ email: authorEmail, name: 'Profile Author', password: 'Password1!' });
  reader = await createUserAndGetJwt({ email: readerEmail, name: 'Profile Reader', password: 'Password1!' });
  const db = await getDb();
  const personal = await wormhole<{ team: { id: string } }>('teams.ensurePersonal', {}, author.jwt);
  expect(personal.ok).toBe(true);
  personalTeamId = personal.result.team.id;
  await db.collection('teams').insertMany([
    { _id: sharedTeam, name: 'Shared team', members: [author.userId, reader.userId], admins: [], code: String(sharedTeam) },
    { _id: otherTeam, name: 'Other team', members: [author.userId], admins: [], code: String(otherTeam) },
  ]);
  const createdAt = new Date('2024-05-12T09:00:00.000Z');
  const post = (text: string, teamId: string | ObjectId = String(sharedTeam)) => ({
    _id: new ObjectId(), teamId, userId: author.userId, createdAt, content: { text, mentions: [] },
  });
  await db.collection('huddlePosts').insertMany([
    post('shared', sharedTeam), // Legacy ObjectId team reference.
    post('other', String(otherTeam)),
    post('personal', personalTeamId),
    { ...post('draft'), status: 'draft' },
    { ...post('scheduled'), deliverAt: new Date('2099-06-01') },
    { ...post('delivered'), deliverAt: createdAt, deliveredAt: createdAt },
    { ...post('by the reader'), userId: reader.userId },
  ]);
});

afterAll(async () => {
  const db = await getDb();
  if (author && reader) {
    await db.collection('huddlePosts').deleteMany({ userId: { $in: [author.userId, reader.userId] } });
    await db.collection('teams').deleteMany({
      isPersonal: true, members: { $in: [author.userId, reader.userId] },
    });
  }
  await db.collection('teams').deleteMany({ _id: { $in: [sharedTeam, otherTeam] } });
  await Promise.all([purgeUser(authorEmail), purgeUser(readerEmail)]);
  await closeDb();
});

describe('profile Huddle posts', () => {
  it('shows each viewer the author’s posts in Huddles they can read', async () => {
    const teammate = await profile(reader.jwt);
    expect(teammate.ok).toBe(true);
    expect(teammate.result.posts.map((p) => p.content.text).sort()).toEqual(['delivered', 'shared']);
    expect(teammate.result.posts.every((p) => p.teamName === 'Shared team' && !p.isPersonal)).toBe(true);
    const own = await profile(author.jwt);
    expect(own.result.posts.map((p) => p.content.text).sort()).toEqual([
      'delivered', 'other', 'personal', 'scheduled', 'shared',
    ]);
    expect(own.result.posts.find((p) => p.content.text === 'personal')?.isPersonal).toBe(true);
  });

  it('paginates posts with tied timestamps even if the cursor post is removed', async () => {
    const db = await getDb();
    const createdAt = new Date('2025-01-02T03:04:05Z');
    const copies = Array.from({ length: 21 }, () => ({
      _id: new ObjectId(), teamId: String(sharedTeam), userId: author.userId, createdAt,
      content: { text: 'same timestamp', mentions: [] },
    }));
    await db.collection('huddlePosts').insertMany(copies);
    try {
      const first = await profile(reader.jwt);
      expect(first.result.posts).toHaveLength(20);
      expect(first.result.nextCursor).toBeTypeOf('string');
      const ids = copies.map((p) => String(p._id)).reverse();
      expect(first.result.posts.map((p) => p.id)).toEqual(ids.slice(0, 20));
      await db.collection('huddlePosts').deleteOne({ _id: new ObjectId(ids[19]) });
      const next = await profile(reader.jwt, first.result.nextCursor!);
      expect(next.result.posts.map((p) => p.content.text)).toEqual(['same timestamp', 'delivered', 'shared']);
      expect(next.result.posts[0].id).toBe(ids[20]);
      expect(next.result.nextCursor).toBeNull();
    } finally {
      await db.collection('huddlePosts').deleteMany({ _id: { $in: copies.map((p) => p._id) } });
    }
  });

  it('rejects malformed cursors and inaccessible profiles', async () => {
    expect((await profile(reader.jwt, 'broken')).ok).toBe(false);
    const denied = await wormhole('huddle.getProfilePosts', { userId: 'unrelated-user' }, reader.jwt);
    expect(denied.ok).toBe(false);
  });

  it('keeps a team’s posts private when only the profile is visible to an org admin', async () => {
    const db = await getDb();
    const orgId = new ObjectId().toHexString();
    await db.collection('org_members').insertMany([
      { orgId, userId: reader.userId, role: 'admin' },
      { orgId, userId: author.userId, role: 'member' },
    ]);
    try {
      await db.collection('teams').updateOne({ _id: sharedTeam }, { $set: { members: [author.userId] } });
      const result = await profile(reader.jwt);
      expect(result.ok).toBe(true);
      expect(result.result).toEqual({ posts: [], nextCursor: null });
    } finally {
      await db.collection('teams').updateOne({ _id: sharedTeam }, { $set: { members: [author.userId, reader.userId] } });
      await db.collection('org_members').deleteMany({ orgId });
    }
  });
});
