// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, preview, resolveConfig } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';

import { runMeteorDev, worktreeRuntimePlugin } from './dev-entrypoints.mjs';
import { acquireRuntime } from './worktree-runtime.mjs';

afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timehuddle-entrypoints-')));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@local',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  ]);
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'index.html'), '<html>temporary Vite fixture</html>');
  await writeFile(join(root, 'dist/index.html'), '<html>temporary preview fixture</html>');
  return root;
}

it('loads the repository config without acquiring a runtime for config-only commands', async () => {
  const root = await fixture();
  try {
    const config = await resolveConfig(
      { root, configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)) },
      'serve',
    );
    expect(config.plugins.some((plugin) => plugin.name === 'timehuddle-worktree-runtime')).toBe(
      true,
    );
    const release = await acquireRuntime(root, 'web');
    await release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

it('guards dev and preview, retains the guard across restart, and releases on close', async () => {
  const root = await fixture();
  let dev;
  let built;
  try {
    dev = await createServer({
      root,
      configFile: false,
      plugins: [worktreeRuntimePlugin()],
      server: { port: 0, host: '127.0.0.1', strictPort: true },
      logLevel: 'silent',
    });
    await dev.listen();
    await expect(acquireRuntime(root, 'web')).rejects.toThrow();
    await dev.restart();
    expect((await fetch(dev.resolvedUrls.local[0])).status).toBe(200);
    await expect(acquireRuntime(root, 'web')).rejects.toThrow();
    await dev.close();
    dev = undefined;
    built = await preview({
      root,
      configFile: false,
      plugins: [worktreeRuntimePlugin()],
      preview: { port: 0, host: '127.0.0.1', strictPort: true },
      logLevel: 'silent',
    });
    expect((await fetch(built.resolvedUrls.local[0])).status).toBe(200);
    await expect(acquireRuntime(root, 'web')).rejects.toThrow();
    await built.close();
    built = undefined;
    const release = await acquireRuntime(root, 'web');
    await release();
  } finally {
    await dev?.close();
    await built?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

it('releases a failed strict-port startup and preserves an outer same-process lease', async () => {
  const root = await fixture();
  const occupied = net.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  let dev;
  let outer;
  try {
    dev = await createServer({
      root,
      configFile: false,
      plugins: [worktreeRuntimePlugin()],
      server: {
        port: (occupied.address() as net.AddressInfo).port,
        host: '127.0.0.1',
        strictPort: true,
      },
      logLevel: 'silent',
    });
    await expect(dev.listen()).rejects.toThrow();
    await dev.close();
    dev = undefined;
    outer = await acquireRuntime(root, 'web');
    vi.stubEnv('TIMEHUDDLE_WEB_LEASE_PID', String(process.pid));
    dev = await createServer({
      root,
      configFile: false,
      plugins: [worktreeRuntimePlugin()],
      server: { port: 0, host: '127.0.0.1', strictPort: true },
      logLevel: 'silent',
    });
    await dev.listen();
    await dev.close();
    dev = undefined;
    await expect(acquireRuntime(root, 'web')).rejects.toThrow();
    await outer();
    outer = undefined;
    const release = await acquireRuntime(root, 'web');
    await release();
  } finally {
    await dev?.close();
    await outer?.();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

it('forwards Meteor arguments and environment, then releases its server lease', async () => {
  const root = await fixture();
  try {
    await mkdir(join(root, 'meteor-backend'));
    await mkdir(join(root, 'bin'));
    const capture = join(root, 'capture.json');
    const meteor = join(root, 'bin/meteor');
    await writeFile(
      meteor,
      '#!/usr/bin/env node\nrequire("fs").writeFileSync(process.env.CAPTURE, JSON.stringify({args:process.argv.slice(2), env:process.env, cwd:process.cwd()}));\n',
    );
    await chmod(meteor, 0o755);
    const result = await runMeteorDev({
      root,
      args: ['--settings', 'fixture settings.json'],
      env: {
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        PORT: '45123',
        SMTP_HOST: 'test-smtp',
        CAPTURE: capture,
      },
    });
    expect(result).toEqual({ code: 0, signal: null });
    const ran = JSON.parse(await readFile(capture, 'utf8'));
    expect(ran.args).toEqual(['run', '--port', '45123', '--settings', 'fixture settings.json']);
    expect(ran.cwd).toBe(join(root, 'meteor-backend'));
    expect(ran.env.TIMEHUDDLE_BUILD_ROOT).toBe(root);
    expect(ran.env.SMTP_HOST).toBe('test-smtp');
    expect(ran.env.METEOR_AGENDA_ENABLED).toBe('true');
    expect(ran.env.SMTP_PORT).toBe('1025');
    expect(ran.env.APP_URL).toBe('http://localhost:3000');
    const release = await acquireRuntime(root, 'server');
    await release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
