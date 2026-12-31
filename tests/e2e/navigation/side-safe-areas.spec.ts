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
