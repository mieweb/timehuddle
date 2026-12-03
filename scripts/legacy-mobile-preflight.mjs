// Legacy mobile launchers must inspect both services before changing PM2.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const canonical = (directory) => {
  try {
    return realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
};

export function planLegacyMobile({
  root,
  host,
  webPort,
  backendPort,
  platform,
  processes,
  webRuntime,
  backendRuntime,
}) {
  root = canonical(root);
  const suffix = createHash('sha256').update(root).digest('hex').slice(0, 12);
  const webName = `timehuddle-frontend-${suffix}`;
  const backendName = `timehuddle-meteor-${suffix}`;
  const backendRoot = path.join(root, 'meteor-backend');
  const backendUrl = `http://${host}:${backendPort}`;
  const webUrl = `http://${host}:${webPort}`;
  const cwdOf = (process) => (process.pm2_env?.pm_cwd ? canonical(process.pm2_env.pm_cwd) : null);
  const roleOf = (process) => {
    const env = process.pm2_env ?? {};
    const command = [env.pm_exec_path, ...[env.args ?? []].flat()].join(' ');
    if (
      /^timehuddle-(frontend|web)(-|$)/.test(process.name) ||
      /\bvite\b|\brun dev(?::mobile)?(?:\s|$)/.test(command)
    )
      return 'web';
    if (/^timehuddle-(backend|meteor)(-|$)/.test(process.name) || /\bmeteor\b/.test(command))
      return 'backend';
    return null;
  };
  const active = (process) =>
    process.pid > 0 && !['stopped', 'errored'].includes(process.pm2_env?.status);
  const webCandidates = processes.filter(
    (process) => cwdOf(process) === root && roleOf(process) === 'web',
  );
  const backendCandidates = processes.filter((process) => {
    const cwd = cwdOf(process);
    return (
      cwd &&
      (cwd === backendRoot || cwd.startsWith(backendRoot + path.sep)) &&
      roleOf(process) === 'backend'
    );
  });
  const webProcesses = webCandidates.filter(active);
  const backendProcesses = backendCandidates.filter(active);
  const fail = (role, runtime, detail) => {
    const actual = runtime
      ? runtime.port == null
        ? `a starting process (PID ${runtime.pid})`
        : `http://${!runtime.host || runtime.host === '*' ? host : runtime.host}:${runtime.port} (PID ${runtime.pid})`
      : 'a PM2 process that is running or starting';
    throw new Error(
      `This folder already has ${role} at ${actual}. ${detail} No PM2 process was changed. Use npm run branch -- status to inspect it.`,
    );
  };

  let webAction = 'start';
  let selectedWeb;
  const declaredPortMatches = (process, expected) => {
    const env = process.pm2_env ?? {};
    const args = [env.args ?? []].flat().join(' ');
    const declared = /(?:^|\s)--port(?:=|\s+)(\S+)/.exec(args)?.[1] ?? env.PORT;
    return declared == null || Number(String(declared).split(':').at(-1)) === expected;
  };
  const compatibleWeb = (process) => {
    const env = process?.pm2_env;
    return (
      env?.VITE_TIMECORE_URL === backendUrl &&
      String(env.CAPACITOR) === '1' &&
      declaredPortMatches(process, webPort) &&
      (!env.VITE_PUBLIC_APP_URL || env.VITE_PUBLIC_APP_URL === webUrl)
    );
  };
  const expectedListener = (runtime, port) =>
    runtime?.port === port &&
    [undefined, null, '', '*', '0.0.0.0', '::', host].includes(runtime.host);
  if (webRuntime || webProcesses.length) {
    const process = webProcesses[0];
    const env = process?.pm2_env;
    if (
      !webRuntime ||
      !expectedListener(webRuntime, webPort) ||
      webProcesses.length !== 1 ||
      env?.status !== 'online' ||
      !compatibleWeb(process)
    ) {
      fail('a frontend', webRuntime, `The legacy launcher requires ${webUrl} -> ${backendUrl}.`);
    }
    webAction = 'reuse';
    selectedWeb = process;
  } else if (webCandidates.length) {
    if (
      webCandidates.length !== 1 ||
      webCandidates[0].pm2_env?.status !== 'stopped' ||
      !compatibleWeb(webCandidates[0])
    ) {
      fail(
        'a stopped frontend record',
        null,
        `Its settings must match ${webUrl} -> ${backendUrl}.`,
      );
    }
    webAction = 'restart';
    selectedWeb = webCandidates[0];
  }

  let backendAction = platform === 'android' ? 'start' : 'external';
  let selectedBackend;
  if (backendRuntime || backendProcesses.length) {
    if (
      !backendRuntime ||
      !expectedListener(backendRuntime, backendPort) ||
      backendProcesses.length > 1 ||
      (backendProcesses.length && backendProcesses[0].pm2_env?.status !== 'online')
    ) {
      fail('a backend', backendRuntime, `The legacy launcher requires ${backendUrl}.`);
    }
    backendAction = 'reuse';
    selectedBackend = backendProcesses[0];
  } else if (backendCandidates.length && platform === 'android') {
    if (
      backendCandidates.length !== 1 ||
      backendCandidates[0].pm2_env?.status !== 'stopped' ||
      !declaredPortMatches(backendCandidates[0], backendPort)
    ) {
      fail('a stopped backend record', null, 'Resolve duplicate or errored backend records first.');
    }
    backendAction = 'restart';
    selectedBackend = backendCandidates[0];
  }

  // Never create a name already assigned elsewhere; restart known same-folder
  // records by numeric PM2 id so a shared legacy name cannot affect another folder.
  for (const [name, action] of [
    [webName, webAction],
    [backendName, backendAction],
  ]) {
    if (action === 'start' && processes.some((process) => process.name === name)) {
      throw new Error(
        `PM2 already has ${name}. Inspect/remove that record before starting it again. No PM2 process was changed.`,
      );
    }
  }
  return {
    webName: selectedWeb?.name ?? webName,
    webAction,
    webId: selectedWeb?.pm_id ?? null,
    backendName: selectedBackend?.name ?? backendName,
    backendAction,
    backendId: selectedBackend?.pm_id ?? null,
  };
}

