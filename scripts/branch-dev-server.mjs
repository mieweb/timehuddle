// Local branch runtimes. The CLI/resolver supplies every checkout, port and URL.
import { spawn, execFile } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { acquireRuntime, findExistingRuntime } from './worktree-runtime.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const label = 'org.mieweb.timehuddle.branch-dev';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(file, value) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(temporary, file);
}

function validate(config) {
  for (const item of [config.app, config.server]) {
    if (!item?.key || !path.isAbsolute(item.root ?? '') || !path.isAbsolute(item.stateDir ?? '')) {
      throw new Error(
        'Branch runtime requires absolute root/stateDir and a key for app and server.',
      );
    }
  }
  for (const [url, port] of [
    [config.app.webUrl, config.app.webPort],
    [config.server.apiUrl, config.server.apiPort],
  ]) {
    const parsed = new URL(url);
    if (
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      parsed.protocol !== 'http:' ||
      Number(parsed.port || 80) !== port ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      throw new Error(
        'Branch runtime URLs must be local HTTP origins on the resolved LAN host/port.',
      );
  }
  if (
    !Number.isInteger(config.server.mongoPort) ||
    config.server.mongoPort < 1024 ||
    config.server.mongoPort > 65535 ||
    new Set([config.server.mongoPort, config.server.apiPort, config.app.webPort]).size !== 3
  )
    throw new Error('Mongo, API and web need three distinct unprivileged ports.');
}

// Do not inherit Mongo URLs, integration credentials, push keys or production settings.
function localEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        [
          'PATH',
          'HOME',
          'USER',
          'LOGNAME',
          'SHELL',
          'TMPDIR',
          'TMP',
          'TEMP',
          'LANG',
          'SYSTEMROOT',
          'NVM_DIR',
          'NVM_BIN',
          'SSH_AUTH_SOCK',
        ].includes(key) || key.startsWith('LC_'),
    ),
  );
}

async function locked(directory, name, operation) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, `${name}.lock`);
  let handle;
  try {
    handle = await fs.open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(`Another ${name} operation owns ${lock}; inspect it before retrying.`);
    throw error;
  }
  try {
    await handle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    );
    return await operation();
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}

async function freePort(port, host = '0.0.0.0') {
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () =>
      reject(new Error(`Port ${host}:${port} is occupied; no existing service was changed.`)),
    );
    probe.listen(port, host, () => probe.close(resolve));
  });
}

async function prerequisites(root, backend = false) {
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw new Error('Use the repository Node 24 toolchain first.');
  for (const directory of [
    path.join(root, 'node_modules'),
    ...(backend ? [path.join(root, 'meteor-backend/node_modules')] : []),
  ]) {
    try {
      if (!(await fs.stat(directory)).isDirectory()) throw new Error('not a dependency directory');
    } catch {
      throw new Error(`Install dependencies first: npm ci in ${path.dirname(directory)}.`);
    }
  }
}

