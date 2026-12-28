/**
 * Shared ticket helpers for E2E tests — ticket CRUD via the UI, and attaching
 * a real Pulse video to a ticket via PulseUploadButton's "Upload from this
 * device" fallback (the same TUS mechanics a real Pulse Cam app uses after
 * scanning the QR code, minus the literal camera scan — see
 * tests/e2e/tickets/pulsevault.spec.ts for why that's the accepted boundary
 * of what's automatable here).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, type APIRequestContext, type Page, type Route } from '@playwright/test';

import { playPulseVideoCard } from '../fixtures/pulseVideo';

const FIXTURES_DIR = path.join(__dirname, '../fixtures');
export const TEST_MP4 = path.join(FIXTURES_DIR, 'test-video.mp4');

/**
 * Open the Tickets page on All Sources. The page itself opens on My Board; the
 * specs using this are about the full table.
 */
export async function goToTickets(page: Page): Promise<void> {
  await page.goto('/app/tickets');
  await page.getByRole('heading', { level: 1, name: 'Tickets' }).waitFor({ state: 'visible' });
  await page.getByRole('radio', { name: 'All Sources' }).click();
}

/**
 * The table row for a ticket, by title.
 *
 * Rows are `<tr data-ticket-id>` — the unified table replaced the old `<ul>`/`<li>`
 * list, and the only `<li>` left in it is the per-source error banner. Scoped to
 * the visible tab panel because both All Sources and My Board stay mounted to keep
 * their state, so an unscoped match would also hit the hidden panel's copy of
 * the same row. Mirrors `TicketsPage.rowByTitle`.
 */
export function ticketRow(page: Page, title: string) {
  return page
    .locator('.tickets-view-panel:visible')
    .locator('[data-ticket-id]')
    .filter({ hasText: title });
}

export async function createTicket(page: Page, title: string): Promise<void> {
  await goToTickets(page);
  await page.getByRole('button', { name: 'New Ticket' }).click();
  await page.getByPlaceholder('Ticket title').fill(title);
  await page.getByRole('button', { name: 'Create Ticket' }).click();
  await page.waitForTimeout(1000);
  await expect(page.getByText(title).first()).toBeVisible();
}

export async function deleteTicket(page: Page, title: string): Promise<void> {
  await goToTickets(page);
  await ticketRow(page, title).first().getByRole('button', { name: 'Ticket options' }).click();
  await page.waitForTimeout(200);
  await page.getByText('Delete Ticket', { exact: true }).click();
  await page.waitForTimeout(300);
  const confirmBtn = page.getByRole('button', { name: /confirm|delete|yes/i }).last();
  if (await confirmBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await confirmBtn.click();
  }
  await page.waitForTimeout(800);
}

/**
 * Opens the given ticket (must already be on /app/tickets) and attaches the
 * real test-video.mp4 fixture via PulseUploadButton's "Upload from this
 * device" fallback. Waits for the resulting link to appear in the ticket's
 * "Links" list (AttachmentsPanel, src/features/clock/AttachmentsPanel.tsx).
 */
/**
 * The signed-in user's Meteor session token, for Wormhole's REST bridge.
 * `meteor_resume_token` lands in localStorage once the DDP client has resumed
 * its session, slightly after the redirect loginAs() waits on — poll briefly.
 */
export async function getSessionToken(page: Page): Promise<string> {
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('meteor_resume_token')), {
      timeout: 10000,
    })
    .toBeTruthy();
  return (await page.evaluate(() => localStorage.getItem('meteor_resume_token'))) as string;
}

/** Where a Pulse upload goes — see meteor-backend/server/pulse-destinations.js. */
export type PulseDestination =
  | { kind: 'library' }
  | { kind: 'ticket' | 'redmine' | 'clock'; id: string }
  | { kind: 'huddle'; teamId: string; conversationId?: string }
  | { kind: 'clock-plan'; teamId: string; postDate: string }
  | { kind: 'clock-wrapup'; clockEventId: string; postDate: string }
  | { kind: 'timesheet-request'; id: string };

/** Reserve a Pulse upload for `destination` over REST: its videoid and link token. */
export async function reservePulseUpload(
  request: APIRequestContext,
  token: string,
  destination: PulseDestination,
): Promise<{ videoid: string; uploadToken: string }> {
  const res = await request.post('/api/pulsevault_reserve', {
    headers: { Authorization: `Bearer ${token}` },
    data: { destination },
  });
  expect(res.status()).toBe(200);
  // Wormhole's REST bridge wraps every method's return value as { result }.
  return (await res.json()).result;
}

