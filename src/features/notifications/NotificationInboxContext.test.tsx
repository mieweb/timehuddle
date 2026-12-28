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

function Reload() {
  const { notifications, loadError, reload } = useNotificationInbox();
  return (
    <>
      <button onClick={() => void reload()}>reload</button>
      <p>{loadError ? 'load failed' : `rows: ${notifications.map((n) => n.id).join(',')}`}</p>
    </>
  );
}

function ReadTimes() {
  const { notifications, markRead } = useNotificationInbox();
  return (
    <>
      <button onClick={() => void markRead(['a', 'b'])}>read times</button>
      <p>{notifications.map((n) => `${n.id}: ${n.readAt}`).join(', ')}</p>
    </>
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
    vi.mocked(notificationApi.getInbox).mockResolvedValue([row('a', true), row('b')]);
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

  it('loads the inbox again when the rows and the count disagree, once per disagreement', async () => {
    // More unread than one load holds: the first load has 2, the server has 3.
    vi.mocked(notificationApi.unreadCount).mockResolvedValue({ total: 3, byTeam: {} });
    vi.mocked(notificationApi.getInbox)
      .mockResolvedValueOnce([row('a'), row('b')])
      .mockResolvedValue([row('a'), row('b'), row('c')]);
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    await screen.findByText('3 unread rows, total 3');
    expect(notificationApi.getInbox).toHaveBeenCalledTimes(2);

    // A count that cannot be matched (a row deleted, not yet gone from the count) loads once, not forever.
    vi.mocked(notificationApi.unreadCount).mockResolvedValue({ total: 5, byTeam: {} });
    act(() => live.push?.(row('d')));
    await waitFor(() => expect(notificationApi.getInbox).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 600));
    expect(notificationApi.getInbox).toHaveBeenCalledTimes(3);
  });

  it('ignores a count that answers after a newer one', async () => {
    let answerFirst: (v: { total: number; byTeam: Record<string, number> }) => void = () => {};
    vi.mocked(notificationApi.unreadCount)
      .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValue({ total: 3, byTeam: {} });
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    await waitFor(() => expect(notificationApi.unreadCount).toHaveBeenCalledTimes(1));
    // A row arrives while the first count is still out, and asks again.
    act(() => live.push?.(row('c')));
    await screen.findByText('3 unread rows, total 3');
    await act(async () => answerFirst({ total: 1, byTeam: {} }));
    expect(screen.getByText('3 unread rows, total 3')).toBeTruthy();
  });

  it('ignores an inbox load that answers after a newer one, so a deleted row stays gone', async () => {
    render(
      <NotificationInboxProvider>
        <Reload />
      </NotificationInboxProvider>,
    );
    await screen.findByText('rows: a,b');
    let answerOlder: (rows: Notification[]) => void = () => {};
    vi.mocked(notificationApi.getInbox)
      .mockImplementationOnce(() => new Promise((resolve) => (answerOlder = resolve)))
      .mockResolvedValue([row('a')]);
    fireEvent.click(screen.getByText('reload')); // older: still out
    fireEvent.click(screen.getByText('reload')); // newer: b was deleted meanwhile
    await screen.findByText('rows: a');
    await act(async () => answerOlder([row('a'), row('b')]));
    expect(screen.getByText('rows: a')).toBeTruthy();
  });

  it('says when the inbox could not be loaded, and clears it when a load works', async () => {
    vi.mocked(notificationApi.getInbox).mockRejectedValueOnce(new Error('offline'));
    render(
      <NotificationInboxProvider>
        <Reload />
      </NotificationInboxProvider>,
    );
    await screen.findByText('load failed');
    fireEvent.click(screen.getByText('reload'));
    await screen.findByText('rows: a,b');
  });

  it('loads the inbox again when the app comes back to the foreground', async () => {
    render(
      <NotificationInboxProvider>
        <Probe />
      </NotificationInboxProvider>,
    );
    await screen.findByText('2 unread rows, total 2');
    const loads = vi.mocked(notificationApi.getInbox).mock.calls.length;
    // A request another admin answered was deleted: the count is the same, the row is gone.
    vi.mocked(notificationApi.getInbox).mockResolvedValue([row('a'), row('z', true)]);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() =>
      expect(vi.mocked(notificationApi.getInbox).mock.calls.length).toBeGreaterThan(loads),
    );
  });

  it('shows the stored read time of each row, not one time for the batch', async () => {
    vi.mocked(notificationApi.markManyRead).mockResolvedValue({
      ok: true,
      readAt: 'batch-time',
      readAts: { a: 'earlier-on-phone' },
    });
    render(
      <NotificationInboxProvider>
        <ReadTimes />
      </NotificationInboxProvider>,
    );
    fireEvent.click(await screen.findByText('read times'));
    await screen.findByText('a: earlier-on-phone, b: batch-time');
  });

  it('marks rows read in batches the server accepts, and in the list', async () => {
    vi.mocked(notificationApi.markManyRead).mockResolvedValue({
      ok: true,
      readAt: 'now',
      readAts: {},
    });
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
