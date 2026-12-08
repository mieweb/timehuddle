/**
 * native-auth-link-core — the link that brings a native sign-in (OAuth) back into the app.
 *
 * Each shipped app registers its own URL scheme (`timehuddle`, `timehuddledev`) and names it
 * when it starts a sign-in, so one backend can serve both and send each back to the app that
 * asked. Only the shipped apps' schemes are honoured (@timehuddle/app-links): anything else,
 * including a build that names none, returns to `timehuddle`.
 *
 * No Meteor, so it is unit-tested (tests/native-auth-link-core.test.ts).
 */
import { nativeSignInScheme } from '@timehuddle/app-links';

/** `<scheme>://auth?<params>`; `params` is a URLSearchParams. */
export function nativeAuthLink(params, requestedScheme) {
  return `${nativeSignInScheme(requestedScheme)}://auth?${params.toString()}`;
}
