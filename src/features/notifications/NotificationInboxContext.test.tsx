import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notificationApi, type Notification } from '../../lib/api';
import { syncAppBadge } from '../../lib/nativePush';
import { NotificationInboxProvider, useNotificationInbox } from './NotificationInboxContext';
import { NOTIFICATION_READ_EVENT } from './notificationEvents';

const live = vi.hoisted(() => ({ push: null as ((n: Notification) => void) | null }));

vi.mock('../../lib/useSession', () => ({ useSession: () => ({ user: { id: 'user-1' } }) }));
vi.mock('../../lib/ddp', () => ({
  subscribeNewNotifications: (onNew: (n: Notification) => void) => {
    live.push = onNew;
    return () => {};
  },
}));
vi.mock('../../lib/nativePush', () => ({ syncAppBadge: vi.fn() }));
vi.mock('../../lib/api', () => ({
  notificationApi: { getInbox: vi.fn(), unreadCount: vi.fn(), markManyRead: vi.fn() },
}));

const row = (id: string, read = false) => ({ id, read, readAt: null }) as unknown as Notification;

function Probe() {
  const { notifications, unread, markRead } = useNotificationInbox();
  return (
    <p onClick={() => void markRead(['a', ...Array.from({ length: 200 }, (_, i) => `x${i}`)])}>
      {notifications.filter((n) => !n.read).length} unread rows, total {unread.total}
    </p>
  );
}

beforeEach(() => {
  vi.mocked(notificationApi.getInbox).mockResolvedValue([row('a'), row('b')]);
  vi.mocked(notificationApi.unreadCount).mockResolvedValue({ total: 2, byTeam: {} });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('NotificationInboxProvider', () => {
  it('shows the server total on the app badge once it is known, never before', async () => {
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    expect(syncAppBadge).not.toHaveBeenCalled();
    await screen.findByText('2 unread rows, total 2');
    expect(syncAppBadge).toHaveBeenCalledWith(2);
    // Older unread rows come too, so the inbox holds what the unread count counts.
    expect(notificationApi.getInbox).toHaveBeenCalledWith({ withUnread: true });
  });

  it('asks for the count again when a row is read elsewhere or a new one arrives', async () => {
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    await screen.findByText('2 unread rows, total 2');

    vi.mocked(notificationApi.unreadCount).mockResolvedValue({ total: 1, byTeam: {} });
    act(() => {
      window.dispatchEvent(
        new CustomEvent(NOTIFICATION_READ_EVENT, { detail: { id: 'a', readAt: 'now' } }),
      );
    });
    await screen.findByText('1 unread rows, total 1');
    await waitFor(() => expect(syncAppBadge).toHaveBeenLastCalledWith(1));

    vi.mocked(notificationApi.unreadCount).mockResolvedValue({ total: 2, byTeam: {} });
    act(() => live.push?.(row('c')));
    await screen.findByText('2 unread rows, total 2');
  });

  it('marks rows read in batches the server accepts, and in the list', async () => {
    vi.mocked(notificationApi.markManyRead).mockResolvedValue({ ok: true, readAt: 'now' });
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    const label = await screen.findByText('2 unread rows, total 2');
    fireEvent.click(label);
    await screen.findByText('1 unread rows, total 2');
    expect(notificationApi.markManyRead).toHaveBeenCalledTimes(2);
    expect(vi.mocked(notificationApi.markManyRead).mock.calls.map(([ids]) => ids.length)).toEqual([
      200, 1,
    ]);
  });
});
