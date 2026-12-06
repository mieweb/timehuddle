import { expect, test, type Page } from '@playwright/test';

import { loginAs, TEST_USERS } from '../fixtures/users';
import { TicketsPage } from '../pages/TicketsPage';

// Desktop Playwright doesn't open a software keyboard. Feed its visible
// viewport geometry to the same browser path the shell uses on a phone.
async function setKeyboardHeight(page: Page, height: number, pan = 0) {
  await page.evaluate(
    ({ height, pan }) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: window.innerHeight - height },
        offsetTop: { configurable: true, value: pan },
      });
      viewport.dispatchEvent(new Event('resize'));
    },
    { height, pan },
  );
}

test('the phone shell gives the navigation space back when a keyboard opens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAs(page, TEST_USERS.owner1);
  await page.goto('/app/tickets');

  const bottomNav = page.getByRole('navigation', { name: 'Bottom navigation' });
  const main = page.locator('main.app-main-scroll');
  const search = new TicketsPage(page).searchInput;
  await search.focus();

  // A hardware keyboard can focus a field without reducing the visible area.
  await expect(bottomNav).toBeVisible();
  const navHeight = (await bottomNav.boundingBox())!.height;
  await expect(main).toHaveCSS('padding-bottom', `${navHeight}px`);

  await setKeyboardHeight(page, 300);
  await expect(bottomNav).toBeHidden();
  await expect(main).toHaveCSS('padding-bottom', '0px');
  await expect(page.locator('.app-shell')).toHaveCSS('height', '544px');
  await expect(search).toBeFocused();

  // iOS may pan until the bottom of the visual viewport meets the bottom
  // of the page. The remaining inset drops to zero but the keyboard stays.
  await setKeyboardHeight(page, 300, 300);
  await expect(page.locator('.app-shell')).toHaveCSS('margin-block-start', '300px');
  await expect(bottomNav).toBeHidden();
  await expect(main).toHaveCSS('padding-bottom', '0px');

  await setKeyboardHeight(page, 0);
  await expect(bottomNav).toBeVisible();
  await expect(main).toHaveCSS('padding-bottom', `${navHeight}px`);

  await page.setViewportSize({ width: 1024, height: 844 });
  await setKeyboardHeight(page, 300);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(bottomNav).toBeHidden();
  await expect(main).toHaveCSS('padding-bottom', '0px');
});