async function availablePort(port, host) {
  // Darwin permits wildcard/specific-address overlap. Check loopback explicitly
  // too, so another service cannot retain localhost while Vite binds all interfaces.
  for (const address of host === undefined ? [undefined, '127.0.0.1', '::1'] : [host]) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', (error) => {
        if (
          host === undefined &&
          address === '::1' &&
          ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)
        ) {
          resolve();
          return;
        }
        reject(
          new Error(
            `Port ${host ?? '*'}:${port} is already occupied outside the selected reusable service. Refusing to use it.`,
          ),
        );
      });
      probe.listen(port, address, () => probe.close(resolve));
    });
  }
}

export async function checkLegacyPorts(
  plan,
  { host, webPort, backendPort },
  check = availablePort,
) {
  // Vite --host uses Node's default wildcard, including IPv6 dual stack where available.
  if (plan.webAction !== 'reuse') {
    await check(webPort, undefined);
    await check(webPort, host);
  }
  if (plan.backendAction !== 'reuse') await check(backendPort, host);
}

export async function verifyLegacyRuntimes(
  { host, webPort, backendPort, platform, webRuntime, backendRuntime },
  check = availablePort,
) {
  const matches = (runtime, port) =>
    runtime?.port === port &&
    [undefined, null, '', '*', '0.0.0.0', '::', host].includes(runtime.host);
  if (!matches(webRuntime, webPort))
    throw new Error(
      `This folder does not own the frontend listener at http://${host}:${webPort}. Refusing Capacitor sync.`,
    );
  if (backendRuntime) {
    if (!matches(backendRuntime, backendPort))
      throw new Error(
        `This folder does not own the expected backend listener at http://${host}:${backendPort}. Refusing Capacitor sync.`,
      );
  } else if (platform === 'android') {
    throw new Error(
      `This folder's backend is not listening at http://${host}:${backendPort}. Refusing Capacitor sync.`,
    );
  } else {
    // iOS has always left starting Meteor to the caller. An absent backend is
    // allowed, but a different folder must never occupy its configured endpoint.
    await check(backendPort, host);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const verify = process.argv[2] === '--verify';
    const [root, host, web, backend, platform] = process.argv.slice(verify ? 3 : 2);
    if (!root || !host || !['ios', 'android'].includes(platform)) {
      throw new Error('Expected checkout root, LAN host, web/backend ports and ios/android.');
    }
    const { findExistingRuntime } = await import('./worktree-runtime.mjs');
    if (verify) {
      const [webRuntime, backendRuntime] = await Promise.all([
        findExistingRuntime(root, 'web'),
        findExistingRuntime(root, 'server'),
      ]);
      await verifyLegacyRuntimes({
        host,
        webPort: Number(web),
        backendPort: Number(backend),
        platform,
        webRuntime,
        backendRuntime,
      });
      console.log('Verified this folder’s mobile endpoints.');
      process.exitCode = 0;
    } else {
      const [{ stdout }, webRuntime, backendRuntime] = await Promise.all([
        exec('pm2', ['jlist'], { maxBuffer: 8 * 1024 * 1024 }),
        findExistingRuntime(root, 'web'),
        findExistingRuntime(root, 'server'),
      ]);
      const processes = JSON.parse(stdout);
      if (!Array.isArray(processes)) throw new Error('Could not read the PM2 process inventory.');
      const plan = planLegacyMobile({
        root,
        host,
        webPort: Number(web),
        backendPort: Number(backend),
        platform,
        processes,
        webRuntime,
        backendRuntime,
      });
      await checkLegacyPorts(plan, { host, webPort: Number(web), backendPort: Number(backend) });
      console.log(
        [
          plan.webName,
          plan.webAction,
          plan.backendName,
          plan.backendAction,
          plan.webId ?? '-',
          plan.backendId ?? '-',
        ].join('\t'),
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
