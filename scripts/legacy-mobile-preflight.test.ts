// @vitest-environment node
import net from 'node:net';
import { describe, expect, it, vi } from 'vitest';

import {
  checkLegacyPorts,
  planLegacyMobile,
  verifyLegacyRuntimes,
} from './legacy-mobile-preflight.mjs';

const root = '/tmp/timehuddle-test-checkout';
const host = '192.168.1.5';
const runtime = (role: string, port: number | null, pid = 42) => ({
  role,
  port,
  pid,
  host: '*',
  cwd: root,
});
const frontend = (status = 'online', cwd = root, id = 7) => ({
  name: 'timehuddle-frontend',
  pm_id: id,
  pid: status === 'stopped' ? 0 : 20,
  pm2_env: { pm_cwd: cwd, status, VITE_TIMECORE_URL: `http://${host}:3100`, CAPACITOR: '1' },
});
const backend = (status = 'online', cwd = `${root}/meteor-backend`, id = 8) => ({
  name: 'timehuddle-backend',
  pm_id: id,
  pid: status === 'stopped' ? 0 : 21,
  pm2_env: { pm_cwd: cwd, status },
});
const defaults = {
  root,
  host,
  webPort: 3000,
  backendPort: 3100,
  platform: 'android',
  processes: [],
  webRuntime: null,
  backendRuntime: null,
};

