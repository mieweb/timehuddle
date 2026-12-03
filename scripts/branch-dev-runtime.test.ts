// @vitest-environment node
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import { acquireRuntime } from './worktree-runtime.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./branch-dev.mjs', import.meta.url));

it.each(['web', 'server'] as const)(
  'refuses a second %s before starting any dependencies',
  async (role) => {
    const cwd = await mkdtemp(join(tmpdir(), 'timehuddle-folder-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
      const release = await acquireRuntime(cwd, role);
      try {
        const args = [cli, 'status', '--host', '127.0.0.1', '--app', 'main', '--server', 'main'];
        const { stdout } = await exec(process.execPath, args, { cwd });
        expect(stdout).toContain(`(PID ${process.pid})`);
        expect(existsSync(join(cwd, '.git/timehuddle-dev'))).toBe(false);
        args[1] = role;
        await expect(exec(process.execPath, args, { cwd })).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(`already has a ${role} process`),
        });
      } finally {
        await release();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  15_000,
);
