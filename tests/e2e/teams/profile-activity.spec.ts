import { expect, test } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';

import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';
import {
  deletePost,
  getUserIdByEmail,
  inboxMessage,
  postFromHuddle,
  seedPost,
} from '../huddle/helpers';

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
    createdAt: new Date(now.getTime() - 730 * 86_400_000),
    updatedAt: new Date(now.getTime() - 730 * 86_400_000),
  };
  const recent = {
    ...post('A new message in this direct conversation'),
    conversationId: update.conversationId,
    audienceIds: update.audienceIds,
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
  const privateUpdate = {
    ...post('Update from another conversation on our shared team'),
    conversationId: groupId.toHexString(),
    audienceIds: [authorId, otherMemberId],
  };
  const hidden = [
    { ...post('Update from the author-only team'), teamId: privateTeamId.toHexString() },
    privateUpdate,
    { ...post('Unpublished draft'), status: 'draft' },
    {
      ...post('Awaiting delivery'),
      deliverAt: new Date(now.getTime() + 86400000),
      deliveredAt: null,
    },
    { ...post('Update by another author'), userId: viewerId },
  ];
  const seeded = [update, recent, filePost, ...hidden];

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
    await expect(fileLink).toContainText(filename);
    const loadOlder = activity.getByRole('button', { name: 'Load older posts' });
    while (!(await updateLink.count()) && (await loadOlder.isVisible())) {
      const nextPage = page.waitForResponse('**/api/huddle_getProfilePosts');
      await loadOlder.click();
      await nextPage;
    }
    await expect(updateLink).toContainText(visibleText);
    for (const item of hidden) await expect(linkTo(item._id)).toHaveCount(0);

    const destination = new URL((await fileLink.getAttribute('href'))!, page.url());
    expect(destination.pathname).toBe('/app/huddle');
    expect(destination.searchParams.get('team')).toBe(sharedTeamId.toHexString());
    const directRead = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/huddle_getLinkedPost') &&
        response.request().postDataJSON()?.postId === update._id.toHexString(),
    );
    await updateLink.click();
    expect((await directRead).ok()).toBe(true);
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/app/huddle' &&
        url.searchParams.get('team') === sharedTeamId.toHexString() &&
        url.searchParams.get('conversation') === `conversation:${directId}`,
    );
    await expect(page.getByRole('heading', { name: TEST_USERS.member1.name })).toBeVisible();
    await expect(inboxMessage(page, visibleText)).toBeVisible();
    await expect(inboxMessage(page, filename)).toHaveCount(0);
    await page.reload();
    await expect(inboxMessage(page, visibleText)).toBeVisible();
    const archivedLink = page.url();
    await page.getByRole('button', { name: 'Show recent messages' }).click();
    await expect(inboxMessage(page, recent.content.text)).toBeVisible();
    await page.goBack();
    await expect(inboxMessage(page, visibleText)).toBeVisible();
    await page.getByRole('button', { name: /Switch organization and team/ }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Test Team Alpha\b/ })
      .click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('team') === String(baseline._id) &&
        !url.searchParams.has('post') &&
        !url.searchParams.has('conversation'),
    );
    await expect(page.getByRole('log', { name: 'Messages' })).toBeVisible();

    await page.goto(archivedLink);
    await expect(inboxMessage(page, visibleText)).toBeVisible();
    const reply = 'Thanks for the original notes';
    await postFromHuddle(page, reply);
    await expect(inboxMessage(page, reply)).toBeVisible();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('conversation') === `conversation:${directId}` &&
        !url.searchParams.has('post'),
    );

    await page.goto('/app/profile/member1');
    await fileLink.click();
    await expect(inboxMessage(page, filename)).toBeVisible();

    await page.goto(`/app/huddle?team=${sharedTeamId}&post=${privateUpdate._id}`);
    await expect(page.getByText('This post isn’t here', { exact: true })).toBeVisible();
    await expect(inboxMessage(page, privateUpdate.content.text)).toHaveCount(0);
  } finally {
    try {
      await posts.deleteMany({
        teamId: { $in: [sharedTeamId.toHexString(), privateTeamId.toHexString()] },
      });
      await db.collection('huddleConversations').deleteMany({ teamId: sharedTeamId.toHexString() });
      await teams.deleteMany({ _id: { $in: [sharedTeamId, privateTeamId] } });
    } finally {
      await client.close();
    }
  }
});

