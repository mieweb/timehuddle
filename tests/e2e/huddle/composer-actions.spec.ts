/**
 * Huddle Composer — every attach action, alone and combined.
 *
 * One test per composer action (photo, doc, mention, ticket) plus a combined
 * post carrying all of them at once, because the actions share state in the
 * composer (attachments, mentions, selectedTicketIds) and regressions have
 * historically shown up only when several are set together.
 *
 * Driven through the Clock tab's plan composer — the same MarkdownEditor and
 * ComposerAttachButtons bar the Huddle composer uses — with the shared team's
 * plan gate on; posting the plan clocks in, so each test clocks back out.
 *
 * Video gets its own file (pulsevault-video.spec.ts) — it goes through the TUS
 * upload path rather than the multipart media endpoint — but the combined post
 * here includes one, since "photo + video + mention in one post" is exactly the
 * case that exercises every branch of `toPostAttachment` at once.
 *
 * Assertions go against the real backend, read back through the Huddle inbox:
 * an attached image must come back as an <img> whose src actually resolves, not
 * merely as "an img element exists". The inbox renders non-image attachments
 * as links and doesn't print mentions, so mentions are checked on the stored
 * post.
 */
import { expect, test, type Page } from '@playwright/test';
import { playPulseVideoCard } from '../fixtures/pulseVideo';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { selectSharedTestTeam } from '../fixtures/team';
import { createTicket, deleteTicket } from '../tickets/helpers';
import {
  FIXTURE,
  attachFile,
  attachTicket,
  attachmentChipCount,
  clockOut,
  composerEditor,
  findPostByText,
  holdUploadResponses,
  inboxMessage,
  mediaInput,
  getUserIdByEmail,
  mentionMember,
  openComposer,
  openPostInInbox,
  postButton,
  setSharedTeamPlanGate,
  submitPost,
} from './helpers';

/** Fetches an attachment URL from inside the page and reports its status. */
async function fetchStatus(page: Page, url: string): Promise<number> {
  return page.evaluate(async (u) => {
    const res = await fetch(u, { method: 'GET' });
    return res.status;
  }, url);
}

test.beforeAll(() => setSharedTeamPlanGate(true));
test.afterAll(() => setSharedTeamPlanGate(false));

