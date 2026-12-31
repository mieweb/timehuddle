import { expect, test } from '@playwright/test';
import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';
import { stubTicketCall } from '../tickets/helpers';
import {
  deletePost,
  getUserIdByEmail,
  inboxComposer,
  inboxMessage,
  postFromHuddle,
  sendFromInbox,
} from './helpers';
import { seedTicketChipPlan } from './ticket-chip-fixture';

test('a pasted PR stays a compact GitHub link when its ticket lookup fails', async ({
  page,
  browserName,
}) => {
  await loginAs(page, TEST_USERS.owner1);
  await selectSharedTestTeam(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const lookup = await stubTicketCall(page, 'tickets.carryLink', () => ({
    error: 'issue-unavailable',
    reason: 'GitHub is unavailable.',
  }));
  await page.goto('/app/huddle');

  const url = 'https://github.com/mieweb/timehuddle/pull/1000';
  const note = 'Is ready for you both to review and merge';
  const composer = inboxComposer(page);
  await composer.click();
  if (browserName === 'chromium') {
    await page.evaluate((link) => navigator.clipboard.writeText(link), url);
    await composer.press('ControlOrMeta+v');
  } else {
    // WebKit doesn't support granting clipboard permissions in Playwright.
    await page.keyboard.insertText(url);
  }
  await expect(composer).toHaveValue(url);
  await page.keyboard.insertText(` ${note}`);
  const created = page.waitForResponse('**/api/huddle_createPost');
  await sendFromInbox(page);
  const response = await created;
  expect(response.ok()).toBe(true);
  const { result } = await response.json();

  try {
    expect(lookup.calls).toEqual([expect.objectContaining({ url })]);
    expect(response.request().postDataJSON().content.text).toBe(`${url} ${note}`);
    const bubble = inboxMessage(page, note).locator('[data-slot="superchat-bubble"]');
    const chip = bubble.locator('[data-reference-kind="ticket"]');
    await expect(chip).toHaveText('TH PR 1000');
    await expect(chip).toHaveAttribute('href', url);
    await expect(bubble).toContainText(note, { useInnerText: true });
    await expect(bubble).not.toContainText(url, { useInnerText: true });
    expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // An older post containing only the URL must work without another lookup.
    await page.goto(`/app/huddle?post=${result.id}`);
    await expect(chip).toHaveText('TH PR 1000');
    expect(lookup.calls).toHaveLength(1);
  } finally {
    await deletePost(result.id);
  }
});

test('a PR with a team ticket still opens that ticket and leaves ordinary links alone', async ({
  page,
}) => {
  await loginAs(page, TEST_USERS.owner1);
  const teamId = await selectSharedTestTeam(page);
  const { rows, cleanup } = await seedTicketChipPlan({
    teamId,
    userId: await getUserIdByEmail(TEST_USERS.member1.email),
  });
  let postId: string | undefined;
  try {
    // Use the real ticket lookup without leaving a fixture on the user's board.
    await stubTicketCall(page, 'myBoard.addMany', () => ({ addedCount: 1 }));
    await page.goto('/app/huddle');
    const docs = 'https://example.org/review';
    const created = page.waitForResponse('**/api/huddle_createPost');
    await postFromHuddle(page, `https://github.com/mieweb/timehuddle/pull/983 See ${docs}`);
    postId = (await (await created).json()).result.id;

    const message = inboxMessage(page, docs);
    const chip = message.locator('[data-reference-kind="ticket"]');
    await expect(chip).toHaveText('TH PR 983');
    await expect(chip).toHaveAttribute('href', `/app/tickets/${rows[1].id}`);
    await expect(message.getByRole('link', { name: docs })).toHaveAttribute('href', docs);
  } finally {
    await Promise.all([postId && deletePost(postId), cleanup()]);
  }
});