async function branchOf(root) {
  try {
    return (await exec('git', ['-C', root, 'symbolic-ref', '--quiet', 'HEAD'])).stdout.trim();
  } catch {
    return (await exec('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  }
}

async function isOwned(record) {
  if (!record?.pid || !record.nonce) return false;
  try {
    const { stdout } = await exec('ps', [
      '-ww',
      '-p',
      String(record.pid),
      '-o',
      'pgid=',
      '-o',
      'command=',
    ]);
    const [group, ...command] = stdout.trim().split(/\s+/);
    return (
      Number(group) === record.pid &&
      command.join(' ').includes(`--branch-dev-child ${record.nonce} `)
    );
  } catch {
    return false;
  }
}

// Check before starting Docker or touching data. The child also takes the
// exclusive worktree lease so overlapping launches cannot pass this check twice.
async function checkWorktree(root, role, record) {
  if (await isOwned(record)) return;
  const active = await findExistingRuntime(root, role);
  if (active) {
    const where = active.port ? ` on port ${active.port}` : '';
    throw new Error(
      `This folder already has a ${role} process${where} (PID ${active.pid}): ${root}. Use npm run branch -- status to see what is running.`,
    );
  }
}

async function stopOwned(record) {
  if (!(await isOwned(record))) {
    if (record?.pid) {
      try {
        process.kill(record.pid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') return;
      }
      throw new Error(`PID ${record.pid} no longer matches this runtime; refusing to signal it.`);
    }
    return;
  }
  process.kill(-record.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!(await isOwned(record))) return;
    await pause(200);
  }
  if (await isOwned(record)) process.kill(-record.pid, 'SIGKILL');
}

async function removePayload(directory, kind, record) {
  if (
    record?.nonce &&
    record.payloadFile === path.join(directory, `${kind}-${record.nonce}.json`)
  ) {
    await fs.rm(record.payloadFile, { force: true });
  }
}

async function startOwned(directory, kind, payload, signature) {
  const recordFile = path.join(directory, `${kind}.json`);
  const previous = await readJson(recordFile);
  if (await isOwned(previous)) {
    if (previous.signature !== signature)
      throw new Error(`Running ${kind} has different settings; stop it before restarting.`);
    return { ...previous, reused: true };
  }
  if (previous?.pid) await stopOwned(previous);
  await removePayload(directory, kind, previous);
  const nonce = randomBytes(16).toString('hex');
  const payloadFile = path.join(directory, `${kind}-${nonce}.json`);
  await writeJson(payloadFile, { ...payload, branch: await branchOf(payload.root) });
  const logFile = path.join(directory, `${kind}.log`);
  const log = await fs.open(logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [script, '--branch-dev-child', nonce, payloadFile], {
      cwd: payload.root,
      env: localEnvironment(),
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (error) {
    await fs.rm(payloadFile, { force: true });
    throw error;
  } finally {
    await log.close();
  }
  child.unref();
  const record = {
    pid: child.pid,
    nonce,
    signature,
    payloadFile,
    logFile,
    startedAt: new Date().toISOString(),
  };
  try {
    await writeJson(recordFile, record);
  } catch (error) {
    await stopOwned(record);
    await removePayload(directory, kind, record);
    throw error;
  }
  return record;
}

async function ready(url, record, timeoutMs, backend = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isOwned(record)))
      throw new Error(`Runtime exited before becoming ready. See ${record.logFile}`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      const healthy = response.ok && (!backend || (await response.json()).status === 'ok');
      await response.body?.cancel().catch(() => {});
      if (healthy) return;
    } catch {
      /* The proxy/build may still be starting. */
    }
    await pause(500);
  }
  throw new Error(`Timed out waiting for ${url}. See ${record.logFile}`);
}

async function docker(args) {
  return (
    await exec('docker', args, { env: localEnvironment(), maxBuffer: 1024 * 1024 })
  ).stdout.trim();
}

async function localDocker() {
  const [context] = JSON.parse(await docker(['context', 'inspect']));
  if (!context?.Endpoints?.docker?.Host?.startsWith('unix://')) {
    throw new Error(
      'Select a local Docker context using a Unix socket; remote Docker engines are not allowed.',
    );
  }
  await docker(['info', '--format', '{{.ServerVersion}}']);
}

async function inspect(type, name) {
  try {
    return JSON.parse(await docker([...(type === 'volume' ? ['volume'] : []), 'inspect', name]))[0];
  } catch (error) {
    if (/No such (object|container|volume)/i.test(error.stderr ?? '')) return null;
    throw error;
  }
}

function resources(server) {
  const owner = digest(server.stateDir);
  const container = `timehuddle-branch-${owner}`;
  return { owner, container, volume: `${container}-mongo`, database: `timehuddle_local_${owner}` };
}

function assertDockerOwner(resource, owner) {
  if (resource && (resource.Config?.Labels ?? resource.Labels)?.[label] !== owner) {
    throw new Error(
      'A Docker resource with this name is not owned by this branch runtime; leaving it untouched.',
    );
  }
}

async function startMongo(server, names) {
  let container = await inspect('container', names.container);
  assertDockerOwner(container, names.owner);
  if (container) {
    const bindings = container.HostConfig.PortBindings?.['27017/tcp'] ?? [];
    if (
      bindings.length !== 1 ||
      bindings[0].HostIp !== '127.0.0.1' ||
      Number(bindings[0].HostPort) !== server.mongoPort ||
      !container.Mounts.some(
        (mount) => mount.Name === names.volume && mount.Destination === '/data/db',
      )
    ) {
      throw new Error(
        'Existing branch Mongo has different port/storage settings; leaving it untouched.',
      );
    }
  }
  const wasRunning = Boolean(container?.State.Running);
  if (!wasRunning) {
    await freePort(server.mongoPort, '127.0.0.1');
    if (!container) {
      assertDockerOwner(await inspect('volume', names.volume), names.owner);
      await docker(['volume', 'create', '--label', `${label}=${names.owner}`, names.volume]);
      await docker([
        'run',
        '-d',
        '--name',
        names.container,
        '--label',
        `${label}=${names.owner}`,
        '-p',
        `127.0.0.1:${server.mongoPort}:27017`,
        '-v',
        `${names.volume}:/data/db`,
        'mongo:8',
        'mongod',
        '--replSet',
        'rs0',
        '--bind_ip_all',
      ]);
    } else await docker(['start', names.container]);
  }
  try {
    const initialize =
      'if(db.hello().isWritablePrimary)quit(0);try{rs.status()}catch(e){if(e.code!==94)throw e;rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})}quit(2)';
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        await docker(['exec', names.container, 'mongosh', '--quiet', '--eval', initialize]);
        return { wasRunning };
      } catch {
        await pause(1000);
      }
    }
    throw new Error(`Branch Mongo did not become primary. Inspect docker logs ${names.container}.`);
  } catch (error) {
    if (!wasRunning) await docker(['stop', names.container]);
    throw error;
  }
}

