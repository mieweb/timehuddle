/**
 * NotificationInboxContext — the signed-in user's notifications, loaded once for the whole app.
 *
 * Holds the inbox (newest 200, kept live over DDP) and the exact unread count from the
 * server. The count is the source of the app icon badge, and is fetched again whenever the
 * inbox changes or the app comes back to the foreground, which is how a read made on another
 * device arrives: the live feed only reports additions.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import { notificationApi, type Notification } from '../../lib/api';
import { subscribeNewNotifications } from '../../lib/ddp';
import { syncAppBadge } from '../../lib/nativePush';
import { useSession } from '../../lib/useSession';
import { applyLiveNotification } from './liveInbox';
import { NOTIFICATION_READ_EVENT } from './notificationEvents';

export interface UnreadCount {
  total: number;
  byTeam: Record<string, number>;
}

interface NotificationInbox {
  notifications: Notification[];
  /** The inbox is shown as it changes; callers that change a row (read, answered, deleted) set it here. */
  setNotifications: Dispatch<SetStateAction<Notification[]>>;
  /** True until the first load of the inbox finishes. */
  loading: boolean;
  reload: () => Promise<void>;
  unread: UnreadCount;
  /** Mark these read on the server (in the batches it accepts) and in the list. */
  markRead: (ids: string[]) => Promise<void>;
}

const NO_UNREAD: UnreadCount = { total: 0, byTeam: {} };
// The most ids `notifications.markManyRead` takes in one call.
const MARK_READ_BATCH = 200;
// Lets a burst of changes (Mark all read, a few live rows) cost one count request.
const UNREAD_DEBOUNCE_MS = 250;

const NotificationInboxContext = createContext<NotificationInbox>({
  notifications: [],
  setNotifications: () => {},
  loading: false,
  reload: async () => {},
  unread: NO_UNREAD,
  markRead: async () => {},
});

export function useNotificationInbox(): NotificationInbox {
  return useContext(NotificationInboxContext);
}

export const NotificationInboxProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { user } = useSession();
  const userId = user?.id;
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [unread, setUnread] = useState<UnreadCount | null>(null);

  const reload = useCallback(async () => {
    if (!userId) return;
    await notificationApi
      .getInbox({ withUnread: true })
      .then(setNotifications)
      .catch(() => {});
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    setLoading(true);
    void reload().finally(() => setLoading(false));

    const onRead = (e: Event) => {
      const { id, readAt } = (e as CustomEvent<{ id: string; readAt: string | null }>).detail;
      setNotifications((prev) =>
        prev.map((n) => (n.id === id && !n.read ? { ...n, read: true, readAt } : n)),
      );
    };
    // The server deletes a shift reminder once it is answered.
    const onReminderHandled = (e: Event) => {
      const { id } = (e as CustomEvent<{ id: string }>).detail;
      setNotifications((prev) => prev.filter((n) => n.id !== id));
    };
    window.addEventListener(NOTIFICATION_READ_EVENT, onRead);
    window.addEventListener('timehuddle:shiftReminderHandled', onReminderHandled);
    const unsubscribe = subscribeNewNotifications((n) =>
      setNotifications((prev) => applyLiveNotification(prev, n)),
    );
    return () => {
      unsubscribe();
      window.removeEventListener(NOTIFICATION_READ_EVENT, onRead);
      window.removeEventListener('timehuddle:shiftReminderHandled', onReminderHandled);
    };
  }, [userId, reload]);

  useEffect(() => {
    if (!userId) return;
    const refreshUnread = () =>
      notificationApi
        .unreadCount()
        .then(setUnread)
        .catch(() => {});
    const timer = window.setTimeout(refreshUnread, UNREAD_DEBOUNCE_MS);
    const onVisible = () => document.visibilityState === 'visible' && void refreshUnread();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [userId, notifications]);

  const markRead = useCallback(async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += MARK_READ_BATCH) {
      const batch = ids.slice(i, i + MARK_READ_BATCH);
      const { readAt } = await notificationApi.markManyRead(batch);
      const marked = new Set(batch);
      setNotifications((prev) =>
        prev.map((n) => (marked.has(n.id) && !n.read ? { ...n, read: true, readAt } : n)),
      );
    }
  }, []);

  const total = unread?.total;
  useEffect(() => {
    if (total !== undefined) syncAppBadge(total);
  }, [total]);

  const value = useMemo(
    () => ({
      notifications,
      setNotifications,
      loading,
      reload,
      unread: unread ?? NO_UNREAD,
      markRead,
    }),
    [notifications, loading, reload, unread, markRead],
  );
  return (
    <NotificationInboxContext.Provider value={value}>{children}</NotificationInboxContext.Provider>
  );
};
