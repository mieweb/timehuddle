/**
 * When a clock action and the post that goes with it happen (#959). Every
 * time is the server's: no time a client sends is ever stored. A clock-in and
 * its plan, or a clock-out and its wrap-up, are one action, so they share one
 * time: whichever reaches the server first is stamped with its arrival, and
 * the other takes that time.
 *
 * The Clock page sends the clock action first, at the press, and its post
 * once the files are up; the session waits for that post (`planPending`,
 * `wrapUpPending`). Older apps and Pulse post first and then clock in or out.
 */

/** How long after a clock action the post it waits for may land and still share its time. */
export const PENDING_POST_WINDOW_MS = 30 * 60_000;

/** How long before a clock action the post it names may have landed and still share its time. */
export const PRIOR_POST_WINDOW_MS = 60_000;

/** `at` (a Date or ms) in ms when it lies within `windowMs` before `now`, else null. */
function within(at, now, windowMs) {
  const ms = at instanceof Date ? at.getTime() : at;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  return ms <= now && ms >= now - windowMs ? ms : null;
}

/**
 * When a clock-in starts: when its plan was posted just before (`planPostedAt`),
 * else `now`; never before the team's last clock-out (`lastEndTime`), nor before
 * a session still open (`openStartTimes`), which it closes at that time.
 */
export function clockStartTime(now, { planPostedAt, lastEndTime = 0, openStartTimes = [] } = {}) {
  const start = within(planPostedAt, now, PRIOR_POST_WINDOW_MS) ?? now;
  return Math.max(start, lastEndTime, ...openStartTimes);
}

/**
 * When a clock-out ends the session: when its wrap-up was posted just before
 * (`wrapUpAt`), else `now`; never before what it closes began or what already
 * ended in it — the session (`startTime`), its breaks (`breakTimes`: an open
 * one's start, a closed one's end) and its ticket timers (`timerTimes`: a
 * running one's start, a stopped one's end) — so no duration comes out negative.
 */
export function clockStopTime(now, { wrapUpAt, startTime, breakTimes = [], timerTimes = [] }) {
  const end = within(wrapUpAt, now, PRIOR_POST_WINDOW_MS) ?? now;
  return Math.max(end, startTime, ...breakTimes, ...timerTimes);
}

/**
 * The time a post for clock session `session` takes, in ms: the session's
 * start for the plan it waits for, its end for the wrap-up it waits for, when
 * that clock action was at most PENDING_POST_WINDOW_MS ago. Null otherwise: the
 * post is stamped with its own arrival.
 */
export function pendingPostTime(session, { wrapUp = false } = {}, now) {
  if (!session) return null;
  if (wrapUp) return session.wrapUpPending ? within(session.endTime, now, PENDING_POST_WINDOW_MS) : null;
  return session.planPending ? within(session.startTime, now, PENDING_POST_WINDOW_MS) : null;
}
