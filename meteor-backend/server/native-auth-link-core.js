/**
 * native-auth-link-core — the link that brings a native sign-in (OAuth) back into the app.
 *
 * The app that receives it registers a custom URL scheme: `timehuddle` for the production app
 * and `timehuddledev` for the TimeHuddle Dev TestFlight app. A backend serves one of them,
 * chosen by NATIVE_APP_SCHEME, so the link opens the app that started the sign-in. Unset (or
 * not a valid scheme) it stays `timehuddle`, which is what every existing build registers.
 *
 * No Meteor, so it is unit-tested (tests/native-auth-link-core.test.ts).
 */
export const DEFAULT_NATIVE_APP_SCHEME = 'timehuddle';

const VALID_SCHEME = /^[a-z][a-z0-9+.-]*$/;

export function nativeAppScheme(configured) {
  return typeof configured === 'string' && VALID_SCHEME.test(configured)
    ? configured
    : DEFAULT_NATIVE_APP_SCHEME;
}

/** `<scheme>://auth?<params>`; `params` is a URLSearchParams. */
export function nativeAuthLink(params, configuredScheme) {
  return `${nativeAppScheme(configuredScheme)}://auth?${params.toString()}`;
}
