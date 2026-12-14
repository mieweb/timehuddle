/**
 * Huddle conversation topics (#866 M5) — the composer says where a post goes,
 * warns before sending one that won't show in the thread being read, and keeps
 * the draft when the workday closes while it is being written.
 *
 * Edge cases 7, 8 and 34 of the #866 plan.
 */
import { expect, test, type Page } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { selectSharedTestTeam } from '../fixtures/team';
import {
  getUserIdByEmail,
  groupInboxBy,
  inboxComposer,
  inboxSearch,
  seedPost,
  sendFromInbox,
} from './helpers';

const MONGO_URL =
  process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0';

async function withDb<T>(fn: (db: import('mongodb').Db) => Promise<T>): Promise<T> {
  const client = await MongoClient.connect(MONGO_URL);
  try {
    return await fn(client.db());
  } finally {
    await client.close();
  }
}

function uniqueToken(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Today in the browser's (and test runner's) local time, YYYY-MM-DD. */
function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The team's open workday id, opening one for today if none is. */
async function ensureOpenWorkday(teamId: string): Promise<string> {
  return withDb(async (db) => {
    const open = await db.collection('huddleConversations').findOne({ teamId, open: true });
    if (open) return open._id.toHexString();
    const { insertedId } = await db.collection('huddleConversations').insertOne({
      teamId,
      kind: 'workday',
      dateKey: todayKey(),
      open: true,
      closedAt: null,
      startedAt: new Date(),
      startedBy: null,
      createdAt: new Date(),
    });
    return insertedId.toHexString();
  });
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * A closed workday dated `dateKey` holding one post, so its thread is listed.
 * `closedHoursAgo` is how long ago it closed: the team's window (two weeks by
 * default) decides whether it still takes posts. Returns the workday's and the
 * post's ids, for cleanup.
 */
async function seedClosedWorkday(params: {
  teamId: string;
  userId: string;
  dateKey: string;
  text: string;
  closedHoursAgo: number;
}): Promise<{ workdayId: ObjectId; postId: ObjectId }> {
  return withDb(async (db) => {
    const workdayId = new ObjectId();
    await db.collection('huddleConversations').insertOne({
      _id: workdayId,
      teamId: params.teamId,
      kind: 'workday',
      dateKey: params.dateKey,
      startedAt: new Date(Date.now() - params.closedHoursAgo * HOUR_MS - 2 * HOUR_MS),
      closedAt: new Date(Date.now() - params.closedHoursAgo * HOUR_MS),
      startedBy: params.userId,
      createdAt: new Date(),
    });
    const postId = new ObjectId();
    const createdAt = new Date(Date.now() - params.closedHoursAgo * HOUR_MS - HOUR_MS);
    await db.collection('huddlePosts').insertOne({
      _id: postId,
      teamId: params.teamId,
      userId: params.userId,
      content: { text: params.text, mentions: [] },
      attachments: [],
      likes: [],
      commentCount: 0,
      conversationId: workdayId.toHexString(),
      createdAt,
      updatedAt: createdAt,
    });
    return { workdayId, postId };
  });
}

/**
 * A teammate starts the next huddle behind this page's back: the open workday
 * closes, `closedHoursAgo` hours ago (0 is just now).
 */
async function startNextHuddleElsewhere(teamId: string, closedHoursAgo = 0): Promise<ObjectId> {
  return withDb(async (db) => {
    await db.collection('huddleConversations').updateOne(
      { teamId, open: true },
      {
        $set: { closedAt: new Date(Date.now() - closedHoursAgo * HOUR_MS) },
        $unset: { open: '' },
      },
    );
    const { insertedId } = await db.collection('huddleConversations').insertOne({
      teamId,
      kind: 'workday',
      dateKey: todayKey(),
      open: true,
      closedAt: null,
      startedAt: new Date(),
      startedBy: 'a-teammate',
      createdAt: new Date(),
    });
    return insertedId;
  });
}