/** Start/stop only the selected backend and its owned Mongo; down retains all data. */
export async function manageServer(action, config) {
  validate(config);
  if (!['up', 'down'].includes(action)) throw new Error(`Unsupported server action: ${action}`);
  const { app, server } = config;
  const names = resources(server);
  return locked(server.stateDir, 'server', async () => {
    const recordFile = path.join(server.stateDir, 'backend.json');
    if (action === 'down') {
      const record = await readJson(recordFile);
      await stopOwned(record);
      await removePayload(server.stateDir, 'backend', record);
      await localDocker();
      const container = await inspect('container', names.container);
      assertDockerOwner(container, names.owner);
      if (container?.State.Running) await docker(['stop', names.container]);
      await fs.rm(recordFile, { force: true });
      return {
        action,
        key: server.key,
        stateDir: server.stateDir,
        stopped: Boolean(record || container?.State.Running),
        dataPreserved: true,
      };
    }
    const existing = await readJson(recordFile);
    await checkWorktree(server.root, 'server', existing);
    await prerequisites(server.root, true);
    await exec('meteor', ['--version'], { env: localEnvironment() });
    await localDocker();
    const appUrl = server.webUrl ?? app.webUrl;
    const signature = digest(
      JSON.stringify({
        root: server.root,
        apiUrl: server.apiUrl,
        mongoPort: server.mongoPort,
        appUrl,
      }),
    );
    if (!(await isOwned(existing))) await freePort(server.apiPort, config.lanHost);
    let secrets = await readJson(path.join(server.stateDir, 'secrets.json'));
    if (!secrets) {
      secrets = { proxy: randomBytes(48).toString('hex'), pulse: randomBytes(48).toString('hex') };
      await writeJson(path.join(server.stateDir, 'secrets.json'), secrets);
    }
    if (
      ![secrets.proxy, secrets.pulse].every(
        (value) => typeof value === 'string' && value.length >= 48,
      )
    ) {
      throw new Error(
        `Invalid local signing secrets in ${server.stateDir}/secrets.json; refusing insecure defaults.`,
      );
    }
    const mongoUrl = `mongodb://127.0.0.1:${server.mongoPort}/${names.database}?directConnection=true`;
    const env = {
      ...localEnvironment(),
      NODE_ENV: 'development',
      MONGO_URL: mongoUrl,
      MONGO_OPLOG_URL: `mongodb://127.0.0.1:${server.mongoPort}/local?directConnection=true`,
      ROOT_URL: server.apiUrl,
      APP_URL: appUrl,
      CORS_ORIGINS: `${appUrl},${server.apiUrl}`,
      METEOR_LOCAL_DIR: path.join(server.stateDir, 'meteor-local'),
      TIMEHUDDLE_BUILD_ROOT: server.root,
      METEOR_PACKAGE_DIRS: path.join(server.root, 'vendor/meteor-wormhole/packages'),
      METEOR_AGENDA_ENABLED: 'true',
      DEV_QUICK_LOGIN_ENABLED: 'true',
      PROXY_JWT_SECRET: secrets.proxy,
      PULSEVAULT_SECRET: secrets.pulse,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_SECURE: 'false',
      MAIL_URL: 'smtp://127.0.0.1:1',
      EMAIL_FROM: 'TimeHuddle Local <noreply@test.local>',
    };
    for (const [key, directory] of Object.entries({
      UPLOADS_DIR: 'uploads',
      VIDEOS_DIR: 'videos',
      OTA_DIR: 'ota',
    })) {
      env[key] = path.join(server.stateDir, directory);
      await fs.mkdir(env[key], { recursive: true, mode: 0o700 });
    }
    console.info(
      `[branch-dev] Preparing ${server.key} Mongo on loopback port ${server.mongoPort}.`,
    );
    const mongo = await startMongo(server, names);
    let record;
    try {
      console.info(
        `[branch-dev] Starting ${server.apiUrl}; backend log: ${server.stateDir}/backend.log`,
      );
      record = await startOwned(
        server.stateDir,
        'backend',
        {
          root: server.root,
          cwd: path.join(server.root, 'meteor-backend'),
          command: 'meteor',
          args: ['run', '--port', `${config.lanHost}:${server.apiPort}`],
          env,
        },
        signature,
      );
      await ready(`${server.apiUrl}/health`, record, 300_000, true);
      return {
        action,
        key: server.key,
        url: server.apiUrl,
        pid: record.pid,
        reused: Boolean(record.reused),
        logFile: record.logFile,
        stateDir: server.stateDir,
        mongoUrl,
        container: names.container,
      };
    } catch (error) {
      if (record && !record.reused) {
        await stopOwned(record);
        await removePayload(server.stateDir, 'backend', record);
        await fs.rm(recordFile, { force: true });
      }
      if (!mongo.wasRunning) await docker(['stop', names.container]);
      throw error;
    }
  });
}

