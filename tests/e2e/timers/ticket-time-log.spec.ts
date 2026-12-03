/**
 * Looking up time already worked on a ticket (#916): the total in the ticket
 * page's header and on its timer, what of each day reached Redmine in the
 * Activity card, and per-ticket rows under each shift on the timesheet.
 *
 * The test backend has no Redmine account, so it never has a receipt to give,
 * and a fresh ticket has no time on it. The time calls are answered here, at
 * the same wormhole boundary `stubRedmine` uses; the server side is covered by
 * `meteor-backend/tests/redmine-receipts-core.test.ts`.
 */
import { test, expect, type Page } from '@playwright/test';

import { jsonResult } from '../fixtures/timers';
import { getTeamIdByCode, selectTeamById } from '../fixtures/team';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { TicketsPage } from '../pages/TicketsPage';

const today = () => new Date().toLocaleDateString('en-CA');
const dayUrl = () =>
  `https://redmine.example.test/time_entries?set_filter=1&issue_id=4242&user_id=me&spent_on=${today()}`;
const receipt = () => ({
  issueId: '4242',
  date: today(),
  url: dayUrl(),
  entries: [{ id: 7, hours: 0.5 }],
  discarded: false,
  unsentSeconds: 0,
});

async function openNewTicket(page: Page, title: string): Promise<void> {
  const tickets = new TicketsPage(page);
  await tickets.goto();
  await tickets.createTicket(title);
  await tickets.rowByTitle(title).getByRole('button', { name: 'Ticket options' }).click();
  await page.getByRole('menuitem', { name: 'Ticket Details' }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible({
    timeout: 20000,
  });
}

test.describe('Time worked on a ticket (#916)', () => {
  test.beforeEach(async ({ page }) => {
    await loginAs(page, TEST_USERS.owner1);
  });

  test('a fresh ticket shows no time and offers a plain start', async ({ page }) => {
    await openNewTicket(page, `Time log fresh ${Date.now()}`);

    await expect(page.locator('.ticket-time-total')).toHaveCount(0);
    await expect(page.locator('.ticket-quick-timer')).not.toContainText('Resume');
  });

  test('the header shows your time, the timer resumes it, and Activity says what was sent', async ({
    page,
  }) => {
    const end = Date.now() - 60_000;
    await page.route('**/api/timers_getTicketTotal', (route) =>
      route.fulfill(jsonResult({ totalSeconds: 7800 })),
    );
    await page.route('**/api/timers_getTicketSessions', (route) =>
      route.fulfill(
        jsonResult({
          sessions: [
            {
              id: 'session-1',
              date: today(),
              startTime: end - 1_800_000,
              endTime: end,
              durationSeconds: 1800,
              redmine: receipt(),
            },
          ],
        }),
      ),
    );
    await openNewTicket(page, `Time log header ${Date.now()}`);

    await expect(page.getByLabel('You have logged 2h 10m on this ticket')).toHaveText(
      '2h 10m logged',
    );
    await expect(page.locator('.ticket-quick-timer')).toContainText('Resume · 2h 10m');

    const activity = page.getByRole('list', { name: 'Ticket activity' });
    await expect(activity.getByText('Sent 0.5 h to Redmine')).toBeVisible();
    await expect(
      activity.getByRole('link', { name: /View the time sent on .* in Redmine/ }),
    ).toHaveAttribute('href', dayUrl());
  });

  test('the timesheet lists each shift’s tickets with their time and Redmine status', async ({
    page,
  }) => {
    const start = new Date();
    start.setHours(9, 0, 0, 0);
    const at = (minutes: number) => start.getTime() + minutes * 60_000;
    const run = (id: string, from: number, to: number) => ({
      id,
      workItemId: 'wi-1',
      source: 'huddle',
      ticketId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      title: 'Timesheet ticket',
      url: null,
      startTime: at(from),
      endTime: at(to),
      durationSeconds: (to - from) * 60,
      redmine: receipt(),
    });
    // The sheet shows the selected team's shifts: the stubbed one is on it.
    const teamId = await getTeamIdByCode('TEST01');
    expect(teamId).toBeTruthy();
    // Today's sheet, with one shift that ran two sessions on one ticket.
    await page.route('**/api/clock_timesheet', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.result.sessions = [
        {
          id: 'shift-1',
          userId: 'me',
          teamId,
          startTime: at(0),
          endTime: at(120),
          accumulatedTime: 7200,
          breaks: [],
          ticketSessions: [run('s1', 10, 30), run('s2', 40, 50)],
        },
      ];
      await route.fulfill({ response, json: body });
    });

    await page.goto('/app/timesheet');
    await selectTeamById(page, teamId!);
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await page.getByRole('button', { name: 'Show 1 ticket for this shift' }).click();

    const row = page.locator('.timesheet-ticket-row');
    await expect(row).toHaveCount(1);
    await expect(row.getByText('Timesheet ticket')).toBeVisible();
    await expect(row.locator('.timesheet-ticket-duration')).toHaveText('30m');
    await expect(row.getByText('Sent 0.5 h to Redmine')).toBeVisible();
    await expect(
      row.getByRole('link', { name: /View the time sent on .* in Redmine/ }),
    ).toHaveAttribute('href', dayUrl());
  });
});
