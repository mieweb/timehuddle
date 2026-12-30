/**
 * Session context — wraps the app and provides timecore auth state.
 *
 * Usage:
 *   wrap root with <SessionProvider>
 *   read auth state anywhere with useSession()
 */
import { Capacitor } from '@capacitor/core';
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

import { noteSessionExpired, reportPulseAccount } from '../features/pulse-embed/signOut';
import { PulseSignOutNotice } from '../features/pulse-embed/SignOutPulseDialog';
import { authApi, orgApi, type TimecoreUser } from './api';
import { DdpTimeoutError, getDdpClient } from './ddp';
import { isNativeApp } from './device';
import { forgetReturnTo } from './returnTo';

// ─── Types ────────────────────────────────────────────────────────────────────

interface SessionState {
  user: TimecoreUser | null;
  loading: boolean;
  /** True when the user is authenticated but has not yet claimed a username. */
  needsUsernameClaim: boolean;
  /** Block message if user is blocked from all orgs. */
  blockMessage?: string | null;
  /** Re-fetch session from timecore — call after sign-in / sign-up. */
  refetch: () => Promise<void>;
  /** Sign out from timecore and clear local session state. */
  signOut: () => Promise<void>;
  /**
   * Record that the user has read the release notes up to `version`.
   * Persists on the user document, so it follows them across devices.
   */
  markReleaseNotesSeen: (version: string) => Promise<void>;
}

// ─── Context ──────────────────────────────────────────────────────────────────

const SessionContext = createContext<SessionState>({
  user: null,
  loading: true,
  needsUsernameClaim: false,
  blockMessage: null,
  refetch: async () => {},
  signOut: async () => {},
  markReleaseNotesSeen: async () => {},
});

// ─── Provider ─────────────────────────────────────────────────────────────────

type SessionOrganization = NonNullable<TimecoreUser['organizations']>[number];

/** Never rejects: a failed org load must not block sign-in. */
async function loadOrganizations(): Promise<SessionOrganization[]> {
  try {
    console.log('[TimeHuddle] fetchSession: calling orgApi.listOrganizations()...');
    const orgs = await orgApi.listOrganizations();
    // Filter out orgs where role is null
    const organizations = orgs.filter(
      (o): o is typeof o & { role: 'owner' | 'admin' | 'member' } => o.role !== null,
    );
    console.log(
      `[TimeHuddle] fetchSession: loaded ${organizations.length} organizations`,
      organizations,
    );
    return organizations;
  } catch (err) {
    console.error(
      '[TimeHuddle] fetchSession: failed to load organizations:',
      err instanceof Error ? err.message : String(err),
      err,
    );
    return [];
  }
}

