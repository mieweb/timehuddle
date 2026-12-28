import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const push = vi.hoisted(() => ({
  platform: 'ios',
  checkPermissions: vi.fn(async () => ({ receive: 'denied' })),
  requestPermissions: vi.fn(),
  register: vi.fn(),
  webSubscribe: vi.fn(),
  webSupported: vi.fn(() => true),
  removeAllDeliveredNotifications: vi.fn(async () => {}),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => push.platform,
    isNativePlatform: () => push.platform !== 'web',
  },
}));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: push }));
vi.mock('./api', () => ({
  METEOR_API_BASE: 'http://localhost',
  sessionToken: { get: () => null },
}));
vi.mock('./pushNotificationsClient', () => ({
  checkPushNotificationStatus: vi.fn(),
  isPushNotificationSupported: push.webSupported,
  subscribeToWebPush: push.webSubscribe,
  unsubscribeFromWebPush: vi.fn(),
}));

beforeEach(() => {
  push.platform = 'ios';
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());

describe('branch iPhone push policy', () => {
  it('never requests permission or registers APNs in a branch iPhone build', async () => {
    vi.stubEnv('VITE_BRANCH_IOS_BUILD', 'true');
    const native = await import('./nativePush');
    expect(native.isPushSupported()).toBe(false);
    await native.autoRegisterPush('demo');
    await expect(native.subscribeToPush()).rejects.toThrow('branch iPhone builds');
    expect(push.checkPermissions).not.toHaveBeenCalled();
    expect(push.requestPermissions).not.toHaveBeenCalled();
    expect(push.register).not.toHaveBeenCalled();
  });

  it('preserves APNs behavior for existing local:ios and release builds', async () => {
    vi.stubEnv('VITE_BRANCH_IOS_BUILD', '');
    vi.stubEnv('VITE_LOCAL_BUILD', 'true');
    const native = await import('./nativePush');
    expect(native.isPushSupported()).toBe(true);
    await native.autoRegisterPush('demo');
    expect(push.checkPermissions).toHaveBeenCalledOnce();
  });

  it('does not disable Android or browser push', async () => {
    vi.stubEnv('VITE_BRANCH_IOS_BUILD', 'true');
    const native = await import('./nativePush');
    push.platform = 'android';
    expect(native.isPushSupported()).toBe(true);
    await native.autoRegisterPush('demo');
    expect(push.checkPermissions).toHaveBeenCalledOnce();
    push.platform = 'web';
    expect(native.isPushSupported()).toBe(true);
    await native.subscribeToPush();
    expect(push.webSubscribe).toHaveBeenCalledOnce();
  });
});

describe('syncAppBadge', () => {
  it('clears the Android shade only once nothing is unread', async () => {
    push.platform = 'android';
    const { syncAppBadge } = await import('./nativePush');
    syncAppBadge(3);
    expect(push.removeAllDeliveredNotifications).not.toHaveBeenCalled();
    syncAppBadge(0);
    expect(push.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
  });

  it('leaves an iPhone icon to the server, and sets or clears the browser badge', async () => {
    const { syncAppBadge } = await import('./nativePush');
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    vi.stubGlobal('navigator', { setAppBadge, clearAppBadge });
    syncAppBadge(4);
    expect(setAppBadge).not.toHaveBeenCalled();
    push.platform = 'web';
    syncAppBadge(4);
    expect(setAppBadge).toHaveBeenCalledWith(4);
    syncAppBadge(0);
    expect(clearAppBadge).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});