test('a Personal post reopens Huddle after a team switch on the author’s profile', async ({
  page,
}) => {
  // On a fresh database the app provisions Personal after the login redirect.
  const [personalResponse] = await Promise.all([
    page.waitForResponse((res) => res.url().endsWith('/api/teams_ensurePersonal') && res.ok()),
    loginAs(page, TEST_USERS.member1),
  ]);
  const { result } = (await personalResponse.json()) as { result: { team: { id: string } } };
  const initialTeamId = await selectSharedTestTeam(page);
  const authorId = await getUserIdByEmail(TEST_USERS.member1.email);
  const client = await MongoClient.connect(mongoUrl);
  const teams = client.db().collection('teams');
  const otherTeamId = new ObjectId();
  const otherTeamName = `Profile switch ${otherTeamId}`;

  const text = `Personal field notes ${new ObjectId()}`;
  let postId: string | undefined;
  try {
    postId = await seedPost(page, { teamId: result.team.id, text });
    const initialTeam = await teams.findOne({ _id: new ObjectId(initialTeamId) });
    if (!initialTeam) throw new Error('Missing shared team');
    await teams.insertOne({
      _id: otherTeamId,
      name: otherTeamName,
      code: otherTeamId.toHexString(),
      orgId: initialTeam.orgId,
      members: [authorId],
      admins: [authorId],
      createdBy: authorId,
      createdAt: new Date(),
      isPersonal: false,
    });
    await page.goto('/app/huddle');
    await expect(page.getByRole('log', { name: 'Messages' })).toBeVisible();
    const switcher = page.getByRole('button', { name: /Switch organization and team/ });
    await expect(switcher).toContainText('Test Team Alpha');
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByRole('menuitem', { name: 'Profile', exact: true }).click();
    await expect(page).toHaveURL(/\/app\/profile\/member1/);

    // Huddle is now hidden by React Activity. Change its team while its effects are paused.
    await switcher.click();
    await page.getByRole('dialog').getByRole('button', { name: otherTeamName }).click();
    await expect(switcher).toContainText(otherTeamName);
    const activity = page.getByRole('tabpanel', { name: 'Activity' });
    await expect(activity.getByRole('heading', { name: 'Huddle posts' })).toBeVisible();
    const personalLink = activity.getByRole('link').filter({ hasText: text });
    await expect(personalLink).toContainText('Personal');
    const href = new URL((await personalLink.getAttribute('href'))!, page.url());
    expect(href.searchParams.get('post')).toBe(postId);
    expect(href.searchParams.get('view')).toBe('me');
    await personalLink.click();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === '/app/huddle' &&
        url.searchParams.get('view') === 'me' &&
        url.searchParams.has('conversation') &&
        !url.searchParams.has('post'),
    );
    await expect(inboxMessage(page, text)).toBeVisible();
  } finally {
    try {
      await Promise.all([postId && deletePost(postId), teams.deleteOne({ _id: otherTeamId })]);
    } finally {
      await client.close();
    }
  }
});

test('a scheduled profile post waits for the team’s open workday before opening its conversation', async ({
  page,
}) => {
  const client = await MongoClient.connect(mongoUrl);
  const db = client.db();
  const teamId = new ObjectId();
  const workdayId = new ObjectId();
  const postId = new ObjectId();
  const userId = await getUserIdByEmail(TEST_USERS.member1.email);
  const now = new Date();
  const text = 'Scheduled agenda for the afternoon';
  let releaseTopics!: () => void;
  const waitForRelease = new Promise<void>((resolve) => {
    releaseTopics = resolve;
  });

  try {
    const baseline = await db.collection('teams').findOne({ code: 'TEST01' });
    if (!baseline) throw new Error('Missing TEST01 seed team');
    await db.collection('teams').insertOne({
      _id: teamId,
      code: teamId.toHexString(),
      name: 'Scheduled fieldwork',
      orgId: baseline.orgId,
      members: [userId],
      admins: [userId],
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection('huddleConversations').insertOne({
      _id: workdayId,
      teamId: teamId.toHexString(),
      kind: 'workday',
      open: true,
      dateKey: now.toISOString().slice(0, 10),
      startedAt: now,
      closedAt: null,
      createdAt: now,
    });
    await db.collection('huddlePosts').insertOne({
      _id: postId,
      teamId: teamId.toHexString(),
      userId,
      content: { text, mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
      deliverAt: new Date(now.getTime() + 86400000),
      createdAt: now,
      updatedAt: now,
    });

    await loginAs(page, TEST_USERS.member1);
    await page.goto('/app/profile/member1');
    const activity = page.getByRole('tabpanel', { name: 'Activity' });
    const link = activity.locator(`a[href*="post=${postId}"]`);
    await expect(link).toContainText('Scheduled');
    await page.route('**/api/huddle_conversations_list', async (route) => {
      if (route.request().postDataJSON()?.teamId === teamId.toHexString()) await waitForRelease;
      await route.continue();
    });

    await link.click();
    await expect(
      page.getByRole('status', { name: 'Loading conversation for this post' }),
    ).toBeVisible();
    expect(new URL(page.url()).searchParams.get('post')).toBe(postId.toHexString());
    releaseTopics();
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('conversation') === `conversation:${workdayId}`,
    );
    await expect(inboxMessage(page, text)).toBeVisible();
  } finally {
    releaseTopics();
    try {
      await db.collection('huddlePosts').deleteOne({ _id: postId });
      await db.collection('huddleConversations').deleteOne({ _id: workdayId });
      await db.collection('teams').deleteOne({ _id: teamId });
    } finally {
      await client.close();
    }
  }
});
