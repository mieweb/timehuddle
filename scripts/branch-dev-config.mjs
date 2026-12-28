// All branch-local identities and addresses originate here. Release settings stay in Xcode/Capacitor.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

const PORT_BASE = 12000;
const PORT_SLOTS = 8000;
const PORTS_PER_SLOT = 3; // web, Meteor, loopback Mongo
const digest = (input) => createHash('sha256').update(input).digest('hex');
const bundlePrefix = 'com.mieweb.timehuddle.dev.';
const schemePrefix = 'timehuddle-dev-';

function nativeIdentity(key) {
  return { bundleId: bundlePrefix + key, scheme: schemePrefix + key };
}

export function assertBranchAppIdentity(app) {
  const expected = nativeIdentity(app.key);
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(app.key) ||
    app.bundleId !== expected.bundleId ||
    app.scheme !== expected.scheme
  ) {
    throw new Error(
      'The iOS build needs the bundle ID and URL scheme from the branch configuration.',
    );
  }
}

function identity(appBranch, serverBranch = appBranch) {
  const mixed = appBranch !== serverBranch;
  const label = mixed ? `${appBranch}-on-${serverBranch}` : appBranch;
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 28)
    .replace(/^-|-$/g, '');
  const hash = digest(JSON.stringify([appBranch, serverBranch]));
  return { key: `${slug || 'branch'}-${hash.slice(0, 10)}`, hash, label };
}

// Publishing an owner with symlink(2) is atomic across concurrent CLI invocations.
// Slot reservations survive 'down' so an existing phone install keeps its addresses.
function reservePortBlock(directory, { key, hash }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const first = Number.parseInt(hash.slice(0, 8), 16) % PORT_SLOTS;
  for (let offset = 0; offset < PORT_SLOTS; offset++) {
    const slot = (first + offset) % PORT_SLOTS;
    const claim = join(directory, String(slot));
    try {
      symlinkSync(key, claim);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (readlinkSync(claim) !== key) continue;
    }
    return PORT_BASE + slot * PORTS_PER_SLOT;
  }
  throw new Error('All local branch port reservations are occupied.');
}

function privateIPv4(ip) {
  return (
    isIPv4(ip) &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      ip,
    )
  );
}

export function localHost(explicit, interfaces = networkInterfaces()) {
  const available = Object.entries(interfaces)
    .sort(([a], [b]) => Number(/^(en|eth|wl)/.test(b)) - Number(/^(en|eth|wl)/.test(a)))
    .flatMap(([, addresses]) => addresses ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && privateIPv4(a.address))
    .map((a) => a.address);
  if (!explicit) return available[0] ?? '127.0.0.1';
  if (explicit === '127.0.0.1' || available.includes(explicit)) return explicit;
  throw new Error('--host must be a private IPv4 address on this machine or 127.0.0.1.');
}

export function readWorktrees(cwd) {
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  const commonDir = git('rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd();
  const currentRoot = git('rev-parse', '--show-toplevel').trimEnd();
  const worktrees = new Map();
  for (const record of git('worktree', 'list', '--porcelain', '-z').split('\0\0')) {
    const fields = record.split('\0');
    const root = fields.find((field) => field.startsWith('worktree '))?.slice(9);
    const branch = fields
      .find((field) => field.startsWith('branch refs/heads/'))
      ?.slice('branch refs/heads/'.length);
    if (root && branch && !fields.some((field) => field.startsWith('prunable')))
      worktrees.set(branch, root);
  }
  const currentBranch = [...worktrees].find(([, root]) => root === currentRoot)?.[0];
  return { commonDir, worktrees, currentBranch };
}

export function selectWorktrees({ worktrees, currentBranch }, { app, server } = {}) {
  const appBranch = app ?? currentBranch;
  const serverBranch = server ?? appBranch;
  function rootFor(branch) {
    if (!branch) throw new Error('Detached checkout: select a checked-out branch with --app.');
    const root = worktrees.get(branch);
    if (!root)
      throw new Error(
        `Branch "${branch}" needs a checked-out Git worktree. See git worktree list.`,
      );
    return root;
  }
  return {
    appBranch,
    serverBranch,
    appRoot: rootFor(appBranch),
    serverRoot: rootFor(serverBranch),
  };
}

export function resolveBranchConfig(git, options = {}) {
  const { appBranch, serverBranch, appRoot, serverRoot } = selectWorktrees(git, options);
  const lanHost = localHost(options.host);
  const directory = join(git.commonDir, 'timehuddle-dev');
  function settings(id) {
    const port = reservePortBlock(join(directory, 'ports-v1'), id);
    return { port, stateDir: join(directory, 'instances', id.key) };
  }
  const apiId = identity(serverBranch);
  const uiId = identity(appBranch, serverBranch);
  const api = settings(apiId);
  const ui = uiId.key === apiId.key ? api : settings(uiId);
  return {
    lanHost,
    app: {
      branch: appBranch,
      root: appRoot,
      key: uiId.key,
      stateDir: ui.stateDir,
      webPort: ui.port,
      webUrl: `http://${lanHost}:${ui.port}`,
      displayName: `TH ${uiId.label.replace(/[^a-zA-Z0-9._/-]+/g, '-')}`,
      ...nativeIdentity(uiId.key),
    },
    server: {
      branch: serverBranch,
      root: serverRoot,
      key: apiId.key,
      stateDir: api.stateDir,
      apiPort: api.port + 1,
      apiUrl: `http://${lanHost}:${api.port + 1}`,
      mongoPort: api.port + 2,
      webUrl: `http://${lanHost}:${api.port}`,
    },
  };
}