describe('legacy mobile PM2 preflight', () => {
  it('scopes new names to the folder and leaves other folders’ global names alone', () => {
    const plan = planLegacyMobile({
      ...defaults,
      processes: [
        frontend('online', '/tmp/another-project'),
        backend('online', '/tmp/another-project/meteor-backend'),
      ],
    });
    const another = planLegacyMobile({ ...defaults, root: '/tmp/another-project' });

    expect(plan.webAction).toBe('start');
    expect(plan.backendAction).toBe('start');
    expect(plan.webName).toMatch(/^timehuddle-frontend-[a-f0-9]+$/);
    expect(plan.backendName).toMatch(/^timehuddle-meteor-[a-f0-9]+$/);
    expect(plan.webName).not.toBe(another.webName);
    expect(plan.backendName).not.toBe(another.backendName);
    expect(planLegacyMobile(defaults)).toEqual(plan);
  });

  it('reuses compatible online legacy services without restarting their names', () => {
    const plan = planLegacyMobile({
      ...defaults,
      processes: [frontend(), backend(), frontend('online', '/tmp/other', 17)],
      webRuntime: runtime('web', 3000),
      backendRuntime: runtime('backend', 3100),
    });
    expect(plan).toMatchObject({
      webAction: 'reuse',
      webId: 7,
      backendAction: 'reuse',
      backendId: 8,
    });
  });

  it('restarts matching stopped records by their own IDs, preserving same names elsewhere', () => {
    const plan = planLegacyMobile({
      ...defaults,
      processes: [frontend('stopped'), backend('stopped'), frontend('online', '/tmp/other', 17)],
    });
    expect(plan).toMatchObject({
      webAction: 'restart',
      webId: 7,
      backendAction: 'restart',
      backendId: 8,
    });
  });

  it('ignores an unrelated PM2 program whose cwd happens to be the app folder', () => {
    expect(
      planLegacyMobile({
        ...defaults,
        processes: [
          {
            name: 'metrics-watcher',
            pid: 55,
            pm2_env: {
              pm_cwd: root,
              status: 'online',
              pm_exec_path: '/usr/bin/node',
              args: 'watch-metrics.js',
            },
          },
        ],
      }).webAction,
    ).toBe('start');
  });

  it('identifies a frontend by its command even with a custom process name', () => {
    const custom = frontend();
    custom.name = 'my-mobile-ui';
    Object.assign(custom.pm2_env, { pm_exec_path: '/usr/bin/npm', args: ['run', 'dev:mobile'] });
    expect(
      planLegacyMobile({ ...defaults, processes: [custom], webRuntime: runtime('web', 3000) }),
    ).toMatchObject({ webAction: 'reuse', webId: 7 });
  });

  it('refuses the existing frontend on 3101 before any backend plan can be applied', () => {
    expect(() => planLegacyMobile({ ...defaults, webRuntime: runtime('web', 3101) })).toThrow(
      /http:\/\/192\.168\.1\.5:3101.*requires http:\/\/192\.168\.1\.5:3000.*No PM2 process was changed/,
    );
  });

  it.each(['ios', 'android'])(
    'refuses a conflicting backend for %s before changing the frontend',
    (platform) => {
      expect(() =>
        planLegacyMobile({ ...defaults, platform, backendRuntime: runtime('backend', 4200) }),
      ).toThrow(/backend.*:4200.*requires.*:3100/);
    },
  );

  it('refuses a still-starting process without inventing a listener URL', () => {
    expect(() => planLegacyMobile({ ...defaults, webRuntime: runtime('web', null) })).toThrow(
      /starting process \(PID 42\)/,
    );
  });

  it('refuses an unmanaged frontend even at the expected port because its API settings are unknown', () => {
    expect(() => planLegacyMobile({ ...defaults, webRuntime: runtime('web', 3000) })).toThrow(
      /requires.*3000.*3100/,
    );
  });

  it('refuses an online or stopped frontend configured for a different backend', () => {
    for (const status of ['online', 'stopped']) {
      const process = frontend(status);
      process.pm2_env.VITE_TIMECORE_URL = 'http://192.168.1.5:9999';
      expect(() =>
        planLegacyMobile({
          ...defaults,
          processes: [process],
          webRuntime: status === 'online' ? runtime('web', 3000) : null,
        }),
      ).toThrow(/settings must match|requires/);
    }
  });

  it('does not repurpose a deterministic name assigned to another folder', () => {
    const { webName } = planLegacyMobile(defaults);
    const foreign = { ...frontend('stopped', '/tmp/foreign'), name: webName };
    expect(() => planLegacyMobile({ ...defaults, processes: [foreign] })).toThrow(
      /PM2 already has/,
    );
  });

  it('does not restart stopped records that explicitly select another port', () => {
    const web = frontend('stopped');
    Object.assign(web.pm2_env, { args: ['run', 'dev:mobile', '--', '--port', '3101'] });
    expect(() => planLegacyMobile({ ...defaults, processes: [web] })).toThrow(
      /settings must match/,
    );
    const server = backend('stopped');
    Object.assign(server.pm2_env, { PORT: '4200' });
    expect(() => planLegacyMobile({ ...defaults, processes: [server] })).toThrow(/stopped backend/);
  });

  it('keeps the iOS backend external instead of starting a second one', () => {
    expect(planLegacyMobile({ ...defaults, platform: 'ios' }).backendAction).toBe('external');
    expect(
      planLegacyMobile({ ...defaults, platform: 'ios', backendRuntime: runtime('backend', 3100) })
        .backendAction,
    ).toBe('reuse');
  });

  it('checks both fixed ports before starting services, including an external iOS backend', async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    await checkLegacyPorts(planLegacyMobile({ ...defaults, platform: 'ios' }), defaults, check);
    expect(check.mock.calls).toEqual([
      [3000, undefined],
      [3000, host],
      [3100, host],
    ]);
  });

  it('refuses a foreign service on a fixed port before any PM2 action', async () => {
    const check = vi.fn().mockRejectedValue(new Error('Port is occupied'));
    await expect(checkLegacyPorts(planLegacyMobile(defaults), defaults, check)).rejects.toThrow(
      'Port is occupied',
    );
    expect(check).toHaveBeenCalledOnce();
  });

  it('checks loopback conflicts even when the configured frontend host differs', async () => {
    const occupied = net.createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', resolve);
    });
    const { port } = occupied.address() as net.AddressInfo;
    const plan = { webAction: 'start', backendAction: 'reuse' };
    const endpoints = { ...defaults, host: '0.0.0.0', webPort: port };
    try {
      await expect(checkLegacyPorts(plan, endpoints)).rejects.toThrow(
        `Port *:${port} is already occupied`,
      );
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
    await expect(checkLegacyPorts(plan, endpoints)).resolves.toBeUndefined();
  });

  it('does not probe ports belonging to compatible running services', async () => {
    const check = vi.fn();
    const plan = planLegacyMobile({
      ...defaults,
      processes: [frontend(), backend()],
      webRuntime: runtime('web', 3000),
      backendRuntime: runtime('server', 3100),
    });
    await checkLegacyPorts(plan, defaults, check);
    expect(check).not.toHaveBeenCalled();
  });

  it('requires a same-folder frontend at the exact requested port after restart', async () => {
    const check = vi.fn();
    await expect(
      verifyLegacyRuntimes({ ...defaults, webRuntime: runtime('web', 3001) }, check),
    ).rejects.toThrow(/does not own.*3000/);
    await expect(verifyLegacyRuntimes({ ...defaults, webRuntime: null }, check)).rejects.toThrow(
      /does not own.*3000/,
    );
    expect(check).not.toHaveBeenCalled();
  });

  it('verifies the backend too before Android can sync', async () => {
    const ownWeb = { ...defaults, webRuntime: runtime('web', 3000) };
    await expect(verifyLegacyRuntimes(ownWeb)).rejects.toThrow(/backend is not listening/);
    await expect(
      verifyLegacyRuntimes({ ...ownWeb, backendRuntime: runtime('server', 4200) }),
    ).rejects.toThrow(/does not own.*backend/);
    await expect(
      verifyLegacyRuntimes({ ...ownWeb, backendRuntime: runtime('server', 3100) }),
    ).resolves.toBeUndefined();
  });

  it('lets iOS leave the backend absent only when its port remains free', async () => {
    const check = vi.fn().mockResolvedValue(undefined);
    const ownWeb = { ...defaults, platform: 'ios', webRuntime: runtime('web', 3000) };
    await verifyLegacyRuntimes(ownWeb, check);
    expect(check).toHaveBeenCalledWith(3100, host);
    check.mockRejectedValue(new Error('Another folder owns 3100'));
    await expect(verifyLegacyRuntimes(ownWeb, check)).rejects.toThrow(/Another folder owns/);
  });
});
