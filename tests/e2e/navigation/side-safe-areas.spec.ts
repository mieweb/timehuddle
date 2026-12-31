import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { MongoClient } from 'mongodb';
import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';

// Fresh accounts have no unread releases. Give this test a returning user
// even on retries, then restore the shared seed user's original marker.
const test = base.extend<{ returningPage: Page }>({
  returningPage: async ({ page }, use) => {
    const user = TEST_USERS.owner1;
    const client = await MongoClient.connect(
      process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0',
    );
    try {
      const users = client.db().collection('users');
      const previous = await users.findOneAndUpdate(
        { 'emails.address': user.email },
        { $set: { releaseNotesSeenVersion: '0.0.1' } },
        { projection: { releaseNotesSeenVersion: 1 } },
      );
      if (!previous) throw new Error('Missing returning user');
      try {
        await loginAs(page, user);
        await use(page);
      } finally {
        await users.updateOne(
          { _id: previous._id },
          previous.releaseNotesSeenVersion === undefined
            ? { $unset: { releaseNotesSeenVersion: '' } }
            : { $set: { releaseNotesSeenVersion: previous.releaseNotesSeenVersion } },
        );
      }
    } finally {
      await client.close();
    }
  },
});

// Browser clicks alone can pass under system UI. Check the full hit area
// against the edge reported by the closed iPhone Duo simulator (#1012).
async function expectInside(control: Locator, left: number, right: number) {
  await expect(control).toBeVisible();
  await expect
    .poll(() => control.evaluate((el) => el.getBoundingClientRect().left))
    .toBeGreaterThanOrEqual(left);
  await expect
    .poll(() => control.evaluate((el) => el.getBoundingClientRect().right))
    .toBeLessThanOrEqual(right);
}

for (const dir of ['ltr', 'rtl'] as const) {
  test(`the open account menu follows the avatar through a half-turn (${dir})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 678, height: 466 });
    const cdp = await page.context().newCDPSession(page);
    const leftBar = { left: 84, right: 0 };
    const rightBar = { left: 0, right: 84 };
    const [before, after] = dir === 'ltr' ? [leftBar, rightBar] : [rightBar, leftBar];
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: before });
    await loginAs(page, TEST_USERS.owner1);
    await page.evaluate((direction) => (document.documentElement.dir = direction), dir);
    await expectInside(
      page.getByRole('button', { name: /^Switch organization/ }),
      before.left,
      678 - before.right,
    );
    const avatar = page.getByRole('button', { name: 'Account menu' });
    await avatar.click();
    const panel = page.locator('.account-menu');
    await expectInside(panel, before.left + 16, 678 - before.right - 16);

    // Move the status controls to the avatar's side without resizing the viewport.
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: after });
    await expectInside(avatar, after.left, 678 - after.right);
    await expectInside(panel, after.left + 16, 678 - after.right - 16);
    await panel.getByRole('menuitem', { name: 'Settings' }).click();
    await expect(page).toHaveURL(/\/app\/settings/);
  });
}

test('the account menu shrinks within both safe edges on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { right: 84 } });
  await loginAs(page, TEST_USERS.owner1);
  await page.getByRole('button', { name: 'Account menu' }).click();
  // Check the outer panel, including its border, not just the inner list.
  const panel = page.locator('.account-menu');
  await expectInside(panel, 16, 220);

  // Less space than Dropdown's usual 12rem minimum, with the opposite edge reserved.
  await page.setViewportSize({ width: 280, height: 700 });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 84, right: 0 } });
  await expectInside(panel, 100, 264);
  await panel.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/app\/settings/);
});

test('dismiss the update banner and open New conversation clear of the status area', async ({
  returningPage: page,
}) => {
  await page.setViewportSize({ width: 466, height: 678 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { right: 84, bottom: 34 } });
  const teamId = await selectSharedTestTeam(page);
  await page.goto(`/app/huddle?team=${teamId}`);
  await expectInside(page.getByRole('button', { name: 'Account menu' }), 0, 382);
  await expectInside(page.getByRole('button', { name: /^Notifications(,|$)/ }), 0, 382);
  const dismiss = page.getByRole('button', { name: 'Dismiss what’s new' });
  await expectInside(dismiss, 0, 382);
  await dismiss.click();
  await expect(dismiss).toBeHidden();

  const nav = page.getByRole('navigation', { name: 'Bottom navigation' });
  const more = nav.getByRole('button', { name: 'More' });
  await expectInside(more, 0, 382);
  await more.click();
  const sheet = page.getByRole('dialog', { name: 'More' });
  const close = sheet.getByRole('button', { name: 'Close' });
  await expectInside(close, 0, 382);
  await close.click();
  await expect(sheet).toBeHidden();

  const back = page.getByRole('button', { name: 'Back to conversations' });
  const create = page.getByRole('button', { name: 'New conversation', exact: true });
  await expect(back.or(create).first()).toBeVisible();
  if (await back.isVisible()) await back.click();
  await expectInside(create, 0, 382);
  await create.click();
  const dialog = page.getByRole('dialog');
  await expectInside(dialog, 0, 382);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

test('five tabs use the native bar region and give Huddle the bottom row back', async ({
  page,
}) => {
  await page.setViewportSize({ width: 466, height: 678 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { right: 84, bottom: 34 } });
  await loginAs(page, TEST_USERS.owner1);
  await page.goto('/app/huddle');

  // A web-only update has the safe-area insets but no bar region from UIKit.
  const bottom = page.getByRole('navigation', { name: 'Bottom navigation' });
  const main = page.getByRole('main');
  await expect(bottom).toBeVisible();
  await expect(main).toHaveCSS('padding-bottom', '98px');

  const publishBar = (height: number) =>
    page.evaluate((height) => {
      window.timeHuddleSideBar = { left: 386, top: 174, width: 56, height };
      window.dispatchEvent(new Event('timehuddle:sidebar'));
    }, height);
  await publishBar(470);
  const side = page.getByRole('navigation', { name: 'Side navigation' });
  await expect(side).toBeVisible();
  await expect(bottom).toHaveCount(0);
  await expect(main).toHaveCSS('padding-bottom', '34px');
  await expect(side.locator('[aria-current="page"]')).toHaveAccessibleName('Huddle');

  let previousBottom = 174;
  for (const name of ['Home', 'Huddle', 'Clock In', 'Tickets', 'More']) {
    const tab = side.getByRole('button', { name });
    await expectInside(tab, 386, 442);
    const box = (await tab.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(previousBottom);
    expect(box.height).toBeGreaterThanOrEqual(44);
    previousBottom = box.y + box.height;
  }
  expect(previousBottom).toBeLessThanOrEqual(644);
  await side.getByRole('button', { name: 'More' }).click();
  const sheet = page.getByRole('dialog', { name: 'More' });
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();

  // The available region can shrink without a viewport resize.
  await publishBar(240);
  await expect(bottom).toBeVisible();
  await expect(main).toHaveCSS('padding-bottom', '98px');
});
