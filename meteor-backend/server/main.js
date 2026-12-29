/**
 * TimeHuddle Meteor backend (Phase 1 PoC).
 *
 * - DDP publications give reactive Tickets + Clock data (oplog-backed, shared
 *   Mongo with the Fastify backend).
 * - meteor-wormhole exposes the methods below as REST (/api, Swagger at
 *   /api/docs) and MCP tools (/mcp) for AI agents.
 */
import { Meteor } from 'meteor/meteor';
import { MongoInternals } from 'meteor/mongo';
import { WebApp } from 'meteor/webapp';
import { Wormhole } from 'meteor/wreiske:meteor-wormhole';
import { ServiceConfiguration } from 'meteor/service-configuration';
import { OAuth } from 'meteor/oauth';
import { Random } from 'meteor/random';
import { Accounts } from 'meteor/accounts-base';

import { buildMailUrl } from './mail-url';
import './collections';
import './migration-login-handler';
import { rawDb } from './collections';
import './auth-bridge';
import { signProxyJwt, findOrCreateUser, resolveToken } from './auth-bridge';
import { requestGithubToken } from './github-client';
import { stageGithubConnect } from './github-connect';
import { findUserIdByGithubId, stageGithubLink } from './github-link';
import './tickets';
import './ticket-links';
import './ticket-carry';
import './ticket-search';
import './ticket-outside';
import './source-search';
import './redmine-suggestions';
import './redmine';
import './redmine-issue-methods';
// Imported for its Meteor.startup unique-index creation, not for a method.
import './redmine-time-sync';
import './my-board';
import './clock';
import './session-plan';
import './time-log';
import './time-log-send';
import './timers';
import './timesheet-approvals';
import './notifications';
import './notification-prefs';
import './ticket-prefs';
import './presence';
import './activity';
import './usage';
// The laptop install QR code's link: GET /get-app sends a phone to its store.
import './get-app';
// M2 — Collaboration
import './teams';
import './team-join-requests';
import { migrateSettings } from './settings/migrate';
import { hostOf, migrateServerTypes, migrateTicketNumbers } from './ticket-ids';
import { migrateBareRedmineData } from './redmine-cleanup-736';
import { optionalRedmineBaseUrl } from './redmine-client';
import { watchSettingsChanges } from './settings/changes';

// PulseVault — video upload + serving
import './pulsevault';
import { PULSE_DESTINATION_KINDS } from './pulse-destinations.js';
// Pulse Cam QR scan interstitial (deep link + app-store fallback)
import './pulse-link';
import './huddle';
import './conversations';
// M8 — Live collaborative editing relay (Yjs) on /yjs
import './yjs';
// M3 — Org & profiles
import './users';
import './organizations';
import './repo-links';
import './enterprises';
import './tokens';
// M4 — HTTP-native surfaces
import './attachments';
import './uploads';
// OTA live updates for the Capacitor apps
import './ota';
// M0.e foundations — built/validated now, consumed by M1 clock + notifications.
import './email';
import './push';
import { initAgenda } from './agenda';
import { readBuildInfo } from '@timehuddle/build-info';
import { bearerContextMiddleware } from './bearer-context';
import { apiBodyLimitMiddleware } from './api-body-limit';
import { nativeAuthLink } from './native-auth-link-core';

// One-click role sign-in for local development and PR previews. Always
// registered so a no-flag production request gets a real `forbidden` from the
// handler's own isDevQuickLoginEnabled() gate, rather than Meteor's generic
// "unrecognized options" — the module itself does nothing without the flag.
Meteor.startup(async () => {
  await import('./dev-quick-login');
});

Meteor.startup(async () => {
  try {
    await migrateSettings(rawDb());
  } catch (error) {
    // Serving requests on unmigrated settings would silently change behavior.
    console.error('[settings] migration failed, stopping:', error);
    process.exit(1);
  }
  // Hear settings changes made by other server instances.
  watchSettingsChanges(rawDb());
});

// Not awaited before serving: a ticket without a number shows its short id until it gets one.
Meteor.startup(() => {
  migrateTicketNumbers(rawDb()).catch((error) =>
    console.error('[tickets] numbering existing tickets failed:', error),
  );
});

// Not awaited either: until it runs, a server named before types existed reads
// as Redmine anyway (outsideIdOf's default).
Meteor.startup(() => {
  migrateServerTypes(rawDb(), { redmineBaseUrl: optionalRedmineBaseUrl() }).catch((error) =>
    console.error('[orgs] giving servers a type failed:', error),
  );
});

// Not awaited either: until it runs, old bare-issue board entries just don't show.
Meteor.startup(() => {
  migrateBareRedmineData(rawDb(), { redmineHost: hostOf(optionalRedmineBaseUrl()) }).catch(
    (error) => console.error('[redmine] clearing bare-issue data failed:', error),
  );
});

/**
 * CORS for ALL routes — the Vite frontend on another origin calls both DDP and
 * HTTP endpoints. Global middleware catches everything before any other handlers.
 *
 * CORS_ORIGINS: comma-separated list of allowed origins, or '*' for all.
 * If unset, falls back to origins sharing the same base domain as ROOT_URL
 * (handles PR preview deployments where env vars may not propagate).
 */
const _rawCorsOrigins = process.env.CORS_ORIGINS || '';
const CORS_ALLOW_ALL = _rawCorsOrigins === '*';
const ALLOWED_ORIGINS = _rawCorsOrigins
  ? _rawCorsOrigins
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : [];

// Hardcoded preview base domain — all MIEWeb Proxmox previews live here.
// This guarantees CORS works for PR previews even if env vars are not injected.
const PREVIEW_BASE_DOMAINS = ['os.mieweb.org'];

// Native mobile app WebView origins. These are the app's own bundled WebView
// (not a remote site), so they are always safe to allow:
//   • Capacitor iOS      → capacitor://localhost
//   • Capacitor Android  → https://localhost (androidScheme: 'https')
//   • Legacy Ionic       → ionic://localhost
const NATIVE_APP_ORIGINS = new Set([
  'capacitor://localhost',
  'https://localhost',
  'ionic://localhost',
]);

// Optionally derive an additional base domain from ROOT_URL
const _rootUrl = process.env.ROOT_URL || '';
const _rootHostname = (() => {
  try {
    return new URL(_rootUrl).hostname;
  } catch {
    return '';
  }
})();
// Use all suffix components (e.g. os.mieweb.org) not just the last 2
// to avoid accidentally allowing all of mieweb.org
const _baseDomain = _rootHostname.includes('.')
  ? _rootHostname.split('.').slice(-3).join('.') // last 3 parts: os.mieweb.org
  : '';

// RFC1918 private-LAN hostnames — dev live-reload serves the WebView from
// the machine's LAN IP (e.g. http://10.3.95.139:3000), which changes with
// DHCP/network and can't be pinned in ROOT_URL or CORS_ORIGINS. Without this,
// `_baseDomain` (derived from ROOT_URL) is a meaningless string for a dotted
// IPv4 host, so the origin never matches and CORS headers are skipped —
// breaking raw XHR/fetch calls from the WebView (e.g. tus-js-client video
// uploads) while native-bridge calls (CapacitorHttp) keep working, since
// those aren't subject to CORS. See memories/repo/timehuddle-capacitor-rest-cors.md.
function isPrivateLanHost(hostname) {
  return (
    hostname === 'localhost' ||
    /^127\./.test(hostname) ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}

function isOriginAllowed(origin) {
  if (!origin) return false;
  if (CORS_ALLOW_ALL) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // Native mobile app WebViews (Capacitor / Ionic) — the app's own bundle.
  if (NATIVE_APP_ORIGINS.has(origin)) return true;
  try {
    const h = new URL(origin).hostname;
    // Allow hardcoded preview base domains
    for (const base of PREVIEW_BASE_DOMAINS) {
      if (h === base || h.endsWith('.' + base)) return true;
    }
    // Allow same base domain as ROOT_URL (non-localhost)
    if (_baseDomain && _baseDomain !== 'localhost') {
      if (h === _baseDomain || h.endsWith('.' + _baseDomain)) return true;
    }
    // Dev only: allow any private-LAN origin (see isPrivateLanHost above).
    if (!Meteor.isProduction && isPrivateLanHost(h)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

console.log(
  '[cors] CORS_ORIGINS:',
  _rawCorsOrigins || '(not set)',
  '| ROOT_URL base domain:',
  _baseDomain || '(none)',
);

// Relax Node's HTTP timeouts for slow mobile video uploads. PulseCam streams
// the whole video in a single TUS PATCH; Node's defaults kill it:
//  - requestTimeout (default 300s) destroys ANY request older than 5 min —
//    a video upload on a slow cell link easily exceeds that, causing the
//    mid-transfer ECONNRESET → Upload-Offset conflict → delete-and-restart
//    loop (uploads "stuck at 2%/25%" then starting over).
//  - keepAliveTimeout (default 5s) races reused proxy connections, causing
//    sporadic resets right after a request finishes.
// headersTimeout stays modest — it only covers reading headers, so it still
// protects against slowloris-style abuse while bodies may stream for hours.
Meteor.startup(() => {
  const server = WebApp.httpServer;
  server.requestTimeout = 0; // no overall per-request deadline (bodies may stream slowly)
  server.headersTimeout = 60 * 1000; // 60s to receive request headers
  server.keepAliveTimeout = 75 * 1000; // longer than typical proxy idle timeouts (60s)
  server.setTimeout(0); // disable per-socket inactivity teardown
  console.log(
    '[http] timeouts tuned: requestTimeout=0 headersTimeout=60s keepAliveTimeout=75s socketTimeout=0',
  );
});

// Normalize x-forwarded-proto — the upstream proxy chain (external LB +
// os.mieweb.org ingress) can send a comma-separated or oddly-cased value
// (e.g. "https, http"). @mieweb/pulsevault's bundled @tus/server
// HeaderValidator requires the header to be EXACTLY "http" or "https"
// (strict equality) and rejects the request with 400 "Invalid
// x-forwarded-proto" otherwise. Take the first value, lowercase it, and
// default to https if it's still not a valid scheme.
WebApp.rawConnectHandlers.use((req, _res, next) => {
  const proto = req.headers['x-forwarded-proto'];
  if (proto) {
    const first = String(proto).split(',')[0].trim().toLowerCase();
    req.headers['x-forwarded-proto'] = first === 'http' || first === 'https' ? first : 'https';
  }
  next();
});

// Global CORS — catches ALL routes (DDP, /api, /uploads, etc.)
// EXCEPT /uploads/tus which handles its own protocol-specific OPTIONS
WebApp.rawConnectHandlers.use((req, res, next) => {
  // Skip TUS endpoints — they handle their own OPTIONS with protocol headers
  if (req.url?.startsWith('/uploads/tus')) {
    return next();
  }

  const origin = req.headers.origin;
  if (isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH, HEAD');
    // Includes the TUS resumable-upload protocol headers (@mieweb/pulsevault's
    // /pulsevault/upload route) — tus-js-client sends Tus-Resumable on every
    // request, so without it here the browser blocks the preflight before the
    // upload ever reaches the handler.
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Requested-With, Tus-Resumable, Upload-Length, Upload-Metadata, Upload-Offset, Upload-Concat, Upload-Defer-Length',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Location, Upload-Offset, Upload-Length, Tus-Resumable, Tus-Version, Tus-Max-Size, Tus-Extension',
    );
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  next();
});

// Oversized-body guard — must run BEFORE the wormhole REST bridge, which
// destroys the socket on its own 1 MB check and so never delivers its 413.
WebApp.connectHandlers.use('/api', apiBodyLimitMiddleware);
WebApp.connectHandlers.use('/mcp', apiBodyLimitMiddleware);

// Bearer token context — must be registered BEFORE wormhole REST bridge
WebApp.connectHandlers.use('/api', bearerContextMiddleware);
WebApp.connectHandlers.use('/mcp', bearerContextMiddleware);

// Root endpoint — identifies the server as Meteor backend
WebApp.connectHandlers.use('/', (req, res, next) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ service: 'timehuddle-meteor-backend', status: 'ok' }));
  } else {
    next();
  }
});

// Health check endpoint for deployment smoke tests
WebApp.connectHandlers.use('/health', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
});

