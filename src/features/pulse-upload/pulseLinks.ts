/**
 * Pulse pairing links, built client-side in @mieweb/pulsevault's https form
 * (PROTOCOL.md §3, `buildUploadLink({ form: 'https' })`): a Universal Link /
 * App Link on the link host the Pulse app claims. A phone camera or a tap opens
 * Pulse straight away when it's installed; when it isn't, Pulse's page there
 * sends the person to the App Store or Google Play and keeps the link for after
 * the install. TimeHuddle doesn't decide any of that itself.
 *
 * Built here rather than with the package's `buildUploadLink`, which is only
 * exported from its server entry points; pulseLinks.test.ts holds the two to
 * the same link, with and without the hints and the way back.
 */
import { TIMECORE_BASE_URL, type PulseDestination, type PulseReservation } from '../../lib/api';
import { openInAppUrl } from '../../lib/appLinks';

/**
 * The page Pulse claims as its link host (@mieweb/pulsevault's
 * `PULSE_OPEN_URL`). Fixed: an app can only claim domains it was built with.
 */
export const PULSE_OPEN_URL = 'https://mieweb.github.io/pulse/open';

/**
 * The server Pulse uploads to — the backend origin plus the `/pulsevault`
 * mount prefix, per `buildUploadLink`'s `server` contract (the app builds every
 * request as `${server}/<path>`, with no prefix of its own).
 */
export function pulseServerBase(): string {
  return `${TIMECORE_BASE_URL.replace(/\/$/, '')}/pulsevault`;
}

/** Who sends Pulse there, on a link opened on the phone itself (Pulse shows "label · app"). */
export const PULSE_LINK_APP = 'TimeHuddle';

/**
 * Caps on what a link carries besides the upload (PROTOCOL.md §3.1), in
 * characters (Unicode code points).
 */
const MAX_LABEL_LENGTH = 60;
const MAX_NAME_LENGTH = 80;
const MAX_APP_LENGTH = 30;
const MAX_RETURN_URL_LENGTH = 512;

/** `text`, or nothing when all it holds is whitespace and format characters (zero-width spaces, joiners). */
const unlessBlank = (text: string): string => (/^[\s\p{Cf}]*$/u.test(text) ? '' : text);

/**
 * A display hint as the link carries it, exactly as the package's
 * `buildUploadLink` cleans one: a single line of plain text, at most `max`
 * characters. Control characters and line breaks become a space,
 * bidirectional-formatting characters (which can reorder the text shown around
 * them) are dropped, and a longer text is cut at a whole user-perceived
 * character, never through an emoji sequence or an accent. Nothing but
 * whitespace and format characters, as given or once cut: none.
 */
function displayText(value: string | undefined, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/\p{Bidi_Control}/gu, '')
    .trim();
  if (Array.from(text).length <= max) return unlessBlank(text);
  let cut = '';
  let length = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    length += Array.from(segment).length;
    if (length > max) break;
    cut += segment;
  }
  return unlessBlank(cut.trim());
}

/** Plain http is for development only: localhost or a private address, as Pulse itself checks. */
function isPrivateDevOrigin(url: URL): boolean {
  if (url.protocol !== 'http:') return false;
  const host = url.hostname;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host) ||
    /^169\.254\.\d+\.\d+$/.test(host)
  );
}

/** Normalize browser return URLs according to the PulseVault web-link contract. */
function webReturnParam(url: string | undefined): string {
  if (!url?.trim()) return '';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && !isPrivateDevOrigin(parsed)) return '';
  if (parsed.username !== '' || parsed.password !== '') return '';
  return parsed.href;
}

/** A Huddle conversation thread (`conversation:<id>`, see superChatFeed.ts): where a Huddle Pulse posts. */
const HUDDLE_CONVERSATION_RE = /^conversation:[a-f0-9]{24}$/i;

/**
 * The page a link opened on this phone says to come back to: where the person
 * is, and its scope (see src/ui/ROUTING.md): the team (`?team=`) and Huddle's
 * Personal view (`?view=me`). In Huddle it also names the conversation the
 * video posts to (the upload's, which may not be the one being read), so
 * coming back opens it. Every other query param is view state (a search, a
 * filter) and stays here: the link travels in clear.
 */
export function pulseReturnPath(
  { pathname, search }: { pathname: string; search: string },
  destination?: PulseDestination,
) {
  const params = new URLSearchParams(search);
  const kept = new URLSearchParams();
  const team = params.get('team');
  if (team) kept.set('team', team);
  if (params.get('view') === 'me') kept.set('view', 'me');
  const conversation =
    destination?.kind === 'huddle' && destination.conversationId
      ? `conversation:${destination.conversationId}`
      : params.get('conversation');
  if (conversation && HUDDLE_CONVERSATION_RE.test(conversation)) {
    kept.set('conversation', conversation);
  }
  const query = kept.toString();
  // One leading slash: `//host/…` would name another site once made absolute.
  return `${pathname.replace(/^\/+/, '/')}${query ? `?${query}` : ''}`;
}

/**
 * The pairing link for one reserved upload: `v=1`, `artifactId`, `server` and
 * the capability `token`, in the fragment — browsers never send a fragment, so
 * the link host never receives the token.
 *
 * It is one upload, as ever. For a place Pulse keeps a draft for, it also
 * carries the reservation's hints (PROTOCOL.md §3.1), which an older Pulse
 * ignores: `label`, what the place is called, and `name`, what a new
 * recording made from the link is called. Which place it is, Pulse reads from
 * the token (its signed `ref`), so the link stays short enough for a QR.
 *
 * A phone browser supplies its web URL in the protocol's `return` field.
 * The native app supplies a route for `nativeReturn`, an optional extension
 * using the scheme registered by the build that opened Pulse. Older Pulse
 * clients ignore unknown fields and can still complete the upload.
 * A QR is scanned from another screen and has no return destination.
 */
export function buildPulseLink(
  reservation: PulseReservation,
  returnTo?: string | { nativePath: string },
): string {
  const params = new URLSearchParams({
    v: '1',
    artifactId: reservation.videoid,
    server: pulseServerBase(),
    token: reservation.uploadToken,
  });
  const [returnKey, returnUrl] =
    typeof returnTo === 'object'
      ? ['nativeReturn', openInAppUrl(returnTo.nativePath)]
      : ['return', webReturnParam(returnTo)];
  const hints = {
    label: displayText(reservation.label, MAX_LABEL_LENGTH),
    name: displayText(reservation.name, MAX_NAME_LENGTH),
    app: returnTo === undefined ? '' : displayText(PULSE_LINK_APP, MAX_APP_LENGTH),
    [returnKey]: returnUrl.length <= MAX_RETURN_URL_LENGTH ? returnUrl : '',
  };
  for (const [key, value] of Object.entries(hints)) if (value) params.set(key, value);
  return `${PULSE_OPEN_URL}#${params.toString()}`;
}
