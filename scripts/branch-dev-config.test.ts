// @vitest-environment node
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { localHost, readWorktrees, resolveBranchConfig } from './branch-dev-config.mjs';

const temporaryDirectories: string[] = [];

function temporaryDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'timehuddle-branch-config-')));
  temporaryDirectories.push(directory);
  return directory;
}

function checkoutContext(branches = ['main', 'app-b', 'app-c']) {
  const directory = temporaryDirectory();
  const worktrees = new Map(
    branches.map((branch, index) => {
      const root = join(directory, `checkout-${index}`);
      mkdirSync(root);
      return [branch, root];
    }),
  );
  return { commonDir: join(directory, '.git'), worktrees, currentBranch: branches[0] };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('resolveBranchConfig', () => {
  it('defaults to one branch and preserves its identity, addresses and reservations', () => {
    const context = checkoutContext();
    const first = resolveBranchConfig(context, { host: '127.0.0.1' });
    const reservationDirectory = join(context.commonDir, 'timehuddle-dev', 'ports-v1');
    const reservations = readdirSync(reservationDirectory);

    expect(first.app.branch).toBe('main');
    expect(first.server.branch).toBe('main');
    expect(first.app.root).toBe(context.worktrees.get('main'));
    expect(first.server.root).toBe(first.app.root);
    expect(first.app.key).toBe(first.server.key);
    expect(first.app.stateDir).toBe(first.server.stateDir);
    expect(first.server.apiPort).toBe(first.app.webPort + 1);
    expect(first.server.mongoPort).toBe(first.app.webPort + 2);
    expect(first.app.webUrl).toBe(`http://127.0.0.1:${first.app.webPort}`);
    expect(first.server.apiUrl).toBe(`http://127.0.0.1:${first.server.apiPort}`);
    expect(first.app.scheme).toBe(`timehuddle-dev-${first.app.key}`);
    expect(first.app.bundleId).toBe(`com.mieweb.timehuddle.dev.${first.app.key}`);
    expect(reservations).toHaveLength(1);
    expect(resolveBranchConfig(context, { host: '127.0.0.1' })).toEqual(first);
    expect(readdirSync(reservationDirectory)).toEqual(reservations);
    expect(first.app.webPort).toBeGreaterThanOrEqual(1024);
    expect(first.server.mongoPort).toBeLessThanOrEqual(65535);
  });

  it('shares server A across B/C clients while isolating each app/server pairing', () => {
    const context = checkoutContext(['server-a', 'app-b', 'app-c']);
    const options = { host: '127.0.0.1', server: 'server-a' };
    const same = resolveBranchConfig(context, { ...options, app: 'server-a' });
    const bOnA = resolveBranchConfig(context, { ...options, app: 'app-b' });
    const cOnA = resolveBranchConfig(context, { ...options, app: 'app-c' });
    const bOnB = resolveBranchConfig(context, { host: '127.0.0.1', app: 'app-b' });

    expect(bOnA.server).toEqual(same.server);
    expect(cOnA.server).toEqual(same.server);
    expect(bOnA.app.root).toBe(context.worktrees.get('app-b'));
    expect(cOnA.app.root).toBe(context.worktrees.get('app-c'));
    expect(bOnA.server.root).toBe(context.worktrees.get('server-a'));
    for (const property of ['key', 'stateDir', 'webPort', 'scheme', 'bundleId'] as const) {
      expect(new Set([same, bOnA, cOnA, bOnB].map((c) => c.app[property])).size).toBe(4);
    }
    expect(bOnB.server.stateDir).not.toBe(same.server.stateDir);
    expect(bOnB.server.mongoPort).not.toBe(same.server.mongoPort);
    expect(bOnB.server.apiPort).not.toBe(same.server.apiPort);
    expect(resolveBranchConfig(context, { ...options, app: 'app-b' })).toEqual(bOnA);
  });

  it('distinguishes branch names whose normalized or truncated slugs collide', () => {
    const branches = [
      'feature/a-b',
      'feature-a-b',
      `feature/${'a'.repeat(40)}/one`,
      `feature/${'a'.repeat(40)}/two`,
    ];
    const context = checkoutContext(branches);
    const configs = branches.map((app) => resolveBranchConfig(context, { app, host: '127.0.0.1' }));

    expect(configs[0].app.key.replace(/-[^-]+$/, '')).toBe(
      configs[1].app.key.replace(/-[^-]+$/, ''),
    );
    expect(configs[2].app.key.replace(/-[^-]+$/, '')).toBe(
      configs[3].app.key.replace(/-[^-]+$/, ''),
    );
    expect(new Set(configs.map((c) => c.app.key)).size).toBe(branches.length);
    expect(new Set(configs.map((c) => c.server.mongoPort)).size).toBe(branches.length);
  });

  it('probes past another owner’s reserved slot and keeps the replacement stable', () => {
    const context = checkoutContext(['feature/probe']);
    const original = resolveBranchConfig(context, { host: '127.0.0.1' });
    const directory = join(context.commonDir, 'timehuddle-dev', 'ports-v1');
    const occupied = join(directory, readdirSync(directory)[0]);
    unlinkSync(occupied);
    symlinkSync('another-branch-owner', occupied);

    const replacement = resolveBranchConfig(context, { host: '127.0.0.1' });

    expect(replacement.app.webPort).not.toBe(original.app.webPort);
    expect(replacement.server.mongoPort).not.toBe(original.server.mongoPort);
    expect(replacement.app.key).toBe(original.app.key);
    expect(readlinkSync(occupied)).toBe('another-branch-owner');
    expect(readdirSync(directory)).toHaveLength(2);
    expect(resolveBranchConfig(context, { host: '127.0.0.1' })).toEqual(replacement);
    expect(readdirSync(directory)).toHaveLength(2);
  });

  it('refuses missing app and server worktrees', () => {
    const context = checkoutContext();
    expect(() => resolveBranchConfig(context, { app: 'missing', host: '127.0.0.1' })).toThrow(
      /Branch "missing" needs a checked-out Git worktree/,
    );
    expect(() => resolveBranchConfig(context, { server: 'missing', host: '127.0.0.1' })).toThrow(
      /Branch "missing" needs a checked-out Git worktree/,
    );
  });
});

describe('readWorktrees', () => {
  it('reads linked checkouts and requires an explicit app from a detached checkout', () => {
    const directory = temporaryDirectory();
    const repository = join(directory, 'main checkout');
    mkdirSync(repository);
    git(repository, 'init', '--initial-branch=main');
    git(
      repository,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    );
    const appCheckout = join(directory, 'linked app checkout');
    const detachedCheckout = join(directory, 'detached checkout');
    git(repository, 'worktree', 'add', '-b', 'feature/app', appCheckout);
    git(repository, 'worktree', 'add', '--detach', detachedCheckout);
    git(repository, 'branch', 'not-checked-out');
    const nested = join(appCheckout, 'nested');
    mkdirSync(nested);

    const linked = readWorktrees(nested);
    expect(linked.currentBranch).toBe('feature/app');
    expect(linked.commonDir).toBe(join(repository, '.git'));
    expect(linked.worktrees.get('main')).toBe(repository);
    expect(linked.worktrees.get('feature/app')).toBe(appCheckout);
    expect(linked.worktrees.has('not-checked-out')).toBe(false);

    const detached = readWorktrees(detachedCheckout);
    expect(detached.currentBranch).toBeUndefined();
    expect(() => resolveBranchConfig(detached, { host: '127.0.0.1' })).toThrow(/Detached checkout/);
    expect(resolveBranchConfig(detached, { app: 'feature/app', host: '127.0.0.1' }).app.root).toBe(
      appCheckout,
    );
    expect(() =>
      resolveBranchConfig(linked, { app: 'not-checked-out', host: '127.0.0.1' }),
    ).toThrow(/needs a checked-out Git worktree/);
  });
});

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    internal,
    family: 'IPv4',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: `${address}/24`,
  };
}