// What this server was started from: version, commit, and — off main — its
// branch and the commits main doesn't have. Read once — `meteor run` restarts on a change, prod on deploy.
// Public like /health: the repository is too. Under /api so the Vite dev proxy
// forwards it. The About page shows it beside the app's own build.
// Local launchers run the bundle from a cache that can live outside its source worktree.
const serverBuildInfo = readBuildInfo({ cwd: process.env.TIMEHUDDLE_BUILD_ROOT });
WebApp.connectHandlers.use('/api/build-info', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(serverBuildInfo));
});

// Proxy JWT endpoints - both /api/whoami and /auth/whoami for compatibility
const proxyWhoamiHandler = async (req, res) => {
  if (!process.env.PROXY_JWT_SECRET) {
    res.writeHead(500);
    res.end(JSON.stringify({ error: 'PROXY_JWT_SECRET not configured' }));
    return;
  }

  let email, name;

  // Path 1: SSO proxy headers (Authentik/nginx)
  if (process.env.TRUST_PROXY_HEADERS === 'true' && req.headers['x-email']) {
    email = req.headers['x-email'];
    const firstName = req.headers['x-user-first-name'] || '';
    const lastName = req.headers['x-user-last-name'] || '';
    name = `${firstName} ${lastName}`.trim() || email;
  }

  // Path 2: Meteor resume token or PAT (Authorization header)
  if (!email) {
    const authHeader = req.headers['authorization'] || '';
    let bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (bearerToken) {
      const db = rawDb();
      // Only check PAT/Meteor resume tokens (all users now in Meteor users collection)
      const identity = await resolveToken(bearerToken);
      if (identity) {
        const uid = String(identity.userId);
        const userDoc = await db
          .collection('users')
          .findOne({ _id: uid }, { projection: { emails: 1, profile: 1 } });
        email = userDoc?.emails?.[0]?.address ?? identity.userId;
        name = userDoc?.profile?.name ?? identity.name ?? email;
      }
    }
  }

  if (!email) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: 'No proxy identity headers' }));
    return;
  }

  try {
    const token = await signProxyJwt(email, name);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ token }));
  } catch (err) {
    console.error('[/api/whoami] failed:', err);
    res.writeHead(500);
    res.end(JSON.stringify({ error: 'Failed to sign token' }));
  }
};

WebApp.connectHandlers.use('/api/whoami', proxyWhoamiHandler);

// ============================================================================
// OAuth native deep-link helper
// ============================================================================
//
// Redirect a native (Capacitor) OAuth callback back into the app. A raw HTTP
// 302 to a custom scheme is unreliable inside SFSafariViewController (it can
// fail with "not connected to the internet"). An HTML page that performs a
// page-level navigation to the deep link — plus a tap-link fallback — is
// honored consistently across iOS and Android WebViews.
function sendNativeAuthRedirect(res, scheme, token, resumeToken, extraParams = {}) {
  const params = new URLSearchParams({ meteor_token: token, meteor_resume: resumeToken });
  for (const [key, value] of Object.entries(extraParams)) {
    if (value) params.set(key, value);
  }
  const deepLink = nativeAuthLink(params, scheme);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    `<!DOCTYPE html><html><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta http-equiv="refresh" content="0;url=${deepLink}">` +
      `<title>Signing you in…</title></head>` +
      `<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;` +
      `text-align:center;padding:48px 24px;color:#1d1d1f;">` +
      `<script>window.location.href=${JSON.stringify(deepLink)};</script>` +
      `<p style="font-size:17px;">Signing you in…</p>` +
      `<p><a href="${deepLink}" style="display:inline-block;margin-top:12px;font-size:18px;` +
      `font-weight:600;color:#c0392b;text-decoration:none;">Return to TimeHuddle</a></p>` +
      `</body></html>`,
  );
}

// OAuth `state` round-trips through the third-party IdP unmodified, so it's
// the only place to smuggle context (native flag and the app's link scheme,
// pending team/org join links) through the redirect-away-and-back flow. Encoded as base64url JSON.
function encodeOAuthState({ isNative, scheme, join, invite, orgInvite, link, connect } = {}) {
  const payload = { n: !!isNative, r: Random.secret() };
  if (scheme) payload.s = scheme;
  if (link) payload.l = link;
  if (connect) payload.c = connect;
  if (join) payload.j = join;
  if (invite) payload.i = invite;
  if (orgInvite) payload.o = orgInvite;
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeOAuthState(state) {
  try {
    const payload = JSON.parse(Buffer.from(state || '', 'base64url').toString('utf8'));
    return {
      isNative: !!payload.n,
      scheme: payload.s || null,
      join: payload.j || null,
      invite: payload.i || null,
      orgInvite: payload.o || null,
      link: payload.l || null,
      connect: payload.c || null,
    };
  } catch {
    // Legacy format (plain 'native_' prefix) — no join/invite context available.
    return {
      isNative: state?.startsWith('native_') ?? false,
      scheme: null,
      join: null,
      invite: null,
      orgInvite: null,
      link: null,
      connect: null,
    };
  }
}

// ============================================================================
// GitHub OAuth Endpoints
// ============================================================================

WebApp.connectHandlers.use('/auth/github', (req, res, next) => {
  // Only handle exact /auth/github route, not /auth/github/callback.
  // Strip the query string so ?native=1 doesn't break the path match.
  const pathname = req.url.split('?')[0];
  if (pathname !== '/' && pathname !== '') {
    next();
    return;
  }
  const reqParams = new URL(req.url, process.env.ROOT_URL).searchParams;
  const isNative = reqParams.get('native') === '1';
  const credentialToken = encodeOAuthState({
    isNative,
    scheme: reqParams.get('scheme'),
    join: reqParams.get('join'),
    invite: reqParams.get('invite'),
    orgInvite: reqParams.get('org_invite'),
    // Settings → Connect GitHub: a single-use token naming the signed-in user (#725).
    link: reqParams.get('link'),
    // Settings → Sources → Connect GitHub: a separate ask for repo access (#873).
    connect: reqParams.get('connect'),
  });
  // ROOT_URL may end in a slash, which GitHub would refuse as another callback.
  const callbackUrl = `${process.env.ROOT_URL.replace(/\/+$/, '')}/auth/github/callback`;

  console.log('[github-oauth] Initiating OAuth flow, native=' + isNative);
  console.log('[github-oauth] Client ID:', process.env.GITHUB_CLIENT_ID);
  console.log('[github-oauth] Callback URL:', callbackUrl);

  const githubAuthUrl =
    'https://github.com/login/oauth/authorize' +
    `?client_id=${process.env.GITHUB_CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&scope=${reqParams.get('connect') ? 'repo' : 'user:email'}` +
    `&state=${credentialToken}`;

  res.writeHead(302, { Location: githubAuthUrl });
  res.end();
});

WebApp.connectHandlers.use('/auth/github/callback', async (req, res) => {
  const { code, state } = Object.fromEntries(new URL(req.url, process.env.ROOT_URL).searchParams);

  if (!code) {
    res.writeHead(400);
    res.end('Missing code');
    return;
  }

  try {
    // Connect GitHub keeps a token, so it never joins sign-in's path below.
    const { connect } = decodeOAuthState(state);
    if (connect) {
      const tokens = await requestGithubToken({ code });
      const { code: confirm, error } = await stageGithubConnect(connect, tokens);
      const frontend = process.env.CORS_ORIGINS?.split(',')[0] || 'http://localhost:3000';
      const params = {
        section: 'integrations',
        ...(confirm ? { github_connect: confirm } : { github_failed: error }),
      };
      res.writeHead(302, { Location: `${frontend}/app/settings?${new URLSearchParams(params)}` });
      res.end();
      return;
    }

    // Exchange code for token
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
      }),
    });
    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;

    // Get user info from GitHub
    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    const githubUser = await userRes.json();
    // Both the link and sign-in branches key on the GitHub id; an error body
    // without one must not reach a `services.github.id` lookup.
    if (!userRes.ok || !Number.isInteger(githubUser?.id)) {
      res.writeHead(502);
      res.end('GitHub profile unavailable');
      return;
    }

    // Get user email
    const emailRes = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    const emails = await emailRes.json();
    const primaryEmail = emails.find((e) => e.primary && e.verified)?.email || githubUser.email;

    const frontendUrl = process.env.CORS_ORIGINS?.split(',')[0] || 'http://localhost:3000';
    const { isNative, scheme, join, invite, orgInvite, link } = decodeOAuthState(state);

    // Settings → Connect GitHub: stage the link, then return to Settings,
    // which confirms it as the signed-in user (see github-link.js).
    if (link) {
      const { result, code } = await stageGithubLink(link, githubUser);
      const params = {
        section: 'account',
        ...(code ? { github_confirm: code } : { github: result }),
      };
      res.writeHead(302, {
        Location: `${frontendUrl}/app/settings?${new URLSearchParams(params)}`,
      });
      res.end();
      return;
    }

    // A linked GitHub account wins over the email match.
    const linkedUserId = await findUserIdByGithubId(githubUser.id);
    if (!linkedUserId && !primaryEmail) {
      res.writeHead(400);
      res.end('No email found');
      return;
    }

    // Find or create user in Meteor
    const userId =
      linkedUserId ?? (await findOrCreateUser(primaryEmail, githubUser.name || githubUser.login));

    // Create Meteor login token for this user
    const stampedToken = Accounts._generateStampedLoginToken();
    await Accounts._insertLoginToken(userId, stampedToken);

    // Sign a short-lived JWT for the frontend
    const { SignJWT } = await import('jose');

    // Use PROXY_JWT_SECRET for OAuth JWT signing
    const secret = new TextEncoder().encode(process.env.PROXY_JWT_SECRET || 'fallback-secret');

    const token = await new SignJWT({
      sub: userId,
      email: primaryEmail,
      name: githubUser.name || githubUser.login,
      provider: 'github',
      meteorToken: stampedToken.token,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(secret);

    // Redirect back — native apps get a deep link, browsers get the frontend URL
    if (isNative) {
      sendNativeAuthRedirect(res, scheme, token, stampedToken.token, {
        join,
        invite,
        org_invite: orgInvite,
      });
    } else {
      const redirectParams = new URLSearchParams({
        meteor_token: token,
        meteor_resume: stampedToken.token,
      });
      if (join) redirectParams.set('join', join);
      if (invite) redirectParams.set('invite', invite);
      if (orgInvite) redirectParams.set('org_invite', orgInvite);
      res.writeHead(302, {
        Location: `${frontendUrl}/app/dashboard?${redirectParams.toString()}`,
      });
      res.end();
    }
  } catch (err) {
    console.error('[github-oauth] error:', err);
    res.writeHead(500);
    res.end('OAuth error');
  }
});

// ============================================================================
// Google OAuth Endpoints
// ============================================================================

WebApp.connectHandlers.use('/auth/google', (req, res, next) => {
  // Only handle exact /auth/google route, not /auth/google/callback.
  // Strip the query string so ?native=1 doesn't break the path match.
  const pathname = req.url.split('?')[0];
  if (pathname !== '/' && pathname !== '') {
    next();
    return;
  }
  const reqParams = new URL(req.url, process.env.ROOT_URL).searchParams;
  const isNative = reqParams.get('native') === '1';
  const state = encodeOAuthState({
    isNative,
    scheme: reqParams.get('scheme'),
    join: reqParams.get('join'),
    invite: reqParams.get('invite'),
    orgInvite: reqParams.get('org_invite'),
  });
  const callbackUrl = `${process.env.ROOT_URL}/auth/google/callback`;

  console.log('[google-oauth] Initiating OAuth flow, native=' + isNative);
  console.log('[google-oauth] Client ID:', process.env.GOOGLE_CLIENT_ID);
  console.log('[google-oauth] Callback URL:', callbackUrl);

  const googleAuthUrl =
    'https://accounts.google.com/o/oauth2/v2/auth' +
    `?client_id=${process.env.GOOGLE_CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&response_type=code` +
    `&scope=openid%20email%20profile` +
    `&state=${state}`;

  console.log('[google-oauth] Redirecting to:', googleAuthUrl);

  res.writeHead(302, { Location: googleAuthUrl });
  res.end();
});

