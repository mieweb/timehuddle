/**
 * Huddle Catch up (#914): a team's unread notifications, one card at a time.
 *
 * Mark read is held back for the undo window, so Undo only puts the card back:
 * the unread count (on the card and on the Catch up button) comes back with it.
 */
import { test, expect } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';

import { selectSharedTestTeam } from '../fixtures/team';
import { TEST_USERS, loginAs } from '../fixtures/users';
import { getUserIdByEmail } from '../huddle/helpers';

const MONGO_URL =
  process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0';
const TOPIC = 'catch-up-e2e';

async function withNotifications<T>(
  run: (notifications: import('mongodb').Collection) => Promise<T>,
): Promise<T> {
  const client = await MongoClient.connect(MONGO_URL);
  try {
    return await run(client.db().collection('notifications'));
  } finally {
    await client.close();
  }
}

test.describe('Catch up', () => {
  const user = TEST_USERS.member1;

  test.afterEach(async () => {
    const userId = await getUserIdByEmail(user.email);
    await withNotifications((n) => n.deleteMany({ userId, 'data.topic': TOPIC }));
  });

  test('Mark read, then Undo, brings the card and its count back', async ({ page }) => {
    test.setTimeout(90000);
    await loginAs(page, user);
    const teamId = await selectSharedTestTeam(page);
    const userId = await getUserIdByEmail(user.email);
    await withNotifications((n) =>
      n.insertMany(
        ['Ticket one', 'Ticket two'].map((body, i) => ({
          _id: new ObjectId(),
          userId,
          title: 'Huddle',
          body: `${body} was assigned to you`,
          read: false,
          data: {
            type: 'ticket-assigned',
            ticketId: 'e2e-ticket',
            ticketTitle: body,
            teamId,
            topic: TOPIC,
          },
          createdAt: new Date(Date.now() - i * 1000),
        })),
      ),
    );

    await page.goto('/app/huddle');
    const catchUp = page.getByRole('button', { name: /^Catch up, \d+ unread$/ });
    await expect(catchUp).toBeVisible({ timeout: 20000 });
    await catchUp.click();

    const dialog = page.getByRole('dialog', { name: 'Catch up' });
    const card = dialog.getByRole('region');
    await expect(card.getByText('2 unread')).toBeVisible();
    const title = await card.getAttribute('aria-label');

    await dialog.getByRole('button', { name: 'Mark read', exact: true }).click();
    await expect(dialog.getByRole('region', { name: title! })).toHaveCount(0);

    await dialog.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(dialog.getByRole('region', { name: title! })).toBeVisible();
    await expect(dialog.getByRole('region', { name: title! }).getByText('2 unread')).toBeVisible();

    // Nothing was sent: the notifications are still unread on the server.
    const unread = await withNotifications((n) =>
      n.countDocuments({ userId, 'data.topic': TOPIC, read: { $ne: true } }),
    );
    expect(unread).toBe(2);
  });
});
