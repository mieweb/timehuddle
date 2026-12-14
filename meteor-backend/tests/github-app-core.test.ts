/** Signing in to GitHub as TimeHuddle's GitHub App (#939). */
import { createVerify, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  appJwt,
  installUrlFor,
  installationShutOut,
  privateKeyFrom,
} from '../server/github-app-core';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const part = (jwt: string, index: number) =>
  JSON.parse(Buffer.from(jwt.split('.')[index], 'base64url').toString('utf8'));

describe("the app's token", () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const jwt = appJwt({ appId: 123, key: privateKey, now });

  it('is signed RS256 with the private key', () => {
    const [header, payload, signature] = jwt.split('.');
    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, signature, 'base64url');
    expect(valid).toBe(true);
    expect(part(jwt, 0)).toEqual({ alg: 'RS256', typ: 'JWT' });
  });

  it('names the app, starts a minute back and lasts under GitHub’s 10-minute limit', () => {
    const { iss, iat, exp } = part(jwt, 1);
    expect(iss).toBe('123');
    expect(iat).toBe(now / 1000 - 60);
    expect(exp - now / 1000).toBeLessThanOrEqual(600);
    expect(exp).toBeGreaterThan(now / 1000);
  });
});

describe('the private key setting', () => {
  it('takes the PEM as it is, with escaped line breaks, or base64-encoded', () => {
    expect(privateKeyFrom(privateKey)).toBe(privateKey.trim());
    expect(privateKeyFrom(privateKey.replace(/\n/g, '\\n'))).toBe(privateKey.trim());
    expect(privateKeyFrom(Buffer.from(privateKey).toString('base64'))).toBe(privateKey.trim());
  });

  it('is nothing when unset', () => {
    expect(privateKeyFrom(undefined)).toBeNull();
    expect(privateKeyFrom('  ')).toBeNull();
  });
});

describe('where the app is installed from', () => {
  it('is its page on GitHub, only for a plain slug', () => {
    expect(installUrlFor('timehuddle-dev')).toBe(
      'https://github.com/apps/timehuddle-dev/installations/new',
    );
    expect(installUrlFor('')).toBeNull();
    expect(installUrlFor('../x')).toBeNull();
  });
});

describe('an installation that shuts the app out', () => {
  it('counts suspended or removed installations as having nothing', () => {
    for (const status of [401, 403, 404]) {
      expect(installationShutOut({ status, rateLimited: false })).toBe(true);
    }
  });

  it('still fails on a rate limit or any other error', () => {
    expect(installationShutOut({ status: 403, rateLimited: true })).toBe(false);
    expect(installationShutOut({ status: 500, rateLimited: false })).toBe(false);
    expect(installationShutOut(new Error('network down'))).toBe(false);
  });
});
