/**
 * A clock session's plan or wrap-up has landed (#959): the session no longer
 * waits for it. Shared by every way such a post reaches its session — posted
 * for it (`huddle.createPost` with `clockEventId`), or linked to it afterwards
 * (a Pulse plan video, `clockStart` with `reuseOpen`).
 *
 * Flags are cleared as stored, not as the session was read earlier: a
 * clock-out can set its flag in between. A plan also starts today's plan,
 * which the Clock page is waiting to read, and sends the admins' clock-in
 * notice it held back, linked to it; a wrap-up sends the clock-out notices
 * held back for it. Each notice goes out once, whichever sends it first (the
 * post or its fallback job).
 */
import { rawDb } from './collections';
import { notifyClockIn, notifyClockOutClaimed } from './notify-core';
import { startSessionPlan } from './session-plan';

/** `sessionId`: the clock event's `_id` as stored. `postId`: the post's hex id. */
export async function settleSessionPost({ sessionId, userId, teamId, postId, wrapUp }) {
  const sessions = rawDb().collection('clockevents');
  const clockEventId = sessionId.toHexString();
  if (wrapUp === true) {
    await sessions.updateOne({ _id: sessionId, wrapUpPending: true }, { $unset: { wrapUpPending: '' } });
    notifyClockOutClaimed({ userId, teamId, clockEventId, postId }).catch((err) =>
      console.error('[clock] clock-out notice failed:', err),
    );
    return;
  }
  const { modifiedCount } = await sessions.updateOne(
    { _id: sessionId, planPending: true },
    { $unset: { planPending: '' } },
  );
  if (modifiedCount !== 1) return;
  await startSessionPlan(clockEventId).catch((err) =>
    console.error('[clock] starting the session plan failed:', err),
  );
  notifyClockIn({ userId, teamId, clockEventId, planPostId: postId, claimed: true }).catch((err) =>
    console.error('[clock] clock-in notice failed:', err),
  );
}
