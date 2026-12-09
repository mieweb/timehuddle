import { expect, test } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';

import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';
import { deletePost, getUserIdByEmail, inboxMessage, seedPost } from '../huddle/helpers';

const mongoUrl =
  process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test('profile Activity opens the author’s shared Huddle posts and excludes hidden posts', async ({
  page,
}) => {
  test.setTimeout(60000);

  const [authorId, viewerId, otherMemberId] = await Promise.all([
    getUserIdByEmail(TEST_USERS.member1.email),
    getUserIdByEmail(TEST_USERS.member2.email),
    getUserIdByEmail(TEST_USERS.member3.email),
  ]);
  const client = await MongoClient.connect(mongoUrl);
  const db = client.db();
  const teams = db.collection('teams');
  const posts = db.collection('huddlePosts');
  const sharedTeamId = new ObjectId();
  const privateTeamId = new ObjectId();
  const directId = new ObjectId();
  const groupId = new ObjectId();
  const now = new Date();

  function post(text: string) {
    return {
      _id: new ObjectId(),
      userId: authorId,
      teamId: sharedTeamId.toHexString(),
      content: { text, mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  const update = {
    ...post('Field notes for #42 are in `field_log.md`.'),
    conversationId: directId.toHexString(),
    audienceIds: [authorId, viewerId],
  };
  const visibleText = 'Field notes for #42 are in field_log.md.';
  const filename = 'field-notes.pdf';
  const filePost = {
    ...post(''),
    attachments: [
      {
        type: 'file',
        mediaId: new ObjectId().toHexString(),
        filename,
        url: '/uploads/media/field-notes.pdf',
      },
    ],
  };
  const hidden = [
    { ...post('Update from the author-only team'), teamId: privateTeamId.toHexString() },
    {
      ...post('Update from another conversation on our shared team'),
      conversationId: groupId.toHexString(),
      audienceIds: [authorId, otherMemberId],
    },
    { ...post('Unpublished draft'), status: 'draft' },
    {
      ...post('Awaiting delivery'),
      deliverAt: new Date(now.getTime() + 86400000),
      deliveredAt: null,
    },
    { ...post('Update by another author'), userId: viewerId },
  ];
  const seeded = [update, filePost, ...hidden];

  try {
    const baseline = await teams.findOne({ code: 'TEST01' });
    if (!baseline) throw new Error('Missing TEST01 seed team');
    await teams.insertMany(
      [
        {
          _id: sharedTeamId,
          name: 'Shared fieldwork',
          members: [authorId, viewerId, otherMemberId],
        },
        { _id: privateTeamId, name: 'Private fieldwork', members: [authorId] },
      ].map((team) => ({
        ...team,
        code: team._id.toHexString(),
        orgId: baseline.orgId,
        admins: [authorId],
        createdBy: authorId,
        createdAt: now,
        updatedAt: now,
        isPersonal: false,
      })),
    );
    const conversation = {
      teamId: sharedTeamId.toHexString(),
      createdAt: now,
      createdBy: authorId,
    };
    await db.collection('huddleConversations').insertMany([
      {
        ...conversation,
        _id: directId,
        kind: 'direct',
        directKey: [conversation.teamId, ...[authorId, viewerId].sort()].join(':'),
        memberIds: [authorId, viewerId],
      },
      {
        ...conversation,
        _id: groupId,
        kind: 'group',
        label: 'Field leads',
        memberIds: [authorId, otherMemberId],
      },
    ]);
    await posts.insertMany(seeded);
    await loginAs(page, TEST_USERS.member2);
    await page.goto('/app/profile/member1');

    const activity = page.getByRole('tabpanel', { name: 'Activity' });
    const linkTo = (id: ObjectId) => activity.locator(`a[href*="post=${id}"]`);
    const updateLink = linkTo(update._id);
    const fileLink = linkTo(filePost._id);
    await expect(updateLink).toContainText(visibleText);
    await expect(fileLink).toContainText(filename);
    for (const item of hidden) await expect(linkTo(item._id)).toHaveCount(0);

    const destination = new URL((await fileLink.getAttribute('href'))!, page.url());
    expect(destination.pathname).toBe('/app/huddle');
    expect(destination.searchParams.get('team')).toBe(sharedTeamId.toHexString());
    await updateLink.click();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/app/huddle' &&
        url.searchParams.get('team') === sharedTeamId.toHexString() &&
        url.searchParams.get('conversation') === `conversation:${directId}`,
    );
    await expect(page.getByRole('heading', { name: TEST_USERS.member1.name })).toBeVisible();
    await expect(inboxMessage(page, visibleText)).toBeVisible();
    await expect(inboxMessage(page, filename)).toHaveCount(0);

    await page.goBack();
    await fileLink.click();
    await expect(inboxMessage(page, filename)).toBeVisible();
  } finally {
    try {
      await posts.deleteMany({ _id: { $in: seeded.map((p) => p._id) } });
      await db.collection('huddleConversations').deleteMany({ teamId: sharedTeamId.toHexString() });
      await teams.deleteMany({ _id: { $in: [sharedTeamId, privateTeamId] } });
    } finally {
      await client.close();
    }
  }
});

test('a Personal post opens from the author’s profile while a regular team is selected', async ({
  page,
}) => {
  await loginAs(page, TEST_USERS.member1);
  await selectSharedTestTeam(page);
  const userId = await getUserIdByEmail(TEST_USERS.member1.email);
  const client = await MongoClient.connect(mongoUrl);
  let personalTeamId: string;
  try {
    const personal = await client
      .db()
      .collection('teams')
      .findOne({ isPersonal: true, members: userId });
    if (!personal) throw new Error('Missing personal team after sign-in');
    personalTeamId = String(personal._id);
  } finally {
    await client.close();
  }

  const text = `Personal field notes ${new ObjectId()}`;
  const postId = await seedPost(page, { teamId: personalTeamId, text });
  try {
    await page.goto('/app/profile/member1');
    const activity = page.getByRole('tabpanel', { name: 'Activity' });
    await expect(activity.getByRole('heading', { name: 'Huddle posts' })).toBeVisible();
    const personalLink = activity.getByRole('link').filter({ hasText: text });
    await expect(personalLink).toContainText('Personal');
    const href = new URL((await personalLink.getAttribute('href'))!, page.url());
    expect(href.searchParams.get('post')).toBe(postId);
    expect(href.searchParams.get('view')).toBe('me');
    await personalLink.click();
    await expect(page).toHaveURL(
      (url) => url.pathname === '/app/huddle' && url.searchParams.get('view') === 'me',
    );
    await expect(inboxMessage(page, text)).toBeVisible();
  } finally {
    await deletePost(postId);
  }
});
