/**
 * Which break time comes off worked time: pure, so the clock (clock-core.js)
 * and the session time log (time-log-core.js) share one rule and both can be
 * unit-tested without Meteor.
 */

/** 20-minute threshold: breaks >= this are non-compensable meal breaks (deducted). */
export const MEAL_BREAK_THRESHOLD_SECONDS = 20 * 60;

/** Auto-classify a break by duration (mirrors ClockService). */
export function classifyBreak(durationSeconds) {
  return {
    type: durationSeconds >= MEAL_BREAK_THRESHOLD_SECONDS ? 'meal' : 'rest',
    classificationSource: 'auto',
  };
}

/** Mirror of computeDeductedBreakSeconds in backend clock.service.ts. */
export function computeDeductedBreakSeconds(breaks, now) {
  return breaks.reduce((sum, b) => {
    const end = typeof b.endTime === 'number' ? b.endTime : now;
    if (end <= b.startTime) return sum;
    const durationSeconds = Math.floor((end - b.startTime) / 1000);
    if (typeof b.endTime === 'number') {
      return b.type === 'rest' ? sum : sum + durationSeconds;
    }
    return durationSeconds >= MEAL_BREAK_THRESHOLD_SECONDS ? sum + durationSeconds : sum;
  }, 0);
}
