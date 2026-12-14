/**
 * Signing in to GitHub as TimeHuddle's GitHub App (#939): the pure part.
 *
 * A GitHub App proves itself with a short JSON Web Token signed with its
 * private key, then trades that for an installation token, which reads the
 * repositories one installation was given. github-app.js does the trading.
 *
 * No Meteor imports, so this is unit-testable (tests/github-app-core.test.ts).
 */
import { createSign } from 'node:crypto';

/** GitHub refuses a token that lives longer than 10 minutes; nine leaves room for clock drift. */
const JWT_LIFETIME_S = 9 * 60;
/** Issued a minute in the past, as GitHub asks, in case its clock is behind ours. */
const JWT_BACKDATE_S = 60;

/**
 * The private key as PEM. `GITHUB_APP_PRIVATE_KEY` may hold the PEM itself, with
 * real or `\n`-escaped line breaks, or the PEM base64-encoded on one line.
 */
export function privateKeyFrom(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const pem = text.includes('-----BEGIN')
    ? text.replace(/\\n/g, '\n')
    : Buffer.from(text, 'base64').toString('utf8');
  return pem.trim();
}

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** The app's JSON Web Token, signed RS256 with `key`, for app `appId`. */
export function appJwt({ appId, key, now = Date.now() }) {
  const issuedAt = Math.floor(now / 1000) - JWT_BACKDATE_S;
  const body = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
    iat: issuedAt,
    exp: issuedAt + JWT_BACKDATE_S + JWT_LIFETIME_S,
    iss: String(appId),
  })}`;
  const signature = createSign('RSA-SHA256').update(body).sign(key, 'base64url');
  return `${body}.${signature}`;
}

/** Where a repo's owner installs the app on GitHub, or null without its slug. */
export function installUrlFor(slug) {
  return slug && /^[a-z0-9-]+$/i.test(slug)
    ? `https://github.com/apps/${slug}/installations/new`
    : null;
}

/**
 * Whether listing an installation's repositories failed only because GitHub
 * no longer lets the app in: suspended, or removed while being listed. That
 * installation has nothing to offer; a rate limit or anything else is a real
 * failure.
 */
export function installationShutOut(err) {
  return !err?.rateLimited && [401, 403, 404].includes(err?.status);
}
