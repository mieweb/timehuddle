import { expect, test } from '@playwright/test';
import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';
import { deletePost, getUserIdByEmail, inboxMessage, insertPost } from './helpers';

test('a phone wraps checklist links with the surrounding prose and keeps ordinary bullets', async ({
  page,
}) => {
  await loginAs(page, TEST_USERS.owner1);
  const teamId = await selectSharedTestTeam(page);
  const title = `Progress ${Date.now()}`;
  const postId = await insertPost({
    teamId,
    userId: await getUserIdByEmail(TEST_USERS.member1.email),
    createdAt: Date.now(),
    text: [
      title,
      '',
      '- [x] [#123](https://example.org/issues/123) Refresh the calendar view (PR [#456](https://example.org/pull/456)) — ready for review',
      '- [ ] **Next** — check notifications',
      '- Follow up with the team',
    ].join('\n'),
  });

  try {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(`/app/huddle?post=${postId}`);
    const message = inboxMessage(page, title);
    const boxes = message.getByRole('checkbox');
    await expect(boxes).toHaveCount(2);
    await expect(boxes.first()).toBeChecked();
    await expect(boxes.nth(1)).not.toBeChecked();

    // The bubble can fit the screen even when each link is a column one digit wide.
    // Measure the text itself, since the link's box can span several lines.
    for (const name of ['#123', '#456']) {
      const link = message.getByRole('link', { name, exact: true });
      const lines = await link.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      });
      expect(lines, `${name} should read as one number`).toBe(1);
    }
    const bubble = message.locator('[data-slot="superchat-bubble"]');
    expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(message.getByText('Follow up with the team')).toHaveCSS('list-style-type', 'disc');
  } finally {
    await deletePost(postId);
  }
});
