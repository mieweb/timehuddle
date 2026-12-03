/** The native identity compiled into this frontend; release builds retain their registered scheme. */
export const RELEASE_NATIVE_APP_SCHEME = 'timehuddle';
export const NATIVE_APP_SCHEME =
  import.meta.env.VITE_NATIVE_APP_SCHEME || RELEASE_NATIVE_APP_SCHEME;

if (!/^[a-z][a-z0-9+.-]*$/.test(NATIVE_APP_SCHEME)) {
  throw new Error('VITE_NATIVE_APP_SCHEME must be a lowercase URL scheme.');
}

/** A branch app must never consume another installed TimeHuddle app's callback. */
export function isNativeAppUrl(url: URL): boolean {
  return url.protocol === `${NATIVE_APP_SCHEME}:`;
}