export const SessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<TimecoreUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [blockMessage, setBlockMessage] = useState<string | null>(null);

  const fetchSession = useCallback(async () => {
    setLoading(true);
    setBlockMessage(null);
    console.log('[TimeHuddle] fetchSession: calling getMe...');
    const t = performance.now();
    try {
      const ddp = getDdpClient();
      // With a stored session the org list can load alongside getMe instead of after it.
      const hadToken = !!localStorage.getItem('meteor_resume_token');
      const orgsInFlight = hadToken ? loadOrganizations() : null;
      const meteorUser = await ddp.getCurrentUser();

      if (meteorUser) {
        console.log(
          `[TimeHuddle] fetchSession: getMe resolved in ${(performance.now() - t).toFixed(0)}ms — user=${meteorUser.email}`,
        );

        const organizations = await (orgsInFlight ?? loadOrganizations());

        setUser({
          id: meteorUser.id,
          email: meteorUser.email,
          name: meteorUser.name,
          createdAt: meteorUser.createdAt ?? new Date().toISOString(),
          emailVerified: meteorUser.emailVerified ?? true,
          image: meteorUser.image ?? null,
          backgroundUrl: null,
          username: meteorUser.username ?? null,
          releaseNotesSeenVersion: meteorUser.releaseNotesSeenVersion ?? null,
          hasIosApp: meteorUser.hasIosApp ?? false,
          hasAndroidApp: meteorUser.hasAndroidApp ?? false,
          organizationMembership: null,
          organizations,
        });
      } else {
        console.log(
          `[TimeHuddle] fetchSession: getMe resolved in ${(performance.now() - t).toFixed(0)}ms — no user found`,
        );
        setUser(null);
      }
    } catch (err) {
      console.log(
        `[TimeHuddle] fetchSession: getMe failed in ${(performance.now() - t).toFixed(0)}ms — ${String(err)}`,
      );
      // Check if it's a blocking error
      const errMessage = err instanceof Error ? err.message : String(err);
      if (errMessage.includes('suspended') || errMessage.includes('blocked')) {
        setBlockMessage(errMessage);
      }
      // A timeout doesn't mean signed out; a pull-to-refresh must not drop the user.
      if (!(err instanceof DdpTimeoutError)) setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  // Only the server refusing the stored session is an expiry, whenever that
  // resume runs (here or on a background reconnect); a network error keeps
  // the session's token and the drafts. Subscribed before the first fetch.
  // The refusal itself signs out: a background reconnect that resumes
  // subscriptions runs no fetchSession, so nothing else would clear the user.
  useEffect(
    () =>
      getDdpClient().onAuthRefused(() => {
        noteSessionExpired();
        setUser(null);
      }),
    [],
  );

  useEffect(() => {
    fetchSession();
  }, [fetchSession]);

  // The first fetchSession gives up if the backend is down (e.g. mid-restart),
  // leaving the tab logged out. Re-run it once DDP recovers so the session
  // restores itself without a manual reload.
  useEffect(() => getDdpClient().onReconnect(() => void fetchSession()), [fetchSession]);

  // Native OAuth deep-link login: after the timehuddle://auth deep link stores
  // the resume token, log the DDP connection in with it and refetch. A plain
  // re-render won't re-authenticate the already-connected DDP socket.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { resumeToken?: string } | undefined;
      void (async () => {
        const ddp = getDdpClient();
        if (detail?.resumeToken) {
          await ddp.loginWithMeteorToken('', detail.resumeToken).catch(() => {});
        }
        await fetchSession();
      })();
    };
    window.addEventListener('timehuddle:oauth-login', handler);
    return () => window.removeEventListener('timehuddle:oauth-login', handler);
  }, [fetchSession]);

  // The native app reports itself once per launch and signed-in user, so a
  // browser knows this person has the app and offers to open it rather than
  // asking them to install it (#859). Best-effort: a missed report only means
  // the install prompt may show in a browser.
  const nativeAppUserId = user && isNativeApp() ? user.id : null;
  useEffect(() => {
    if (!nativeAppUserId) return;
    const platform = Capacitor.getPlatform();
    if (platform !== 'ios' && platform !== 'android') return;
    void getDdpClient()
      .markNativeAppSeen(platform)
      .catch(() => {});
  }, [nativeAppUserId]);

  // Pulse in the app keeps each person's videos apart, so it learns who is
  // signed in (sign-in, restore, sign-out, expiry) before it reads anything.
  const pulseUserId = loading && !user ? undefined : (user?.id ?? null);
  useEffect(() => {
    if (pulseUserId !== undefined) void reportPulseAccount(pulseUserId);
  }, [pulseUserId]);

  const signOut = useCallback(async () => {
    // Clear token FIRST so no wormhole calls fire with invalidated token
    localStorage.removeItem('meteor_resume_token');
    // Clear user state immediately to stop any reactive refetches
    setUser(null);
    // A deliberate sign-out shouldn't send the next sign-in back here.
    forgetReturnTo();
    // Navigate to root to show landing/login page
    if (window.location.pathname !== '/') {
      window.history.pushState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    // Then invalidate server-side session
    const ddp = getDdpClient();
    await ddp.logout().catch(() => {});
    await authApi.signOut().catch(() => {});
  }, []);

  const markReleaseNotesSeen = useCallback(async (version: string) => {
    // Optimistic: the page has already been read by the time this runs, and a
    // failed write should not leave the notes flagged for the rest of the
    // session. The server is the source of truth again on the next fetch.
    setUser((prev) => (prev ? { ...prev, releaseNotesSeenVersion: version } : prev));
    await getDdpClient()
      .markReleaseNotesSeen(version)
      .catch(() => {});
  }, []);

  const needsUsernameClaim = !!user && user.username === null;

  return (
    <SessionContext.Provider
      value={{
        user,
        loading,
        needsUsernameClaim,
        blockMessage,
        refetch: fetchSession,
        signOut,
        markReleaseNotesSeen,
      }}
    >
      {children}
      <PulseSignOutNotice />
    </SessionContext.Provider>
  );
};

// ─── Hook ─────────────────────────────────────────────────────────────────────

export const useSession = (): SessionState => useContext(SessionContext);
