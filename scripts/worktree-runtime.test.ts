// @vitest-environment node
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { acquireRuntime, findExistingRuntime, listExistingRuntimes } from './worktree-runtime.mjs';

const moduleUrl = new URL('./worktree-runtime.mjs', import.meta.url).href;
let directory: string;
let releases: Array<() => Promise<void>> = [];
let children: ChildProcess[] = [];
const exec = promisify(execFile);

async function ownPorts() {
  const result = await exec('lsof', [
    '-a',
    '-p',
    String(process.pid),
    '-iTCP',
    '-sTCP:LISTEN',
    '-Fn',
  ]).catch((error) => {
    if (error.code === 1) return { stdout: error.stdout ?? '' };
    throw error;
  });
  return new Set<number>(
    result.stdout.split('\n').flatMap((line: string) => {
      const port = /^n.*:(\d+)$/.exec(line);
      return port ? [Number(port[1])] : [];
    }),
  );
}

beforeAll(async () => {
  directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'worktree-runtime-test-')));
});

async function stop(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  await exited;
}

afterEach(async () => {
  await Promise.all(releases.map((release) => release()));
  releases = [];
  await Promise.all(children.map((child) => stop(child)));
  children = [];
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function worktree() {
  const root = await mkdtemp(path.join(directory, 'checkout-'));
  await mkdir(path.join(root, 'meteor-backend'));
  return root;
}

async function childReady(script: string, cwd: string) {
  const child = spawn(process.execPath, [script], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  let output = '';
  child.stderr?.on('data', (chunk) => (output += chunk));
  return new Promise<{ child: ChildProcess; port: number }>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Fixture startup timed out: ${output}`)),
      10_000,
    );
    child.once('error', reject);
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(`Fixture exited before ready: ${output}`));
    });
    child.once('message', (message: { port: number }) => {
      clearTimeout(timer);
      resolve({ child, port: message.port });
    });
  });
}

async function listener(
  root: string,
  kind: 'vite' | 'meteor' | 'serve' | 'unrelated',
  guarded = false,
) {
  const name = {
    vite: 'vite.mjs',
    meteor: 'meteor-tool/index.mjs',
    serve: 'serve-frontend.mjs',
    unrelated: 'other-application.mjs',
  }[kind];
  const script = path.join(root, 'fixtures', name);
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(
    script,
    `
    import net from 'node:net';
    ${
      guarded
        ? `import {acquireRuntime} from ${JSON.stringify(moduleUrl)};
      await acquireRuntime(${JSON.stringify(root)}, 'web');`
        : ''
    }
    const server = net.createServer(socket => socket.end());
    server.listen(0, '127.0.0.1', () => process.send({port:server.address().port}));
  `,
  );
  return childReady(script, kind === 'meteor' ? path.join(root, 'meteor-backend') : root);
}

describe('physical worktree runtime ownership', () => {
  it('blocks aliases and duplicate launches while allowing another folder and role', async () => {
    const root = await worktree(),
      other = await worktree();
    const alias = path.join(directory, 'alias');
    await symlink(root, alias, 'dir');
    releases.push(await acquireRuntime(root, 'web'));
    await expect(acquireRuntime(alias, 'web')).rejects.toMatchObject({
      code: 'WORKTREE_RUNTIME_ACTIVE',
      runtime: { pid: process.pid, port: null, host: null },
    });
    releases.push(await acquireRuntime(root, 'server'));
    releases.push(await acquireRuntime(other, 'web'));
    expect(await findExistingRuntime(root, 'web')).toMatchObject({
      port: null,
      role: 'web',
      cwd: root,
    });
  }, 15_000);

  it('allows exactly one of two concurrent startup attempts and releases idempotently', async () => {
    const root = await worktree();
    const results = await Promise.allSettled([
      acquireRuntime(root, 'web'),
      acquireRuntime(root, 'web'),
    ]);
    const held = results.filter((result) => result.status === 'fulfilled');
    expect(held).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const release = (held[0] as PromiseFulfilledResult<() => Promise<void>>).value;
    releases.push(release);
    await Promise.all([release(), release()]);
    expect(await findExistingRuntime(root, 'web')).toBeNull();
    releases.push(await acquireRuntime(root, 'web'));
  }, 15_000);

  it('recovers automatically after the holding process is killed', async () => {
    const root = await worktree();
    const script = path.join(root, 'guard-child.mjs');
    await writeFile(
      script,
      `import {acquireRuntime} from ${JSON.stringify(moduleUrl)};
      await acquireRuntime(${JSON.stringify(root)}, 'web');process.send({port:0});`,
    );
    const { child } = await childReady(script, root);
    expect(await findExistingRuntime(root, 'web')).toMatchObject({ pid: child.pid, port: null });
    await expect(acquireRuntime(root, 'web')).rejects.toMatchObject({
      code: 'WORKTREE_RUNTIME_ACTIVE',
    });
    await stop(child, 'SIGKILL');
    releases.push(await acquireRuntime(root, 'web'));
  }, 15_000);

  it.each(['web', 'server'] as const)(
    'keeps cooperative %s status and exclusion working without optional POSIX inspection tools',
    async (role) => {
      const root = await worktree();
      const script = path.join(root, 'guard-without-tools.mjs');
      await writeFile(
        script,
        `import {acquireRuntime} from ${JSON.stringify(moduleUrl)};
        const release = await acquireRuntime(${JSON.stringify(root)}, ${JSON.stringify(role)});
        process.on('message', async () => {
          await release();
          process.send({released:true});
        });
        process.send({port:0});`,
      );
      const previousPath = process.env.PATH;
      try {
        process.env.PATH = directory;
        const { child } = await childReady(script, root);
        const runtime = {
          pid: child.pid,
          port: null,
          host: null,
          role,
          cwd: role === 'server' ? path.join(root, 'meteor-backend') : root,
        };
        expect(await listExistingRuntimes(root, role)).toEqual([runtime]);
        expect(await findExistingRuntime(root, role)).toEqual(runtime);
        await expect(acquireRuntime(root, role)).rejects.toMatchObject({
          code: 'WORKTREE_RUNTIME_ACTIVE',
          runtime,
        });

        const released = once(child, 'message');
        child.send('release');
        await released;
        expect(child.exitCode).toBeNull();
        expect(await listExistingRuntimes(root, role)).toEqual([]);
        expect(await findExistingRuntime(root, role)).toBeNull();
        releases.push(await acquireRuntime(root, role));
      } finally {
        process.env.PATH = previousPath;
      }
    },
    15_000,
  );

  it('refuses an ambiguous lease instead of admitting a second holder', async () => {
    const root = await worktree();
    const before = await ownPorts();
    const release = await acquireRuntime(root, 'web');
    releases.push(release);
    const controlPort = [...(await ownPorts())].find((port) => !before.has(port));
    expect(controlPort).toBeDefined();
    await release();
    const busy = net.createServer(() => {});
    await new Promise<void>((resolve) => busy.listen(controlPort, '127.0.0.1', resolve));
    try {
      await expect(acquireRuntime(root, 'web')).rejects.toMatchObject({
        code: 'WORKTREE_RUNTIME_LEASE_BUSY',
      });
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  }, 15_000);
});

describe('legacy listener attribution', () => {
  it('reports all Vite/serve listeners by real cwd, with their actual application ports', async () => {
    const root = await worktree();
    const first = await listener(root, 'vite');
    const second = await listener(root, 'serve');
    const found = await listExistingRuntimes(root, 'web');
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pid: first.child.pid,
          port: first.port,
          host: '127.0.0.1',
          cwd: root,
        }),
        expect.objectContaining({
          pid: second.child.pid,
          port: second.port,
          host: '127.0.0.1',
          cwd: root,
        }),
      ]),
    );
    expect(found).toHaveLength(2);
    await expect(acquireRuntime(root, 'web')).rejects.toMatchObject({
      code: 'WORKTREE_RUNTIME_ACTIVE',
    });
  }, 15_000);

  it('detects Meteor at the selected checkout backend, leaving unrelated folders and commands alone', async () => {
    const root = await worktree(),
      other = await worktree();
    const meteor = await listener(root, 'meteor');
    await listener(root, 'unrelated');
    await listener(other, 'vite');
    expect(await findExistingRuntime(root, 'server')).toMatchObject({
      pid: meteor.child.pid,
      port: meteor.port,
      role: 'server',
      cwd: path.join(root, 'meteor-backend'),
    });
    expect(await findExistingRuntime(root, 'web')).toBeNull();
    releases.push(await acquireRuntime(root, 'web'));
  }, 15_000);

  it('deduplicates a guarded Vite and never exposes its control socket as an app port', async () => {
    const root = await worktree();
    const app = await listener(root, 'vite', true);
    const found = await listExistingRuntimes(root, 'web');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ pid: app.child.pid, port: app.port, host: '127.0.0.1' });
  }, 15_000);
});
