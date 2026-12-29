import { execFile, spawn } from 'node:child_process';
import { access, copyFile, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { assertBranchAppIdentity } from './branch-dev-config.mjs';

const execute = promisify(execFile);

function localOrigin(value, lanHost, name) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    ![lanHost, 'localhost', '127.0.0.1', '::1'].includes(host) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} must be a local origin on the configured LAN host or loopback.`);
  }
  return url.origin;
}

/** Inspect settings without syncing, building or touching a device. */
export function createIosBuildPlan(config, { simulator = false } = {}) {
  const { app, server, lanHost } = config;
  assertBranchAppIdentity(app);
  if (!path.isAbsolute(app.root) || !path.isAbsolute(app.stateDir)) {
    throw new Error('Branch app root and stateDir must be absolute paths.');
  }
  const apiUrl = localOrigin(server.apiUrl, lanHost, 'server.apiUrl');
  const webUrl = localOrigin(app.webUrl, lanHost, 'app.webUrl');
  const sdk = simulator ? 'iphonesimulator' : 'iphoneos';
  const iosStateDir = path.join(app.stateDir, 'ios');
  const stageRoot = path.join(iosStateDir, 'stage');
  const outDir = path.join(stageRoot, 'dist');
  const derivedDataPath = path.join(iosStateDir, simulator ? 'simulator' : 'device');
  const appPath = path.join(derivedDataPath, 'Build', 'Products', `Debug-${sdk}`, 'App.app');
  const env = {
    ...process.env,
    CAPACITOR: '1',
    CAPACITOR_SERVER_URL: '',
    CAPACITOR_APP_ID: app.bundleId,
    CAPACITOR_APP_NAME: app.displayName,
    OTA_CHANNEL: 'local',
    OTA_BACKEND_URL: '',
    VITE_LOCAL_BUILD: 'true',
    VITE_BRANCH_IOS_BUILD: 'true',
    VITE_DEV_QUICK_LOGIN: 'true',
    VITE_TIMECORE_URL: apiUrl,
    VITE_PUBLIC_APP_URL: webUrl,
    VITE_NATIVE_APP_SCHEME: app.scheme,
    VITE_CACHE_DIR: path.join(iosStateDir, 'vite-cache'),
  };
  // This file has higher priority than command-line build settings. Inherited
  // release configuration must not change the identity of this local build.
  delete env.XCODE_XCCONFIG_FILE;
  const xcodeArgs = [
    'build',
    '-project',
    path.join(stageRoot, 'ios', 'App', 'App.xcodeproj'),
    '-scheme',
    'App',
    '-configuration',
    'Debug',
    '-sdk',
    sdk,
    '-destination',
    simulator ? 'generic/platform=iOS Simulator' : 'generic/platform=iOS',
    '-derivedDataPath',
    derivedDataPath,
    `PRODUCT_BUNDLE_IDENTIFIER=${app.bundleId}`,
    `TIMEHUDDLE_DISPLAY_NAME=${app.displayName}`,
    `TIMEHUDDLE_URL_SCHEME=${app.scheme}`,
    // Xcode must sign the embedded frameworks even in Simulator. Ad hoc signing
    // requires no development certificate or provisioning profile.
    simulator ? 'CODE_SIGN_IDENTITY=-' : 'CODE_SIGNING_ALLOWED=YES',
    // xcodebuild applies this setting to Swift package targets too. Relative
    // paths resolve inside each package checkout rather than the staged app.
    `CODE_SIGN_ENTITLEMENTS=${path.join(stageRoot, 'ios/App/App/BranchLocal.entitlements')}`,
  ];
  // Select existing local signing assets only. Never ask Xcode to create a
  // profile, register an app ID or register a connected device remotely.
  if (!simulator && process.env.BRANCH_IOS_PROVISIONING_PROFILE) {
    // Command-line settings reach every Swift package, including resource
    // bundles that reject profiles. Resolve these per target in Xcode.
    xcodeArgs.push(
      'BRANCH_STYLE_App=Manual',
      'CODE_SIGN_STYLE=$(BRANCH_STYLE_$(TARGET_NAME):default=Automatic)',
      `BRANCH_PROFILE_App=${process.env.BRANCH_IOS_PROVISIONING_PROFILE}`,
      'PROVISIONING_PROFILE_SPECIFIER=$(BRANCH_PROFILE_$(TARGET_NAME))',
    );
  }
  if (!simulator && process.env.BRANCH_IOS_DEVELOPMENT_TEAM) {
    xcodeArgs.push(`DEVELOPMENT_TEAM=${process.env.BRANCH_IOS_DEVELOPMENT_TEAM}`);
  }
  if (!simulator && process.env.BRANCH_IOS_SIGNING_IDENTITY) {
    xcodeArgs.push(`CODE_SIGN_IDENTITY=${process.env.BRANCH_IOS_SIGNING_IDENTITY}`);
  }
  return { env, xcodeArgs, appPath, derivedDataPath, simulator, iosStateDir, stageRoot, outDir };
}

async function run(command, args, options) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} failed (${signal || code}).`));
    });
  });
}

