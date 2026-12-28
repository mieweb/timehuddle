/**
 * A plan or wrap-up its clock action is waiting for (#959), kept on this
 * device until it posts. The Clock page clocks in or out first and posts
 * after; if the post never lands (the app closed, the network dropped), the
 * composer that offers to post it again starts from this.
 */
import type { SessionPlanItem } from '../../lib/api';

export interface OwedPost {
  text: string;
  /**
   * A wrap-up's plan as it stood at the press — each line's check, each
   * ticket's time to then — since clocking out ends the session's plan and the
   * editor's text can't hold the checks.
   */
  items?: SessionPlanItem[];
}

const key = (clockEventId: string) => `timehuddle:owed-clock-post:${clockEventId}`;

export function saveOwedPost(clockEventId: string, post: OwedPost): void {
  try {
    localStorage.setItem(key(clockEventId), JSON.stringify(post));
  } catch {
    // Storage full or blocked: the composer still holds the text this time.
  }
}

export function readOwedPost(clockEventId: string): OwedPost | null {
  try {
    const stored = localStorage.getItem(key(clockEventId));
    const post = stored ? (JSON.parse(stored) as OwedPost) : null;
    return typeof post?.text === 'string' ? post : null;
  } catch {
    return null;
  }
}

export function clearOwedPost(clockEventId: string): void {
  try {
    localStorage.removeItem(key(clockEventId));
  } catch {
    // Nothing to clear.
  }
}
