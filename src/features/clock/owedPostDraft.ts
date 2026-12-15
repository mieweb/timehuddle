/**
 * The text of a plan or wrap-up its clock action is waiting for (#959), kept
 * on this device until it posts. The Clock page clocks in or out first and
 * posts after; if the post never lands (the app closed, the network dropped),
 * the composer that offers to post it again starts from this text.
 */
const key = (clockEventId: string) => `timehuddle:owed-clock-post:${clockEventId}`;

export function saveOwedDraft(clockEventId: string, text: string): void {
  try {
    localStorage.setItem(key(clockEventId), text);
  } catch {
    // Storage full or blocked: the composer still holds the text this time.
  }
}

export function readOwedDraft(clockEventId: string): string | null {
  try {
    return localStorage.getItem(key(clockEventId));
  } catch {
    return null;
  }
}

export function clearOwedDraft(clockEventId: string): void {
  try {
    localStorage.removeItem(key(clockEventId));
  } catch {
    // Nothing to clear.
  }
}
