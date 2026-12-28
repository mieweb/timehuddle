/**
 * Huddle Feed — Pulse Video Tests
 *
 * Verifies two ways a video ends up in a huddle post:
 *  1. Direct upload from the composer's attach bar ("Video" button) — a
 *     file-picker path through PulseVault TUS, independent of any ticket.
 *     Driven through the Clock tab's plan composer.
 *  2. Cross-posting: a ticket that already has a Pulse video attached is
 *     picked with the Huddle message box's Ticket button, and that video is
 *     automatically pulled into the post (useTicketVideos) without any extra
 *     upload step. Runs on a freshly created, empty team, so the inbox opens
 *     on its starter conversation.
 *
 * Both assert against the real backend — the post must show the Pulse video
 * card, and playing it must load the actual /pulsevault/artifacts/:id URL,
 * not just "some video exists".
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { playPulseVideoCard } from '../fixtures/pulseVideo';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { selectSharedTestTeam } from '../fixtures/team';
import {
  createTicket,
  deleteTicket,
  getSessionToken,
  reservePulseUpload,
  uploadRealVideoViaApi,
  uploadVideoToTicket,
  TEST_MP4,
} from '../tickets/helpers';
import {
  attachTicket,
  clockOut,
  composerEditor,
  getUserIdByEmail,
  inboxComposer,
  mediaInput,
  openComposer,
  openPostInInbox,
  sendFromInbox,
  setSharedTeamPlanGate,
  submitPost,
} from './helpers';

/** Create a team through the UI; the app switches to it. */
async function createFreshTeam(page: Page, name: string): Promise<void> {
  await page.goto('/app/teams');
  await page.getByRole('button', { name: 'Create Team' }).click();
  await page.getByPlaceholder('Team name').fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Done' }).click({ timeout: 10000 });
}

test.describe('Huddle — direct video upload', () => {
  test.setTimeout(90000);

  test.beforeAll(() => setSharedTeamPlanGate(true));
  test.afterAll(() => setSharedTeamPlanGate(false));

  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await selectSharedTestTeam(page);
    await openComposer(page);
  });

  test.afterEach(async ({ page }) => {
    await clockOut(page);
  });

  test("uploading a video via the composer's Media button posts a playable video", async ({
    page,
  }) => {
    const postText = `Huddle Video Post ${Date.now()}`;

    await composerEditor(page).fill(postText);

    await page.getByRole('button', { name: 'Media', exact: true }).click();
    await mediaInput(page).setInputFiles(TEST_MP4);

    // The attach bar shows the filename as a chip once uploadMedia() resolves.
    await expect(page.getByText('test-video.mp4')).toBeVisible({ timeout: 20000 });

    await submitPost(page);

    const post = await openPostInInbox(page, postText);
    await playPulseVideoCard(post);
  });
});

// One link, one upload, one destination: the server delivers a Pulse upload
// where it was reserved for the moment it lands — nothing to attach or post.
test.describe('Huddle — a Pulse upload posts itself', () => {
  test.setTimeout(90000);

  test('a Pulse upload for Huddle lands in the team feed as its own post', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    const teamId = await selectSharedTestTeam(page);
    await page.goto('/app/huddle');
    await expect(page.getByRole('button', { name: 'Post a video with Pulse' })).toBeVisible({
      timeout: 20000,
    });

    const token = await getSessionToken(page);
    const { videoid, uploadToken } = await reservePulseUpload(page.request, token, {
      kind: 'huddle',
      teamId,
    });
    // The draft's name in Pulse becomes the post's text.
    const name = `Pulse post ${Date.now()}`;
    await uploadRealVideoViaApi(page.request, videoid, uploadToken, { name });

    // Delivered after the video is made web-playable, seconds after the last byte.
    type Post = { content: { text: string }; attachments?: { url: string }[] };
    let post: Post | undefined;
    await expect
      .poll(
        async () => {
          const res = await page.request.post('/api/huddle_getPosts', {
            headers: { Authorization: `Bearer ${token}` },
            data: { teamId },
          });
          const { posts } = (await res.json()).result as { posts: Post[] };
          post = posts.find((p) => p.attachments?.some((a) => a.url.includes(videoid)));
          return post !== undefined;
        },
        { timeout: 30000 },
      )
      .toBe(true);
    expect(post!.content.text).toBe(name);

    // Played from the new post itself: the shared team's conversation can
    // hold earlier videos, and the first Play button may be one of theirs.
    await page.reload();
    const message = await openPostInInbox(page, name);
    await playPulseVideoCard(message, { videoid });
  });
});