test.describe('Huddle composer — individual actions', () => {
  test.setTimeout(120000);

  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await selectSharedTestTeam(page);
    await openComposer(page);
  });

  test.afterEach(async ({ page }) => {
    await clockOut(page);
  });

  test('a seeded wrap-up stays open when its text is cleared', async ({ page }) => {
    // The wrap-up opens expanded because it holds the plan. Deleting all of
    // it to start over must not collapse it back to the one-line stand-in.
    const planText = `Plan to replace ${Date.now()}`;
    await composerEditor(page).fill(planText);
    await submitPost(page);
    await expect(composerEditor(page)).toContainText(planText);

    await composerEditor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('A fresh wrap-up');

    await expect(page.getByRole('textbox', { name: 'Write a wrap-up' })).toHaveCount(0);
    await expect(composerEditor(page)).toContainText('A fresh wrap-up');
  });

  test('a plan posted while the clock read fails is not left ready to post again', async ({
    page,
  }) => {
    // Clock-in succeeds but the read after it fails, so the page still shows
    // the plan composer. The plan it just posted must not sit there, enabled:
    // submitting it again would post it twice and restart the shift.
    const planText = `Posted once ${Date.now()}`;
    await composerEditor(page).fill(planText);
    await page.route('**/api/clock_activeForUser*', (route) => route.abort());
    await postButton(page).click();
    // The live clock feed may still tell the page it's clocked in, so it moves
    // on to the wrap-up; otherwise the plan composer must be left empty. The
    // button is briefly disabled while posting too, so check the text first.
    await expect(async () => {
      if (await postButton(page).count()) {
        await expect(composerEditor(page)).not.toContainText(planText, { timeout: 1000 });
        await expect(postButton(page)).toBeDisabled({ timeout: 1000 });
      } else {
        await expect(page.getByRole('heading', { name: 'What did you work on?' })).toBeVisible({
          timeout: 1000,
        });
      }
    }).toPass({ timeout: 30000 });

    await page.unroute('**/api/clock_activeForUser*');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'What did you work on?' })).toBeVisible({
      timeout: 30000,
    });
  });

  test('posts text only', async ({ page }) => {
    const postText = `Text only ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await submitPost(page);

    await openPostInInbox(page, postText);
  });

  test('posts a photo that is served back by the backend', async ({ page }) => {
    const postText = `Photo post ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await attachFile(page, 'image');
    await submitPost(page);

    const post = await openPostInInbox(page, postText);

    const img = post.locator('img[src*="/uploads/media/"]');
    await expect(img).toBeVisible({ timeout: 10000 });

    // naturalWidth is the real proof: a broken src still renders an <img>, but
    // only a decoded image has non-zero intrinsic dimensions. (Deliberately not
    // a fetch() of the same URL — the browser has already cached the <img>'s
    // no-cors response, which a subsequent cross-origin fetch cannot reuse.)
    await expect
      .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 10000 })
      .toBeGreaterThan(0);
  });

  test('posts a document as a downloadable link', async ({ page }) => {
    const postText = `Doc post ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await attachFile(page, 'doc');
    await submitPost(page);

    const post = await openPostInInbox(page, postText);

    const link = post.locator('a[href*="/uploads/media/"]');
    await expect(link).toBeVisible({ timeout: 10000 });
    expect(await fetchStatus(page, (await link.getAttribute('href'))!)).toBe(200);
  });

  test('typing @ writes a teammate into the plan', async ({ page }) => {
    const postText = `Mention post ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await mentionMember(page, TEST_USERS.member1.name);
    await submitPost(page);

    // A picked teammate is a profile link, so the mention names exactly them
    // even though every seeded user's first name is "Test".
    await openPostInInbox(page, postText);
    const memberId = await getUserIdByEmail(TEST_USERS.member1.email);
    const stored = await findPostByText(postText);
    expect(stored?.content.text).toContain(`/app/profile/${memberId}`);
    expect(stored?.content.mentions).toEqual([memberId]);
  });

  test('a ticket picked with # goes on its own line, and typing goes on below it', async ({
    page,
  }) => {
    // One word: the `#` list matches up to the first space.
    const title = `OwnLine${Date.now()}`;
    await createTicket(page, title);
    await openComposer(page);

    await composerEditor(page).fill('Plan first');
    await page.keyboard.type(` #${title}`, { delay: 10 });
    await page.getByRole('option', { name: new RegExp(title) }).click();
    await page.keyboard.type('after', { delay: 10 });

    const lines = composerEditor(page).locator('p');
    await expect(lines).toHaveCount(3);
    await expect(lines.nth(0)).toHaveText('Plan first');
    await expect(lines.nth(1).getByRole('link')).toContainText(title);
    await expect(lines.nth(2)).toHaveText('after');

    await deleteTicket(page, title);
  });

  test('a removed attachment is left out of the post', async ({ page }) => {
    const postText = `Removed attachment ${Date.now()}`;
    await composerEditor(page).fill(postText);

    // Attach two, drop one — the survivor must be the one that posts. Removing
    // the *first* of two on purpose: dropping the last chip can pass against an
    // off-by-one in the filter, dropping a middle/leading one cannot.
    await attachFile(page, 'image');
    await attachFile(page, 'doc');
    await page.locator('button[aria-label^="Remove attachment"]').first().click();
    await expect.poll(() => attachmentChipCount(page)).toBe(1);

    await submitPost(page);

    const post = await openPostInInbox(page, postText);
    await expect(post.locator('a[href*="/uploads/media/"]')).toBeVisible({
      timeout: 10000,
    });
    await expect(post.locator('img[src*="/uploads/media/"]')).toHaveCount(0);
  });

  test('posts with a ticket attached', async ({ page }) => {
    const ticketTitle = `Composer Ticket ${Date.now()}`;
    await createTicket(page, ticketTitle);
    await openComposer(page);

    const postText = `Ticket post ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await attachTicket(page, ticketTitle);
    await submitPost(page);

    const post = await openPostInInbox(page, postText);
    await expect(post).toContainText(ticketTitle);

    await clockOut(page);
    await deleteTicket(page, ticketTitle);
  });

  test('posts with several tickets as plan items, each once', async ({ page }) => {
    const titles = [`First Ticket ${Date.now()}`, `Second Ticket ${Date.now()}`];
    for (const title of titles) await createTicket(page, title);
    await openComposer(page);

    const postText = `Multi-ticket post ${Date.now()}`;
    await composerEditor(page).fill(postText);
    for (const title of titles) await attachTicket(page, title);
    const ticketLink = (title: string) =>
      composerEditor(page).getByRole('link').filter({ hasText: title });
    for (const title of titles) await expect(ticketLink(title)).toBeVisible();

    await submitPost(page);

    // The wrap-up opens on the plan, its ticket items included; deleting one's
    // line drops that ticket and keeps the other.
    for (const title of titles) await expect(ticketLink(title)).toBeVisible();
    const stored = (await findPostByText(postText)) as { ticketIds?: string[] } | null;
    expect(stored?.ticketIds).toHaveLength(2);
    // A ticket is a chip alone on its line, and a chip takes no caret: click
    // the line's end and Backspace removes it whole. The wrap-up editor can
    // miss a caret placed the instant it appears, so the gesture is retried
    // until the chip is gone.
    const chipLine = composerEditor(page)
      .locator('p')
      .filter({ has: page.getByRole('link').filter({ hasText: titles[0] }) });
    await expect(async () => {
      if ((await ticketLink(titles[0]).count()) > 0) {
        const box = (await chipLine.boundingBox())!;
        await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
        await page.waitForTimeout(300);
        await page.keyboard.press('Backspace');
      }
      await expect(ticketLink(titles[0])).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 15000 });
    await expect(ticketLink(titles[1])).toBeVisible();
    await page.getByRole('button', { name: 'Clock out with a wrap-up' }).click();
    await expect(page.getByRole('button', { name: 'Clock in with a plan' })).toBeVisible({
      timeout: 30000,
    });
    // The wrap-up is a post of its own (#957 D13): it carries the ticket kept,
    // and the plan keeps both.
    type Stored = { ticketIds?: string[] } | null;
    const wrapped = (await findPostByText(postText, { wrapUp: true })) as Stored;
    expect(wrapped?.ticketIds).toEqual([stored!.ticketIds![1]]);
    const plan = (await findPostByText(postText, { wrapUp: false })) as Stored;
    expect(plan?.ticketIds).toEqual(stored!.ticketIds);

    const wrapUpMessage = inboxMessage(page, postText).filter({ hasText: 'Wrap-up' }).first();
    const post = await openPostInInbox(page, postText, wrapUpMessage);
    await expect(post).toContainText(titles[1]);
    await expect(post).not.toContainText(titles[0]);

    await clockOut(page);
    for (const title of titles) await deleteTicket(page, title);
  });

  test("a wrap-up's files go in its own post, and the plan keeps its own", async ({ page }) => {
    // The wrap-up is a post of its own (#957 D13): it never edits the plan, so
    // the plan's files stay with it and the wrap-up holds only what it added.
    const postText = `Plan and wrap-up files ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await attachFile(page, 'image');
    await submitPost(page);

    await attachFile(page, 'doc');
    await page.getByRole('button', { name: 'Clock out with a wrap-up' }).click();
    await expect(page.getByRole('button', { name: 'Clock in with a plan' })).toBeVisible({
      timeout: 30000,
    });

    type Stored = { attachments?: { type: string }[] } | null;
    const plan = (await findPostByText(postText, { wrapUp: false })) as Stored;
    expect(plan?.attachments?.map((a) => a.type)).toEqual(['image']);
    const wrapped = (await findPostByText(postText, { wrapUp: true })) as Stored;
    expect(wrapped?.attachments?.map((a) => a.type)).toEqual(['file']);
  });
});

