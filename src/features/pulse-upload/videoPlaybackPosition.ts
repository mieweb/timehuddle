// Signed-in viewers share a device-local history across Huddle, attachments
// and public watch links. A guest's history lasts only for their browser tab.
import { ARTIFACT_ID } from './artifact';

const MAX_CLIPS = 100;
type ClipPosition = [id: string, timeMs: number];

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
  return value
    .filter(
      (row): row is ClipPosition =>
        Array.isArray(row) &&
        typeof row[0] === 'string' &&
        ARTIFACT_ID.test(row[0]) &&
        Number.isSafeInteger(row[1]) &&
        row[1] > 0,
    )
    .slice(0, MAX_CLIPS);
}

/** An unresolved identity leaves the player free to restore once it is known. */
export function readVideoPosition(viewerId: string | null | undefined, id: string | null) {
  if (viewerId === undefined) return undefined;
  if (!id || !ARTIFACT_ID.test(id)) return 0;
  try {
    const { storage, key } = historyFor(viewerId);
    return readHistory(storage, key).find(([videoId]) => videoId === id.toLowerCase())?.[1] ?? 0;
  } catch {
    return 0;
  }
}

export function saveVideoPosition(
  viewerId: string | null | undefined,
  id: string | null,
  timeMs: number,
) {
  if (
    viewerId === undefined ||
    !id ||
    !ARTIFACT_ID.test(id) ||
    !Number.isSafeInteger(timeMs) ||
    timeMs < 0
  )
    return;
  const videoId = id.toLowerCase();
  try {
    const { storage, key } = historyFor(viewerId);
    const history = readHistory(storage, key);
    const previous = history.find(([savedId]) => savedId === videoId);
    if ((previous?.[1] ?? 0) === timeMs) return;
    const next = history.filter(([savedId]) => savedId !== videoId);
    if (timeMs > 0) next.unshift([videoId, timeMs]);
    if (next.length) storage.setItem(key, JSON.stringify(next.slice(0, MAX_CLIPS)));
    else storage.removeItem(key);
  } catch {
    // Playback remains available when the browser disallows storage.
  }
}
