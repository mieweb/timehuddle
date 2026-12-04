/**
 * NotificationInboxContext — the signed-in user's notifications, loaded once for the whole app.
 *
 * Holds the inbox (the newest 200 and every older unread, kept live over DDP) and the exact
 * unread count from the server. The count is the source of the app icon badge, and is fetched
 * again whenever the inbox changes or the app comes back to the foreground. The live feed only
 * reports additions, so when the rows and the count disagree (a read or delete on another
 * device, or more unread than one load holds) the inbox is loaded again.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
  /** The last load failed, so the rows may not be all there are; `reload` tries again. */
  loadError: boolean;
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
  loadError: false,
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
  // The last load of the inbox failed: what is shown may be missing rows the count holds.
  const [loadError, setLoadError] = useState(false);
  // The rows the latest count was asked for: a count older than the rows says nothing about them.
  const countedRows = useRef<Notification[]>([]);

  // Each load is numbered: an older one answering late must not put back a row that a newer
  // load (after an answer deleted it) already dropped.
  const loadRequest = useRef(0);
  const reload = useCallback(async () => {
    if (!userId) return;
    const request = ++loadRequest.current;
    await notificationApi
      .getInbox({ withUnread: true })
      .then((rows) => {
        if (request !== loadRequest.current) return;
        setNotifications(rows);
        setLoadError(false);
      })
      .catch(() => {
        if (request === loadRequest.current) setLoadError(true);
      });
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

  // Each request to count is numbered, so a slow answer to an older one never overwrites a newer
  // total (or the rows it was counted for).
  const countRequest = useRef(0);
  useEffect(() => {
    if (!userId) return;
    const refreshUnread = () => {
      const request = ++countRequest.current;
      void notificationApi
        .unreadCount()
        .then((count) => {
          if (request !== countRequest.current) return;
          countedRows.current = notifications;
          setUnread(count);
        })
        .catch(() => {});
    };
    const timer = window.setTimeout(refreshUnread, UNREAD_DEBOUNCE_MS);
    // Coming back to the foreground loads the inbox itself, not only the count: a row another
    // admin answered and deleted leaves the count unchanged but must leave the list.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void reload();
      refreshUnread();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      // A count asked for by this run of the effect is no longer wanted.
      countRequest.current++;
    };
  }, [userId, notifications, reload]);

  const markRead = useCallback(async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += MARK_READ_BATCH) {
      const batch = ids.slice(i, i + MARK_READ_BATCH);
      const { readAt, readAts } = await notificationApi.markManyRead(batch);
      const marked = new Set(batch);
      setNotifications((prev) =>
        prev.map((n) =>
          marked.has(n.id) && !n.read ? { ...n, read: true, readAt: readAts?.[n.id] ?? readAt } : n,
        ),
      );
    }
  }, []);

  const total = unread?.total;
  useEffect(() => {
    if (total !== undefined) syncAppBadge(total);
  }, [total]);

  // The rows and the exact count must agree. They part when another device reads or deletes
  // rows (the live feed reports only additions), when an answer deletes a request, and when
  // there is more unread than one load holds, so each new disagreement loads the inbox again.
  // The same pair is tried once, so a count that cannot be matched never loops.
  const localUnread = useMemo(() => notifications.filter((n) => !n.read).length, [notifications]);
  const reconciled = useRef('');
  useEffect(() => {
    if (loading || total === undefined || countedRows.current !== notifications) return;
    if (total === localUnread) {
      reconciled.current = '';
      return;
    }
    const pair = `${total}:${localUnread}`;
    if (reconciled.current === pair) return;
    reconciled.current = pair;
    void reload();
  }, [loading, total, localUnread, notifications, unread, reload]);

  const value = useMemo(
    () => ({
      notifications,
      setNotifications,
      loading,
      loadError,
      reload,
      unread: unread ?? NO_UNREAD,
      markRead,
    }),
    [notifications, loading, loadError, reload, unread, markRead],
  );
  return (
    <NotificationInboxContext.Provider value={value}>{children}</NotificationInboxContext.Provider>
  );
};