/** Serve only this frontend worktree against the resolved selected backend. */
export async function manageWeb(action, config) {
  validate(config);
  if (!['web', 'web-down'].includes(action)) throw new Error(`Unsupported web action: ${action}`);
  const { app, server } = config;
  return locked(app.stateDir, 'web', async () => {
    const recordFile = path.join(app.stateDir, 'web.json');
    if (action === 'web-down') {
      const record = await readJson(recordFile);
      await stopOwned(record);
      await removePayload(app.stateDir, 'web', record);
      await fs.rm(recordFile, { force: true });
      return { action, key: app.key, stateDir: app.stateDir, stopped: Boolean(record) };
    }
    const existing = await readJson(recordFile);
    await checkWorktree(app.root, 'web', existing);
    await prerequisites(app.root);
    const signature = digest(
      JSON.stringify({
        root: app.root,
        webUrl: app.webUrl,
        apiUrl: server.apiUrl,
        scheme: app.scheme,
      }),
    );
    if (!(await isOwned(existing))) await freePort(app.webPort, config.lanHost);
    const envDir = path.join(app.stateDir, 'empty-env');
    await fs.mkdir(envDir, { recursive: true, mode: 0o700 });
    console.info(
      `[branch-dev] Starting ${app.webUrl} -> ${server.apiUrl}; web log: ${app.stateDir}/web.log`,
    );
    const record = await startOwned(
      app.stateDir,
      'web',
      {
        root: app.root,
        cwd: app.root,
        web: { host: config.lanHost, port: app.webPort, envDir },
        env: {
          ...localEnvironment(),
          NODE_ENV: 'development',
          API_TARGET: server.apiUrl,
          VITE_TIMECORE_URL: server.apiUrl,
          VITE_PUBLIC_APP_URL: app.webUrl,
          VITE_DEV_QUICK_LOGIN: 'true',
          ...(app.scheme ? { VITE_NATIVE_APP_SCHEME: app.scheme } : {}),
          VITE_CACHE_DIR: `node_modules/.vite-branch-${digest(app.key)}`,
        },
      },
      signature,
    );
    try {
      await ready(app.webUrl, record, 60_000);
    } catch (error) {
      if (!record.reused) {
        await stopOwned(record);
        await removePayload(app.stateDir, 'web', record);
        await fs.rm(recordFile, { force: true });
      }
      throw error;
    }
    return {
      action,
      key: app.key,
      url: app.webUrl,
      apiUrl: server.apiUrl,
      pid: record.pid,
      reused: Boolean(record.reused),
      logFile: record.logFile,
      stateDir: app.stateDir,
    };
  });
}

// A stable group leader makes down verify ownership before signalling any process.
if (process.argv[1] === script && process.argv[2] === '--branch-dev-child') {
  const payload = await readJson(process.argv[4]);
  // The OS releases this lease when the process exits, including on a crash.
  await acquireRuntime(payload.root, payload.web ? 'web' : 'server');
  let web;
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    process.kill(-process.pid, 'SIGTERM');
    if (web) void web.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  if (payload.web) {
    Object.assign(process.env, payload.env);
    process.env.TIMEHUDDLE_WEB_LEASE_PID = String(process.pid);
    const require = createRequire(path.join(payload.root, 'package.json'));
    const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
    web = await createServer({
      root: payload.root,
      envDir: payload.web.envDir,
      server: { host: payload.web.host, port: payload.web.port, strictPort: true },
    });
    await web.listen();
    web.printUrls();
  } else {
    const child = spawn(payload.command, payload.args, {
      cwd: payload.cwd,
      env: payload.env,
      stdio: 'inherit',
    });
    child.on('error', (error) => {
      console.error(error.message);
      process.exit(1);
    });
    child.on('exit', (code) => process.exit(code ?? 0));
  }
  let checking = false;
  setInterval(async () => {
    if (checking || stopping) return;
    checking = true;
    try {
      if ((await branchOf(payload.root)) !== payload.branch) {
        console.error(
          'Checkout switched branches; stopping its branch runtime. Use separate worktrees.',
        );
        shutdown();
      }
    } catch (error) {
      console.error(error.message);
      shutdown();
    } finally {
      checking = false;
    }
  }, 3000);
}
