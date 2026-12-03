import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireRuntime } from './worktree-runtime.mjs';

const script = fileURLToPath(import.meta.url);

/** @returns {import('vite').Plugin} */
export function worktreeRuntimePlugin() {
  const closing = new Set();
  const attach = (server, strictPort) => {
    if (process.env.TIMEHUDDLE_WEB_LEASE_PID === String(process.pid)) return;
    const http = server.httpServer;
    if (!http) return;
    let pending;
    let release;
    let closed = false;
    let cleanupPromise;
    const cleanup = () => {
      closed = true;
      cleanupPromise ??= (async () => {
        await pending?.catch(() => {});
        await release?.();
      })();
      closing.add(cleanupPromise);
      void cleanupPromise.finally(() => closing.delete(cleanupPromise)).catch(() => {});
      return cleanupPromise;
    };
    const listen = http.listen;
    const reportCleanup = () => {
      void cleanup().catch((error) => server.config.logger.error(error.message));
    };
    http.on('error', (error) => {
      // Vite retries another port in this case; it remains the same runtime.
      if (!http.listening && (error.code !== 'EADDRINUSE' || strictPort)) reportCleanup();
    });
    http.once('close', reportCleanup);
    http.listen = function (...args) {
      pending ??= acquireRuntime(server.config.root, 'web').then((ownedRelease) => {
        release = ownedRelease;
      });
      void pending
        .then(() => {
          if (closed) throw new Error('Vite server closed before startup.');
          return listen.apply(this, args);
        })
        .catch(async (error) => {
          await cleanup();
          // A runtime conflict must fail startup, not trigger Vite's busy-port retry.
          const failure = new Error(error.message, { cause: error });
          failure.code = 'TIMEHUDDLE_RUNTIME_GUARD';
          this.emit('error', failure);
        });
      return this;
    };
  };
  return {
    name: 'timehuddle-worktree-runtime',
    apply: 'serve',
    configureServer(server) {
      attach(server, server.config.server.strictPort);
    },
    configurePreviewServer(server) {
      attach(server, server.config.preview.strictPort);
    },
    closeServer: async () => {
      await Promise.all(closing);
    },
    closePreviewServer: async () => {
      await Promise.all(closing);
    },
  };
}

/** Run the normal Meteor development command while protecting its checkout. */
export async function runMeteorDev({
  root = path.resolve(path.dirname(script), '..'),
  args = [],
  env = process.env,
} = {}) {
  const release = await acquireRuntime(root, 'server');
  const childEnv = {
    ...env,
    TIMEHUDDLE_BUILD_ROOT: root,
    METEOR_AGENDA_ENABLED: env.METEOR_AGENDA_ENABLED || 'true',
    SMTP_HOST: env.SMTP_HOST || 'localhost',
    SMTP_PORT: env.SMTP_PORT || '1025',
    SMTP_SECURE: env.SMTP_SECURE || 'false',
    EMAIL_FROM: env.EMAIL_FROM || 'TimeHuddle <noreply@timehuddle.local>',
    APP_URL: env.APP_URL || 'http://localhost:3000',
    METEOR_PACKAGE_DIRS: '../vendor/meteor-wormhole/packages',
  };
  let child;
  const forward = (signal) => {
    if (!child?.pid) return;
    try {
      process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const handler = () => forward(signal);
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    child = spawn('meteor', ['run', '--port', env.PORT || '3100', ...args], {
      cwd: path.join(root, 'meteor-backend'),
      env: childEnv,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    await release();
  }
}

async function main() {
  try {
    if (process.argv[2] !== 'meteor') throw new Error('Expected meteor development command.');
    const result = await runMeteorDev({ args: process.argv.slice(3) });
    if (result.signal) process.kill(process.pid, result.signal);
    else process.exitCode = result.code ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] === script) void main();
