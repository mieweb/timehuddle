import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('native app identity', () => {
  it('retains the registered release scheme when no branch identity is selected', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', '');
    const { NATIVE_APP_SCHEME, isNativeAppUrl } = await import('./nativeAppScheme');
    expect(NATIVE_APP_SCHEME).toBe('timehuddle');
    expect(isNativeAppUrl(new URL('timehuddle://open/app'))).toBe(true);
    expect(isNativeAppUrl(new URL('https://auth?meteor_resume=other'))).toBe(false);
  });

  it('isolates branch callbacks from release and other branch apps', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', 'timehuddle-dev-feature-a');
    const { isNativeAppUrl } = await import('./nativeAppScheme');
    expect(isNativeAppUrl(new URL('timehuddle-dev-feature-a://auth?meteor_resume=own'))).toBe(true);
    expect(isNativeAppUrl(new URL('timehuddle://auth?meteor_resume=release'))).toBe(false);
    expect(isNativeAppUrl(new URL('timehuddle-dev-feature-b://reset?token=other'))).toBe(false);
  });

  it('uses the selected iOS scheme in outbound links while retaining Android registration', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', 'timehuddle-dev-feature-a');
    const { openInAppUrl, androidAppLink } = await import('./appLinks');
    expect(openInAppUrl('/app/tickets?team=own')).toBe(
      'timehuddle-dev-feature-a://open/app/tickets?team=own',
    );
    expect(openInAppUrl('//outside.example/app')).toBe('timehuddle-dev-feature-a://open/app');
    expect(androidAppLink('/app/tickets')).toContain(
      '#Intent;scheme=timehuddle;package=com.mieweb.timehuddle;',
    );
  });

  it('rejects a malformed configured scheme instead of falling back to another installed app', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', 'timehuddle://auth');
    await expect(import('./nativeAppScheme')).rejects.toThrow('lowercase URL scheme');
  });
});
