import { parseArgs } from 'node:util';

import {
  localHost,
  readWorktrees,
  resolveBranchConfig,
  selectWorktrees,
} from './branch-dev-config.mjs';

const usage = `npm run branch -- <command> [--app <branch>] [--server <branch>] [--host <LAN IPv4>]
  status        Show the actual web and backend processes for the selected worktrees
  config        Print branch-build settings and reserved ports
  server        Start the selected Meteor server and its Mongo replica set
  web           Serve the selected app worktree against that server
  ios           Build a branch-specific iPhone app (use --simulator for Simulator)
  stop-web      Stop this app/server pairing's web frontend
  stop-server   Stop the selected backend and Mongo, preserving its data

Branches must be checked out. The app defaults to the current branch and the
server defaults to the app branch. To select a server or host for this shell,
set TIMEHUDDLE_DEV_SERVER or TIMEHUDDLE_DEV_HOST. Explicit flags take precedence.`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      app: { type: 'string' },
      server: { type: 'string' },
      host: { type: 'string' },
      simulator: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command] = positionals;
  if (values.help || positionals.length === 0) {
    console.log(usage);
  } else {
    if (
      positionals.length !== 1 ||
      !['status', 'config', 'server', 'web', 'ios', 'stop-web', 'stop-server'].includes(command)
    ) {
      throw new Error(usage);
    }
    if (values.simulator && command !== 'ios') throw new Error('--simulator applies only to ios.');
    const git = readWorktrees(process.cwd());
    const options = {
      app: values.app,
      server: values.server ?? process.env.TIMEHUDDLE_DEV_SERVER,
      host: values.host ?? process.env.TIMEHUDDLE_DEV_HOST,
    };
    if (command === 'status') {
      const { listExistingRuntimes } = await import('./worktree-runtime.mjs');
      const { appBranch, appRoot, serverBranch, serverRoot } = selectWorktrees(git, options);
      const selected = [
        { role: 'web', branch: appBranch, root: appRoot },
        { role: 'server', branch: serverBranch, root: serverRoot },
      ];
      const lines = await Promise.all(
        selected.map(async ({ role, branch, root }) => {
          const activeRuntimes = await listExistingRuntimes(root, role);
          const label = `${role === 'web' ? 'Web' : 'Backend'}  ${branch}  ${root}`;
          if (activeRuntimes.length === 0) return [`${label}  stopped`];
          return activeRuntimes.map((active) => {
            const host =
              active.host && !['*', '0.0.0.0', '::'].includes(active.host)
                ? active.host
                : localHost(options.host);
            const url = active.port
              ? `http://${host.includes(':') ? '[' + host + ']' : host}:${active.port}`
              : 'active, port unavailable';
            return `${label}  ${url} (PID ${active.pid})`;
          });
        }),
      );
      console.log(lines.flat().join('\n'));
    } else {
      const config = resolveBranchConfig(git, options);
      if (command === 'config') {
        console.log(JSON.stringify(config, null, 2));
      } else if (command === 'ios') {
        const { buildIos } = await import('./branch-dev-ios.mjs');
        const artifact = await buildIos(config, { simulator: Boolean(values.simulator) });
        console.log(`Built ${config.app.displayName}: ${artifact.appPath}`);
      } else {
        const { manageServer, manageWeb } = await import('./branch-dev-server.mjs');
        const result = command.endsWith('server')
          ? await manageServer(command === 'server' ? 'up' : 'down', config)
          : await manageWeb(command === 'web' ? 'web' : 'web-down', config);
        if (result.url)
          console.log(
            `${result.reused ? 'Already running' : 'Ready'} at ${result.url}\nLog: ${result.logFile}`,
          );
        else {
          const service = command === 'stop-web' ? 'frontend' : 'backend';
          console.log(
            `Branch-managed ${service} for ${result.key} ${result.stopped ? 'stopped' : 'was already stopped'}. Local data: ${result.stateDir}`,
          );
        }
      }
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
