import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notificationApi } from '../../lib/api';
import { NOTIFICATION_READ_EVENT, markTappedNotificationRead } from './notificationEvents';

vi.mock('../../lib/api', () => ({ notificationApi: { markOneRead: vi.fn() } }));

const markOneRead = vi.mocked(notificationApi.markOneRead);

function readEvents() {
  const details: { id: string; readAt: string }[] = [];
  window.addEventListener(NOTIFICATION_READ_EVENT, (e) =>
    details.push((e as CustomEvent<{ id: string; readAt: string }>).detail),
  );
  return details;
}

describe('markTappedNotificationRead', () => {
  beforeEach(() => vi.clearAllMocks());

  it('marks the row read and tells an open inbox the time the server saved', async () => {
    const readAt = '2026-11-02T15:20:00.000Z';
    markOneRead.mockResolvedValue({ ok: true, readAt });
    const details = readEvents();
    markTappedNotificationRead({ notificationId: 'n1' });
    await vi.waitFor(() => expect(details).toContainEqual({ id: 'n1', readAt }));
    expect(markOneRead).toHaveBeenCalledWith('n1');
  });

  it('marks a shift-end reminder read like any other; its prompt follows the shift, not read', () => {
    markOneRead.mockResolvedValue({ ok: true, readAt: null });
    markTappedNotificationRead({ notificationId: 'n2' });
    expect(markOneRead).toHaveBeenCalledWith('n2');
  });

  it('does nothing without an id', () => {
    markTappedNotificationRead({});
    expect(markOneRead).not.toHaveBeenCalled();
  });
});