test.describe('Huddle composer — combined actions', () => {
  test.setTimeout(180000);

  test.afterEach(async ({ page }) => {
    await clockOut(page);
  });

  test('posts photo + doc + video + @ mention + ticket in one post', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await selectSharedTestTeam(page);

    const ticketTitle = `Combo Ticket ${Date.now()}`;
    await createTicket(page, ticketTitle);
    await openComposer(page);

    const postText = `Everything at once ${Date.now()}`;
    await composerEditor(page).fill(postText);

    await attachFile(page, 'image');
    await attachFile(page, 'doc');
    await attachFile(page, 'video');
    await mentionMember(page, TEST_USERS.member1.name);
    await attachTicket(page, ticketTitle);

    // All three uploads survived each other — an upload starting while another
    // is settling used to clobber the earlier chip.
    await expect(page.locator('button[aria-label^="Remove attachment"]')).toHaveCount(3);

    await submitPost(page);

    const post = await openPostInInbox(page, postText);

    await expect(post.locator('img[src*="/uploads/media/"]')).toBeVisible({ timeout: 15000 });
    await expect(post.locator('a[href*="/uploads/media/"]')).toBeVisible();
    await playPulseVideoCard(post);
    await expect(post).toContainText(ticketTitle);
    const stored = await findPostByText(postText);
    expect(stored?.content.mentions).toEqual([await getUserIdByEmail(TEST_USERS.member1.email)]);

    await clockOut(page);
    await deleteTicket(page, ticketTitle);
  });
});

