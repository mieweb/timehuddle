/**
 * Unit tests for native-auth-link-core (server/native-auth-link-core.js): which app a native
 * sign-in returns to.
 */
import { describe, it, expect } from 'vitest';

import { nativeAuthLink } from '../server/native-auth-link-core';

const params = new URLSearchParams({ meteor_token: 't', meteor_resume: 'r' });

describe('nativeAuthLink', () => {
  it('returns to the app that started the sign-in', () => {
    expect(nativeAuthLink(params, 'timehuddledev')).toBe(
      'timehuddledev://auth?meteor_token=t&meteor_resume=r',
    );
    expect(nativeAuthLink(params, 'timehuddle')).toBe(
      'timehuddle://auth?meteor_token=t&meteor_resume=r',
    );
  });

  it('returns to the production app when a build names no app', () => {
    expect(nativeAuthLink(params, null)).toBe('timehuddle://auth?meteor_token=t&meteor_resume=r');
  });

  it('never hands a session to a scheme no shipped app registers', () => {
    for (const other of ['evil', 'javascript', 'timehuddle-dev-feature-a']) {
      expect(nativeAuthLink(params, other)).toBe(
        'timehuddle://auth?meteor_token=t&meteor_resume=r',
      );
    }
  });
});
