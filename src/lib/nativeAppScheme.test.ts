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

  it('pairs Pulse with a callback to this branch build', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', 'timehuddle-dev-feature-a');
    const { buildPulseLink } = await import('../features/pulse-upload/pulseLinks');
    const link = buildPulseLink(
      { videoid: 'clip', uploadToken: 'test' },
      { nativePath: '/app/tickets/abc?team=own' },
    );
    expect(new URLSearchParams(new URL(link).hash.slice(1)).get('nativeReturn')).toBe(
      'timehuddle-dev-feature-a://open/app/tickets/abc?team=own',
    );
  });
});

describe('shipped app identity on a device', () => {
  afterEach(() => {
    vi.doUnmock('@capacitor/core');
    vi.doUnmock('@capacitor/app');
  });

  async function loadOnDevice(bundleId: string) {
    vi.doMock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true } }));
    vi.doMock('@capacitor/app', () => ({ App: { getInfo: async () => ({ id: bundleId }) } }));
    const scheme = await import('./nativeAppScheme');
    await scheme.nativeAppSchemeReady;
    return scheme;
  }

  it('takes the TimeHuddle Dev scheme from the app, whatever the bundle was built with', async () => {
    const { nativeAppScheme, isNativeAppUrl, canUseSharedOAuth } = await loadOnDevice(
      'com.mieweb.timehuddledev',
    );
    expect(nativeAppScheme()).toBe('timehuddledev');
    expect(isNativeAppUrl(new URL('timehuddledev://auth?meteor_resume=own'))).toBe(true);
    expect(isNativeAppUrl(new URL('timehuddle://auth?meteor_resume=release'))).toBe(false);
    expect(canUseSharedOAuth()).toBe(true);
  });

  it('keeps a branch build on its compiled scheme, without shared OAuth', async () => {
    vi.stubEnv('VITE_NATIVE_APP_SCHEME', 'timehuddle-dev-feature-a');
    const { nativeAppScheme, canUseSharedOAuth } = await loadOnDevice(
      'com.mieweb.timehuddle.dev.feature-a',
    );
    expect(nativeAppScheme()).toBe('timehuddle-dev-feature-a');
    expect(canUseSharedOAuth()).toBe(false);
  });

  it('refuses shared OAuth when the app cannot say which app it is', async () => {
    vi.doMock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true } }));
    vi.doMock('@capacitor/app', () => ({
      App: { getInfo: async () => Promise.reject(new Error('unavailable')) },
    }));
    const { nativeAppSchemeReady, canUseSharedOAuth } = await import('./nativeAppScheme');
    await nativeAppSchemeReady;
    expect(canUseSharedOAuth()).toBe(false);
  });
});
