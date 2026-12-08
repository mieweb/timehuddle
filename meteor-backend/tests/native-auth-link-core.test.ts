/**
 * Unit tests for native-auth-link-core (server/native-auth-link-core.js): which app a native
 * sign-in returns to.
 */
import { describe, it, expect } from 'vitest';

import { nativeAppScheme, nativeAuthLink } from '../server/native-auth-link-core';

const params = new URLSearchParams({ meteor_token: 't', meteor_resume: 'r' });

describe('nativeAuthLink', () => {
  it('returns to the production app unless a scheme is configured', () => {
    expect(nativeAuthLink(params, undefined)).toBe('timehuddle://auth?meteor_token=t&meteor_resume=r');
    expect(nativeAuthLink(params, '')).toBe('timehuddle://auth?meteor_token=t&meteor_resume=r');
  });

  it('returns to the dev app when the backend is configured for it', () => {
    expect(nativeAuthLink(params, 'timehuddledev')).toBe(
      'timehuddledev://auth?meteor_token=t&meteor_resume=r',
    );
  });

  it('ignores a value that is not a URL scheme, rather than breaking sign-in', () => {
    for (const bad of ['Time Huddle', 'javascript:alert(1)//', '1app', 'a/b', 'UPPER']) {
      expect(nativeAppScheme(bad)).toBe('timehuddle');
    }
  });
});
