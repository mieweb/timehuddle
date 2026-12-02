/**
 * Ticket timers off (#915): a member's shift is one clock-in and one clock-out.
 * Tickets still go in the plan and are checked off as a checklist, but no
 * timer button or time pill shows anywhere and no timer session is recorded.
 */
import { test, expect } from '@playwright/test';

import { selectSharedTestTeam } from '../fixtures/team';
import { TEST_USERS, loginAs } from '../fixtures/users';
import {
  countTimerSessionsSince,
  getUserIdByEmail,
  setSharedTeamPlanGate,
  setSharedTeamTicketTimers,
} from '../huddle/helpers';
import { ClockPage } from '../pages/ClockPage';
import { TicketsPage } from '../pages/TicketsPage';

test.describe('Ticket timers off', () => {
  test.beforeAll(async () => {
    await setSharedTeamPlanGate(true);
    await setSharedTeamTicketTimers(false);
  });
  test.afterAll(async () => {
    await setSharedTeamTicketTimers(true);
    await setSharedTeamPlanGate(false);
  });

  test('clock in with a planned ticket, check it off and clock out, with no ticket timer', async ({
    page,
  }) => {
    const startedAt = Date.now();
    const userId = await getUserIdByEmail(TEST_USERS.owner1.email);
    await loginAs(page, TEST_USERS.owner1);
    await selectSharedTestTeam(page);
    const clock = new ClockPage(page);
    // An earlier spec can leave a session open; close it first.
    await clock.goto();
    if (await clock.clockOutButton.isVisible().catch(() => false)) {
      await clock.clockOutButton.click();
      await clock.answerRunningTicket();
    } else {
      await clock.ensureClockedOut();
    }
    await expect(clock.banner).toContainText(/Clocked out/i);

    // One word: the `#` list matches up to the first space.
    const title = `E2ENoTimer${startedAt}`;
    const tickets = new TicketsPage(page);
    await tickets.goto();
    await tickets.createTicket(title);
    // The Tickets list offers no timer on it.
    await expect(page.getByText(title).first()).toBeVisible();
    // Neither "Start a timer on …" nor "Add … to My Board and start timer".
    const timerButton = new RegExp(`timer on ${title}|${title} to My Board and start timer`);
    await expect(page.getByRole('button', { name: timerButton })).toHaveCount(0);

    // Plan with the ticket, picked with `#`, then clock in.
    await clock.goto();
    await clock.typePlan('Today');
    await page.keyboard.press('Enter');
    await page.keyboard.type(`#${title}`, { delay: 10 });
    await page.getByRole('option', { name: new RegExp(title) }).click();
    await clock.postPlanAndClockIn();

    // The plan is a checklist with no timer button or time pill on its line.
    const plan = page.locator('.clock-plan-composer');
    const boxes = plan.getByRole('checkbox');
    await expect(boxes).toHaveCount(1);
    await expect(plan.getByRole('button', { name: /^Start timer for / })).toHaveCount(0);
    await expect(plan.getByRole('timer')).toHaveCount(0);

    // Checking it off still saves.
    const saved = page.waitForResponse('**/api/clock_checkPlanItem');
    await boxes.first().check();
    await saved;
    await expect(boxes.first()).toBeChecked();

    // One clock-out ends the shift.
    await clock.ensureClockedOut();
    await expect(clock.banner).toContainText(/Clocked out/i);

    // No ticket time was recorded during the shift.
    expect(await countTimerSessionsSince(userId, startedAt)).toBe(0);
  });
});
