/**
 * Huddle feed refresh tests.
 *
 * Covers two user-facing behaviors on the Huddle page:
 *   1. Posting — a new post created via the composer shows up in the feed.
 *   2. Pull-to-refresh — swiping down at the top of the feed re-fetches posts
 *      over REST (`huddle.getPosts`). This matters on mobile, where the DDP
 *      live socket is dropped while the app is backgrounded (e.g. to record a
 *      Pulse video), so the manual refresh is the reliable update path.
 *
 * Pull-to-refresh only activates on touch-capable devices, so this suite uses
 * a `hasTouch` context and dispatches a synthetic drag over the feed.
 */
import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { selectSharedTestTeam } from '../fixtures/team';
import { getUserIdByEmail, inboxMessage, openPostInInbox, postFromHuddle } from '../huddle/helpers';
import { seedTicketChipPlan } from '../huddle/ticket-chip-fixture';

test.describe('Huddle Feed Refresh', () => {
  let context: BrowserContext;
  let page: Page;
  let teamId: string;

  /**
   * Fire pull-to-refresh by dispatching a synthetic touch drag directly on the
   * PullToRefresh container to avoid hitting the sticky header instead.
   */
  async function pullToRefresh(p: Page): Promise<void> {
    await p.evaluate(() => {
      const el = document.querySelector('[data-testid="pull-to-refresh"]') as HTMLElement | null;
      if (!el) throw new Error('PullToRefresh container not found');
      const main = el.closest('main');
      if (main) main.scrollTop = 0;

      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y0 = rect.top + 5;

      // WebKit doesn't expose a usable Touch constructor. Supply the touch
      // lists on an ordinary DOM event so both engines exercise the same drag.
      const event = (type: string, clientY: number) => {
        const touch = { identifier: 0, target: el, clientX: x, clientY, pageX: x, pageY: clientY };
        const ended = type === 'touchend';
        return Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
          touches: ended ? [] : [touch],
          targetTouches: ended ? [] : [touch],
          changedTouches: [touch],
        });
      };

      el.dispatchEvent(event('touchstart', y0));
      // Drag down past ACTIVATION_PX (15) and the release threshold (dy ≥ 75).
      for (let i = 1; i <= 10; i++) el.dispatchEvent(event('touchmove', y0 + i * 25));
      el.dispatchEvent(event('touchend', y0 + 250));
    });
  }

  test.beforeEach(async ({ browser }) => {
    // Touch-enabled context — pull-to-refresh is a no-op on non-touch devices.
    context = await browser.newContext({ hasTouch: true });
    page = await context.newPage();

    await loginAs(page, TEST_USERS.admin1);
    teamId = await selectSharedTestTeam(page);
    await page.goto('/app/huddle');
    await page.waitForLoadState('networkidle');
  });

  test.afterEach(async () => {
    await context.close();
  });

  test('creates a post and shows it in the feed', async () => {
    const uniqueText = `Refresh test post ${Date.now()}`;
    await postFromHuddle(page, uniqueText);

    // The new post appears without a manual reload (post → refreshFeed).
    await openPostInInbox(page, uniqueText);
  });

  test('pull-to-refresh updates relinked and deleted ticket chips on an unchanged post', async () => {
    const { postId, heading, rows, cleanup } = await seedTicketChipPlan({
      teamId,
      userId: await getUserIdByEmail(TEST_USERS.member1.email),
      heading: `Refresh plan ${Date.now()}`,
    });
    try {
      await page.goto(`/app/huddle?post=${postId}`);
      const chips = inboxMessage(page, heading).locator('[data-reference-kind="ticket"]');
      await expect(chips.nth(2)).toHaveText('TH #998');
      await expect(chips.nth(3)).toHaveText('widget #42');
      await expect(chips.nth(4)).toHaveText('widget PR 43');

      // Only the tickets change, so the live post still has its original timestamp.
      await rows[2].update({ status: 'deleted' });
      await rows[3].update({ github: 'https://github.com/example/widget/pull/42' });
      await rows[4].update({ github: 'https://github.com/example/other/issues/99' });
      await pullToRefresh(page);

      await expect(chips.nth(2)).toHaveText('timehuddle-998');
      await expect(chips.nth(3)).toHaveText('widget PR 42');
      await expect(chips.nth(4)).toHaveText('widget-43');
    } finally {
      await cleanup();
    }
  });

  test('pull-to-refresh re-fetches the feed over REST', async () => {
    // Delay the refresh response so the "Refreshing..." indicator stays visible
    // long enough to assert deterministically (the fetch is otherwise too fast).
    await page.route(/huddle_getPosts/, async (route) => {
      await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    });

    // Capture the REST call that a refresh triggers. Set up the wait right
    // before the gesture so it matches the pull, not the initial-load fetch.
    const refreshRequest = page.waitForRequest((req) => /huddle_getPosts/.test(req.url()), {
      timeout: 15000,
    });

    await pullToRefresh(page);

    // The refreshing indicator confirms the gesture engaged the handler...
    await expect(page.getByText('Refreshing...')).toBeVisible({ timeout: 5000 });
    // ...and the REST refetch confirms the feed actually reloaded.
    await refreshRequest;
  });
});
