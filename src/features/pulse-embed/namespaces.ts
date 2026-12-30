/**
 * Stale Pulse namespaces (PLAN §6.4): each account that signed in on this
 * phone has its own Pulse namespace. At each sign-in Huddle lists them and
 * purges TimeHuddle's own that have no unsent videos and haven't been used
 * for 30 days. A namespace with unsent videos stays until its account signs
 * in again (and sends or deletes them); the active one, and other apps'
 * namespaces, are never touched.
 */
import type { NamespaceInfo } from '@mieweb/pulse-embed';

/** The host id TimeHuddle configures Pulse with: its namespaces' prefix. */
export const PULSE_HOST_ID = 'com.mieweb.timehuddle';

/** How long a namespace with nothing unsent stays after its last use. */
export const STALE_NAMESPACE_MS = 30 * 24 * 60 * 60 * 1000;

/** The namespaces to purge, from `listNamespaces()`. */
export function staleNamespaces(
  namespaces: readonly NamespaceInfo[],
  now: number,
  hostId: string = PULSE_HOST_ID,
  maxIdleMs: number = STALE_NAMESPACE_MS,
): string[] {
  return namespaces
    .filter(
      (ns) =>
        ns.hostId === hostId &&
        !ns.active &&
        ns.unsent === 0 &&
        Number.isFinite(ns.lastUsedAt) &&
        now - ns.lastUsedAt >= maxIdleMs,
    )
    .map((ns) => ns.namespace);
}

// ─── A deleted account's videos (owed purges) ─────────────────────────────────

const NAMESPACE_KEY = (userId: string) => `pulse.namespace.${userId}`;
const OWED_KEY = 'pulse.purgeOwed';

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or off: the purge is tried now only.
  }
}

/** The Pulse namespace `setAccount` gave `userId` on this phone, kept for purging it later. */
export function rememberNamespace(userId: string, namespace: string): void {
  write(NAMESPACE_KEY(userId), namespace);
}

export function namespaceOf(userId: string): string | null {
  return read<string | null>(NAMESPACE_KEY(userId), null);
}

/** Namespaces of deleted accounts still to purge: each stays until a purge of it succeeds. */
export function owedPurges(): string[] {
  const owed = read<unknown>(OWED_KEY, []);
  return Array.isArray(owed) ? owed.filter((ns): ns is string => typeof ns === 'string') : [];
}

export function owePurge(namespace: string): void {
  const owed = owedPurges();
  if (!owed.includes(namespace)) write(OWED_KEY, [...owed, namespace]);
}

export function settlePurge(namespace: string): void {
  const owed = owedPurges().filter((ns) => ns !== namespace);
  write(OWED_KEY, owed.length ? owed : null);
}