describe('localHost', () => {
  const interfaces = {
    lo0: [ipv4('127.0.0.1', true)],
    utun0: [ipv4('100.64.0.5')],
    en0: [ipv4('192.168.1.9')],
    eth0: [ipv4('10.0.0.7')],
  };

  it('prefers an active LAN interface over tunnels and loopback', () => {
    expect(localHost(undefined, interfaces)).toBe('192.168.1.9');
  });

  it('accepts loopback or an explicitly selected private address on this machine', () => {
    expect(localHost('127.0.0.1', {})).toBe('127.0.0.1');
    expect(localHost('10.0.0.7', interfaces)).toBe('10.0.0.7');
    expect(localHost('100.64.0.5', interfaces)).toBe('100.64.0.5');
  });

  it.each(['10.1.2.3', '172.31.0.2', '192.168.2.3', '169.254.2.3', '100.127.2.3'])(
    'allows private/dev address %s when assigned locally',
    (address) => expect(localHost(address, { en0: [ipv4(address)] })).toBe(address),
  );

  it.each([
    '192.168.1.99',
    '8.8.8.8',
    '172.32.0.1',
    '100.128.0.1',
    '192.168.1.999',
    'mac.local',
    '::1',
  ])('rejects unassigned or non-private host %s', (host) =>
    expect(() => localHost(host, interfaces)).toThrow(/private IPv4 address on this machine/),
  );

  it('falls back to loopback when no usable LAN address exists', () => {
    expect(localHost(undefined, {})).toBe('127.0.0.1');
    expect(localHost(undefined, { lo0: [ipv4('127.0.0.1', true)], en0: [ipv4('8.8.8.8')] })).toBe(
      '127.0.0.1',
    );
  });
});