export async function stageNativeInputs(root, stageRoot) {
  // Read files from the working tree, including new native inputs. Git ignores
  // keep generated bundles and private files out; only native build paths enter.
  const { stdout } = await execute(
    'git',
    [
      '-C',
      root,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      'ios',
      'capacitor.config.ts',
      'package.json',
      'scripts/patch-ios-spm.py',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  await rm(stageRoot, { recursive: true, force: true });
  await mkdir(stageRoot, { recursive: true });
  for (const relative of new Set(stdout.split('\0').filter(Boolean))) {
    if (/(?:^|\/)xcuserdata\/|\.(?:mobileprovision|p12|pfx|pem|key)$/i.test(relative)) continue;
    const source = path.join(root, relative);
    let sourceStat;
    try {
      sourceStat = await lstat(source);
    } catch (error) {
      // Cached entries include unstaged deletions and the old path of a
      // rename. Stage only what is still present in the working tree.
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!sourceStat.isFile()) {
      throw new Error(`Cannot stage non-file native build input: ${relative}`);
    }
    const destination = path.join(stageRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }
  await symlink(path.join(root, 'node_modules'), path.join(stageRoot, 'node_modules'), 'dir');
}

function checkCapacitor(config, expected) {
  if (
    config.server?.url ||
    config.appId !== expected.bundleId ||
    config.appName !== expected.displayName ||
    config.plugins?.CapacitorUpdater?.autoUpdate !== 'off' ||
    config.plugins?.CapacitorUpdater?.updateUrl
  ) {
    throw new Error(
      'Refusing to build: Capacitor must use the branch identity and bundled assets with OTA off.',
    );
  }
}

async function verifyApp(config, plan) {
  const { stdout } = await execute('plutil', [
    '-convert',
    'json',
    '-o',
    '-',
    path.join(plan.appPath, 'Info.plist'),
  ]);
  const plist = JSON.parse(stdout);
  const schemes = (plist.CFBundleURLTypes ?? []).flatMap((type) => type.CFBundleURLSchemes ?? []);
  if (
    plist.CFBundleIdentifier !== config.app.bundleId ||
    plist.CFBundleDisplayName !== config.app.displayName ||
    schemes.length !== 1 ||
    schemes[0] !== config.app.scheme
  ) {
    throw new Error(
      'Built app identity does not match the selected branch. Artifact was not accepted.',
    );
  }
  const json = async (relative) =>
    JSON.parse(await readFile(path.join(plan.appPath, relative), 'utf8'));
  checkCapacitor(await json('capacitor.config.json'), config.app);
  const origins = await json('public/server-config.json');
  if (
    origins.backendUrl !== plan.env.VITE_TIMECORE_URL ||
    origins.appUrl !== plan.env.VITE_PUBLIC_APP_URL
  ) {
    throw new Error('Built frontend origins do not match the selected app/server pair.');
  }
  await access(path.join(plan.appPath, 'public', 'index.html'));
}

/** Build only: no device selection, install, launch, connection or registration. */
export async function buildIos(config, options = {}) {
  const plan = createIosBuildPlan(config, options);
  if (process.platform !== 'darwin') throw new Error('iOS builds require macOS and Xcode.');
  await mkdir(plan.iosStateDir, { recursive: true, mode: 0o700 });
  const lock = path.join(plan.iosStateDir, 'build.lock');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(
      `An iOS build for this app/server pair is already running (lock: ${lock}). If a build was interrupted, verify its process exited before removing this lock.`,
    );
  }
  const manifest = path.join(
    config.app.stateDir,
    plan.simulator ? 'ios-simulator-build.json' : 'ios-device-build.json',
  );
  try {
    await writeFile(
      path.join(lock, 'owner.json'),
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    );
    await rm(manifest, { force: true });
    await stageNativeInputs(config.app.root, plan.stageRoot);
    const tool = (name) => path.join(config.app.root, 'node_modules', '.bin', name);
    await run(
      tool('vite'),
      ['build', '--mode', 'branch-local', '--outDir', plan.outDir, '--emptyOutDir'],
      { cwd: config.app.root, env: plan.env },
    );
    const staged = { cwd: plan.stageRoot, env: plan.env };
    await run(tool('cap'), ['sync', 'ios'], staged);
    await run('python3', ['scripts/patch-ios-spm.py'], staged);
    // An explicit empty file prevents Xcode's automatic signing analysis from
    // inheriting the APNs capability from the release/debug entitlements.
    await writeFile(
      path.join(plan.stageRoot, 'ios/App/App/BranchLocal.entitlements'),
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
        '<plist version="1.0"><dict/></plist>\n',
    );
    checkCapacitor(
      JSON.parse(
        await readFile(path.join(plan.stageRoot, 'ios/App/App/capacitor.config.json'), 'utf8'),
      ),
      config.app,
    );
    try {
      await run('xcodebuild', plan.xcodeArgs, staged);
    } catch (error) {
      if (plan.simulator) throw error;
      throw new Error(
        `${error.message} A device build needs a local signing certificate and provisioning profile for ${config.app.bundleId}. ` +
          'No remote provisioning or device registration was requested. Configure signing in Xcode or select an existing ' +
          'BRANCH_IOS_PROVISIONING_PROFILE (optionally BRANCH_IOS_DEVELOPMENT_TEAM / BRANCH_IOS_SIGNING_IDENTITY), then rebuild. ' +
          'Simulator builds do not need device signing.',
        { cause: error },
      );
    }
    await verifyApp(config, plan);
    if (!plan.simulator) {
      await access(path.join(plan.appPath, 'embedded.mobileprovision'));
      await run('codesign', ['--verify', '--deep', '--strict', plan.appPath], staged);
    }
    const result = {
      appPath: plan.appPath,
      derivedDataPath: plan.derivedDataPath,
      stageRoot: plan.stageRoot,
      simulator: plan.simulator,
      bundleId: config.app.bundleId,
      scheme: config.app.scheme,
      displayName: config.app.displayName,
    };
    await writeFile(manifest, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
