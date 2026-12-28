// A kernel-owned lease survives config reloads and disappears automatically on a crash.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const marker = 'timehuddle-worktree-runtime-v1';
const roles = ['web', 'server'];
// Vite may import the helper from several worktrees in one Node process.
const heldPorts = (globalThis[Symbol.for(marker)] ??= new Set());

async function identity(root, role) {
  if (!roles.includes(role)) throw new Error(`Unknown runtime role: ${role}`);
  const folder = await realpath(root);
  const key = createHash('sha256').update(`${folder}\0${role}`).digest('hex');
  return { root: folder, role, key };
}

// Outside branch-dev's 12000–35999 allocation. A handshake distinguishes hash
// collisions and unrelated listeners, so neither can claim another folder's lease.
function lockPorts({ key }) {
  const first = Number.parseInt(key.slice(0, 8), 16) % 10000;
  return Array.from({ length: 128 }, (_, index) => 38000 + ((first + index * 137) % 10000));
}

async function command(file, args) {
  try {
    // macOS can block on unrelated network mounts while inspecting local sockets and cwd.
    if (file === 'lsof' && process.platform === 'darwin') args = ['-b', '-w', ...args];
    return (await exec(file, args, { maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch (error) {
    if (file === 'lsof' && error.code === 1) return error.stdout ?? '';
    if (error.code === 'ENOENT')
      throw new Error(`${file} is required to inspect local worktree runtimes.`);
    throw error;
  }
}

async function snapshot() {
  let sockets, processes;
  try {
    [sockets, processes] = await Promise.all([
      command('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']),
      command('ps', ['-ww', '-axo', 'pid=,ppid=,command=']),
    ]);
  } catch {
    // Minimal CI images/Windows still get the kernel-owned cooperative lease.
    // Legacy listener attribution needs the optional POSIX inspection tools.
    return { commands: new Map(), parents: new Map(), listeners: [], inspectionAvailable: false };
  }
  const commands = new Map(),
    parents = new Map();
  for (const line of processes.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    commands.set(Number(match[1]), match[3]);
    parents.set(Number(match[1]), Number(match[2]));
  }
  const listeners = [];
  let pid;
  for (const line of sockets.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    const address = line.startsWith('n') && /^(.*):(\d+)$/.exec(line.slice(1));
    if (address && pid)
      listeners.push({ pid, port: Number(address[2]), host: address[1].replace(/^\[|\]$/g, '') });
  }
  return { commands, parents, listeners, inspectionAvailable: true };
}

function handshake(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let text = '';
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250, () => finish(null));
    socket.on('error', () => finish(null));
    socket.on('data', (data) => {
      text += data;
      if (text.length > 4096) return finish(null);
      if (!text.includes('\n')) return;
      try {
        const value = JSON.parse(text.split('\n')[0]);
        finish(value.marker === marker ? { ...value, controlPort: port } : null);
      } catch {
        finish(null);
      }
    });
    socket.on('end', () => finish(null));
  });
}

async function guardsFor(target, state) {
  const candidates = new Set(
    roles.flatMap((role) => {
      const key = createHash('sha256').update(`${target.root}\0${role}`).digest('hex');
      return lockPorts({ key });
    }),
  );
  // A colliding guard can displace this lease beyond the first slot, even if
  // that earlier guard has since exited. Probe every candidate when inspection
  // is unavailable; a verified guard supplies its PID, never an inferred app port.
  const ports = state.inspectionAvailable
    ? [...new Set(state.listeners.map(({ port }) => port))].filter((port) => candidates.has(port))
    : lockPorts(target);
  return (await Promise.all(ports.map(handshake))).filter(Boolean);
}

function matches(commandLine, role) {
  return role === 'server'
    ? /[/\\]meteor-tool[/\\]|(?:^|[\s/\\])meteor(?:\s|$)/.test(commandLine)
    : /(?:^|[\s/\\])(?:vite(?:\.[cm]?js)?|serve-frontend\.mjs)(?:\s|$)/.test(commandLine);
}

