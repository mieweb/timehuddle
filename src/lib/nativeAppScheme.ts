import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { NATIVE_APP_SCHEMES, isShippedAppId } from '@timehuddle/app-links';

/** The native identity compiled into this frontend; release builds retain their registered scheme. */
export const RELEASE_NATIVE_APP_SCHEME = 'timehuddle';
export const NATIVE_APP_SCHEME =
  import.meta.env.VITE_NATIVE_APP_SCHEME || RELEASE_NATIVE_APP_SCHEME;

if (!/^[a-z][a-z0-9+.-]*$/.test(NATIVE_APP_SCHEME)) {
  throw new Error('VITE_NATIVE_APP_SCHEME must be a lowercase URL scheme.');
}

// The shipped apps share OTA bundles (TimeHuddle and TimeHuddle Dev both take the
// testflight channel), so a bundle can't trust the scheme it was built with: each app
// asks the OS which app it is. A branch build keeps its compiled scheme.
let currentScheme = NATIVE_APP_SCHEME;
let knownShippedApp = false;

/** Settles once the running app's scheme is known; read nativeAppScheme() after it. */
export const nativeAppSchemeReady: Promise<void> = Capacitor.isNativePlatform()
  ? App.getInfo()
      .then(({ id }) => {
        if (!isShippedAppId(id)) return;
        currentScheme = NATIVE_APP_SCHEMES[id];
        knownShippedApp = true;
      })
      .catch(() => undefined)
  : Promise.resolve();

/** The URL scheme the running app registers. */
export function nativeAppScheme(): string {
  return currentScheme;
}

/**
 * Social sign-in finishes on the shared backend, which can only hand the session back to a
 * shipped app. An isolated branch app signs in directly (password/development role) instead.
 * A native app whose identity couldn't be read is not trusted: the compiled scheme may belong
 * to the other shipped app that shares this OTA bundle.
 */
export function canUseSharedOAuth(): boolean {
  return !Capacitor.isNativePlatform() || knownShippedApp;
}

/** A branch app must never consume another installed TimeHuddle app's callback. */
export function isNativeAppUrl(url: URL): boolean {
  return url.protocol === `${currentScheme}:`;
}
