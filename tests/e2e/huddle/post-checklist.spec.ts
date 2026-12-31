import { expect, test } from '@playwright/test';
import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';
import { deletePost, getUserIdByEmail, inboxMessage, insertPost } from './helpers';
import { seedTicketChipPlan } from './ticket-chip-fixture';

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

test('a plan distinguishes ticket sources and wraps full titles under the chips on a phone', async ({
  page,
}) => {
  await loginAs(page, TEST_USERS.owner1);
  const teamId = await selectSharedTestTeam(page);
  const { postId, heading, rows, cleanup } = await seedTicketChipPlan({
    teamId,
    userId: await getUserIdByEmail(TEST_USERS.member1.email),
    heading: `Plan ${Date.now()}`,
  });
  try {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto(`/app/huddle?post=${postId}`);
    const message = inboxMessage(page, heading);
    const bubble = message.locator('[data-slot="superchat-bubble"]');
    const chips = bubble.locator('[data-reference-kind="ticket"]');
    await expect(chips).toHaveText([
      'PR TH-881',
      'PR TH-983',
      'TH #998',
      'widget #42',
      'PR widget-43',
      '☐ TH-24',
      `☐ ${rows[6].id.slice(-5)}`,
      'RMX #150',
      'Redmine #151',
    ]);
    for (const [index, { id, title }] of rows.entries()) {
      await expect(chips.nth(index)).toHaveAttribute('href', `/app/tickets/${id}`);
      await expect(bubble.locator('li').nth(index)).toContainText(title, { useInnerText: true });
    }
    await expect(bubble).toContainText('Record meeting notes (This has been merged)', {
      useInnerText: true,
    });
    // The next line of prose should reach back under the chip, not stay in a narrow column.
    const wrapsUnderChip = await chips.first().evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const prose = document.createRange();
      prose.selectNodeContents(element.closest('li')!);
      prose.setStartAfter(element);
      return [...prose.getClientRects()].some(
        (line) =>
          line.width > 0 && line.top > bounds.bottom && Math.abs(line.left - bounds.left) < 2,
      );
    });
    expect(wrapsUnderChip).toBe(true);
    expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await chips.first().click();
    await expect(page).toHaveURL(new RegExp(`/app/tickets/${rows[0].id}`));
  } finally {
    await cleanup();
  }
});