async function cwdOf(pid) {
  const output = await command('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
  const folder = output
    .split('\n')
    .find((line) => line.startsWith('n'))
    ?.slice(1);
  return folder ? realpath(folder).catch(() => null) : null;
}

function descendsFrom(pid, ancestor, parents) {
  const seen = new Set();
  while (pid && !seen.has(pid)) {
    if (pid === ancestor) return true;
    seen.add(pid);
    pid = parents.get(pid);
  }
  return false;
}

async function list(target, { excludePid, ignoreGuardPid } = {}) {
  const state = await snapshot();
  const guards = await guardsFor(target, state);
  const controlPorts = new Set(
    guards.flatMap(({ controlPort, controlPorts = [] }) => [controlPort, ...controlPorts]),
  );
  const expectedCwd =
    target.role === 'server' ? path.join(target.root, 'meteor-backend') : target.root;
  const listeners = state.listeners.filter(({ port }) => !controlPorts.has(port));
  const pids = [...new Set(listeners.map(({ pid }) => pid))];
  const runtimes = [];
  for (const pid of pids) {
    const commandLine = state.commands.get(pid) ?? '';
    if (pid === excludePid || !matches(commandLine, target.role)) continue;
    const cwd = await cwdOf(pid);
    if (cwd !== expectedCwd) continue;
    const listener = listeners
      .filter((item) => item.pid === pid)
      .sort((a, b) => a.port - b.port)[0];
    runtimes.push({ ...listener, role: target.role, cwd, command: commandLine });
  }
  for (const guard of guards.filter(
    (item) => item.key === target.key && item.pid !== ignoreGuardPid,
  )) {
    if (runtimes.some(({ pid }) => descendsFrom(pid, guard.pid, state.parents))) continue;
    const listener = listeners
      .filter(
        ({ pid }) =>
          pid === guard.pid ||
          (descendsFrom(pid, guard.pid, state.parents) &&
            matches(state.commands.get(pid) ?? '', target.role)),
      )
      .sort((a, b) => a.port - b.port)[0];
    runtimes.push({
      pid: listener?.pid ?? guard.pid,
      port: listener?.port ?? null,
      host: listener?.host ?? null,
      role: target.role,
      cwd: expectedCwd,
    });
  }
  return runtimes.sort((a, b) => (a.port ?? Infinity) - (b.port ?? Infinity));
}

async function find(target, options) {
  return (await list(target, options))[0] ?? null;
}

function conflict(target, runtime) {
  const where = runtime.port === null ? 'is starting' : `is listening on port ${runtime.port}`;
  const error = new Error(
    `${target.role} for ${target.root} ${where} (PID ${runtime.pid}). Stop that runtime before launching another.`,
  );
  error.code = 'WORKTREE_RUNTIME_ACTIVE';
  error.runtime = runtime;
  return error;
}

/** Read-only status. A lease with no application listener reports port/host null. */
export async function findExistingRuntime(root, role) {
  return find(await identity(root, role));
}

/** All matching application runtimes, deduplicated from their cooperative guards. */
export async function listExistingRuntimes(root, role) {
  return list(await identity(root, role));
}

/** Acquire before startup; keep the returned idempotent async release until shutdown. */
export async function acquireRuntime(root, role) {
  const target = await identity(root, role);
  const existing = await find(target, { excludePid: process.pid });
  if (existing) throw conflict(target, existing);
  for (const port of lockPorts(target)) {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end(
        `${JSON.stringify({ marker, key: target.key, pid: process.pid, root: target.root, role, controlPorts: [...heldPorts] })}\n`,
      );
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
      });
    } catch (error) {
      server.close();
      if (error.code !== 'EADDRINUSE') throw error;
      const owner = await handshake(port);
      if (!owner) {
        const ambiguous = new Error(
          'The local runtime lease is occupied but did not identify its owner; refusing another launch. Inspect the existing process and retry.',
        );
        ambiguous.code = 'WORKTREE_RUNTIME_LEASE_BUSY';
        throw ambiguous;
      }
      if (owner?.key === target.key) {
        const runtime = await find(target, { excludePid: process.pid });
        throw conflict(
          target,
          runtime ?? { pid: owner.pid, port: null, host: null, role, cwd: target.root },
        );
      }
      continue;
    }
    heldPorts.add(port);
    let released;
    const release = () =>
      (released ??= new Promise((resolve, reject) => {
        server.close((error) => {
          heldPorts.delete(port);
          error ? reject(error) : resolve();
        });
      }));
    try {
      const raced = await find(target, { excludePid: process.pid, ignoreGuardPid: process.pid });
      if (raced) throw conflict(target, raced);
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }
  throw new Error(`No local runtime lease slots are available for ${target.root}.`);
}
