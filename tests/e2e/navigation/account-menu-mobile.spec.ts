/**
 * Account menu at phone width (issue #574, trimmed in #756)
 *
 * Below 768px — the normal view in the Capacitor app — the avatar menu and the
 * bottom nav's More sheet both carry the account menu. It is Help only now:
 * Enterprise and People are in the main nav, and Usage and Seeder are
 * sections of Settings.
 *
 * 1. The avatar menu lists Help and no Admin or Developers items
 * 2. The More sheet offers Help and no Admin section
 * 3. An org owner reaches Usage through Settings, and the old link still works
 */
import { test, expect, type Page } from '@playwright/test';
import { TEST_USERS, loginAs } from '../fixtures/users';

const PHONE = { width: 390, height: 844 };
// A narrow desktop browser, not a phone: with no phone to pick a store for, the
// store item offers both through /get-app.
const HELP_ITEMS = ['Report an Issue', 'Share Your Feedback', 'Get the App'];
const MOVED_ITEMS = ['Enterprise', 'Members', 'Usage', 'Seeder'];

async function openAccountMenu(page: Page) {
  await page.getByRole('button', { name: 'Account menu' }).click();
}

async function openMoreSheet(page: Page) {
  await page
    .getByRole('navigation', { name: 'Bottom navigation' })
    .getByRole('button', { name: 'More' })
    .click();
  const sheet = page.getByRole('dialog', { name: 'More' });
  await expect(sheet).toBeVisible();
  return sheet;
}

test.describe('Account menu on a phone-width screen', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(PHONE);
  });

  test('avatar menu shows Help only, even to an org owner', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await openAccountMenu(page);

    for (const label of HELP_ITEMS) {
      await expect(page.getByRole('menuitem', { name: label })).toBeVisible();
    }
    for (const label of MOVED_ITEMS) {
      await expect(page.getByRole('menuitem', { name: label, exact: true })).toHaveCount(0);
    }
  });

  test('More sheet offers Help and no Admin section', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    const sheet = await openMoreSheet(page);

    await expect(sheet.getByRole('button', { name: 'Help' })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Admin' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Developers' })).toHaveCount(0);
  });

  test('More is the only current tab on Profile and About', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    const nav = page.getByRole('navigation', { name: 'Bottom navigation' });
    const current = nav.locator('[aria-current="page"]');
    await expect(current).toHaveAccessibleName('Home');

    const sheet = await openMoreSheet(page);
    await sheet.getByRole('button', { name: 'Profile' }).click();
    await expect(page).toHaveURL(/\/app\/profile\/[^/?]+(?:\?|$)/);
    await expect(current).toHaveAccessibleName('More');
    await expect(sheet).toBeHidden();

    await openMoreSheet(page);
    await sheet.getByRole('button', { name: /^About TimeHuddle/ }).click();
    await expect(page).toHaveURL(/\/app\/about(?:\?|$)/);
    await expect(current).toHaveAccessibleName('More');
    await expect(sheet).toBeHidden();

    // Profile falls back to this Settings section when there is no username.
    await page.goto('/app/settings?section=profile');
    await expect(current).toHaveAccessibleName('More');

    await nav.getByRole('button', { name: 'Huddle' }).click();
    await expect(current).toHaveAccessibleName('Huddle');
  });

  test('an org owner reaches Usage in Settings, and the old link goes there', async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
    await page.goto('/app/org/usage');
    await page.waitForURL(/\/app\/settings\?section=usage/);
    await expect(page.getByRole('heading', { name: 'Usage', level: 2 })).toBeVisible({
      timeout: 20000,
    });
  });
});
