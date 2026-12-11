// Signed-in viewers share device-local progress across Huddle, attachments
// and public watch links. Guest progress lasts only for the browser tab.
import { ARTIFACT_ID } from './artifact';

const MAX_CLIPS = 100;
type Intent = 'play' | 'pause';
type ClipPosition = [id: string, timeMs: number, intent?: Intent];

function historyFor(viewerId: string | null) {
  return viewerId === null
    ? { storage: window.sessionStorage, key: 'timehuddle:video:guest' }
    : { storage: window.localStorage, key: `timehuddle:video:user:${viewerId}` };
}

function readHistory(storage: Storage, key: string): ClipPosition[] {
  let value: unknown;
  try {
    value = JSON.parse(storage.getItem(key) ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const history: ClipPosition[] = [];
  for (const row of value) {
    if (
      !Array.isArray(row) ||
      typeof row[0] !== 'string' ||
      !ARTIFACT_ID.test(row[0]) ||
      !Number.isSafeInteger(row[1]) ||
      row[1] < 0
    )
      continue;
    const intent = row[2] === 'play' || row[2] === 'pause' ? row[2] : undefined;
    if (row[1] > 0 || intent) history.push([row[0].toLowerCase(), row[1], intent]);
    if (history.length === MAX_CLIPS) break;
  }
  return history;
}

function readClip(viewerId: string | null, id: string | null) {
  if (!id || !ARTIFACT_ID.test(id)) return;
  try {
    const { storage, key } = historyFor(viewerId);
    return readHistory(storage, key).find(([saved]) => saved === id.toLowerCase());
  } catch {
    return undefined;
  }
}

/** Undefined leaves an unresolved viewer free to restore when their identity arrives. */
export function readVideoPosition(viewerId: string | null | undefined, id: string | null) {
  return viewerId === undefined ? undefined : (readClip(viewerId, id)?.[1] ?? 0);
}

export function readVideoIntent(viewerId: string | null | undefined, id: string | null) {
  return viewerId === undefined ? undefined : (readClip(viewerId, id)?.[2] ?? null);
}

function updateClip(
  viewerId: string | null | undefined,
  id: string | null,
  update: { timeMs?: number; intent?: Intent | null },
) {
  if (viewerId === undefined || !id || !ARTIFACT_ID.test(id)) return;
  const videoId = id.toLowerCase();
  try {
    const { storage, key } = historyFor(viewerId);
    const history = readHistory(storage, key);
    const previous = history.find(([saved]) => saved === videoId);
    const timeMs = update.timeMs ?? previous?.[1] ?? 0;
    const intent = update.intent === undefined ? previous?.[2] : (update.intent ?? undefined);
    if (timeMs === (previous?.[1] ?? 0) && intent === previous?.[2]) return;
    const next = history.filter(([saved]) => saved !== videoId);
    if (intent) next.unshift([videoId, timeMs, intent]);
    else if (timeMs > 0) next.unshift([videoId, timeMs]);
    if (next.length) storage.setItem(key, JSON.stringify(next.slice(0, MAX_CLIPS)));
    else storage.removeItem(key);
  } catch {
    // Playback remains available when the browser disallows storage.
  }
}

export function saveVideoPosition(
  viewerId: string | null | undefined,
  id: string | null,
  timeMs: number,
) {
  if (Number.isSafeInteger(timeMs) && timeMs >= 0) updateClip(viewerId, id, { timeMs });
}

export function saveVideoIntent(
  viewerId: string | null | undefined,
  id: string | null,
  intent: Intent | null,
) {
  updateClip(viewerId, id, { intent });
}
