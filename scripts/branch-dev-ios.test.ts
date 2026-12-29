import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

import { createIosBuildPlan, stageNativeInputs } from './branch-dev-ios.mjs';

const config = {
  lanHost: '127.0.0.1',
  app: {
    key: 'pulse',
    bundleId: 'com.mieweb.timehuddle.dev.pulse',
    scheme: 'timehuddle-dev-pulse',
    root: tmpdir(),
    stateDir: tmpdir(),
    displayName: 'TH Pulse',
    webUrl: 'http://127.0.0.1:3000',
  },
  server: { apiUrl: 'http://127.0.0.1:3101' },
};

it('limits a manual device profile to the App target without affecting package or simulator signing', () => {
  vi.stubEnv('BRANCH_IOS_PROVISIONING_PROFILE', 'TH Branch Dev');
  try {
    const { xcodeArgs } = createIosBuildPlan(config);
    expect(xcodeArgs).toContain('BRANCH_STYLE_App=Manual');
    expect(xcodeArgs).toContain('CODE_SIGN_STYLE=$(BRANCH_STYLE_$(TARGET_NAME):default=Automatic)');
    expect(xcodeArgs).toContain('BRANCH_PROFILE_App=TH Branch Dev');
    expect(xcodeArgs).toContain('PROVISIONING_PROFILE_SPECIFIER=$(BRANCH_PROFILE_$(TARGET_NAME))');
    const simulator = createIosBuildPlan(config, { simulator: true });
    expect(simulator.xcodeArgs.join(' ')).not.toMatch(/PROFILE|Manual/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('ad hoc signs the Simulator app and its embedded PulseKit frameworks', () => {
  const { xcodeArgs, stageRoot } = createIosBuildPlan(config, { simulator: true });
  expect(xcodeArgs).toContain(
    `CODE_SIGN_ENTITLEMENTS=${join(stageRoot, 'ios/App/App/BranchLocal.entitlements')}`,
  );
  expect(xcodeArgs).toContain('CODE_SIGN_IDENTITY=-');
  expect(xcodeArgs).not.toContain('CODE_SIGNING_ALLOWED=NO');
});

it('stages working-tree native edits and new inputs without ignored/private files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'timehuddle-ios-stage-'));
  const stage = join(root, 'staged');
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'ios/App'), { recursive: true });
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, '.gitignore'), '*.mobileprovision\n');
    await writeFile(join(root, 'ios/App/Existing.swift'), 'indexed');
    await writeFile(join(root, 'ios/App/Removed.swift'), 'removed source');
    await writeFile(join(root, 'ios/App/OldName.swift'), 'renamed source');
    execFileSync('git', ['-C', root, 'add', '.']);
    await rm(join(root, 'ios/App/Removed.swift'));
    await rename(join(root, 'ios/App/OldName.swift'), join(root, 'ios/App/Renamed.swift'));
    await writeFile(join(root, 'ios/App/Existing.swift'), 'working tree');
    await writeFile(join(root, 'ios/App/New.swift'), 'new native source');
    await writeFile(join(root, 'ios/App/private.mobileprovision'), 'private');
    await mkdir(join(root, 'ios/App/xcuserdata'), { recursive: true });
    await writeFile(join(root, 'ios/App/xcuserdata/personal.xcuserstate'), 'private');
    await stageNativeInputs(root, stage);
    expect(await readFile(join(stage, 'ios/App/Existing.swift'), 'utf8')).toBe('working tree');
    expect(await readFile(join(stage, 'ios/App/New.swift'), 'utf8')).toBe('new native source');
    expect(await readFile(join(stage, 'ios/App/Renamed.swift'), 'utf8')).toBe('renamed source');
    for (const name of ['Removed.swift', 'OldName.swift']) {
      await expect(readFile(join(stage, 'ios/App', name))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
    await expect(readFile(join(stage, 'ios/App/private.mobileprovision'))).rejects.toThrow();
    await expect(
      readFile(join(stage, 'ios/App/xcuserdata/personal.xcuserstate')),
    ).rejects.toThrow();
    expect(await readFile(join(root, 'ios/App/Existing.swift'), 'utf8')).toBe('working tree');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
