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
 * The open workday closes behind this page's back, `closedHoursAgo` hours ago
 * (0 is just now), with no new one opened: a new one would reach the page
 * live (huddle.openStandup, #957), which would then aim the post at it rather
 * than send it where the server refuses it.
 */
async function closeHuddleElsewhere(teamId: string, closedHoursAgo = 0): Promise<void> {
  await withDb((db) =>
    db.collection('huddleConversations').updateOne(
      { teamId, open: true },
      {
        $set: { closedAt: new Date(Date.now() - closedHoursAgo * HOUR_MS) },
        $unset: { open: '' },
      },
    ),
  );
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

  test('on a phone To and Ticket share a row and Pulse follows the capture ribbon', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await page.goto('/app/huddle');
    const destination = page.getByRole('button', {
      name: /^To: .+ › .+Choose where this post goes/,
    });
    const ticket = page.getByRole('button', { name: 'Ticket', exact: true });
    const send = page.getByRole('button', { name: 'Send message' });
    const ribbon = page.getByRole('toolbar', { name: 'Record and capture' });
    const pulse = { name: 'Post a video with Pulse' };
    await expect(destination).toBeVisible();
    await expect(ribbon.getByRole('button', pulse)).toBeVisible();
    await inboxComposer(page).fill('Draft for the standup');
    await expect(ticket).toHaveText('Ticket');
    await expect(send).toBeEnabled();
    await expect(send).toBeInViewport({ ratio: 1 });

    // The team and the standup title must leave room for both buttons.
    const [toBox, ticketBox, sendBox] = await Promise.all(
      [destination, ticket, send].map((button) => button.boundingBox()),
    );
    expect(toBox!.y).toBeCloseTo(ticketBox!.y, 0);
    expect(toBox!.x + toBox!.width).toBeLessThanOrEqual(ticketBox!.x);
    expect(ticketBox!.x + ticketBox!.width).toBeLessThanOrEqual(sendBox!.x);
    const card = page.locator('[data-slot="chat-composer-card"]');
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    await ribbon.getByRole('button', { name: 'Undock capture ribbon' }).click();
    await expect(ribbon).toBeHidden();
    await page.getByRole('button', { name: 'Add to message' }).click();
    await expect(page.getByRole('menuitem', pulse)).toBeVisible();
    await page.getByRole('menuitem', { name: 'Dock capture ribbon' }).click();
    await expect(ribbon.getByRole('button', pulse)).toBeVisible();
    await expect(inboxComposer(page)).toHaveValue('Draft for the standup');
  });

  test('scrolling back on a phone gives the timeline more space and preserves the draft (#1006)', async ({
    page,
  }) => {
    // One long post gives the open standup enough history even on an empty team.
    const text = Array.from({ length: 80 }, (_, i) => `- Update ${i + 1} for the team`).join('\n');
    cleanup.posts.push(new ObjectId(await seedPost(page, { teamId, text })));
    const other = await seedClosedWorkday({
      teamId,
      userId,
      dateKey: '2026-01-07',
      text: uniqueToken('alternate-destination'),
      closedHoursAgo: 3,
    });
    cleanup.conversations.push(other.workdayId);
    cleanup.posts.push(other.postId);

    await page.setViewportSize({ width: 390, height: 780 });
    await page.goto('/app/huddle');
    const messages = page.getByRole('log', { name: 'Messages' });
    const input = inboxComposer(page);
    const destination = page.getByRole('button', { name: /Choose where this post goes/ });
    const jump = page.getByRole('button', { name: 'Scroll to bottom' });
    const height = () => messages.evaluate((el) => el.clientHeight);
    const gap = () => messages.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect(destination).toBeVisible();
    await expect.poll(() => messages.evaluate((el) => el.scrollTop)).toBeGreaterThan(800);
    await expect.poll(gap).toBeLessThan(2);
    const initialHeight = await height();

    // Near the bottom, reclaiming the controls would put us back inside
    // SuperChat's pinned zone and take away the jump button.
    await messages.evaluate((el) => el.scrollBy(0, -180));
    await expect(jump).toBeVisible();
    await expect(destination).toBeVisible();
    expect(await height()).toBe(initialHeight);

    // The extra space must show more history without moving the line being read.
    const readingPosition = await messages.evaluate((el) => {
      el.scrollBy(0, -400);
      return el.scrollTop;
    });
    await expect.poll(height).toBeGreaterThan(initialHeight);
    await expect(jump).toBeVisible();
    await expect(destination).toBeHidden();
    expect(await messages.evaluate((el) => el.scrollTop)).toBe(readingPosition);

    await input.click();
    await expect(input).toBeFocused();
    await destination.click();
    await page.getByRole('menuitem', { name: /Wed, Jan 7 .*posts until/ }).click();
    const draft = `${uniqueToken('scroll-draft')}\nSecond line\nThird line`;
    await input.fill(draft);
    const name = 'weekly-standup-meeting-notes-and-follow-up-items.pdf';
    const attachment = page.getByLabel(`Remove attachment ${name}`);
    await page.locator('input[type="file"][accept*="image/jpeg"]').setInputFiles({
      name,
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n%%EOF\n'),
    });
    await expect(attachment).toBeVisible();
    await input.blur();
    await messages.evaluate((el) => el.scrollBy(0, -400));
    await expect(destination).toBeHidden();
    await expect(attachment).toBeHidden();
    await input.click();
    await expect(input).toHaveValue(draft);
    await expect(attachment).toBeVisible();
    await expect(destination).toContainText('Wed, Jan 7');
    await attachment.click();

    // When the capture tools live in +, that menu is the only way to stop
    // a recording. It must still open from the collapsed row.
    const undock = page.getByRole('button', { name: 'Undock capture ribbon' });
    if (await undock.isVisible()) await undock.click();
    await messages.focus();
    await messages.evaluate((el) => el.scrollTo(0, 0));
    await expect(destination).toBeHidden();
    await page.getByRole('button', { name: 'Add to message' }).click();
    await expect(page.getByRole('menuitem', { name: 'Dock capture ribbon' })).toBeVisible();
    await page.keyboard.press('Escape');
    await jump.click();
    await expect(destination).toBeVisible();
    await expect.poll(gap).toBeLessThan(2);
    await expect(input).toHaveValue(draft);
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
    await closeHuddleElsewhere(teamId, 21 * 24);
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
