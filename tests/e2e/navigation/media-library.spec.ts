import { expect, test } from '@playwright/test';
import { MongoClient, ObjectId } from 'mongodb';
import path from 'node:path';

import { loginAs, TEST_USERS } from '../fixtures/users';
import { getUserIdByEmail } from '../huddle/helpers';

const mongoUrl =
  process.env.MONGO_URL ?? 'mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test('Settings opens standalone photos and videos from the signed-in user’s library', async ({
  page,
}) => {
  const [owner, teammate] = await Promise.all([
    getUserIdByEmail(TEST_USERS.member2.email),
    getUserIdByEmail(TEST_USERS.member1.email),
  ]);
  const key = new ObjectId().toHexString();
  const base = { userId: owner, uploadedAt: new Date(), filename: 'snapshot.png' };
  const image = { ...base, type: 'image', url: `/uploads/media/${key}.png` };
  // These ObjectIds ascend in insertion order, so the clip falls on the next page.
  const clip = {
    ...base,
    _id: new ObjectId(),
    type: 'video',
    filename: 'Walkthrough.webm',
    url: `/uploads/media/${key}.webm`,
  };
  const fillers = Array.from({ length: 19 }, () => ({ ...image, _id: new ObjectId() }));
  const photo = { ...image, _id: new ObjectId(), title: 'Workshop photo' };
  const privatePhoto = { ...image, _id: new ObjectId(), userId: teammate, title: 'Teammate photo' };
  const embedded = { ...image, _id: new ObjectId(), embedded: true, title: 'Post attachment' };
  const documents = [clip, ...fillers, photo, privatePhoto, embedded];
  const client = await MongoClient.connect(mongoUrl);
  const media = client.db().collection('mediaitems');
  try {
    await media.insertMany(documents);
    await page.route(`**${photo.url}`, (route) =>
      route.fulfill({
        path: path.join(__dirname, '../fixtures/test-image.png'),
        contentType: 'image/png',
      }),
    );
    await page.route(`**${clip.url}`, (route) =>
      route.fulfill({
        path: path.join(__dirname, '../fixtures/test-video.webm'),
        contentType: 'video/webm',
      }),
    );
    await loginAs(page, TEST_USERS.member2);
    await page.goto('/app/settings');
    await page.getByRole('button', { name: /Media library/ }).click();
    await expect(page).toHaveURL(/section=media/);
    const library = page.getByRole('feed', { name: 'Media library' });
    const photoCard = library.getByRole('article', { name: photo.title });
    await photoCard.getByRole('button', { name: 'Open fullscreen' }).click();
    const viewer = page.getByRole('dialog');
    await expect(viewer.getByRole('img', { name: photo.title })).toBeVisible();
    await viewer.getByRole('button', { name: 'Close fullscreen' }).click();

    const videoCard = library.getByRole('article', { name: clip.filename, exact: true });
    await expect(videoCard).toHaveCount(0);
    await page.getByRole('button', { name: 'Load older uploads' }).click();
    await videoCard.getByRole('button', { name: 'Open fullscreen' }).click();
    await expect(viewer.locator('video')).toHaveAttribute('src', new RegExp(key));
    await expect
      .poll(() => viewer.locator('video').evaluate((video) => video.videoWidth))
      .toBeGreaterThan(0);
    await viewer.getByRole('button', { name: 'Close fullscreen' }).click();
    await expect(library.getByRole('article', { name: privatePhoto.title })).toHaveCount(0);
    await expect(library.getByRole('article', { name: embedded.title })).toHaveCount(0);

    await page.goto('/app/media');
    await expect(page).toHaveURL(/\/app\/settings\?section=media/);
    await expect(photoCard).toBeVisible();
  } finally {
    try {
      await media.deleteMany({ _id: { $in: documents.map((item) => item._id) } });
    } finally {
      await client.close();
    }
  }
});