/** The caller's posts in a team, over REST. */
async function huddlePosts(request: APIRequestContext, token: string, teamId: string) {
  const res = await request.post('/api/huddle_getPosts', {
    headers: { Authorization: `Bearer ${token}` },
    data: { teamId },
  });
  type Post = {
    content: { text: string };
    conversationId?: string;
    attachments?: { url: string }[];
  };
  return (await res.json()).result.posts as Post[];
}

// A Pulse video for a conversation posts into it, private to its members.
test.describe('Huddle — a Pulse upload to a direct message', () => {
  test.setTimeout(120000);

  test('lands in the direct message, and only its members can see or send to it', async ({
    page,
    browser,
  }) => {
    await loginAs(page, TEST_USERS.owner1);
    const teamId = await selectSharedTestTeam(page);
    const token = await getSessionToken(page);
    const memberId = await getUserIdByEmail(TEST_USERS.member1.email);
    const created = await page.request.post('/api/huddle_conversations_create', {
      headers: { Authorization: `Bearer ${token}` },
      data: { teamId, kind: 'direct', memberIds: [memberId] },
    });
    expect(created.status()).toBe(200);
    const conversationId = (await created.json()).result.id as string;

    const { videoid, uploadToken } = await reservePulseUpload(page.request, token, {
      kind: 'huddle',
      teamId,
      conversationId,
    });
    const name = `Pulse DM ${Date.now()}`;
    await uploadRealVideoViaApi(page.request, videoid, uploadToken, { name });

    const carriesVideo = (p: { attachments?: { url: string }[] }) =>
      p.attachments?.some((a) => a.url.includes(videoid)) ?? false;
    await expect
      .poll(
        async () =>
          (await huddlePosts(page.request, token, teamId)).find(carriesVideo)?.conversationId,
        {
          timeout: 30000,
        },
      )
      .toBe(conversationId);

    // A teammate outside the direct message neither sees the post nor can send a Pulse to it.
    const outsider = await browser.newContext();
    try {
      const outsiderPage = await outsider.newPage();
      await loginAs(outsiderPage, TEST_USERS.member2);
      const outsiderToken = await getSessionToken(outsiderPage);
      expect(
        (await huddlePosts(outsiderPage.request, outsiderToken, teamId)).some(carriesVideo),
      ).toBe(false);
      const refused = await outsiderPage.request.post('/api/pulsevault_reserve', {
        headers: { Authorization: `Bearer ${outsiderToken}` },
        data: { destination: { kind: 'huddle', teamId, conversationId } },
      });
      expect(refused.ok()).toBe(false);
    } finally {
      await outsider.close();
    }
  });
});

test.describe('Huddle — ticket video cross-posting', () => {
  test.setTimeout(120000);

  const TICKET_TITLE = `Huddle Cross-post Ticket ${Date.now()}`;

  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    // "Test Team" prefix: global teardown only removes orphaned teams named that way.
    await createFreshTeam(page, `Test Team Cross-post ${Date.now()}`);
    await createTicket(page, TICKET_TITLE);
    await uploadVideoToTicket(page, TICKET_TITLE);
  });

  test.afterEach(async ({ page }) => {
    await deleteTicket(page, TICKET_TITLE);
  });

  test("a ticket's attached Pulse video is pulled into the post that links the ticket", async ({
    page,
  }) => {
    await page.goto('/app/huddle');
    await inboxComposer(page).waitFor({ state: 'visible', timeout: 20000 });

    const postText = `Huddle Cross-post Test ${Date.now()}`;
    await inboxComposer(page).fill(postText);

    await attachTicket(page, TICKET_TITLE);

    await sendFromInbox(page);

    const post = await openPostInInbox(page, postText);
    await playPulseVideoCard(post);
  });
});