WebApp.connectHandlers.use('/auth/google/callback', async (req, res) => {
  const callbackParams = Object.fromEntries(new URL(req.url, process.env.ROOT_URL).searchParams);
  const { code } = callbackParams;
  const { isNative, scheme, join, invite, orgInvite } = decodeOAuthState(callbackParams.state);

  if (!code) {
    res.writeHead(400);
    res.end('Missing code');
    return;
  }

  try {
    const callbackUrl = `${process.env.ROOT_URL}/auth/google/callback`;

    // Exchange code for token
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        code,
        grant_type: 'authorization_code',
        redirect_uri: callbackUrl,
      }),
    });
    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;

    // Get user info from Google
    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const googleUser = await userRes.json();

    const email = googleUser.email;
    if (!email) {
      res.writeHead(400);
      res.end('No email found');
      return;
    }

    const name = googleUser.name || email;

    // Find or create user in Meteor
    const userId = await findOrCreateUser(email, name);

    // Create Meteor login token
    const stampedToken = Accounts._generateStampedLoginToken();
    await Accounts._insertLoginToken(userId, stampedToken);

    // Sign a short-lived JWT for the frontend
    const { SignJWT } = await import('jose');

    // Use PROXY_JWT_SECRET for OAuth JWT signing
    const secret = new TextEncoder().encode(process.env.PROXY_JWT_SECRET || 'fallback-secret');

    const token = await new SignJWT({
      sub: userId,
      email: email,
      name: name,
      provider: 'google',
      meteorToken: stampedToken.token,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(secret);

    // Redirect back — native apps get a deep link, browsers get the frontend URL
    if (isNative) {
      sendNativeAuthRedirect(res, scheme, token, stampedToken.token, {
        join,
        invite,
        org_invite: orgInvite,
      });
    } else {
      const frontendUrl = process.env.CORS_ORIGINS?.split(',')[0] || 'http://localhost:3000';
      const redirectParams = new URLSearchParams({
        meteor_token: token,
        meteor_resume: stampedToken.token,
      });
      if (join) redirectParams.set('join', join);
      if (invite) redirectParams.set('invite', invite);
      if (orgInvite) redirectParams.set('org_invite', orgInvite);
      res.writeHead(302, {
        Location: `${frontendUrl}/app/dashboard?${redirectParams.toString()}`,
      });
      res.end();
    }
  } catch (err) {
    console.error('[google-oauth] error:', err);
    res.writeHead(500);
    res.end('OAuth error');
  }
});

// ============================================================================
// Apple OAuth Endpoints
// ============================================================================

WebApp.connectHandlers.use('/auth/apple', (req, res, next) => {
  // Only handle exact /auth/apple route, not /auth/apple/callback.
  // Strip the query string so ?native=1 doesn't break the path match.
  const pathname = req.url.split('?')[0];
  if (pathname !== '/' && pathname !== '') {
    next();
    return;
  }
  const reqParams = new URL(req.url, process.env.ROOT_URL).searchParams;
  const isNative = reqParams.get('native') === '1';
  const state = encodeOAuthState({
    isNative,
    scheme: reqParams.get('scheme'),
    join: reqParams.get('join'),
    invite: reqParams.get('invite'),
    orgInvite: reqParams.get('org_invite'),
  });
  const callbackUrl = `${process.env.ROOT_URL}/auth/apple/callback`;

  const appleAuthUrl =
    'https://appleid.apple.com/auth/authorize' +
    `?client_id=${process.env.APPLE_CLIENT_ID}` +
    `&redirect_uri=${encodeURIComponent(callbackUrl)}` +
    `&response_type=code%20id_token` +
    `&scope=name%20email` +
    `&response_mode=form_post` +
    `&state=${state}`;

  res.writeHead(302, { Location: appleAuthUrl });
  res.end();
});

