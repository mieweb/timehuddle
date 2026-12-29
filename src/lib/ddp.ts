/**
 * Minimal DDP client + React hooks for the Meteor backend PoC (port 3100).
 *
 * Dependency-free implementation of the DDP protocol subset we need:
 * connect, method calls, and subscriptions with added/changed/removed merging.
 *
 * Auth: after connecting, calls the Meteor `auth.bridge` method with the
 * better-auth session token from localStorage (same token src/lib/api.ts uses),
 * which binds this DDP connection to the signed-in user.
 *
 * Live data flows through oplog-backed publications (`tickets.byTeam`,
 * `clock.liveForTeams`) — any write from the Fastify backend, Meteor REST
 * (wormhole), or even mongosh appears here without polling.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { toLinkedIssue } from './ticketLink';

const meteorBase =
  (typeof import.meta !== 'undefined' &&
    (import.meta as { env?: Record<string, string> }).env?.VITE_TIMECORE_URL) ||
  'http://localhost:3100';
const METEOR_WS_URL = meteorBase.replace(/^http/, 'ws') + '/websocket';

type DdpDoc = { _id: string } & Record<string, unknown>;
type CollectionStore = Map<string, DdpDoc>;
type Listener = () => void;

/** Roles offered by the dev-only quick sign-in (see meteor-backend/server/dev-quick-login.js). */
export type DevRole =
  'member' | 'org-admin' | 'org-owner' | 'enterprise-admin' | 'enterprise-owner';

/**
 * Meteor's MongoID.idStringify prefixes ObjectId-backed ids with '-'.
 * Strip it so ids match the 24-char hex strings the REST API uses.
 */
function normalizeId(id: string): string {
  return id.startsWith('-') ? id.slice(1) : id;
}

/** Decode EJSON wire values (e.g. {$date: ms}) into plain JS values. */
function fromEjson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(fromEjson);
  const obj = value as Record<string, unknown>;
  if (typeof obj.$date === 'number') return new Date(obj.$date).toISOString();
  if (obj.$type === 'oid' && typeof obj.$value === 'string') return obj.$value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = fromEjson(v);
  return out;
}

interface DdpMessage {
  msg?: string;
  id?: string;
  collection?: string;
  fields?: Record<string, unknown>;
  cleared?: string[];
  result?: unknown;
  error?: { error?: string | number; reason?: string; message?: string };
  subs?: string[];
  session?: string;
}

/** Longest a method call waits for its result before the socket is treated as dead. */
const METHOD_TIMEOUT_MS = 30_000;
/** How long a liveness ping waits for its pong before the socket is declared dead. */
const PING_TIMEOUT_MS = 5_000;

/** A method got no reply in time — the socket is likely half-open, not rejected by the server. */
export class DdpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DdpTimeoutError';
  }
}

/** The server answered a method with an error (as opposed to the socket failing). */
export class DdpMethodError extends Error {
  readonly error: string | number | undefined;
  constructor(error: { error?: string | number; reason?: string; message?: string }) {
    super(error.reason ?? error.message);
    this.name = 'DdpMethodError';
    this.error = error.error;
  }
}

/** What `users.getCurrentUser` returns for a signed-in user. */
interface DdpCurrentUser {
  id: string;
  email: string;
  name: string;
  username: string | null;
  image: string | null;
  emailVerified: boolean;
  createdAt: string | null;
  releaseNotesSeenVersion: string | null;
  /** Used the iOS app recently: the web app offers to open it instead of installing it. */
  hasIosApp?: boolean;
  /** Used the Android app recently: same as `hasIosApp`, for Android browsers. */
  hasAndroidApp?: boolean;
}

class DdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pendingMethods = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private pongWaiters = new Map<string, () => void>();
  private pingInFlight: Promise<void> | null = null;
  private readySubs = new Set<string>();
  private subReadyListeners = new Map<string, () => void>();
  private collections = new Map<string, CollectionStore>();
  private listeners = new Map<string, Set<Listener>>();
  private pendingNotify = new Set<string>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private connectPromise: Promise<void> | null = null;
  private authPromise: Promise<void> | null = null;
  /** Subscriptions to restore after a reconnect. */
  private activeSubs = new Map<string, { name: string; params: unknown[] }>();
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Backoff state for the background retry loop (see scheduleBackgroundRetry). */
  private backgroundAttempt = 0;
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectListeners = new Set<Listener>();
  private authRefusedListeners = new Set<Listener>();
  private disconnectListeners = new Set<Listener>();
  status: 'idle' | 'connecting' | 'connected' | 'failed' = 'idle';

  /**
   * Notified whenever the connection is re-established after having failed —
   * lets callers refetch state they gave up on while the server was down.
   * Not fired for the first successful connect. Returns an unsubscribe fn.
   */
  public onReconnect(fn: Listener): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }

  /**
   * Notified when the server refuses the stored session (an expired or
   * revoked resume token), whenever that resume runs: never for a socket that
   * failed, which keeps the token for the next try. Returns an unsubscribe fn.
   */
  public onAuthRefused(fn: Listener): () => void {
    this.authRefusedListeners.add(fn);
    return () => this.authRefusedListeners.delete(fn);
  }

  /**
   * Notified the moment a previously-connected socket drops, before any
   * reconnect/resubscribe attempt starts. Lets callers that hold their own
   * "subscription is ready" flag reset it, so the transient empty/partial
   * collection state produced while docs re-stream in after a reconnect
   * can't be mistaken for a real, complete update. Returns an unsubscribe fn.
   */
  public onDisconnect(fn: Listener): () => void {
    this.disconnectListeners.add(fn);
    return () => this.disconnectListeners.delete(fn);
  }

  /** Connect (once) and authenticate the connection via auth.bridge. */
  public ensureConnected(): Promise<void> {
    if (!this.connectPromise) {
      this.connectPromise = this.connectWithRetry();
    }
    return this.connectPromise;
  }

  private async connectWithRetry(retryCount = 0): Promise<void> {
    const maxRetries = 3;
    const timeout = 15000; // 15 second timeout per attempt

    try {
      await this.attemptConnection(timeout);
    } catch (_error) {
      // Reset connection state to allow retry
      this.connectPromise = null;
      this.ws = null;
      this.status = 'failed';

      if (retryCount < maxRetries) {
        // Exponential backoff: 500ms, 1s, 2s
        const delay = 500 * 2 ** retryCount;
        console.log(
          `[DDP] Connection failed, retrying in ${delay}ms (attempt ${retryCount + 1}/${maxRetries})...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        return this.connectWithRetry(retryCount + 1);
      }

      // Foreground retries (~3.5s total) are far shorter than a backend
      // restart, so keep trying in the background too — otherwise a tab open
      // across a server restart stays dead until a manual reload.
      this.scheduleBackgroundRetry();
      throw new Error('DDP connection timeout - server may be unavailable');
    }
  }

  /**
   * Retry connecting with capped exponential backoff (1s → 30s) until the
   * server comes back, then notify onReconnect listeners. Self-rescheduling:
   * a failed attempt runs connectWithRetry, which calls back into here.
   */
  private scheduleBackgroundRetry(): void {
    if (this.backgroundTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.backgroundAttempt++);
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null;
      void this.ensureAuthed()
        .then(() => {
          if (this.status !== 'connected') return;
          this.backgroundAttempt = 0;
          console.log('[DDP] Reconnected');
          for (const fn of this.reconnectListeners) fn();
        })
        .catch(() => {
          // connectWithRetry already scheduled the next attempt.
        });
    }, delay);
  }

  private attemptConnection(timeoutMs: number): Promise<void> {
    this.status = 'connecting';

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
        reject(new Error('Connection timeout'));
      }, timeoutMs);

      const ws = new WebSocket(METEOR_WS_URL);
      this.ws = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ msg: 'connect', version: '1', support: ['1'] }));
      };

      ws.onmessage = (e) => {
        const data = JSON.parse(e.data as string) as DdpMessage;
        if (data.msg === 'connected') {
          clearTimeout(timeout);
          this.status = 'connected';
          this.reconnectAttempt = 0;
          resolve();
        }
        this.handleMessage(data);
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        this.status = 'failed';
        reject(new Error('DDP connection failed'));
      };

      ws.onclose = () => {
        clearTimeout(timeout);
        // Only reject if we haven't already connected successfully
        if (this.status === 'connecting') {
          reject(new Error('DDP connection closed before establishing'));
        } else if (this.status === 'connected') {
          // Normal disconnect after being connected - trigger reconnection
          this.status = 'failed';
          this.handleDisconnect();
        }
      };
    });
  }

  /**
   * On socket drop (server restart, network blip): reject in-flight methods,
   * reset connection state, and reconnect with backoff — re-authing and
   * restoring every active subscription so live data resumes seamlessly.
   */
  private handleDisconnect(reason: Error = new Error('DDP connection lost')): void {
    for (const pending of this.pendingMethods.values()) {
      pending.reject(reason);
    }
    this.pendingMethods.clear();
    this.readySubs.clear();
    this.connectPromise = null;
    this.authPromise = null;
    this.ws = null;
    for (const fn of this.disconnectListeners) fn();

    if (this.activeSubs.size === 0 || this.reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureAuthed()
        .then(() => {
          // Drop stale docs — the server re-sends `added` for everything below.
          for (const [collection, store] of this.collections) {
            store.clear();
            this.notify(collection);
          }
          for (const [id, sub] of this.activeSubs) {
            this.ws!.send(JSON.stringify({ msg: 'sub', id, name: sub.name, params: sub.params }));
          }
        })
        .catch(() => {
          // ensureConnected's onclose fires handleDisconnect again → next backoff.
        });
    }, delay);
  }

  /**
   * A socket can stay half-open after the WebView is backgrounded: `onclose`
   * never fires, so calls wait forever. Detach its handlers (a late close must
   * not tear down the replacement) and reconnect on the next call.
   */
  private dropDeadSocket(ws: WebSocket, reason: DdpTimeoutError): void {
    if (this.ws !== ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    this.status = 'failed';
    ws.close();
    // Calls in flight on the dead socket are timeouts too, not a server answer.
    this.handleDisconnect(reason);
  }

  /**
   * Ping the server and drop the socket if it does not answer. A socket that
   * died while the app was backgrounded never fires `onclose`, so this is how
   * a resume finds out; the reconnect then happens before the user's next call
   * instead of that call waiting on the dead socket.
   */
  public verifyConnection(): Promise<void> {
    const ws = this.ws;
    if (this.status !== 'connected' || !ws) return Promise.resolve();
    this.pingInFlight ??= (async () => {
      const id = `ping-${this.nextId++}`;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const alive = new Promise<boolean>((resolve) => {
        this.pongWaiters.set(id, () => resolve(true));
        timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS);
      });
      try {
        ws.send(JSON.stringify({ msg: 'ping', id }));
      } catch {
        clearTimeout(timer);
        this.pongWaiters.delete(id);
        this.dropDeadSocket(ws, new DdpTimeoutError('DDP ping failed to send'));
        return;
      }
      const ok = await alive;
      clearTimeout(timer);
      this.pongWaiters.delete(id);
      if (!ok) this.dropDeadSocket(ws, new DdpTimeoutError('DDP ping timed out'));
    })().finally(() => {
      this.pingInFlight = null;
    });
    return this.pingInFlight;
  }

  public async ensureAuthed(): Promise<void> {
    await this.ensureConnected();
    if (!this.authPromise) {
      // Only try resume token on reconnect. If it fails, user must login explicitly
      // via OAuth, password, or proxy SSO (no automatic fallback to /api/whoami).
      this.authPromise = this.tryResumeLogin()
        .then(() => {})
        .catch((err: unknown) => {
          // Reset so next call can retry
          this.authPromise = null;
          // Callers must not go on as authenticated when the login only timed out.
          if (err instanceof DdpTimeoutError) throw err;
        });
    }
    return this.authPromise ?? Promise.resolve();
  }

  private async tryResumeLogin(): Promise<boolean> {
    const resumeToken = localStorage.getItem('meteor_resume_token');
    if (!resumeToken) return false;
    try {
      const result = await this.call('login', { resume: resumeToken });
      // Meteor returns a new token on every resume login — save it
      // so the browser always has the latest valid token
      const loginResult = result as { token?: string; id?: string };
      if (loginResult?.token) {
        localStorage.setItem('meteor_resume_token', loginResult.token);
      }
      return true;
    } catch (err) {
      // A timeout says nothing about the token; keep it so the next call can retry.
      if (err instanceof DdpTimeoutError) throw err;
      // Only the server refusing the token (Meteor answers 403: expired,
      // logged out) ends the session. A dropped socket, a rate limit or a
      // server error keeps it for the next try.
      if (err instanceof DdpMethodError && err.error === 403) {
        localStorage.removeItem('meteor_resume_token');
        for (const fn of this.authRefusedListeners) fn();
        return false;
      }
      // Transient: rejected, so ensureAuthed forgets this attempt and the next call retries.
      throw err;
    }
  }

  async loginWithPassword(email: string, password: string): Promise<void> {
    await this.ensureConnected();
    // crypto.subtle is only available in secure contexts (HTTPS or localhost).
    // The server accepts `raw` password so we compute the digest opportunistically.
    let digest = '';
    if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
      const msgBuffer = new TextEncoder().encode(password);
      const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
      digest = Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }

    const result = await this.call('login', {
      emailPassword: {
        email: email.toLowerCase().trim(),
        password: { digest, algorithm: 'sha-256', raw: password },
      },
    });

    const loginResult = result as { token: string; id: string };
    if (loginResult?.token) {
      localStorage.setItem('meteor_resume_token', loginResult.token);
    }
    // This socket is now authenticated; skip the redundant resume-login round trip
    // that ensureAuthed() would otherwise make on the next session fetch.
    this.authPromise = Promise.resolve();
  }

  async signUpWithPassword(email: string, password: string, name: string): Promise<void> {
    // Call the custom Meteor method we added in auth-bridge.js
    await this.call('accounts.createUser', { email, password, name });
    // After creating, log in immediately
    await this.loginWithPassword(email, password);
  }

  /**
   * Dev-only: sign in as the fixture account for `role`, provisioning it with
   * that role's permissions on first use. The handler only exists on a server
   * running in development mode.
   */
  async devQuickLogin(role: DevRole): Promise<void> {
    await this.ensureConnected();
    const result = (await this.call('login', { devQuickLogin: { role } })) as { token?: string };
    if (result?.token) {
      localStorage.setItem('meteor_resume_token', result.token);
    }
  }

  async getTeamInvitation(token: string): Promise<{
    teamName: string;
    email: string;
    expiresAt: string;
  }> {
    return this.call('teams.getInvitation', { token }) as Promise<{
      teamName: string;
      email: string;
      expiresAt: string;
    }>;
  }

  async acceptTeamInvitation(token: string): Promise<void> {
    await this.call('teams.acceptInvite', { token });
  }

  /** Unauthenticated preview of a team by its shareable join code (QR flow). */
  async getTeamByCode(teamCode: string): Promise<{ teamName: string; teamCode: string }> {
    return this.call('teams.previewByCode', { teamCode }) as Promise<{
      teamName: string;
      teamCode: string;
    }>;
  }

  /** Join a team directly via a shared QR/link code (no admin approval). */
  async joinTeamByQrCode(teamCode: string): Promise<void> {
    await this.call('teams.joinByQr', { teamCode });
  }

  async getOrgInvitation(token: string): Promise<{
    orgName: string;
    email: string;
    expiresAt: string;
  }> {
    return this.call('orgs.getInvitation', { token }) as Promise<{
      orgName: string;
      email: string;
      expiresAt: string;
    }>;
  }

  async acceptOrgInvitation(token: string): Promise<void> {
    await this.call('orgs.acceptInvite', { token });
  }

  /**
   * Login via Meteor OAuth callback tokens.
   * After GitHub OAuth completes, Meteor redirects with meteor_token and meteor_resume params.
   */
  async loginWithMeteorToken(meteorToken: string, resumeToken: string): Promise<boolean> {
    try {
      await this.ensureConnected();

      // Login using the resume token Meteor issued
      const result = await this.call('login', {
        resume: resumeToken,
      });

      const loginResult = result as { token: string };
      if (loginResult?.token) {
        localStorage.setItem('meteor_resume_token', loginResult.token);
      }

      console.log('[DDP] logged in via GitHub OAuth');
      return true;
    } catch (err) {
      console.error('[DDP] GitHub login error:', err);
      return false;
    }
  }

  async getCurrentUser(): Promise<DdpCurrentUser | null> {
    // No stored session means nothing to restore: answer now instead of holding the
    // login form behind the socket handshake, and warm the socket for the sign-in.
    if (!localStorage.getItem('meteor_resume_token')) {
      void this.ensureConnected().catch(() => {});
      return null;
    }
    try {
      // Use a timeout to prevent hanging
      const authedWithTimeout = Promise.race([
        this.ensureAuthed(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new DdpTimeoutError('Session check timed out')), 5000),
        ),
      ]);
      await authedWithTimeout;

      const resumeToken = localStorage.getItem('meteor_resume_token');
      if (!resumeToken) return null;

      const result = await this.call('users.getCurrentUser', {});
      return result as DdpCurrentUser | null;
    } catch (err) {
      // Unknown, not signed out: the caller keeps whoever it already has.
      if (err instanceof DdpTimeoutError) throw err;
      return null;
    }
  }

  /** Records the newest release note the user has read. Never moves backwards. */
  async markReleaseNotesSeen(version: string): Promise<void> {
    await this.call('users.markReleaseNotesSeen', { version });
  }

  /** Records that this user just opened the native app on `platform` (#859). */
  async markNativeAppSeen(platform: 'ios' | 'android'): Promise<void> {
    await this.call('users.markNativeAppSeen', { platform });
  }

  async logout(): Promise<void> {
    try {
      await this.call('logout');
    } catch {
      // Ignore logout transport errors; we always clear the local token.
    }
    localStorage.removeItem('meteor_resume_token');
  }

  private handleMessage(data: DdpMessage): void {
    switch (data.msg) {
      case 'ping':
        this.ws?.send(JSON.stringify({ msg: 'pong', ...(data.id ? { id: data.id } : {}) }));
        break;
      case 'pong':
        if (data.id) this.pongWaiters.get(data.id)?.();
        break;
      case 'result': {
        const pending = data.id ? this.pendingMethods.get(data.id) : undefined;
        if (pending && data.id) {
          this.pendingMethods.delete(data.id);
          if (data.error) pending.reject(new DdpMethodError(data.error));
          else pending.resolve(data.result);
        }
        break;
      }
      case 'added':
      case 'changed':
      case 'removed': {
        if (!data.collection || !data.id) break;
        const store = this.getStore(data.collection);
        const docId = normalizeId(data.id);
        const fields = fromEjson(data.fields ?? {}) as Record<string, unknown>;
        if (data.msg === 'added') {
          store.set(docId, { _id: docId, ...fields });
        } else if (data.msg === 'changed') {
          const existing = store.get(docId);
          if (existing) {
            const next = { ...existing, ...fields };
            for (const key of data.cleared ?? []) delete next[key];
            store.set(docId, next);
          }
        } else {
          store.delete(docId);
        }
        this.notify(data.collection);
        break;
      }
      case 'ready':
        // Listeners see the subscription's documents before its ready callback runs.
        this.flushNotify();
        for (const subId of data.subs ?? []) {
          this.readySubs.add(subId);
          this.subReadyListeners.get(subId)?.();
        }
        break;
    }
  }

  private getStore(collection: string): CollectionStore {
    let store = this.collections.get(collection);
    if (!store) {
      store = new Map();
      this.collections.set(collection, store);
    }
    return store;
  }

  /**
   * Listeners run at most once per frame per collection: a subscription's initial
   * `added` flood (hundreds of documents) would otherwise rebuild every listener's
   * derived state once per document.
   */
  private notify(collection: string): void {
    this.pendingNotify.add(collection);
    this.notifyTimer ??= setTimeout(() => this.flushNotify(), 16);
  }

  private flushNotify(): void {
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = null;
    const changed = [...this.pendingNotify];
    this.pendingNotify.clear();
    for (const name of changed) for (const fn of this.listeners.get(name) ?? []) fn();
  }

  public async call(method: string, ...params: unknown[]): Promise<unknown> {
    await this.ensureConnected();
    const id = String(this.nextId++);
    const ws = this.ws!;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const timeout = new DdpTimeoutError(`DDP method ${method} timed out`);
        this.pendingMethods.delete(id);
        reject(timeout);
        this.dropDeadSocket(ws, timeout);
      }, METHOD_TIMEOUT_MS);
      this.pendingMethods.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ msg: 'method', id, method, params }));
    });
  }

  /** Subscribe after auth; returns an unsubscribe function. */
  subscribe(name: string, params: unknown[], onReady?: () => void): () => void {
    const id = String(this.nextId++);
    let stopped = false;
    this.activeSubs.set(id, { name, params });
    if (onReady) this.subReadyListeners.set(id, onReady);
    void this.ensureAuthed()
      .then(() => {
        if (stopped) return;
        this.ws?.send(JSON.stringify({ msg: 'sub', id, name, params }));
      })
      .catch(() => {
        // Auth timed out and dropped the socket; the reconnect resubscribes every active sub.
      });
    return () => {
      stopped = true;
      this.activeSubs.delete(id);
      this.subReadyListeners.delete(id);
      if (this.status === 'connected') {
        this.ws?.send(JSON.stringify({ msg: 'unsub', id }));
      }
    };
  }

  docs(collection: string): DdpDoc[] {
    return Array.from(this.getStore(collection).values());
  }

  onCollectionChange(collection: string, fn: Listener): () => void {
    let set = this.listeners.get(collection);
    if (!set) {
      set = new Set();
      this.listeners.set(collection, set);
    }
    set.add(fn);
    return () => set!.delete(fn);
  }
}

/** Singleton client — one DDP connection per browser tab. */
let client: DdpClient | null = null;
export function getDdpClient(): DdpClient {
  if (!client) client = new DdpClient();
  return client;
}

/**
 * Reactive view of a published collection.
 * Re-renders whenever the server pushes added/changed/removed for `collection`.
 */
function useLiveCollection(
  collection: string,
  publication: string,
  params: unknown[],
): { docs: DdpDoc[]; ready: boolean } {
  const ddp = getDdpClient();
  const [ready, setReady] = useState(false);
  const [version, setVersion] = useState(0);
  const paramsKey = JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  useEffect(() => {
    setReady(false);
    const offChange = ddp.onCollectionChange(collection, () => setVersion((v) => v + 1));
    const unsubscribe = ddp.subscribe(publication, paramsRef.current, () => setReady(true));
    return () => {
      offChange();
      unsubscribe();
    };
  }, [collection, publication, paramsKey]);

  const docs = useMemo(() => ddp.docs(collection), [ddp, collection, version]);
  return { docs, ready };
}

/** Live tickets for the given teams (oplog-reactive). */
export function useLiveTickets(teamIds: string[]) {
  return useLiveCollection('tickets', 'tickets.byTeam', [teamIds]);
}

/** Map a raw DDP ticket doc to the frontend Ticket shape used by ticketApi. */
export function ddpDocToTicket(doc: DdpDoc): import('./api').Ticket {
  const assignedTo = doc.assignedTo;
  return {
    id: doc._id,
    teamId: String(doc.teamId ?? ''),
    title: String(doc.title ?? ''),
    description: (doc.description as string | undefined) ?? null,
    github: String(doc.github ?? ''),
    linkIsIssue: typeof doc.linkIsIssue === 'boolean' ? doc.linkIsIssue : null,
    status: String(doc.status ?? 'open'),
    priority: (doc.priority as string | undefined) ?? null,
    createdBy: String(doc.createdBy ?? ''),
    assignedTo: Array.isArray(assignedTo)
      ? assignedTo.map(String)
      : assignedTo
        ? [String(assignedTo)]
        : [],
    reviewedBy: (doc.reviewedBy as string | undefined) ?? null,
    reviewedAt: (doc.reviewedAt as string | undefined) ?? null,
    createdAt: String(doc.createdAt ?? ''),
    updatedAt: (doc.updatedAt as string | undefined) ?? null,
    number: typeof doc.number === 'number' ? doc.number : undefined,
    sharedWithTimeharbor: doc.sharedWithTimeharbor as boolean | undefined,
    linkedIssue: toLinkedIssue(doc.linkedIssue),
  };
}

/** Map a raw DDP teams doc to the frontend Team shape. */
export function ddpDocToTeam(doc: DdpDoc): import('./api').Team {
  return {
    id: doc._id,
    orgId: String(doc.orgId ?? ''),
    parentTeamId: (doc.parentTeamId as string | undefined) ?? null,
    name: String(doc.name ?? ''),
    description: (doc.description as string | undefined) ?? null,
    members: Array.isArray(doc.members) ? doc.members.map(String) : [],
    admins: Array.isArray(doc.admins) ? doc.admins.map(String) : [],
    code: String(doc.code ?? ''),
    isPersonal: Boolean(doc.isPersonal),
    ticketPrefix: String(doc.ticketPrefix ?? ''),
    sourcePrefixes: Array.isArray(doc.sourcePrefixes)
      ? (doc.sourcePrefixes as import('./api').SourcePrefix[])
      : [],
    settings: doc.settings as import('./api').Team['settings'],
    resolvedSettings: doc.resolvedSettings as import('./api').Team['resolvedSettings'],
    createdAt: String(doc.createdAt ?? ''),
    updatedAt: (doc.updatedAt as string | undefined) ?? null,
  };
}

/**
 * The id of `teamId`'s open standup, live (#957): null while none is open or
 * before the first answer. Changes as a standup starts or closes.
 */
export function useLiveOpenStandupId(teamId: string | null): string | null {
  const { docs, ready } = useLiveCollection('huddleConversations', 'huddle.openStandup', [teamId]);
  return ready ? (docs[0]?._id ?? null) : null;
}

/** Live "who is clocked in" events for the given teams (oplog-reactive). */
export function useLiveClockEvents(teamIds: string[]) {
  return useLiveCollection('clockevents', 'clock.liveForTeams', [teamIds]);
}

/** Map a raw DDP clockevents doc to the frontend ClockEvent shape. */
export function ddpDocToClockEvent(doc: DdpDoc): import('./api').ClockEvent {
  return {
    id: doc._id,
    userId: String(doc.userId ?? ''),
    teamId: String(doc.teamId ?? ''),
    startTime: Number(doc.startTime ?? 0),
    accumulatedTime: Number(doc.accumulatedTime ?? 0),
    endTime: typeof doc.endTime === 'number' ? doc.endTime : null,
    ...(typeof doc.planRev === 'number' ? { planRev: doc.planRev } : {}),
    ...(doc.shiftReminderResponse === 'agreed' || doc.shiftReminderResponse === 'disagreed'
      ? { shiftReminderResponse: doc.shiftReminderResponse }
      : { shiftReminderResponse: null }),
    autoClockoutAgreed: doc.autoClockoutAgreed === true,
    planPending: doc.planPending === true,
    wrapUpPending: doc.wrapUpPending === true,
  };
}

/** Map a raw DDP notifications doc to the frontend Notification shape. */
export function ddpDocToNotification(doc: DdpDoc): import('./api').Notification {
  return {
    id: doc._id,
    userId: String(doc.userId ?? ''),
    title: String(doc.title ?? ''),
    body: String(doc.body ?? ''),
    ...(doc.data ? { data: doc.data as Record<string, unknown> } : {}),
    ...(doc.pushed ? { pushed: doc.pushed as import('./api').Notification['pushed'] } : {}),
    read: Boolean(doc.read),
    readAt: doc.readAt ? String(doc.readAt) : null,
    createdAt: String(doc.createdAt ?? ''),
  };
}

/**
 * Subscribe to the current user's live notification inbox and invoke `onNew`
 * for each notification that arrives *after* the initial backlog — i.e. those
 * delivered live while connected. Replaces `notificationApi.openStream()`.
 *
 * The initial inbox (up to 200 docs) loaded on subscribe is snapshotted as
 * "already seen" so we don't replay old notifications as if they were new.
 * Returns an unsubscribe function.
 */
export function subscribeNewNotifications(
  onNew: (n: import('./api').Notification) => void,
): () => void {
  const ddp = getDdpClient();
  let seen: Set<string> | null = null;

  const offChange = ddp.onCollectionChange('notifications', () => {
    if (!seen) return; // backlog still loading — wait for the ready snapshot
    for (const doc of ddp.docs('notifications')) {
      if (!seen.has(doc._id)) {
        seen.add(doc._id);
        onNew(ddpDocToNotification(doc));
      }
    }
  });

  const unsubscribe = ddp.subscribe('notifications.liveForUser', [], () => {
    seen = new Set(ddp.docs('notifications').map((d) => d._id));
  });

  return () => {
    offChange();
    unsubscribe();
  };
}
