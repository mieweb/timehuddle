import { expect, test, type Locator } from '@playwright/test';
import { selectSharedTestTeam } from '../fixtures/team';
import { loginAs, TEST_USERS } from '../fixtures/users';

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

test('an open account menu follows the avatar when the status bar changes sides', async ({
  page,
}) => {
  await page.setViewportSize({ width: 678, height: 466 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 84 } });
  await loginAs(page, TEST_USERS.owner1);
  await expectInside(page.getByRole('button', { name: /^Switch organization/ }), 84, 678);
  const avatar = page.getByRole('button', { name: 'Account menu' });
  await avatar.click();
  const menu = page.getByRole('menu');
  await expectInside(menu, 84, 678);

  // Rotating 180 degrees leaves the viewport size unchanged.
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 0, right: 84 } });
  await expectInside(avatar, 0, 594);
  await expectInside(menu, 0, 594);
  await menu.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/app\/settings/);
});

test('Huddle and its dialog stay clear of the right status area', async ({ page }) => {
  await page.setViewportSize({ width: 466, height: 678 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { right: 84, bottom: 34 } });
  await loginAs(page, TEST_USERS.owner1);
  const teamId = await selectSharedTestTeam(page);
  await page.goto(`/app/huddle?team=${teamId}`);
  await expectInside(page.getByRole('button', { name: 'Account menu' }), 0, 382);
  await expectInside(page.getByRole('button', { name: /^Notifications(,|$)/ }), 0, 382);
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