const sendWarning = (page: Page) => page.getByRole('alertdialog');

test.describe('Huddle conversation topics', () => {
  test.setTimeout(90000);

  let teamId: string;
  let userId: string;
  const cleanup: { conversations: ObjectId[]; posts: ObjectId[] } = {
    conversations: [],
    posts: [],
  };

  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    teamId = await selectSharedTestTeam(page);
    userId = await getUserIdByEmail(TEST_USERS.owner1.email);
    await ensureOpenWorkday(teamId);
  });

  test.afterEach(async () => {
    await withDb(async (db) => {
      if (cleanup.posts.length) {
        await db.collection('huddlePosts').deleteMany({ _id: { $in: cleanup.posts } });
      }
      if (cleanup.conversations.length) {
        await db
          .collection('huddleConversations')
          .deleteMany({ _id: { $in: cleanup.conversations } });
      }
    });
    cleanup.posts = [];
    cleanup.conversations = [];
  });

  test('a workday past the team window is locked: the box is off until a destination is picked, then the post goes there (rows 8, 34)', async ({
    page,
  }) => {
    const seeded = await seedClosedWorkday({
      teamId,
      userId,
      dateKey: '2026-01-05',
      text: uniqueToken('closed-day'),
      closedHoursAgo: 21 * 24,
    });
    cleanup.conversations.push(seeded.workdayId);
    cleanup.posts.push(seeded.postId);

    await page.goto('/app/huddle');
    await groupInboxBy(page, 'Standup');
    await page
      .getByRole('button', { name: /Mon, Jan 5/ })
      .first()
      .click();

    // Closed, and nothing can be written until the writer says where it goes.
    await expect(page.getByText('Closed', { exact: true })).toBeVisible();
    await expect(inboxComposer(page)).toBeDisabled();
    await expect(inboxComposer(page)).toHaveAttribute('placeholder', /Choose where to post/);

    await page.getByRole('button', { name: 'Choose where to post' }).click();
    // The closed day itself is not on the list; the open workday is.
    await expect(page.getByRole('menuitem', { name: /Mon, Jan 5/ })).toHaveCount(0);
    await page
      .getByRole('menuitem', { name: new RegExp(`Open$`) })
      .first()
      .click();

    await expect(inboxComposer(page)).toBeEnabled();
    const draft = uniqueToken('from-closed');
    await inboxComposer(page).fill(draft);
    await sendFromInbox(page);
    // Picking the destination was the decision: no warning, and the post opens there.
    await expect(sendWarning(page)).toBeHidden();
    await expect(page.getByRole('log', { name: 'Messages' }).getByText(draft)).toBeVisible({
      timeout: 20000,
    });
    expect(new URL(page.url()).searchParams.get('conversation')).not.toBe(
      `conversation:${seeded.workdayId.toHexString()}`,
    );
    const sent = await withDb((db) =>
      db.collection('huddlePosts').findOne({ 'content.text': draft }),
    );
    if (sent) cleanup.posts.push(sent._id);
    expect(sent?.conversationId).not.toBe(seeded.workdayId.toHexString());
  });

  test('a post a search would hide warns first; Cancel keeps the draft', async ({ page }) => {
    // A post to find, so the search leaves its thread (and the message box) on screen.
    const needle = uniqueToken('needle');
    const needlePostId = await seedPost(page, { teamId, text: needle });
    cleanup.posts.push(new ObjectId(needlePostId));
    await page.goto('/app/huddle');
    // In All a search filters post by post; a thread-based grouping keeps the whole thread.
    await groupInboxBy(page, 'All');
    await inboxSearch(page).fill(needle);
    const draft = uniqueToken('hidden-by-search');
    await inboxComposer(page).fill(draft);

    await sendFromInbox(page);
    await expect(sendWarning(page)).toContainText('would hide it');
    await sendWarning(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(sendWarning(page)).toBeHidden();
    await expect(inboxComposer(page)).toHaveValue(draft);
    expect(
      await withDb((db) => db.collection('huddlePosts').countDocuments({ 'content.text': draft })),
    ).toBe(0);
  });

  test('a destination picked by hand skips the warning, then clears a search that would hide the post', async ({
    page,
  }) => {
    const needle = uniqueToken('needle');
    const needlePostId = await seedPost(page, { teamId, text: needle });
    cleanup.posts.push(new ObjectId(needlePostId));
    await page.goto('/app/huddle');
    await groupInboxBy(page, 'All');
    await inboxSearch(page).fill(needle);
    const draft = uniqueToken('picked-hidden');
    await inboxComposer(page).fill(draft);

    await page.getByRole('button', { name: /Choose where this post goes/ }).click();
    await page.getByRole('menuitem', { name: /Open$/ }).first().click();
    await sendFromInbox(page);

    // Picking was the decision: no dialog. But the search would hide the post, so it is cleared.
    await expect(sendWarning(page)).toBeHidden();
    await expect(inboxSearch(page)).toHaveValue('', { timeout: 20000 });
    await expect(page.getByRole('log', { name: 'Messages' }).getByText(draft)).toBeVisible({
      timeout: 20000,
    });
    const sent = await withDb((db) =>
      db.collection('huddlePosts').findOne({ 'content.text': draft }),
    );
    if (sent) cleanup.posts.push(sent._id);
  });

  test('a workday that closed recently still takes the post, with no warning (the team window)', async ({
    page,
  }) => {
    const seeded = await seedClosedWorkday({
      teamId,
      userId,
      dateKey: '2026-01-06',
      text: uniqueToken('recent-day'),
      closedHoursAgo: 3,
    });
    cleanup.conversations.push(seeded.workdayId);
    cleanup.posts.push(seeded.postId);

    await page.goto('/app/huddle');
    await groupInboxBy(page, 'Standup');
    await page
      .getByRole('button', { name: /Tue, Jan 6/ })
      .first()
      .click();

    // The composer names this workday as where the post goes.
    await expect(page.getByRole('button', { name: /^To: .*Jan 6/ })).toBeVisible();

    const draft = uniqueToken('into-recent');
    await inboxComposer(page).fill(draft);
    await sendFromInbox(page);
    await expect(page.getByRole('log', { name: 'Messages' }).getByText(draft)).toBeVisible({
      timeout: 20000,
    });
    await expect(sendWarning(page)).toBeHidden();
    const sent = await withDb((db) =>
      db.collection('huddlePosts').findOne({ 'content.text': draft }),
    );
    if (sent) cleanup.posts.push(sent._id);
    expect(sent?.conversationId).toBe(seeded.workdayId.toHexString());
  });

  test('a workday that closes past the window while the post is written keeps the draft and says why (row 7)', async ({
    page,
  }) => {
    await page.goto('/app/huddle');
    await groupInboxBy(page, 'Standup');
    // Conversation grouping opens the open workday.
    const draft = uniqueToken('mid-draft');
    await inboxComposer(page).fill(draft);
    // Picked by hand, so the post names it: left implicit, the server would
    // send it to whichever standup is open then (#957).
    await page.getByRole('button', { name: /Choose where this post goes/ }).click();
    await page.getByRole('menuitem', { name: /Open$/ }).first().click();

    // Closed three weeks ago, as far as the server is concerned.
    cleanup.conversations.push(await startNextHuddleElsewhere(teamId, 21 * 24));
    await sendFromInbox(page);

    await expect(page.getByText(/That standup closed and no longer takes new posts/)).toBeVisible({
      timeout: 20000,
    });
    await expect(inboxComposer(page)).toHaveValue(draft);
    expect(
      await withDb((db) => db.collection('huddlePosts').countDocuments({ 'content.text': draft })),
    ).toBe(0);
  });
});