WebApp.connectHandlers.use('/auth/apple/callback', async (req, res) => {
  try {
    // Apple sends POST with form data
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    await new Promise((resolve) => req.on('end', resolve));

    const params = new URLSearchParams(body);
    const code = params.get('code');
    const idToken = params.get('id_token');
    const userParam = params.get('user');
    const { isNative, scheme, join, invite, orgInvite } = decodeOAuthState(params.get('state'));

    if (!code && !idToken) {
      res.writeHead(400);
      res.end('Missing code or id_token');
      return;
    }

    // Parse user info from id_token (JWT)
    // Apple sends user name only on FIRST login
    let email = null;
    let name = null;

    if (idToken) {
      // Decode JWT payload (we trust Apple here,
      // full verification optional for now)
      const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64').toString());
      email = payload.email;
    }

    // First login: Apple sends user name
    if (userParam) {
      try {
        const userData = JSON.parse(userParam);
        const firstName = userData.name?.firstName || '';
        const lastName = userData.name?.lastName || '';
        name = `${firstName} ${lastName}`.trim() || email;
      } catch {
        name = email;
      }
    }

    if (!email) {
      res.writeHead(400);
      res.end('No email found from Apple');
      return;
    }

    name = name || email;

    // Find or create user in Meteor
    const userId = await findOrCreateUser(email, name);

    // Create Meteor login token
    const stampedToken = Accounts._generateStampedLoginToken();
    await Accounts._insertLoginToken(userId, stampedToken);

    // Sign a short-lived JWT for the frontend
    const { SignJWT } = await import('jose');

    // Use PROXY_JWT_SECRET for OAuth JWT signing
    const secret = new TextEncoder().encode(process.env.PROXY_JWT_SECRET || 'fallback-secret');

    const token = await new SignJWT({
      sub: userId,
      email: email,
      name: name,
      provider: 'apple',
      meteorToken: stampedToken.token,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(secret);

    // Redirect back — native apps get a deep link, browsers get the frontend URL.
    if (isNative) {
      sendNativeAuthRedirect(res, scheme, token, stampedToken.token, {
        join,
        invite,
        org_invite: orgInvite,
      });
    } else {
      const frontendUrl = process.env.CORS_ORIGINS?.split(',')[0] || 'http://localhost:3000';

      const redirectParams = new URLSearchParams({
        meteor_token: token,
        meteor_resume: stampedToken.token,
      });
      if (join) redirectParams.set('join', join);
      if (invite) redirectParams.set('invite', invite);
      if (orgInvite) redirectParams.set('org_invite', orgInvite);

      const redirectUrl = `${frontendUrl}/app/dashboard?${redirectParams.toString()}`;

      // Use HTML redirect since Apple uses POST
      res.writeHead(200, {
        'Content-Type': 'text/html',
      });
      res.end(`
          <html>
            <body>
              <script>
                window.location.href = '${redirectUrl}'
              </script>
              <noscript>
                <meta http-equiv="refresh" 
                  content="0;url=${redirectUrl}">
              </noscript>
            </body>
          </html>
        `);
    }
  } catch (err) {
    console.error('[apple-oauth] error:', err);
    res.writeHead(500);
    res.end('OAuth error');
  }
});

// Build MAIL_URL from SMTP_* env vars so Meteor's `email` package (used by
// Accounts.sendResetPasswordEmail) can send. Runs at module load.
if (!process.env.MAIL_URL && process.env.SMTP_HOST) {
  process.env.MAIL_URL = buildMailUrl(process.env);
  console.log(
    '[email] MAIL_URL configured: ' + process.env.MAIL_URL.replace(/\/\/[^@]+@/, '//***@'),
  );
}
if (!process.env.ROOT_URL) {
  process.env.ROOT_URL = process.env.APP_URL || 'http://localhost:3000';
}

Meteor.startup(async () => {
  // Configure GitHub OAuth service
  await ServiceConfiguration.configurations.upsertAsync(
    { service: 'github' },
    {
      $set: {
        clientId: process.env.GITHUB_CLIENT_ID,
        secret: process.env.GITHUB_CLIENT_SECRET,
        loginStyle: 'redirect',
      },
    },
  );

  // Configure Google OAuth service
  await ServiceConfiguration.configurations.upsertAsync(
    { service: 'google' },
    {
      $set: {
        clientId: process.env.GOOGLE_CLIENT_ID,
        secret: process.env.GOOGLE_CLIENT_SECRET,
        loginStyle: 'redirect',
      },
    },
  );

  // Configure Apple OAuth service
  await ServiceConfiguration.configurations.upsertAsync(
    { service: 'apple' },
    {
      $set: {
        clientId: process.env.APPLE_CLIENT_ID,
        loginStyle: 'redirect',
      },
    },
  );

  Wormhole.init({
    mode: 'opt-in',
    path: '/mcp',
    name: 'timehuddle',
    version: '0.1.0',
    apiKey: process.env.WORMHOLE_API_KEY || null,
    rest: { enabled: true, path: '/api', docs: true },
  });

  Wormhole.expose('tickets.list', {
    description: 'List non-deleted tickets for a team, newest first',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Team id (24-char hex)' },
        brief: { type: 'boolean', description: 'Leave out ticket descriptions' },
        assignedTo: { type: 'string', description: 'Only tickets assigned to this user id' },
        activeOnly: { type: 'boolean', description: 'Leave out closed and reviewed tickets' },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('tickets.dashboardSummary', {
    description:
      'Ticket counts for the dashboard (open, unassigned, closed today, high priority), team-wide and for the caller',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Team id (24-char hex)' },
        since: { type: 'number', description: 'Start of "today" in ms epoch (caller timezone)' },
        until: { type: 'number', description: 'End of "today" in ms epoch (caller timezone)' },
      },
      required: ['teamId', 'since', 'until'],
    },
  });

  Wormhole.expose('tickets.get', {
    description: 'Get a single ticket by ID',
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.create', {
    description:
      'Create a ticket in a team (assigned to the creator unless assignedToUserIds is given)',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        github: { type: 'string', description: 'GitHub issue/PR URL' },
        priority: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'] },
        assignedToUserIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Team members to assign (defaults to the creator)',
        },
      },
      required: ['teamId', 'title'],
    },
  });

  Wormhole.expose('tickets.updateStatus', {
    description: "Update a ticket's status and/or priority",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        status: {
          type: 'string',
          enum: ['open', 'in-progress', 'blocked', 'reviewed', 'closed', 'deleted'],
        },
        priority: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'] },
      },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.update', {
    description: "Edit a ticket's title, github link, and/or description",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        title: { type: 'string' },
        github: { type: 'string' },
        description: { type: 'string' },
      },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.link', {
    description:
      'Link a ticket to a Redmine issue the caller can see, or move its link to a different one. Only the issue number is stored',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        issueId: { type: 'integer', description: 'The Redmine issue number to link to' },
        expectedIssueId: {
          type: ['string', 'null'],
          description:
            'The linked issue number the caller last saw, or null for none; a mismatch is refused as stale-link',
        },
      },
      required: ['ticketId', 'issueId'],
    },
  });

  Wormhole.expose('tickets.carryIssue', {
    description:
      "The team's ticket carrying a Redmine issue, created from the issue and linked if there is none. Returns { ticket, created }",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        issueId: { type: 'integer', description: 'The Redmine issue number' },
        url: {
          type: 'string',
          description: "Instead of issueId: the issue's address on the deployment's Redmine",
        },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('tickets.carryLink', {
    description:
      "The team's ticket displayed as a GitHub issue or pull request, created with its address if there is none. Returns { ticket, created }",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        url: { type: 'string', description: 'The GitHub issue or pull request address' },
      },
      required: ['teamId', 'url'],
    },
  });

  Wormhole.expose('sources.search', {
    description:
      "What a Tickets search-bar query finds on the caller's connected GitHub, or what's assigned to them with an empty query. Returns { servers }",
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  });

  Wormhole.expose('sources.github', {
    description: "The caller's GitHub connection (never returns a token)",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('sources.githubConnectToken', {
    description: "A single-use token that starts connecting the caller's GitHub repos",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('sources.confirmGithub', {
    description: 'Finish the GitHub connection the OAuth callback staged, as the caller',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
    },
  });

  Wormhole.expose('sources.disconnectGithub', {
    description: "Remove the caller's GitHub connection and revoke its token at GitHub",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('sources.githubOwners', {
    description:
      'The GitHub accounts and organizations the caller can bring issues from: their own, then each owner of a repo they can reach',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('sources.setGithubOwners', {
    description:
      'Bring GitHub issues only from these accounts and organizations, or from all of them with null or an empty list',
    inputSchema: {
      type: 'object',
      properties: {
        owners: {
          type: ['array', 'null'],
          items: { type: 'string' },
          description: 'GitHub logins of accounts or organizations',
        },
      },
    },
  });

  Wormhole.expose('tickets.search', {
    description:
      "The tickets a Tickets search-bar query names in any of the caller's teams: an ID or ID prefix (TH-12, TH-, RMX-1, pulse-223, 223; exact match first), @name (assigned to that teammate), a pasted issue link, or words in the title. Newest first, at most 25. Returns { kind, tickets }",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What was typed into the Tickets search bar' },
      },
      required: ['query'],
    },
  });

  Wormhole.expose('tickets.outsideRecord', {
    description:
      "The outside issue a ticket carries (a Redmine issue, or a GitHub issue by its address), read with the caller's own key and returned as a ticket record. Returns { kind, record, choices, me }",
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.writeOutside', {
    description:
      'Write edits to the outside issue a ticket carries, as the caller: only fields the source allows, refused as stale if the issue changed since expectedUpdatedAt. Returns { record, choices, mismatches }',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        expectedIssue: {
          type: 'string',
          description:
            "The issue the caller read, as kind:server:key (the record's ref); a ticket now carrying another is refused as stale-link",
        },
        expectedUpdatedAt: {
          type: 'string',
          description: "The record's dates.updated when the caller read it",
        },
        edits: {
          type: 'object',
          description:
            'Record field to new value: title, body (text), status, priority (ids), assignees (ids; empty unassigns)',
        },
      },
      required: ['ticketId', 'expectedIssue', 'expectedUpdatedAt', 'edits'],
    },
  });

  Wormhole.expose('tickets.unlink', {
    description: "Remove a ticket's link to a Redmine issue. Nothing changes in Redmine",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        expectedIssueId: {
          type: 'string',
          description:
            'The linked issue number the caller last saw; a mismatch is refused as stale-link',
        },
      },
      required: ['ticketId', 'expectedIssueId'],
    },
  });

  Wormhole.expose('tickets.lockStatus', {
    description:
      'Whether a linked ticket is locked because someone is timing it, and who (lock is null when it is not). Cheap enough to poll',
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.linkStatus', {
    description:
      "Whether a linked ticket is locked because someone is timing it, and who (lock is null when it is not), plus the caller's own time on it and how many teammates have logged time",
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.githubWork', {
    description:
      "The open GitHub pull requests and issues a ticket links to, in its own description and its Redmine issue's",
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.delete', {
    description: 'Soft-delete a ticket (sets status to deleted)',
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('tickets.assign', {
    description: 'Reassign a ticket to a set of team members (empty array unassigns)',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        assignedToUserIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['ticketId', 'assignedToUserIds'],
    },
  });

  Wormhole.expose('tickets.batchStatus', {
    description: 'Set the status of multiple tickets in one team',
    inputSchema: {
      type: 'object',
      properties: {
        ticketIds: { type: 'array', items: { type: 'string' } },
        teamId: { type: 'string' },
        status: {
          type: 'string',
          enum: ['open', 'in-progress', 'blocked', 'reviewed', 'closed', 'deleted'],
        },
      },
      required: ['ticketIds', 'teamId', 'status'],
    },
  });

  // ── Redmine ──────────────────────────────────────────────────────────────

  // ── GitHub account link ──────────────────────────────────────────────────

  Wormhole.expose('github.status', {
    description: "The caller's linked GitHub account, if any",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('github.linkToken', {
    description: 'A single-use token to start linking a GitHub account via /auth/github?link=',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('github.confirmLink', {
    description:
      'Finish linking the GitHub account the OAuth callback staged, as the user who started it',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
    },
  });

  Wormhole.expose('github.disconnect', {
    description: "Unlink the caller's GitHub account",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('redmine.connect', {
    description: "Link the caller's personal Redmine account by validating an API key",
    inputSchema: {
      type: 'object',
      properties: {
        apiKey: { type: 'string', description: 'Personal Redmine API key' },
        baseUrl: {
          type: 'string',
          description: 'Redmine instance URL; honoured only when REDMINE_ALLOW_CUSTOM_URL=true',
        },
      },
      required: ['apiKey'],
    },
  });

  Wormhole.expose('redmine.disconnect', {
    description: "Remove the caller's Redmine account link",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('redmine.status', {
    description: "The caller's Redmine connection status (never returns the API key)",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('redmine.issues.relevant', {
    description:
      'The Redmine issues most relevant to the caller, merged from filtered signals (assigned, time logged, activity, watched, pinned, on My Board, timer running), plus the issues their tickets are linked to (linkedIssues)',
    inputSchema: {
      type: 'object',
      properties: {
        includeDismissed: {
          type: 'boolean',
          description: 'Keep issues the caller hid from their suggestions (the Tickets table does)',
        },
      },
    },
  });

  Wormhole.expose('redmine.issues.search', {
    description:
      'Find Redmine issues by number, pasted link, @assignee or words matched against issue titles only (max 25)',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            "What the user typed: '1234', '#1234', a Redmine issue URL, '@name', or words",
        },
      },
      required: ['query'],
    },
  });

  Wormhole.expose('redmine.prefs.set', {
    description:
      "Hide or clear one Redmine issue in the caller's own suggestions (never touches Redmine)",
    inputSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'integer' },
        state: {
          type: ['string', 'null'],
          enum: ['dismissed', null],
          description: 'null lifts a hide (Undo / Restore)',
        },
      },
      required: ['issueId', 'state'],
    },
  });

  Wormhole.expose('redmine.issues.assignedIds', {
    description:
      'One page (100) of the ids of the open Redmine issues assigned to the caller, most recently updated first, whatever they removed from their Tickets table. Returns { issueIds, nextOffset }, nextOffset null at the end',
    inputSchema: {
      type: 'object',
      properties: { offset: { type: 'integer', minimum: 0, description: 'Where the page starts' } },
    },
  });

  Wormhole.expose('redmine.prefs.listDismissed', {
    description:
      'Redmine issues the caller has hidden from their suggestions, for the Restore list',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('redmine.projects.list', {
    description: "Redmine projects the caller's key can see (for creating an issue)",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('redmine.projects.formOptions', {
    description: "A Redmine project's trackers, assignable users and the instance's priorities",
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'integer' } },
      required: ['projectId'],
    },
  });

  Wormhole.expose('redmine.issues.get', {
    description:
      'One Redmine issue with its description, allowed status changes and Redmine history',
    inputSchema: {
      type: 'object',
      properties: { issueId: { type: 'integer' } },
      required: ['issueId'],
    },
  });

  Wormhole.expose('redmine.issues.create', {
    description: 'Create a Redmine issue as the caller, confirmed by read-back',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'integer' },
        trackerId: { type: ['integer', 'null'] },
        subject: { type: 'string' },
        description: { type: 'string' },
        assigneeId: { type: ['integer', 'null'] },
        priorityId: { type: ['integer', 'null'] },
      },
      required: ['projectId', 'subject'],
    },
  });

  Wormhole.expose('redmine.issues.update', {
    description:
      "Edit a Redmine issue's status, priority, assignee or description as the caller; refused if it changed since expectedUpdatedAt",
    inputSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'integer' },
        expectedUpdatedAt: { type: 'string' },
        edits: {
          type: 'object',
          properties: {
            statusId: { type: 'integer' },
            priorityId: { type: 'integer' },
            assigneeId: { type: ['integer', 'null'] },
            description: { type: 'string' },
          },
        },
      },
      required: ['issueId', 'expectedUpdatedAt', 'edits'],
    },
  });

  Wormhole.expose('redmine.timeEntries.preview', {
    description:
      'Preview the ticket-day totals a push would send to Redmine, or one ticket-day when an issue id and a day are given. Read-only — creates nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', description: 'Redmine issue id, to preview one ticket-day' },
        date: { type: 'string', description: 'The day, YYYY-MM-DD, with ticketId' },
      },
    },
  });

  Wormhole.expose('redmine.timeEntries.discard', {
    description:
      "Never send one ticket-day's unsent time to Redmine. Writes nothing to Redmine; the time stays in TimeHuddle.",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', description: 'Redmine issue id' },
        date: { type: 'string', description: 'The day, YYYY-MM-DD' },
      },
      required: ['ticketId', 'date'],
    },
  });

  Wormhole.expose('redmine.timeEntries.push', {
    description:
      'Create one Redmine time entry per confirmed ticket-day. Irreversible: entries cannot be edited or deleted afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          description:
            'Ticket-days to send. Hours are recomputed server-side, never taken from here.',
          items: {
            type: 'object',
            properties: {
              ticketId: { type: 'string', description: 'Redmine issue id' },
              date: { type: 'string', description: 'The day being logged, YYYY-MM-DD' },
              activityId: {
                type: 'number',
                description: 'Optional override of the resolved activity',
              },
              comment: { type: 'string', description: "The entry's comment; optional" },
              hours: {
                type: 'number',
                description: 'The hours shown; refused as hours-changed if they moved',
              },
            },
            required: ['ticketId', 'date'],
          },
        },
      },
      required: ['entries'],
    },
  });

  // ── My Board ─────────────────────────────────────────────────────────────

  Wormhole.expose('myBoard.list', {
    description: "List the caller's My Board entries (identity only)",
    inputSchema: { type: 'object', properties: {} },
  });

  const myBoardRefsSchema = {
    type: 'object',
    properties: {
      refs: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sourceId: { type: 'string' },
            ticketId: { type: 'string' },
          },
          required: ['sourceId', 'ticketId'],
        },
      },
    },
    required: ['refs'],
  };

  Wormhole.expose('myBoard.addMany', {
    description: "Add tickets to the caller's My Board (idempotent)",
    inputSchema: myBoardRefsSchema,
  });

  Wormhole.expose('myBoard.removeMany', {
    description: "Remove tickets from the caller's My Board",
    inputSchema: myBoardRefsSchema,
  });

  const myBoardRefSchema = {
    type: 'object',
    properties: { ref: myBoardRefsSchema.properties.refs.items },
    required: ['ref'],
  };

  Wormhole.expose('myBoard.pin', {
    description: "Pin one of the caller's My Board entries, after the existing pins",
    inputSchema: myBoardRefSchema,
  });

  Wormhole.expose('myBoard.unpin', {
    description: "Unpin one of the caller's My Board entries (it stays on the board)",
    inputSchema: myBoardRefSchema,
  });

  Wormhole.expose('myBoard.setPins', {
    description: "Make these the caller's pins, in this order; every other board entry is unpinned",
    inputSchema: myBoardRefsSchema,
  });

  Wormhole.expose('clock.active', {
    description: "The caller's active clock event in a team, or null",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.start', {
    description: 'Clock in to a team (closes any dangling open events first)',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        planPostId: { type: 'string', description: 'Link this plan post to the new session' },
        planComing: {
          type: 'boolean',
          description:
            'The plan is posted right after this clock-in and takes its time; admins are told when it lands',
        },
        at: {
          type: 'number',
          description: 'Ignored: the time is the server’s (#959). Older apps send it',
        },
        dateKey: {
          type: 'string',
          description:
            "The clocker's local date (YYYY-MM-DD); dates the team's first standup when this is the team's first clock-in (#957). A later clock-in never opens or closes one",
        },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.stop', {
    description: 'Clock out of a team (computes worked time minus meal breaks)',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        wrapUpComing: {
          type: 'boolean',
          description:
            'The wrap-up is posted right after this clock-out and takes its time; the next clock-in waits for it',
        },
        at: {
          type: 'number',
          description: 'Ignored: the time is the server’s (#959). Older apps send it',
        },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.pendingWrapUp', {
    description: "The caller's ended session in a team still waiting for its wrap-up, or null",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.pause', {
    description: 'Pause an active clock session (start a break)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.resume', {
    description: 'Resume a paused clock session (end a break)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.status', {
    description: 'Live clock status for a team: { event, workSeconds, isPaused } or null',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.activeForUser', {
    description: "The caller's active clock event across any team, or null",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('clock.plan', {
    description:
      "Today's plan on the caller's open session in a team: its items and whether each is checked off, or null when clocked out",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('clock.setPlan', {
    description:
      "Set today's plan on the caller's open session from its items in order; each new item, and each check the edit changes, is announced in Huddle",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ticketId: { type: 'string' },
              text: { type: 'string' },
              checked: { type: 'boolean' },
            },
          },
        },
      },
      required: ['teamId', 'items'],
    },
  });

  Wormhole.expose('clock.checkPlanItem', {
    description: "Check an item of today's plan off by hand, or uncheck it; announced in Huddle",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        itemId: { type: 'string' },
        checked: { type: 'boolean' },
      },
      required: ['teamId', 'itemId', 'checked'],
    },
  });

  const periodInput = {
    type: 'object',
    properties: { clockEventId: { type: 'string' }, cutAt: { type: ['number', 'null'] } },
    required: ['clockEventId'],
  };

  Wormhole.expose('timeLog.forPeriod', {
    description:
      "One period of the caller's clock session ready to log (#981): its bounds, budget, tickets worked and entries; cutAt null is the period up to clock-out",
    inputSchema: periodInput,
  });

  Wormhole.expose('timeLog.cut', {
    description: "Send time so far: freeze a cut at now on the caller's open clock session",
    inputSchema: {
      type: 'object',
      properties: { clockEventId: { type: 'string' } },
      required: ['clockEventId'],
    },
  });

  Wormhole.expose('timeLog.sends', {
    description: "The caller's mid-session sends to Redmine on one clock session, oldest first",
    inputSchema: {
      type: 'object',
      properties: { clockEventId: { type: 'string' } },
      required: ['clockEventId'],
    },
  });

  Wormhole.expose('timeLog.cancelCut', {
    description: 'Drop a cut that has not been sent',
    inputSchema: { ...periodInput, required: ['clockEventId', 'cutAt'] },
  });

  Wormhole.expose('timeLog.previewTicket', {
    description:
      'Check access and preview a missed ticket for a session or day without starting a timer',
    inputSchema: {
      type: 'object',
      properties: {
        ...periodInput.properties,
        date: { type: 'string' },
        key: { type: 'string' },
        tz: { type: 'string' },
      },
      required: ['key'],
    },
  });

  const timeLogEntries = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        minutes: { type: 'integer' },
        redmineIssueId: { type: ['string', 'null'] },
        manual: {
          type: 'object',
          properties: { date: { type: 'string' }, issueId: { type: ['string', 'null'] } },
          required: ['date', 'issueId'],
        },
        github: {
          type: 'array',
          items: {
            type: 'object',
            properties: { url: { type: 'string' }, minutes: { type: 'integer' } },
            required: ['url', 'minutes'],
          },
        },
      },
      required: ['key', 'minutes'],
    },
  };

  Wormhole.expose('timeLog.save', {
    description:
      "Save a period's entries: minutes per selected ticket, and per GitHub item under it",
    inputSchema: {
      ...periodInput,
      properties: { ...periodInput.properties, tz: { type: 'string' }, entries: timeLogEntries },
      required: ['clockEventId', 'entries'],
    },
  });

  const timeLogSends = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        comment: { type: 'string' },
        generatedGithubComment: { type: 'boolean' },
        activityId: { type: 'integer' },
        billable: {},
        billableValue: {},
      },
      required: ['key'],
    },
  };

  Wormhole.expose('timeLog.send', {
    description:
      "Send a period's entries to Redmine: one entry per ticket with minutes and an issue, under the activity, comment and Billable value confirmed for it. Irreversible; retrying sends only what failed",
    inputSchema: {
      ...periodInput,
      properties: {
        ...periodInput.properties,
        tz: { type: 'string' },
        entries: timeLogEntries,
        sends: timeLogSends,
        localOnly: { type: 'boolean', description: 'Save only if no minutes would go to Redmine.' },
      },
      required: ['clockEventId'],
    },
  });

  const dayInput = {
    type: 'object',
    properties: { date: { type: 'string', description: 'The day, YYYY-MM-DD' } },
    required: ['date'],
  };

  Wormhole.expose('timeLog.sendStatus', {
    description:
      'Check a send after a lost response, by clockEventId and cutAt or by date and the exact clockEventIds reviewed. Never sends time.',
    inputSchema: {
      type: 'object',
      properties: {
        ...periodInput.properties,
        ...dayInput.properties,
        clockEventIds: { type: 'array', items: { type: 'string' } },
      },
    },
  });

  Wormhole.expose('timeLog.days', {
    description:
      "The days with the caller's clocked-out time not sent to Redmine yet (last week), oldest first",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('timeLog.forDay', {
    description:
      "One day's clocked-out sessions not sent to Redmine yet, as one log: tickets merged, budgets added up",
    inputSchema: dayInput,
  });

  Wormhole.expose('timeLog.sendDay', {
    description:
      "Send a day's clocked-out sessions to Redmine: one entry per ticket for the day. Irreversible; retrying sends only what failed",
    inputSchema: {
      ...dayInput,
      properties: {
        ...dayInput.properties,
        entries: timeLogEntries,
        sends: timeLogSends,
        localOnly: { type: 'boolean', description: 'Save only if no minutes would go to Redmine.' },
        clockEventIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            "The day's sessions as timeLog.forDay returned them. Required for the first send: a day whose sessions changed since is refused (day-changed)",
        },
        budget: {
          type: 'number',
          description:
            "The day's budget in minutes as timeLog.forDay returned it. Required for the first send, like clockEventIds",
        },
      },
    },
  });

  Wormhole.expose('clock.events', {
    description:
      'Clock events for the caller, newest first; optionally only one team, only completed ones, at most `limit`',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Only this team' },
        completed: { type: 'boolean', description: 'Only finished sessions' },
        limit: { type: 'number', description: 'At most this many (1-100)' },
      },
    },
  });

  Wormhole.expose('clock.timesheet', {
    description: 'Timesheet sessions + summary for a user over an epoch-ms date range',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        startMs: { type: 'number' },
        endMs: { type: 'number' },
      },
      required: ['userId', 'startMs', 'endMs'],
    },
  });

  Wormhole.expose('clock.updateTimes', {
    description: "Update a clock event's timestamps and optional break intervals",
    inputSchema: {
      type: 'object',
      properties: {
        clockEventId: { type: 'string' },
        startTime: { type: 'number' },
        endTime: { type: ['number', 'null'] },
        breaks: { type: 'array', items: { type: 'object' } },
        description: {
          type: 'string',
          description: 'Justification, required on teams with admins',
        },
        videoUrl: {
          type: 'string',
          description: 'Supporting video, required on teams with admins',
        },
      },
      required: ['clockEventId'],
    },
  });

  Wormhole.expose('clock.deleteEvent', {
    description: 'Delete a clock event (owner or team admin)',
    inputSchema: {
      type: 'object',
      properties: {
        clockEventId: { type: 'string' },
        description: {
          type: 'string',
          description: 'Justification, required on teams with admins',
        },
        videoUrl: { type: 'string', description: 'Optional supporting video' },
      },
      required: ['clockEventId'],
    },
  });

  Wormhole.expose('clock.createManual', {
    description: 'Create a completed clock event for a past time range (manual backfill)',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        startTime: { type: 'number' },
        endTime: { type: 'number' },
        description: {
          type: 'string',
          description: 'Justification, required on teams with admins',
        },
        videoUrl: {
          type: 'string',
          description: 'Supporting video, required on teams with admins',
        },
      },
      required: ['teamId', 'startTime', 'endTime'],
    },
  });

  // ── Timesheet change approvals ──────────────────────────────────────────
  Wormhole.expose('timesheetApprovals.listMine', {
    description: 'Timesheet change requests raised by the caller',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
      },
    },
  });

  Wormhole.expose('timesheetApprovals.listPending', {
    description: 'Timesheet change requests awaiting the caller’s review',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
    },
  });

  Wormhole.expose('timesheetApprovals.get', {
    description: 'Full detail for one timesheet change request',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' } },
      required: ['requestId'],
    },
  });

  Wormhole.expose('timesheetApprovals.approve', {
    description: 'Approve a timesheet change request and apply it',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' }, note: { type: 'string' } },
      required: ['requestId'],
    },
  });

  Wormhole.expose('timesheetApprovals.reject', {
    description: 'Decline a timesheet change request with a reason',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' }, note: { type: 'string' } },
      required: ['requestId', 'note'],
    },
  });

  Wormhole.expose('timesheetApprovals.cancel', {
    description: 'Withdraw a pending timesheet change request the caller raised',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' } },
      required: ['requestId'],
    },
  });

  Wormhole.expose('clock.agreeAutoClockout', {
    description: "Mark the caller's active clock event as agreed to auto clock-out at 8h",
    inputSchema: {
      type: 'object',
      properties: { clockEventId: { type: 'string' } },
      required: ['clockEventId'],
    },
  });

  Wormhole.expose('clock.respondShiftReminder', {
    description: 'Agree or disagree to a shift-end reminder notification',
    inputSchema: {
      type: 'object',
      properties: {
        notificationId: { type: 'string' },
        // The session, for when the reminder row is already gone
        clockEventId: { type: 'string' },
        action: { type: 'string', enum: ['agree', 'disagree'] },
      },
      required: ['notificationId', 'action'],
    },
  });

  // ── Activity (read-only) ────────────────────────────────────────────────────

  Wormhole.expose('clock.teamStatus', {
    description: 'Active clock status and today hours for all members of a team',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('tickets.shareWithTimeharbor', {
    description: 'Flag or unflag a ticket for TimeHarbor import',
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' }, shared: { type: 'boolean' } },
      required: ['ticketId', 'shared'],
    },
  });
  Wormhole.expose('tickets.bulkShareWithTimeharbor', {
    description: 'Flag or unflag multiple tickets for TimeHarbor import',
    inputSchema: {
      type: 'object',
      properties: {
        ticketIds: { type: 'array', items: { type: 'string' } },
        shared: { type: 'boolean' },
      },
      required: ['ticketIds', 'shared'],
    },
  });

  Wormhole.expose('huddle.getPostsByTicket', {
    description: 'Fetch all huddle posts for a specific ticket',
    inputSchema: {
      type: 'object',
      properties: { ticketId: { type: 'string' } },
      required: ['ticketId'],
    },
  });

  Wormhole.expose('huddle.getMyPostForDate', {
    description: "The caller's own huddle post for a calendar date in a team, or null",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, postDate: { type: 'string' } },
      required: ['teamId', 'postDate'],
    },
  });

  Wormhole.expose('huddle.getMyPostForSession', {
    description: "The caller's post linked to a clock session, or null",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, clockEventId: { type: 'string' } },
      required: ['teamId', 'clockEventId'],
    },
  });

  Wormhole.expose('huddle.getLinkedPost', {
    description:
      "Read a linked post in the caller's Huddle, including posts outside the feed window.",
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, postId: { type: 'string' } },
      required: ['teamId', 'postId'],
    },
  });

  Wormhole.expose('huddle.getPosts', {
    description:
      'Published huddle posts for a team, newest first, from `since` (default: last 30 days). `hasMore` is true when older posts exist.',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        since: { type: 'string', description: 'ISO date string' },
        withPosts: {
          type: 'boolean',
          description:
            'false returns only `hasMore` (posts: []), for a client on the live subscription',
        },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('huddle.getMyPosts', {
    description:
      "The caller's published posts in their personal team (the Huddle Personal view), from `since` (default: last 30 days). `hasMore` is true when older posts exist.",
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO date string' } },
    },
  });

  Wormhole.expose('huddle.getProfilePosts', {
    description: "A profile author's posts in Huddles the caller can read, newest first.",
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        cursor: { type: 'string', description: 'nextCursor from the previous page' },
      },
      required: ['userId'],
    },
  });

  // Post authoring over REST as well as DDP. On mobile the WebView drops the
  // DDP socket whenever the app is backgrounded (recording a Pulse video, for
  // one), so these writes must not depend on a live socket.
  const huddlePostAttachmentSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        mediaId: { type: 'string' },
        type: { type: 'string', enum: ['image', 'video', 'file'] },
        url: { type: 'string' },
        thumbnailUrl: { type: 'string' },
        filename: { type: 'string' },
      },
      required: ['mediaId', 'type', 'url'],
    },
  };

  // A Huddle conversation topic (#866), as conversations.js toConversationShape returns it.
  const huddleConversationSchema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      teamId: { type: 'string' },
      kind: { type: 'string', enum: ['workday', 'group', 'direct'] },
      displayLabel: {
        type: ['string', 'null'],
        description: 'The name the caller sees; null for a workday',
      },
      myLabel: { type: ['string', 'null'], description: "The caller's own name for it, if set" },
      label: { type: ['string', 'null'], description: 'Shared name (group only)' },
      memberIds: { type: 'array', items: { type: 'string' } },
      createdBy: { type: ['string', 'null'] },
      dateKey: { type: 'string', description: 'Workday only: the date its huddle started' },
      startedAt: { type: ['string', 'null'] },
      startedBy: { type: ['string', 'null'] },
      closedAt: { type: ['string', 'null'] },
      undoWindowMs: {
        type: 'number',
        description:
          'Only on a conversation the caller just started by hand: how long (ms) huddle.undoStart will undo it (#967)',
      },
    },
  };

  // Versions of earlier posts a reply's author reviewed (post-revisions-core).
  const reviewedEditsSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties: { messageId: { type: 'string' }, editedAt: { type: 'string' } },
      required: ['messageId', 'editedAt'],
    },
  };

  const huddlePostContentSchema = {
    type: 'object',
    properties: {
      text: { type: 'string' },
      mentions: { type: 'array', items: { type: 'string' } },
      groupMentions: {
        type: 'array',
        items: { type: 'string', enum: ['team', 'here'] },
        description: '@team (everyone on the team) or @here (everyone clocked in to it)',
      },
    },
    required: ['text'],
  };

  Wormhole.expose('huddle.createPost', {
    description: 'Create a huddle post',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        content: huddlePostContentSchema,
        ticketIds: { type: 'array', items: { type: 'string' } },
        // Deprecated: an older client's single ticket, read as `ticketIds: [ticketId]`.
        ticketId: { type: 'string' },
        attachments: huddlePostAttachmentSchema,
        postDate: { type: 'string' },
        clockEventId: { type: 'string' },
        wrapUp: { type: 'boolean' },
        // Deprecated: kept so older clients' `draft: true` reaches the method
        // and is rejected instead of being stripped and published.
        draft: { type: 'boolean' },
        deliverAt: {
          type: 'string',
          description:
            'ISO date to schedule the post for; only the author sees it, and nobody is notified, until then',
        },
        conversationId: {
          type: 'string',
          description:
            "Conversation to post into (#866). Omitted: the team's open workday. A closed workday is refused with conversation-closed",
        },
      },
      required: ['teamId', 'content'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
    },
  });

  Wormhole.expose('huddle.startWorkday', {
    description:
      "Start the team's standup (#866, #957): close the open one and open one for dateKey. Team admins only (any member when the team has no admins). A second start within a minute returns the standup just started",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        dateKey: { type: 'string', description: "The starter's local date, YYYY-MM-DD" },
      },
      required: ['teamId', 'dateKey'],
    },
    outputSchema: huddleConversationSchema,
  });

  Wormhole.expose('huddle.conversations.list', {
    description:
      'Conversations the caller can see on a team (#866): its workdays, and the team and direct conversations they are in, each with the name they see',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        conversations: { type: 'array', items: huddleConversationSchema },
        canStartStandup: {
          type: 'boolean',
          description: 'Whether the caller may start a standup (#957)',
        },
      },
    },
  });

  Wormhole.expose('huddle.conversations.create', {
    description:
      'Create a team conversation (kind "group", named, with members) or a direct one (kind "direct", one other person; an existing one is returned)',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        kind: { type: 'string', enum: ['group', 'direct'] },
        label: { type: 'string', description: 'Shared name; required for a group' },
        memberIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['teamId', 'kind', 'memberIds'],
    },
    outputSchema: huddleConversationSchema,
  });

  Wormhole.expose('huddle.undoStart', {
    description:
      'Undo a standup, team conversation or direct conversation the caller just started, while nobody has posted in it (#967). A standup reopens the one its start closed. Refused once someone has posted, after the undo window, or by anyone but the starter',
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' } },
      required: ['conversationId'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, undone: { type: 'boolean' } },
    },
  });

  Wormhole.expose('huddle.conversations.rename', {
    description: 'Rename a team conversation for everyone (its creator or a team admin)',
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' }, label: { type: 'string' } },
      required: ['conversationId', 'label'],
    },
    outputSchema: huddleConversationSchema,
  });

  Wormhole.expose('huddle.conversations.setMyLabel', {
    description: 'Set the name only the caller sees for a conversation; an empty name clears it',
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'string' }, label: { type: ['string', 'null'] } },
      required: ['conversationId'],
    },
    outputSchema: huddleConversationSchema,
  });

  Wormhole.expose('huddle.sendScheduledNow', {
    description: "Deliver one of the caller's scheduled huddle posts now",
    inputSchema: {
      type: 'object',
      properties: { postId: { type: 'string' } },
      required: ['postId'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
    },
  });

  Wormhole.expose('huddle.reschedulePost', {
    description: "Move one of the caller's scheduled huddle posts to a new time",
    inputSchema: {
      type: 'object',
      properties: {
        postId: { type: 'string' },
        deliverAt: { type: 'string' },
        postDate: { type: 'string' },
      },
      required: ['postId', 'deliverAt'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
    },
  });

  Wormhole.expose('huddle.updatePost', {
    description: 'Update a huddle post (author, team admin, or org owner)',
    inputSchema: {
      type: 'object',
      properties: {
        postId: { type: 'string' },
        content: huddlePostContentSchema,
        wrapUp: { type: 'boolean' },
        attachments: huddlePostAttachmentSchema,
        ticketIds: { type: 'array', items: { type: 'string' } },
        // Deprecated: an older client's single ticket; `null` clears them.
        ticketId: { type: ['string', 'null'] },
        // Versions of earlier posts the author reviewed: saving confirms the post against them.
        reconfirmEdits: reviewedEditsSchema,
      },
      required: ['postId', 'content'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
    },
  });

  Wormhole.expose('huddle.reconfirmPost', {
    description: "Confirm one's own post still stands after earlier posts were edited",
    inputSchema: {
      type: 'object',
      properties: {
        postId: { type: 'string' },
        // The post's version being confirmed: its edit time, or its send time.
        replyVersion: { type: 'string' },
        edits: reviewedEditsSchema,
      },
      required: ['postId', 'replyVersion', 'edits'],
    },
    outputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
    },
  });

  // ─── Timers ────────────────────────────────────────────────────────────────
  Wormhole.expose('timers.getDay', {
    description: 'List WorkItems with timers for a local calendar day',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string' }, tz: { type: 'string' } },
      required: ['date'],
    },
  });
  Wormhole.expose('timers.getToday', {
    description: 'List WorkItems for today (local time). Admin can pass userId.',
    inputSchema: {
      type: 'object',
      properties: { tz: { type: 'string' }, userId: { type: 'string' } },
    },
  });
  Wormhole.expose('timers.getWeek', {
    description: 'Get per-day totals for a 7-day week',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string' }, tz: { type: 'string' } },
      required: ['date'],
    },
  });
  Wormhole.expose('timers.getRunning', {
    description: 'Get the current user running timer or null',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('timers.getTeamRunning', {
    description: 'Get all running timers for members of a team',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });
  Wormhole.expose('timers.getTicketSessions', {
    description: "The caller's own timer sessions on one ticket, newest first",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        source: { type: 'string', enum: ['huddle', 'redmine'] },
      },
      required: ['ticketId'],
    },
  });
  Wormhole.expose('timers.getTicketTotal', {
    description: "Get the caller's own total seconds for a ticket across all closed sessions",
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        source: { type: 'string', enum: ['huddle', 'redmine'] },
      },
      required: ['ticketId'],
    },
  });
  Wormhole.expose('timers.getTicketTotals', {
    description: "The caller's own total closed seconds on each of several tickets, of any source",
    inputSchema: {
      type: 'object',
      properties: {
        tickets: {
          type: 'array',
          items: {
            type: 'object',
            properties: { source: { type: 'string' }, ticketId: { type: 'string' } },
            required: ['source', 'ticketId'],
          },
        },
      },
      required: ['tickets'],
    },
  });
  Wormhole.expose('timers.createEntry', {
    description: 'Create a WorkItem for a ticket on a given date',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        date: { type: 'string' },
        note: { type: 'string' },
        startNow: { type: 'boolean' },
        tz: { type: 'string' },
        notifyAdmins: { type: 'boolean' },
        discardSessionId: { type: 'string' },
      },
      required: ['ticketId', 'date'],
    },
  });
  Wormhole.expose('timers.startSession', {
    description: 'Start a timer for a WorkItem',
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string' },
        now: {
          type: 'number',
          description: 'Ignored: the time is the server’s (#959). Older apps send it',
        },
        tz: { type: 'string' },
        discardSessionId: { type: 'string' },
      },
      required: ['entryId'],
    },
  });
  Wormhole.expose('timers.stopSession', {
    description: 'Stop a running timer session',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        now: {
          type: 'number',
          description: 'Ignored: the time is the server’s (#959). Older apps send it',
        },
        discardUpdate: { type: 'boolean' },
      },
      required: ['sessionId'],
    },
  });
  Wormhole.expose('timers.updateEntry', {
    description: 'Update a WorkItem note, duration, and/or ticket',
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string' },
        note: { type: 'string' },
        durationSeconds: { type: 'number' },
        ticketId: { type: 'string' },
        description: { type: 'string' },
        videoUrl: { type: 'string' },
      },
      required: ['entryId'],
    },
  });
  Wormhole.expose('timers.deleteEntry', {
    description: 'Delete a WorkItem and all its timers',
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string' },
        notifyAdmins: { type: 'boolean' },
        description: { type: 'string' },
        videoUrl: { type: 'string' },
      },
      required: ['entryId'],
    },
  });
  Wormhole.expose('timers.copyPrevious', {
    description: 'Copy entries from the most recent previous day into toDate',
    inputSchema: {
      type: 'object',
      properties: { toDate: { type: 'string' } },
      required: ['toDate'],
    },
  });

  Wormhole.expose('timers.getUserWorkSummary', {
    description: 'Get tickets worked on by user in last 48 hours',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string' } },
      required: ['userId'],
    },
  });

  Wormhole.expose('activity.log', {
    description: "Get the current user's activity log (cursor-paginated)",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        before: { type: 'string', description: 'ISO 8601 cursor — events older than this' },
      },
    },
  });

  Wormhole.expose('activity.userLog', {
    description: 'Get activity log for a specific user (must share a non-personal team)',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        before: { type: 'string', description: 'ISO 8601 cursor' },
      },
      required: ['userId'],
    },
  });

  Wormhole.expose('activity.ticketActivity', {
    description: 'Get activity events for a specific ticket (team members only)',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['ticketId'],
    },
  });

  // ── Notifications ────────────────────────────────────────────────────────────

  Wormhole.expose('notifications.getInbox', {
    description: "Get the current user's notification inbox",
    inputSchema: {
      type: 'object',
      properties: {
        withUnread: {
          type: 'boolean',
          description: 'Also include every older notification that is still unread (up to 1000)',
        },
      },
    },
  });

  Wormhole.expose('notifications.markOneRead', {
    description: 'Mark a single notification as read',
    inputSchema: {
      type: 'object',
      properties: {
        notificationId: { type: 'string', description: 'Notification ID' },
      },
      required: ['notificationId'],
    },
  });

  Wormhole.expose('notifications.markAllRead', {
    description: 'Mark all notifications as read for the current user',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('notifications.markManyRead', {
    description: 'Mark up to 200 notifications as read',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Notification IDs' },
      },
      required: ['ids'],
    },
  });

  Wormhole.expose('notifications.unreadCount', {
    description: "Count the current user's unread notifications, in total and per team",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('notifications.deleteMany', {
    description: 'Delete multiple notifications',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Array of notification IDs' },
      },
      required: ['ids'],
    },
  });

  Wormhole.expose('notifications.getInvitePreview', {
    description: 'Get team invite preview from a notification',
    inputSchema: {
      type: 'object',
      properties: {
        notificationId: { type: 'string', description: 'Notification ID' },
      },
      required: ['notificationId'],
    },
  });

  Wormhole.expose('notifications.respondToInvite', {
    description: 'Respond to a team invite notification (join or ignore)',
    inputSchema: {
      type: 'object',
      properties: {
        notificationId: { type: 'string', description: 'Notification ID' },
        action: {
          type: 'string',
          enum: ['join', 'ignore'],
          description: 'Join the team or ignore the invite',
        },
      },
      required: ['notificationId', 'action'],
    },
  });

  Wormhole.expose('notifications.testPush', {
    description: 'Create a test push notification for the current user',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('notifications.pushSubscribe', {
    description: 'Register a push subscription (native device token or web push VAPID)',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['native', 'webpush'] },
        token: { type: 'string' },
        platform: { type: 'string', enum: ['ios', 'android'] },
        appId: { type: 'string' },
        endpoint: { type: 'string' },
        keys: { type: 'object' },
      },
      required: ['type'],
    },
  });

  Wormhole.expose('notifications.pushUnsubscribe', {
    description: 'Remove all push subscriptions for the current user',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('notificationPrefs.get', {
    description: "Get the current user's notification preferences (every event, desktop and phone)",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('notificationPrefs.update', {
    description: "Change the current user's notification preferences; returns them all",
    inputSchema: {
      type: 'object',
      properties: {
        events: {
          type: 'object',
          description: 'Event key → { desktop?: boolean, phone?: boolean }',
        },
        teams: {
          type: 'object',
          description: "Team id → Huddle level: 'all' | 'mentions' | 'mute'",
        },
        quiet: {
          type: 'object',
          description:
            'Quiet time: { holdOffShift?: boolean, snoozeUntil?: ISO date | null, snoozeUntilClockIn?: boolean, skipWhileViewing?: boolean }',
        },
      },
    },
  });

  // ── Ticket preferences (#915) ───────────────────────────────────────────────

  Wormhole.expose('ticketPrefs.get', {
    description: "Get the current user's own ticket preferences; null follows their team's setting",
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('ticketPrefs.update', {
    description: "Change the current user's own ticket preferences; returns them",
    inputSchema: {
      type: 'object',
      properties: {
        autoStartFirstTicket: {
          type: ['boolean', 'null'],
          description:
            "Start the plan's first ticket on clock-in; null goes back to the team's setting",
        },
      },
    },
  });

  // ── Teams ───────────────────────────────────────────────────────────────────

  Wormhole.expose('teams.list', {
    description: 'List teams the caller belongs to',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('teams.ensurePersonal', {
    description: 'Create personal workspace if missing (idempotent)',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('teams.create', {
    description: 'Create a new team',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        orgId: { type: 'string' },
        parentTeamId: { type: 'string' },
      },
      required: ['name'],
    },
  });

  Wormhole.expose('teams.join', {
    description: 'Join a team by invite code',
    inputSchema: {
      type: 'object',
      properties: { teamCode: { type: 'string' } },
      required: ['teamCode'],
    },
  });

  Wormhole.expose('teams.subteams', {
    description: 'List sub-teams of a team',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.rename', {
    description: 'Rename a team (admin only)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, newName: { type: 'string' } },
      required: ['teamId', 'newName'],
    },
  });

  Wormhole.expose('teams.updateSettings', {
    description:
      'Update team settings (admin only). true/false sets a value, null resets it to inherited',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        requirePlanForClock: { type: ['boolean', 'null'] },
        autoStartFirstTicket: { type: ['boolean', 'null'] },
        autoAcceptJoins: { type: ['boolean', 'null'] },
        huddleClosedWorkdayHours: {
          type: ['number', 'null'],
          description:
            'Hours a closed Huddle workday still takes new posts: 48, 168, 336 or 720 (30 days)',
        },
      },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.delete', {
    description: 'Delete a team (admin only)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.getMembers', {
    description: 'Get team members with resolved user details',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.invite', {
    description: 'Invite a user to a team by email',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, email: { type: 'string' } },
      required: ['teamId', 'email'],
    },
  });

  Wormhole.expose('teams.getInvitation', {
    description: 'Get a team invitation preview',
    inputSchema: {
      type: 'object',
      properties: { token: { type: 'string' } },
      required: ['token'],
    },
  });

  Wormhole.expose('teams.acceptInvite', {
    description: 'Accept a team invitation',
    inputSchema: {
      type: 'object',
      properties: { token: { type: 'string' } },
      required: ['token'],
    },
  });

  Wormhole.expose('teams.revokeInvite', {
    description: 'Revoke a pending team invitation',
    inputSchema: {
      type: 'object',
      properties: { invitationId: { type: 'string' } },
      required: ['invitationId'],
    },
  });

  Wormhole.expose('teams.getPendingInvitations', {
    description: 'List email invitations sent for a team (team admin or org owner only)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.removeMember', {
    description: 'Remove a member from a team (admin only)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' }, userId: { type: 'string' } },
      required: ['teamId', 'userId'],
    },
  });

  Wormhole.expose('teams.setRole', {
    description: "Set a member's role to admin or member (admin only)",
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        userId: { type: 'string' },
        role: { type: 'string', enum: ['admin', 'member'] },
      },
      required: ['teamId', 'userId', 'role'],
    },
  });

  Wormhole.expose('teams.setMemberPassword', {
    description: 'Admin-forced password reset for a team member',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        userId: { type: 'string' },
        newPassword: { type: 'string' },
      },
      required: ['teamId', 'userId', 'newPassword'],
    },
  });

  // ── Team Join Requests ────────────────────────────────────────────────────

  Wormhole.expose('teams.getPendingJoinRequests', {
    description: 'List pending join requests for a team (admin only)',
    inputSchema: {
      type: 'object',
      properties: { teamId: { type: 'string' } },
      required: ['teamId'],
    },
  });

  Wormhole.expose('teams.approveJoinRequest', {
    description: 'Approve a team join request (admin only)',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' } },
      required: ['requestId'],
    },
  });

  Wormhole.expose('teams.declineJoinRequest', {
    description: 'Decline a team join request (admin only)',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' } },
      required: ['requestId'],
    },
  });

  Wormhole.expose('teams.getJoinRequestPreview', {
    description: 'Get join request preview from a notification (for notification action)',
    inputSchema: {
      type: 'object',
      properties: { notificationId: { type: 'string' } },
      required: ['notificationId'],
    },
  });

  Wormhole.expose('teams.respondToJoinRequest', {
    description: 'Approve or decline a join request from a notification',
    inputSchema: {
      type: 'object',
      properties: {
        notificationId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'decline'] },
      },
      required: ['notificationId', 'action'],
    },
  });

  // ── Users/Profiles ─────────────────────────────────────────────────────────

  Wormhole.expose('users.get', {
    description: 'Get public profile by user ID',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string' } },
      required: ['userId'],
    },
  });

  Wormhole.expose('users.getByUsername', {
    description: 'Get public profile by username',
    inputSchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
  });

  Wormhole.expose('users.batchGet', {
    description: 'Batch public profile lookup by ID array (cap 200)',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } },
      required: ['ids'],
    },
  });

  Wormhole.expose('users.updateProfile', {
    description: 'Update current user profile (name, bio, website, reportsToUserId)',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        bio: { type: 'string' },
        website: { type: 'string' },
        reportsToUserId: { type: ['string', 'null'] },
      },
    },
  });

  Wormhole.expose('users.checkUsername', {
    description: 'Check username availability',
    inputSchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
  });

  Wormhole.expose('users.claimUsername', {
    description: 'Claim a canonical username (one-time, immutable)',
    inputSchema: {
      type: 'object',
      properties: { username: { type: 'string' } },
      required: ['username'],
    },
  });

  Wormhole.expose('users.markReleaseNotesSeen', {
    description: 'Record the newest release note this user has read',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string' } },
      required: ['version'],
    },
  });

  Wormhole.expose('users.markNativeAppSeen', {
    description: 'Record that this user just opened the native app',
    inputSchema: {
      type: 'object',
      properties: { platform: { type: 'string', enum: ['ios', 'android'] } },
      required: ['platform'],
    },
  });

  // ── Organizations ─────────────────────────────────────────────────────────

  Wormhole.expose('orgs.list', {
    description: 'List organizations accessible to the caller',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('orgs.checkSlug', {
    description: 'Check org slug availability',
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string' }, excludeId: { type: 'string' } },
      required: ['slug'],
    },
  });
  Wormhole.expose('orgs.create', {
    description: 'Create organization under enterprise',
    inputSchema: {
      type: 'object',
      properties: {
        enterpriseId: { type: 'string' },
        name: { type: 'string' },
        slug: { type: 'string' },
        allowAutoJoin: { type: 'boolean' },
      },
      required: ['enterpriseId', 'name'],
    },
  });
  Wormhole.expose('orgs.get', {
    description: 'Get organization details',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('orgs.update', {
    description: 'Update organization (name, slug, settings)',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        name: { type: 'string' },
        slug: { type: 'string' },
        allowAutoJoin: { type: 'boolean' },
      },
      required: ['orgId'],
    },
  });
  Wormhole.expose('orgs.updateSettings', {
    description:
      'Update org settings and locks. Setting values: true/false, or null to reset to inherited. Locks: true to lock, false/null to unlock. allowAutoJoin alone is still accepted',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        allowAutoJoin: { type: 'boolean' },
        settings: { type: 'object', additionalProperties: { type: ['boolean', 'null'] } },
        locks: { type: 'object', additionalProperties: { type: ['boolean', 'null'] } },
      },
      required: ['orgId'],
    },
  });
  Wormhole.expose('orgs.setTicketPrefix', {
    description:
      'Set the prefix tickets in the organization are shown with, e.g. TH for TH-12 (org owners only)',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, ticketPrefix: { type: 'string' } },
      required: ['orgId', 'ticketPrefix'],
    },
  });
  Wormhole.expose('orgs.setSourcePrefixes', {
    description:
      'Name the servers outside issues live on, so an issue there shows as PREFIX-123 (org owners only). Replaces the whole list',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        sourcePrefixes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              host: { type: 'string' },
              prefix: { type: 'string' },
              rounding: {
                type: 'string',
                enum: ['exact', 'up5', 'up10', 'up15'],
                description: "How the server's time entries are rounded; exact when left out",
              },
            },
            required: ['host', 'prefix'],
          },
        },
      },
      required: ['orgId', 'sourcePrefixes'],
    },
  });
  Wormhole.expose('repoLinks.list', {
    description:
      "The organization's GitHub repositories linked to its teams, and its teams (org owners only)",
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('repoLinks.available', {
    description:
      'GitHub repositories the caller may link: the GitHub App is installed on them and the caller can read them (org owners only)',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('repoLinks.create', {
    description:
      "Link a GitHub repository to one of the organization's teams, so its open issues become that team's tickets (org owners only)",
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        teamId: { type: 'string' },
        repoId: { type: 'number', description: 'GitHub repository id' },
        confirmed: {
          type: 'boolean',
          description:
            "Must be true: everyone with access to the team's tickets will see the repository's issue titles, numbers and links, even if they can't open the repository on GitHub",
        },
        warnedPrivate: {
          type: 'boolean',
          description:
            'Whether the warning the owner confirmed was the private-repository one. Without it, a private repository is held until an owner confirms sharing it.',
        },
      },
      required: ['orgId', 'teamId', 'repoId', 'confirmed'],
    },
  });
  Wormhole.expose('repoLinks.confirmPrivate', {
    description:
      'Resume syncing a linked GitHub repository that became private, once an org owner who can read it confirms its team may see its issues (org owners only)',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        linkId: { type: 'string' },
        confirmed: {
          type: 'boolean',
          description:
            "Must be true: everyone with access to the team's tickets will see the now-private repository's issue titles, numbers and links",
        },
      },
      required: ['orgId', 'linkId', 'confirmed'],
    },
  });
  Wormhole.expose('repoLinks.remove', {
    description:
      "Unlink a GitHub repository from its team; removeDetails also clears its tickets' titles, repository and address, leaving each its issue number (org owners only)",
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        linkId: { type: 'string' },
        removeDetails: { type: 'boolean' },
      },
      required: ['orgId', 'linkId', 'removeDetails'],
    },
  });
  Wormhole.expose('repoLinks.syncNow', {
    description: 'Sync a linked GitHub repository with its team now (org owners only)',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, linkId: { type: 'string' } },
      required: ['orgId', 'linkId'],
    },
  });
  Wormhole.expose('orgs.join', {
    description: 'Join organization (if auto-join enabled)',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('orgs.listMembers', {
    description: 'List org members (manage permission)',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('orgs.listUsers', {
    description: 'List org users (accessible)',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('orgs.searchUsers', {
    description: 'Search users to add to org',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, q: { type: 'string' } },
      required: ['orgId'],
    },
  });
  Wormhole.expose('orgs.setMemberRole', {
    description: 'Set org member role',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        userId: { type: 'string' },
        role: { type: 'string', enum: ['owner', 'admin', 'member'] },
      },
      required: ['orgId', 'userId', 'role'],
    },
  });
  Wormhole.expose('orgs.removeMember', {
    description: 'Remove org member',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, userId: { type: 'string' } },
      required: ['orgId', 'userId'],
    },
  });
  Wormhole.expose('orgs.invite', {
    description: 'Invite a user to an organization by email',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, email: { type: 'string' } },
      required: ['orgId', 'email'],
    },
  });
  Wormhole.expose('orgs.getInvitation', {
    description: 'Get an organization invitation preview',
    inputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
  });
  Wormhole.expose('orgs.acceptInvite', {
    description: 'Accept an organization invitation',
    inputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
  });
  Wormhole.expose('orgs.getPendingInvitations', {
    description: 'List email invitations sent for an organization (manage permission)',
    inputSchema: { type: 'object', properties: { orgId: { type: 'string' } }, required: ['orgId'] },
  });
  Wormhole.expose('orgs.revokeInvite', {
    description: 'Revoke a pending organization invitation',
    inputSchema: {
      type: 'object',
      properties: { invitationId: { type: 'string' } },
      required: ['invitationId'],
    },
  });
  Wormhole.expose('orgs.updateMemberReportsTo', {
    description: 'Update org member reports-to',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        userId: { type: 'string' },
        reportsToUserId: { type: ['string', 'null'] },
      },
      required: ['orgId', 'userId'],
    },
  });
  Wormhole.expose('orgs.updateReportsTo', {
    description: 'Update user reports-to (default org admin)',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string' }, reportsToUserId: { type: ['string', 'null'] } },
      required: ['userId'],
    },
  });
  Wormhole.expose('orgs.adminGet', {
    description: 'Get default org admin metadata',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('orgs.adminUpdate', {
    description: 'Update default org name (admin)',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  });
  Wormhole.expose('orgs.adminListUsers', {
    description: 'List users with default org roles (admin)',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('orgs.adminSetUserRole', {
    description: 'Set default org role for user (admin)',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        role: { type: 'string', enum: ['owner', 'admin', 'member'] },
      },
      required: ['userId', 'role'],
    },
  });
  Wormhole.expose('orgs.publicGet', {
    description: 'Get default org metadata (all users)',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('orgs.publicListUsers', {
    description: 'List users with default org roles (all users)',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('orgs.blockMember', {
    description: 'Block org member (manage permission)',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string' },
        targetUserId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['orgId', 'targetUserId'],
    },
  });
  Wormhole.expose('orgs.unblockMember', {
    description: 'Unblock org member (manage permission)',
    inputSchema: {
      type: 'object',
      properties: { orgId: { type: 'string' }, targetUserId: { type: 'string' } },
      required: ['orgId', 'targetUserId'],
    },
  });

  // ── Usage analytics ───────────────────────────────────────────────────────

  Wormhole.expose('usage.orgUsage', {
    description:
      'Per-member TimeHuddle usage and cadence for the organizations the caller owns or administers (owner/admin)',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: {
          type: 'string',
          description:
            'Limit to one organization; omit to report across all the caller administers',
        },
        periodDays: { type: 'number', enum: [1, 7, 14, 30], description: 'Days the counts cover' },
        timezone: { type: 'string', description: 'IANA timezone the day buckets are cut on' },
      },
    },
  });

  // ── Enterprises ───────────────────────────────────────────────────────────

  Wormhole.expose('enterprises.list', {
    description: 'List enterprises for the caller',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('enterprises.create', {
    description: 'Create enterprise',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, slug: { type: 'string' } },
      required: ['name'],
    },
  });
  Wormhole.expose('enterprises.get', {
    description: 'Get enterprise details',
    inputSchema: {
      type: 'object',
      properties: { enterpriseId: { type: 'string' } },
      required: ['enterpriseId'],
    },
  });
  Wormhole.expose('enterprises.updateSettings', {
    description:
      'Update enterprise settings and locks (owner/admin only). Setting values: true/false, or null to reset. Locks: true to lock, false/null to unlock',
    inputSchema: {
      type: 'object',
      properties: {
        enterpriseId: { type: 'string' },
        settings: { type: 'object', additionalProperties: { type: ['boolean', 'null'] } },
        locks: { type: 'object', additionalProperties: { type: ['boolean', 'null'] } },
      },
      required: ['enterpriseId'],
    },
  });
  Wormhole.expose('enterprises.updateName', {
    description: 'Update enterprise name',
    inputSchema: {
      type: 'object',
      properties: { enterpriseId: { type: 'string' }, name: { type: 'string' } },
      required: ['enterpriseId', 'name'],
    },
  });
  Wormhole.expose('enterprises.searchUsers', {
    description: 'Search users for enterprise',
    inputSchema: {
      type: 'object',
      properties: { enterpriseId: { type: 'string' }, q: { type: 'string' } },
      required: ['enterpriseId'],
    },
  });
  Wormhole.expose('enterprises.setMemberRole', {
    description: 'Set enterprise member role (owner only)',
    inputSchema: {
      type: 'object',
      properties: {
        enterpriseId: { type: 'string' },
        userId: { type: 'string' },
        role: { type: 'string', enum: ['owner', 'admin'] },
      },
      required: ['enterpriseId', 'userId', 'role'],
    },
  });
  Wormhole.expose('enterprises.removeMember', {
    description: 'Remove enterprise member (owner only)',
    inputSchema: {
      type: 'object',
      properties: { enterpriseId: { type: 'string' }, userId: { type: 'string' } },
      required: ['enterpriseId', 'userId'],
    },
  });
  Wormhole.expose('enterprises.takeOwnership', {
    description: 'Complete initial installation and take ownership',
    inputSchema: { type: 'object', properties: {} },
  });

  Wormhole.expose('enterprise.installStatus', {
    description: 'Check enterprise installation status',
    inputSchema: { type: 'object', properties: {} },
  });

  // ── Personal Access Tokens ────────────────────────────────────────────────

  Wormhole.expose('tokens.list', {
    description: 'List personal access tokens',
    inputSchema: { type: 'object', properties: {} },
  });
  Wormhole.expose('tokens.create', {
    description: 'Create a personal access token',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  });
  Wormhole.expose('tokens.revoke', {
    description: 'Revoke a personal access token',
    inputSchema: {
      type: 'object',
      properties: { tokenId: { type: 'string' } },
      required: ['tokenId'],
    },
  });

  // ── Attachments ────────────────────────────────────────────────────────────

  Wormhole.expose('attachments.list', {
    description: 'List attachments for an entity',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['clock', 'ticket', 'redmine'] },
        id: { type: 'string' },
      },
      required: ['kind', 'id'],
    },
  });
  Wormhole.expose('attachments.add', {
    description: 'Add attachment to an entity',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        type: { type: 'string', enum: ['video', 'image', 'link'] },
        title: { type: 'string' },
        attachedTo: {
          type: 'object',
          properties: { kind: { type: 'string' }, id: { type: 'string' } },
          required: ['kind', 'id'],
        },
      },
      required: ['url', 'type', 'attachedTo'],
    },
  });
  Wormhole.expose('attachments.remove', {
    description: 'Delete attachment (owner only)',
    inputSchema: {
      type: 'object',
      properties: { attachmentId: { type: 'string' } },
      required: ['attachmentId'],
    },
  });

  // ── Media CRUD ────────────────────────────────────────────────────────────

  Wormhole.expose('media.list', {
    description:
      'List your media library items. Gallery pages contain standalone images and videos.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer' },
        gallery: { type: 'boolean' },
        beforeId: { type: 'string', description: 'The nextBeforeId from a previous gallery page.' },
      },
    },
  });
  Wormhole.expose('media.listForUser', {
    description: 'List media for a user profile',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string' }, limit: { type: 'integer' } },
      required: ['userId'],
    },
  });
  Wormhole.expose('media.update', {
    description: 'Update media metadata (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        mediaId: { type: 'string' },
        title: { type: 'string' },
        caption: { type: 'string' },
        altText: { type: 'string' },
      },
      required: ['mediaId'],
    },
  });
  Wormhole.expose('videos.publicInfo', {
    description:
      "A video's name and date for its watch page, to anyone with its link; its author to someone signed in",
    inputSchema: {
      type: 'object',
      properties: { videoId: { type: 'string' } },
      required: ['videoId'],
    },
  });
  Wormhole.expose('videos.rename', {
    description: 'Name one of your own videos (empty clears it); shown wherever it appears',
    inputSchema: {
      type: 'object',
      properties: { videoId: { type: 'string' }, name: { type: 'string' } },
      required: ['videoId', 'name'],
    },
  });
  Wormhole.expose('media.remove', {
    description: 'Delete media item + files (owner)',
    inputSchema: {
      type: 'object',
      properties: { mediaId: { type: 'string' } },
      required: ['mediaId'],
    },
  });

  Wormhole.expose('media.discardUpload', {
    description:
      "Take back an upload the caller didn't send (removed from a composer): a photo or document by mediaId, a video by videoid. Deleted after a grace period unless a post uses it.",
    inputSchema: {
      type: 'object',
      properties: { mediaId: { type: 'string' }, videoid: { type: 'string' } },
    },
  });

  // ── PulseVault ────────────────────────────────────────────────────────────

  Wormhole.expose('pulsevault.reserve', {
    description: 'Reserve a Pulse upload: a videoid and a link token carrying where the video goes',
    inputSchema: {
      type: 'object',
      properties: {
        destination: {
          type: 'object',
          description: 'Where the finished video lands (see pulse-destinations.js)',
          properties: {
            kind: { type: 'string', enum: PULSE_DESTINATION_KINDS },
            id: {
              type: 'string',
              description:
                'The ticket, Redmine issue, clock session or timesheet change request id, for those kinds',
            },
            teamId: {
              type: 'string',
              description: 'The team to post to, for huddle and clock-plan',
            },
            clockEventId: {
              type: 'string',
              description: 'The session to wrap up, for clock-wrapup',
            },
            postDate: {
              type: 'string',
              description:
                "The poster's calendar date (YYYY-MM-DD), for clock-plan and clock-wrapup",
            },
          },
          required: ['kind'],
        },
      },
      required: ['destination'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        videoid: { type: 'string' },
        uploadToken: { type: 'string' },
        ref: {
          type: 'string',
          description: "The place's key, also signed into uploadToken (kinds that are a place)",
        },
        label: {
          type: 'string',
          description: 'What Pulse calls the place (kinds that are a place)',
        },
        name: {
          type: 'string',
          description: 'What Pulse calls a new recording made from the link (some kinds)',
        },
      },
    },
  });

  Wormhole.expose('pulsevault.getVideo', {
    description: 'Get a single video from the media library by its artifactId',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'The artifact/video UUID' },
      },
      required: ['artifactId'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string' },
        mediaId: { type: 'string' },
        url: { type: 'string', description: 'Playback URL at /pulsevault/artifacts/:artifactId' },
        title: { type: 'string' },
        mimeType: { type: 'string' },
        size: { type: 'integer' },
        thumbnail: { type: 'string' },
        uploadedAt: { type: 'string', format: 'date-time' },
      },
    },
  });

  Wormhole.expose('pulsevault.listVideos', {
    description: 'List videos from the media library for the calling user',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Max results (default 50)',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        videos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              artifactId: { type: 'string' },
              mediaId: { type: 'string' },
              url: { type: 'string' },
              title: { type: 'string' },
              mimeType: { type: 'string' },
              size: { type: 'integer' },
              thumbnail: { type: 'string' },
              uploadedAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  });

  // Agenda foundation: defines clock jobs against the shared `agendajobs`
  // collection. Processor stays OFF unless METEOR_AGENDA_ENABLED=true, so it
  // won't compete with Fastify during coexistence (M1 flips it on).
  initAgenda().catch((err) => console.error('[agenda] init failed:', err));

  console.log('[timehuddle] meteor-backend up — REST /api, docs /api/docs, MCP /mcp');
});
