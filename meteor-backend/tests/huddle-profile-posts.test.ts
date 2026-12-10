import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, createUserAndGetJwt, getDb, ObjectId, purgeUser, wormhole } from './helpers';

const authorEmail = 'huddle-profile-author@test.dev';
const readerEmail = 'huddle-profile-reader@test.dev';
const adminEmail = 'huddle-profile-team-admin@test.dev';
let author: Awaited<ReturnType<typeof createUserAndGetJwt>>;
let reader: typeof author;
let admin: typeof author;
const sharedTeam = new ObjectId();
const otherTeam = new ObjectId();
let personalTeamId: string;

interface Page {
  posts: {
    id: string;
    teamId: string;
    userId: string;
    content: { text: string };
    teamName: string;
    isPersonal: boolean;
    isSessionPlan: boolean;
  }[];
  nextCursor: string | null;
}

function profile(jwt: string, cursor?: string) {
  return wormhole<Page>('huddle.getProfilePosts', { userId: author.userId, cursor }, jwt);
}

beforeAll(async () => {
  await Promise.all([purgeUser(authorEmail), purgeUser(readerEmail), purgeUser(adminEmail)]);
  author = await createUserAndGetJwt({ email: authorEmail, name: 'Profile Author', password: 'Password1!' });
  reader = await createUserAndGetJwt({ email: readerEmail, name: 'Profile Reader', password: 'Password1!' });
  admin = await createUserAndGetJwt({ email: adminEmail, name: 'Profile Team Admin', password: 'Password1!' });
  const db = await getDb();
  const personal = await wormhole<{ team: { id: string } }>('teams.ensurePersonal', {}, author.jwt);
  expect(personal.ok).toBe(true);
  personalTeamId = personal.result.team.id;
  await db.collection('teams').insertMany([
    { _id: sharedTeam, name: 'Shared team', members: [author.userId, reader.userId, admin.userId], admins: [admin.userId], code: String(sharedTeam) },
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
  if (author && reader && admin) {
    await db.collection('huddlePosts').deleteMany({ userId: { $in: [author.userId, reader.userId] } });
    await db.collection('teams').deleteMany({
      isPersonal: true, members: { $in: [author.userId, reader.userId, admin.userId] },
    });
  }
  await db.collection('teams').deleteMany({ _id: { $in: [sharedTeam, otherTeam] } });
  const destinations = [String(sharedTeam), personalTeamId].filter(Boolean);
  await db.collection('huddleConversations').deleteMany({ teamId: { $in: destinations } });
  await db.collection('notifications').deleteMany({ 'data.teamId': { $in: destinations } });
  await Promise.all([purgeUser(authorEmail), purgeUser(readerEmail), purgeUser(adminEmail)]);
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

  it('excludes a team the viewer administers without having joined it', async () => {
    const db = await getDb();
    const teams = db.collection('teams');
    await teams.updateOne({ _id: otherTeam }, { $set: { admins: [admin.userId] } });
    try {
      const page = await profile(admin.jwt);
      expect(page.ok, page.error).toBe(true);
      expect(page.result.posts.map((p) => p.content.text).sort()).toEqual(['delivered', 'shared']);

      const other = await db.collection('huddlePosts').findOne({ teamId: String(otherTeam), userId: author.userId });
      expect(other).toBeTruthy();
      const params = { teamId: String(otherTeam), postId: String(other!._id) };
      const link = await wormhole<{ post: unknown }>('huddle.getLinkedPost', params, admin.jwt);
      expect(link.ok, link.error).toBe(true);
      expect(link.result.post).toBeNull();
    } finally {
      await teams.updateOne({ _id: otherTeam }, { $set: { admins: [] } });
    }
  });

  it('opens a visible older post whose 24-hex id was stored as a string', async () => {
    const post = {
      _id: new ObjectId().toHexString(),
      userId: author.userId,
      teamId: sharedTeam,
      content: { text: 'Older field notes', mentions: [] },
      createdAt: new Date('2021-03-17T09:00:00Z'),
    };
    const posts = (await getDb()).collection<typeof post>('huddlePosts');
    await posts.insertOne(post);
    try {
      const link = await wormhole<{ post: { id: string; teamId: string } }>('huddle.getLinkedPost', {
        teamId: String(sharedTeam), postId: post._id,
      }, reader.jwt);
      expect(link.ok, link.error).toBe(true);
      expect(link.result.post).toMatchObject({ id: post._id, teamId: String(sharedTeam) });
    } finally {
      await posts.deleteOne({ _id: post._id });
    }
  });

  it('identifies only the earliest eligible post even when the plan is on the next page', async () => {
    const collection = (await getDb()).collection('huddlePosts');
    const clockEventId = new ObjectId().toHexString();
    const base = Date.now();
    const post = (text: string, offset: number) => ({
      _id: new ObjectId(), userId: author.userId, teamId: String(sharedTeam), clockEventId,
      createdAt: new Date(base + offset), content: { text, mentions: [] },
    });
    const plan = { ...post('Plan for this shift', 3), teamId: sharedTeam };
    const replies = Array.from({ length: 20 }, (_, i) => post('Unmarked historical reply', 4 + i));
    await collection.insertMany([
      { ...post('Private', 0), audienceIds: [author.userId] },
      { ...post('Draft', 1), status: 'draft' },
      { ...post('Timer update', 2), sessionUpdate: true },
      plan,
      ...replies,
    ]);
    try {
      const first = await profile(reader.jwt);
      expect(first.ok, first.error).toBe(true);
      expect(first.result.posts.map((p) => p.id)).toEqual(replies.map((p) => String(p._id)).reverse());
      expect(first.result.posts.every((p) => p.isSessionPlan === false)).toBe(true);
      expect(first.result.nextCursor).toBeTypeOf('string');
      const second = await profile(reader.jwt, first.result.nextCursor!);
      expect(second.ok, second.error).toBe(true);
      expect(second.result.posts.filter((p) => p.isSessionPlan).map((p) => p.id)).toEqual([String(plan._id)]);
    } finally {
      await collection.deleteMany({ clockEventId });
    }
  });

  it('flags a linked post as its session’s plan only when it is the earliest eligible one', async () => {
    const collection = (await getDb()).collection('huddlePosts');
    const clockEventId = new ObjectId().toHexString();
    const base = Date.now();
    const post = (text: string, offset: number) => ({
      _id: new ObjectId(), userId: author.userId, teamId: String(sharedTeam), clockEventId,
      createdAt: new Date(base + offset), content: { text, mentions: [] },
    });
    const [plan, reply] = [post('Plan for this shift', 1), post('Unmarked historical reply', 2)];
    await collection.insertMany([{ ...post('Timer update', 0), sessionUpdate: true }, plan, reply]);
    const flagOf = async (id: ObjectId) => {
      const link = await wormhole<{ post: { isSessionPlan: boolean } }>('huddle.getLinkedPost', {
        teamId: String(sharedTeam), postId: String(id),
      }, reader.jwt);
      expect(link.ok, link.error).toBe(true);
      return link.result.post.isSessionPlan;
    };
    try {
      expect(await flagOf(plan._id)).toBe(true);
      expect(await flagOf(reply._id)).toBe(false);
    } finally {
      await collection.deleteMany({ clockEventId });
    }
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
      await db.collection('teams').updateOne({ _id: sharedTeam }, { $set: { members: [author.userId, reader.userId, admin.userId] } });
      await db.collection('org_members').deleteMany({ orgId });
    }
  });

  it('matches Huddle for workday, direct, group and Personal posts', async () => {
    const teamId = String(sharedTeam);
    async function createPost(text: string, destination: Record<string, string>) {
      const sent = await wormhole<{ id: string }>('huddle.createPost', {
        teamId, content: { text, mentions: [] }, ...destination,
      }, author.jwt);
      expect(sent.ok, sent.error).toBe(true);
      return sent.result.id;
    }
    const privateIds: string[] = [];
    for (const kind of ['direct', 'group']) {
      const conversation = await wormhole<{ id: string }>('huddle.conversations.create', {
        teamId, kind, memberIds: [reader.userId], ...(kind === 'group' && { label: 'Review' }),
      }, author.jwt);
      expect(conversation.ok, conversation.error).toBe(true);
      privateIds.push(await createPost(kind, { conversationId: conversation.result.id }));
    }
    const workday = await createPost('workday update', {});
    const personal = await createPost('personal update', { teamId: personalTeamId });
    // Include the pre-conversation and ObjectId-team fixtures from setup.
    const since = '2024-01-01T00:00:00.000Z';
    for (const viewer of [author, reader, admin]) {
      const teamFeed = await wormhole<Page>('huddle.getPosts', { teamId, since }, viewer.jwt);
      expect(teamFeed.ok, teamFeed.error).toBe(true);
      const page = await profile(viewer.jwt);
      expect(page.ok, page.error).toBe(true);
      const ids = page.result.posts.map((p) => p.id);
      expect(ids).toContain(workday);
      for (const id of privateIds) expect(ids.includes(id)).toBe(viewer !== admin);
      expect(ids.includes(personal)).toBe(viewer === author);
      expect(page.result.posts.filter((p) => p.teamId === teamId).map((p) => p.id).sort())
        .toEqual(teamFeed.result.posts.filter((p) => p.userId === author.userId).map((p) => p.id).sort());
      if (viewer === author) {
        const own = await wormhole<Page>('huddle.getMyPosts', { since }, author.jwt);
        expect(own.ok, own.error).toBe(true);
        expect(page.result.posts.filter((p) => p.isPersonal).map((p) => p.id).sort())
          .toEqual(own.result.posts.map((p) => p.id).sort());
      }
    }

    // The old DM still names the reader in its audience after they leave.
    // Keep the profile accessible via a different team to test post visibility.
    const teams = (await getDb()).collection('teams');
    try {
      await teams.updateOne({ _id: otherTeam }, { $set: { members: [author.userId, reader.userId] } });
      await teams.updateOne({ _id: sharedTeam }, { $set: { members: [author.userId, admin.userId] } });
      const afterLeaving = await profile(reader.jwt);
      expect(afterLeaving.ok, afterLeaving.error).toBe(true);
      expect(afterLeaving.result.posts.map((p) => p.content.text)).toEqual(['other']);
    } finally {
      await teams.updateOne({ _id: sharedTeam }, { $set: { members: [author.userId, reader.userId, admin.userId] } });
      await teams.updateOne({ _id: otherTeam }, { $set: { members: [author.userId] } });
    }
  });
});