test.describe('Huddle composer — upload progress', () => {
  test.setTimeout(120000);

  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await selectSharedTestTeam(page);
    await openComposer(page);
  });

  test.afterEach(async ({ page }) => {
    await clockOut(page);
  });

  test('a file uploads on its own tile as soon as it is added, and posting stays available', async ({
    page,
  }) => {
    // Without this the fixture lands before the tile can be inspected.
    await holdUploadResponses(page);

    await composerEditor(page).fill(`Upload progress ${Date.now()}`);
    await mediaInput(page).setInputFiles(FIXTURE.video);

    // The tile says how far it has got; the × cancels it while it's going up.
    await expect(page.getByRole('progressbar', { name: /^Uploading test-video\.mp4/ })).toBeVisible(
      {
        timeout: 20000,
      },
    );
    await expect(
      page.getByRole('button', { name: 'Cancel upload of test-video.mp4' }),
    ).toBeVisible();
    // Never disabled by an upload: pressed now, it would wait for it.
    await expect(postButton(page)).toBeEnabled();

    await expect.poll(() => attachmentChipCount(page), { timeout: 60000 }).toBe(1);
    await expect(page.getByRole('progressbar', { name: /^Uploading / })).toHaveCount(0);
  });

  test('pressed mid-upload, it waits for the file and then posts with it', async ({ page }) => {
    await holdUploadResponses(page, 4000);

    const postText = `Posted mid-upload ${Date.now()}`;
    await composerEditor(page).fill(postText);
    await mediaInput(page).setInputFiles(FIXTURE.doc);
    await expect(page.getByRole('progressbar', { name: /^Uploading test-doc\.txt/ })).toBeVisible({
      timeout: 15000,
    });

    await postButton(page).click();
    // While it waits, the button says how far the files have got, instead of
    // a spinner — and is still the same button.
    await expect(page.locator('.clock-plan-composer button[aria-busy="true"]')).toHaveText(
      /Uploading \d+%…|Processing…/,
    );
    await page.getByRole('heading', { name: 'What did you work on?' }).waitFor({ timeout: 30000 });

    const post = await openPostInInbox(page, postText);
    await expect(post.locator('a[href*="/uploads/media/"]')).toBeVisible({ timeout: 10000 });
  });
});
