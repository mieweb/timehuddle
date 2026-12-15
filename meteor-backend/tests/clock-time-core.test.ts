/**
 * Unit tests for clock-time-core (server/clock-time-core.js): the server time
 * a clock action and its post share (#959).
 */
import { describe, it, expect } from 'vitest';

import {
  PENDING_POST_WINDOW_MS,
  PRIOR_POST_WINDOW_MS,
  clockStartTime,
  clockStopTime,
  pendingPostTime,
} from '../server/clock-time-core';

const now = Date.UTC(2026, 11, 15, 15, 0);
const sec = 1000;
const min = 60_000;

describe('clockStartTime', () => {
  it('starts now without a plan posted just before', () => {
    expect(clockStartTime(now)).toBe(now);
    expect(clockStartTime(now, { planPostedAt: undefined })).toBe(now);
  });

  it('starts when its plan was posted just before', () => {
    expect(clockStartTime(now, { planPostedAt: new Date(now - 300) })).toBe(now - 300);
  });

  it('ignores a plan posted longer ago, or a time ahead of now', () => {
    expect(clockStartTime(now, { planPostedAt: new Date(now - PRIOR_POST_WINDOW_MS - sec) })).toBe(now);
    expect(clockStartTime(now, { planPostedAt: new Date(now + sec) })).toBe(now);
  });

  it('never overlaps the last session nor starts before an open one it closes', () => {
    expect(clockStartTime(now, { planPostedAt: new Date(now - 30 * sec), lastEndTime: now - 10 * sec })).toBe(
      now - 10 * sec,
    );
    expect(clockStartTime(now, { openStartTimes: [now + 5 * sec] })).toBe(now + 5 * sec);
  });
});

describe('clockStopTime', () => {
  const startTime = now - 120 * min;

  it('ends now without a wrap-up posted just before', () => {
    expect(clockStopTime(now, { startTime })).toBe(now);
  });

  it('ends when its wrap-up was posted just before, not when one was posted earlier', () => {
    expect(clockStopTime(now, { startTime, wrapUpAt: new Date(now - 400) })).toBe(now - 400);
    expect(clockStopTime(now, { startTime, wrapUpAt: new Date(now - 10 * min) })).toBe(now);
  });

  it('never ends before the session began, a break ended, or a timer began or stopped', () => {
    expect(clockStopTime(now, { startTime: now + sec })).toBe(now + sec);
    expect(clockStopTime(now, { startTime, wrapUpAt: new Date(now - 500), breakTimes: [now - 100] })).toBe(
      now - 100,
    );
    expect(clockStopTime(now, { startTime, wrapUpAt: new Date(now - 500), timerTimes: [now - 200] })).toBe(
      now - 200,
    );
  });
});

describe('pendingPostTime', () => {
  const session = { startTime: now - 2 * min, endTime: now - min, planPending: true, wrapUpPending: true };

  it("gives a plan its session's start and a wrap-up its end while the session waits for it", () => {
    expect(pendingPostTime(session, {}, now)).toBe(now - 2 * min);
    expect(pendingPostTime(session, { wrapUp: true }, now)).toBe(now - min);
  });

  it('gives nothing to a post the session is not waiting for', () => {
    expect(pendingPostTime({ ...session, planPending: false }, {}, now)).toBeNull();
    expect(pendingPostTime({ ...session, wrapUpPending: undefined }, { wrapUp: true }, now)).toBeNull();
    expect(pendingPostTime(null, {}, now)).toBeNull();
  });

  it('gives nothing once the clock action is too long ago, or to an open session\'s wrap-up', () => {
    const old = { ...session, startTime: now - PENDING_POST_WINDOW_MS - sec };
    expect(pendingPostTime(old, {}, now)).toBeNull();
    expect(pendingPostTime({ ...session, endTime: null }, { wrapUp: true }, now)).toBeNull();
  });
});