/**
 * Full TUS create + single-chunk PATCH of the real test-video.mp4 fixture,
 * entirely at the API level (no browser UI) — what the Pulse app does once a
 * link is scanned, with the draft's `name` when it has one. Returns once the
 * bytes are in (Upload-Offset === file size); the backend makes the video
 * web-playable and delivers it after.
 */
export async function uploadRealVideoViaApi(
  request: APIRequestContext,
  videoid: string,
  uploadToken: string,
  { name }: { name?: string } = {},
): Promise<void> {
  const bytes = fs.readFileSync(TEST_MP4);
  const metadata = [
    `artifactId ${Buffer.from(videoid).toString('base64')}`,
    `filename ${Buffer.from('test-video.mp4').toString('base64')}`,
    ...(name ? [`name ${Buffer.from(name).toString('base64')}`] : []),
  ].join(',');

  const created = await request.post('/pulsevault/upload', {
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(bytes.length),
      'Upload-Metadata': metadata,
      Authorization: `Bearer ${uploadToken}`,
    },
  });
  expect(created.status()).toBe(201);
  const location = created.headers()['location'];
  expect(location).toBeTruthy();

  const patched = await request.patch(location, {
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
      Authorization: `Bearer ${uploadToken}`,
    },
    data: bytes,
  });
  expect(patched.status()).toBe(204);
  expect(patched.headers()['upload-offset']).toBe(String(bytes.length));
}

/**
 * Send a Pulse video to the ticket with this title, the way the Pulse app
 * does: reserve a link for the ticket, upload the fixture through it, and
 * wait for the backend to attach it. Leaves the page on the ticket, with the
 * video in its Videos list.
 */
export async function uploadVideoToTicket(page: Page, ticketTitle: string): Promise<void> {
  await page.getByRole('button', { name: ticketTitle, exact: true }).first().click();
  await page.waitForURL(/\/app\/tickets\/[0-9a-f]{24}/);
  const ticketId = page.url().match(/\/app\/tickets\/([0-9a-f]{24})/)![1];
  const token = await getSessionToken(page);

  const { videoid, uploadToken } = await reservePulseUpload(page.request, token, {
    kind: 'ticket',
    id: ticketId,
  });
  await uploadRealVideoViaApi(page.request, videoid, uploadToken);

  // The backend makes the video web-playable before attaching it, seconds after
  // the last byte. Only the Pulse button's own link is watched for in the page,
  // so wait on the attachments themselves, then look at the list fresh.
  await expect
    .poll(
      async () => {
        const res = await page.request.post('/api/attachments_list', {
          headers: { Authorization: `Bearer ${token}` },
          data: { kind: 'ticket', id: ticketId },
        });
        const { attachments } = (await res.json()).result as { attachments: { url: string }[] };
        return attachments.some((a) => a.url.includes(videoid));
      },
      { timeout: 30000 },
    )
    .toBe(true);
  await page.reload();
  // A Pulse video shows as a card that plays inline, not as a link.
  await playPulseVideoCard(page.locator('ul[aria-label="Videos"]'), { videoid });
}

/** What a stubbed ticket call answers: a result, or a refusal the app shows. */
export type TicketCallAnswer = unknown | { error: string; reason: string };

const isRefusal = (value: unknown): value is { error: string; reason: string } =>
  typeof value === 'object' && value !== null && 'error' in value && 'reason' in value;

/**
 * Answers one `tickets.*` call from the spec instead of the backend, recording
 * what was sent — the same seam `stubRedmine` uses for `redmine.*`.
 *
 * For the ticket-link calls: linking is checked against Redmine under the
 * caller's own key, and the test backend has no Redmine account, so the real
 * method can only ever answer "not connected". The server side of linking is
 * covered by `meteor-backend/tests/tickets.test.ts`; these specs assert what the
 * UI sends and how it reacts.
 */
export async function stubTicketCall(
  page: Page,
  method: string,
  answer: (params: Record<string, unknown>) => TicketCallAnswer,
): Promise<{ calls: Record<string, unknown>[] }> {
  const calls: Record<string, unknown>[] = [];
  await page.route(`**/api/${method.replace(/\./g, '_')}`, async (route: Route) => {
    const params = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    calls.push(params);
    const value = answer(params);
    await route.fulfill(
      isRefusal(value)
        ? { status: 500, contentType: 'application/json', body: JSON.stringify(value) }
        : {
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ result: value }),
          },
    );
  });
  return { calls };
}
