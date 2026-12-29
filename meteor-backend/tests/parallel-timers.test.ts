/**
 * Parallel ticket timers (#981) — wormhole REST tests.
 *
 * With the organization's `parallelTimers` setting on, starting a ticket keeps
 * the others running, a break stops and resumes every one of them, and
 * clock-out closes them all. With it off, starting a ticket still switches.
 */
import { createServer } from 'node:http';

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { deriveKey, encryptSecret } from '../server/redmine-crypto';
import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const USER = {
  name: 'Parallel Timer User',
  email: 'wh-parallel-timers@test.dev',
  password: 'Password1!',
};
const CODE = 'WHPARTMR';

let jwt: string;
let userId: string;
let orgId: ObjectId;
let teamId: string;
const ticketIds: string[] = [];

type Session = { id: string; workItemId: string };

async function start(ticketId: string, tz?: string) {
  const res = await wormhole<{ entry: { id: string }; session: Session }>(
    'timers.createEntry',
    { ticketId, date: new Date().toISOString().split('T')[0], startNow: true, notifyAdmins: false, tz },
    jwt,
  );
  expect(res.ok).toBe(true);
  return res.result.session;
}

async function running() {
  const res = await wormhole<{ session: Session | null; sessions: Session[]; parallel: boolean }>(
    'timers.getRunning',
    {},
    jwt,
  );
  expect(res.ok).toBe(true);
  return res.result;
}

async function setParallel(on: boolean) {
  const db = await getDb();
  await db
    .collection('organizations')
    .updateOne({ _id: orgId }, { $set: { 'settings.parallelTimers': on } });
}

beforeAll(async () => {
  await purgeUser(USER.email);
  jwt = (await createUserAndGetJwt(USER)).jwt;
  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);

  orgId = new ObjectId();
  await db.collection('organizations').insertOne({
    _id: orgId,
    name: 'WH Parallel Timers Org',
    slug: 'wh-parallel-timers-org',
    settings: {},
    createdAt: new Date(),
  });
  const team = {
    _id: new ObjectId(),
    orgId: orgId.toHexString(),
    name: 'WH Parallel Timers Team',
    members: [userId],
    admins: [userId],
    code: CODE,
    isPersonal: false,
    settings: { requirePlanForClock: false },
    createdAt: new Date(),
  };
  await db.collection('teams').insertOne(team);
  teamId = team._id.toHexString();

  for (const title of ['Parallel A', 'Parallel B']) {
    const ticket = {
      _id: new ObjectId(),
      teamId,
      title,
      status: 'open',
      priority: 'medium',
      createdBy: userId,
      assignedTo: userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db.collection('tickets').insertOne(ticket);
    ticketIds.push(ticket._id.toHexString());
  }
});

afterEach(async () => {
  await wormhole('clock.stop', { teamId }, jwt);
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('organizations').deleteOne({ _id: orgId });
  await db.collection('teams').deleteMany({ code: CODE });
  await db.collection('tickets').deleteMany({ teamId });
  await db.collection('workitems').deleteMany({ userId });
  await db.collection('timers').deleteMany({ userId });
  const shifts = await db.collection('clockevents').distinct('_id', { teamId });
  await db.collection('clockbreaks').deleteMany({ clockEventId: { $in: shifts.map(String) } });
  await db.collection('clockevents').deleteMany({ teamId });
  await purgeUser(USER.email);
  await closeDb();
});

describe('parallel timers on', () => {
  it('keeps each timer’s original zone and work date through a break on either start path', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const date = new Date().toISOString().slice(0, 10);
    const a = await start(ticketIds[0], 'America/Indiana/Indianapolis');
    const b = await wormhole<{ entry: { id: string } }>(
      'timers.createEntry',
      { ticketId: ticketIds[1], date, notifyAdmins: false },
      jwt,
    );
    expect(b.ok).toBe(true);
    const entryId = b.result.entry.id;
    expect((await wormhole('timers.startSession', { entryId, tz: 'America/Phoenix' }, jwt)).ok).toBe(true);

    const db = await getDb();
    const checkZones = async () => {
      const timers = await db.collection('timers').find({ userId, endTime: null }).toArray();
      expect(timers).toHaveLength(2);
      expect(timers.find((timer) => timer.workItemId === a.workItemId)).toMatchObject({
        date, tz: 'America/Indiana/Indianapolis',
      });
      expect(timers.find((timer) => timer.workItemId === entryId)).toMatchObject({
        date, tz: 'America/Phoenix',
      });
    };
    await checkZones();
    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
    expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    await checkZones();
  });

  it('leaves missing or invalid zones unset, including on a break restart', async () => {
    await setParallel(true);
    const shift = await wormhole<{ id: string }>('clock.start', { teamId }, jwt);
    expect(shift.ok).toBe(true);
    await start(ticketIds[0]);
    await start(ticketIds[1], 'Invalid/Zone');
    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
    expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    const db = await getDb();
    const timers = await db.collection('timers').find({ clockEventId: shift.result.id }).toArray();
    expect(timers).toHaveLength(4);
    for (const timer of timers) expect(timer).not.toHaveProperty('tz');
  });

  it('keeps every timer running, through a break, until clock-out', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);

    const a = await start(ticketIds[0]);
    const b = await start(ticketIds[1]);
    // Starting a ticket already running gives back its session.
    expect((await start(ticketIds[0])).id).toBe(a.id);

    const before = await running();
    expect(before.sessions.map((s) => s.id)).toEqual([b.id, a.id]);
    expect(before.session?.id).toBe(b.id);
    expect(before.parallel).toBe(true);

    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
    expect((await running()).sessions).toEqual([]);

    expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    const resumed = await running();
    expect(resumed.sessions.map((s) => s.workItemId).sort()).toEqual(
      [a.workItemId, b.workItemId].sort(),
    );

    expect((await wormhole('clock.stop', { teamId }, jwt)).ok).toBe(true);
    expect((await running()).sessions).toEqual([]);
  });

  // As in time-log-send.test.ts, point both the backend and this process at
  // the same local stand-in, with the same Redmine encryption key.
  const tracker = process.env.REDMINE_BASE_URL;
  const encryptionKey = process.env.REDMINE_ENCRYPTION_KEY;
  const localTracker =
    tracker &&
    /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(tracker) &&
    process.env.GITHUB_API_URL === tracker &&
    encryptionKey;

  it.skipIf(!localTracker).each([false, true])(
    'batches resume links and remembers each timer’s post in order (slow trackers: %s)',
    async (slow) => {
      await setParallel(true);
      expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
      const first = await start(ticketIds[0]);
      const second = await start(ticketIds[1]);
      expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);

      const db = await getDb();
      const ids = ['601', '602'];
      // GitHub state is cached across test runs. Use fresh URLs for both cases.
      const repo = `resume/${new ObjectId().toHexString()}`;
      const urlFor = (id: string) => `https://github.com/${repo}/pull/${id}`;
      const queries: string[][] = [];
      const lookups: string[] = [];
      const server = createServer((req, res) => {
        const url = new URL(req.url!, tracker);
        res.setHeader('Content-Type', 'application/json');
        if (url.pathname === '/issues.json') {
          const requested = url.searchParams.get('issue_id')!.split(',');
          queries.push(requested);
          // The tracker can return tickets in a different order than requested.
          const issues = [...requested].reverse().map((id) => ({
            id: Number(id),
            description: `${urlFor(id)} ${urlFor('603')}`,
          }));
          setTimeout(() => res.end(JSON.stringify({ issues })), slow ? 2250 : 0);
        } else if (url.pathname.startsWith(`/repos/${repo}/issues/`)) {
          const id = url.pathname.split('/').at(-1)!;
          lookups.push(id);
          if (slow) return; // Stall GitHub after Redmine consumed most of the action budget.
          res.end(JSON.stringify({ state: id === '603' ? 'closed' : 'open', pull_request: {} }));
        } else {
          res.writeHead(404).end('{}');
        }
      });
      const address = new URL(tracker!);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject).listen(Number(address.port), address.hostname, resolve);
      });
      try {
        await db.collection('redmine_links').insertOne({
          userId,
          apiKey: encryptSecret('not-a-real-key', deriveKey(encryptionKey!)),
          redmineUserId: 1,
          createdAt: new Date(),
        });
        for (const [i, id] of ids.entries()) {
          await db
            .collection('tickets')
            .updateOne(
              { _id: new ObjectId(ticketIds[i]) },
              { $set: { linkedIssue: { source: 'redmine', id } } },
            );
        }

        const before = performance.now();
        expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
        // One three-second budget for the whole action, with room for local DB and HTTP work.
        expect(performance.now() - before).toBeLessThan(5000);
        expect(queries).toEqual([ids]);
        expect(lookups.sort()).toEqual([...ids, '603']);
        const resumed = await db
          .collection('timers')
          .find({ userId, endTime: null })
          .sort({ _id: 1 })
          .toArray();
        expect(resumed.map((timer) => timer.workItemId)).toEqual([
          first.workItemId,
          second.workItemId,
        ]);
        const postIds = resumed.map((timer) => timer.huddlePostId);
        const posts = await db
          .collection('huddlePosts')
          .find({ teamId, userId, _id: { $in: postIds.map((id) => new ObjectId(id)) } })
          .sort({ _id: 1 })
          .toArray();
        expect(posts.map((post) => post._id.toHexString())).toEqual(postIds);
        expect(posts.map((post) => post.content.text)).toEqual(
          ids.map((id, i) => {
            const item = `[#${ticketIds[i].slice(-5)}: Parallel ${i ? 'B' : 'A'}](/app/tickets/${ticketIds[i]})`;
            const linked = slow ? '' : `\n\nLinked GitHub: [${repo}#${id}](${urlFor(id)})`;
            return `*Working on ${item}*${linked}`;
          }),
        );
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await db.collection('redmine_links').deleteMany({ userId });
        await db.collection('tickets').updateMany({ teamId }, { $unset: { linkedIssue: '' } });
      }
    },
  );

  it('serializes concurrent starts without taking over or releasing a legacy lease', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const db = await getDb();
    // A stalled owner may still exist during a rolling deployment. The old
    // 10-second lease is never a reason to enter the critical section.
    const leases = db.collection<{ _id: string; at: Date; token: string }>('timerstartlocks');
    const lease = {
      _id: [userId, 'huddle', ticketIds[1]].join('|'),
      at: new Date(Date.now() - 30_000),
      token: 'other-owner',
    };
    await leases.insertOne(lease);
    try {
      const [first, second] = await Promise.all([start(ticketIds[1]), start(ticketIds[1])]);
      expect(first.id).toBe(second.id);
      expect((await running()).sessions.map((s) => s.id)).toEqual([first.id]);
      expect(await leases.findOne({ _id: lease._id })).toEqual(lease);
    } finally {
      await leases.deleteOne({ _id: lease._id, token: lease.token });
    }
  });

  it('cannot start a timer while the shift is paused', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const a = await start(ticketIds[0]);
    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
    const startOnBreak = await wormhole('timers.startSession', { entryId: a.workItemId }, jwt);
    expect(startOnBreak.ok).toBe(false);
    expect((await running()).sessions).toEqual([]);
    expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    expect((await running()).sessions.map((s) => s.workItemId)).toEqual([a.workItemId]);
  });

  it('a pause racing a resume sees all the restarted timers or none', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const a = await start(ticketIds[0]);
    const b = await start(ticketIds[1]);
    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);

    const [resume, pause] = await Promise.all([
      wormhole('clock.resume', { teamId }, jwt),
      wormhole('clock.pause', { teamId }, jwt),
    ]);
    expect(resume.ok).toBe(true);
    const active = await wormhole<{ isPaused: boolean }>('clock.active', { teamId }, jwt);
    // If pause came first, the shift was still paused and that call failed.
    // Otherwise it must have stopped both timers, and resume can restore both.
    expect(active.result.isPaused).toBe(pause.ok);
    if (pause.ok) {
      expect((await running()).sessions).toEqual([]);
      expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);
    }
    expect((await running()).sessions.map((s) => s.workItemId).sort()).toEqual(
      [a.workItemId, b.workItemId].sort(),
    );
  });

  it('a clock-out racing a resume leaves no running timers or open break', async () => {
    await setParallel(true);
    const shift = await wormhole<{ id: string }>('clock.start', { teamId }, jwt);
    expect(shift.ok).toBe(true);
    await start(ticketIds[0]);
    await start(ticketIds[1]);
    expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);

    const [, stop] = await Promise.all([
      wormhole('clock.resume', { teamId }, jwt),
      wormhole('clock.stop', { teamId }, jwt),
    ]);
    expect(stop.ok).toBe(true);
    const db = await getDb();
    const clockEventId = shift.result.id;
    expect(await db.collection('clockbreaks').countDocuments({ clockEventId, endTime: null })).toBe(0);
    const timers = await db.collection('timers').find({ clockEventId }).toArray();
    expect(timers.length).toBeGreaterThanOrEqual(2);
    for (const timer of timers) expect(timer.endTime).toBeGreaterThanOrEqual(timer.startTime);
  });

  it('gives back a ticket’s timer still running from an earlier day', async () => {
    await setParallel(true);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);
    const a = await start(ticketIds[0]);
    // Past midnight: the running timer's work item is yesterday's.
    const db = await getDb();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .collection('workitems')
      .updateOne({ _id: new ObjectId(a.workItemId) }, { $set: { date: yesterday } });

    expect((await start(ticketIds[0])).id).toBe(a.id);
    expect((await running()).sessions.map((s) => s.id)).toEqual([a.id]);
    expect((await wormhole('clock.stop', { teamId }, jwt)).ok).toBe(true);
  });
});

describe('parallel timers off', () => {
  it('switches: starting a ticket stops the one running', async () => {
    await setParallel(false);
    expect((await wormhole('clock.start', { teamId }, jwt)).ok).toBe(true);

    await start(ticketIds[0]);
    const b = await start(ticketIds[1]);

    const now = await running();
    expect(now.sessions.map((s) => s.id)).toEqual([b.id]);
    expect(now.parallel).toBe(false);
  });
});

describe('shifts on teams with legacy string IDs', () => {
  it.each([false, true])('reads and applies parallelTimers=%s on timer starts', async (enabled) => {
    await setParallel(enabled);
    const db = await getDb();
    const legacyId = 'legacy' + new ObjectId().toHexString();
    const legacy = {
      _id: legacyId,
      orgId: orgId.toHexString(),
      members: [userId],
      code: CODE + 'L',
    };
    const teams = db.collection<typeof legacy>('teams');
    const shift = {
      _id: new ObjectId(),
      userId,
      teamId: legacyId,
      startTime: Date.now(),
      endTime: null,
    };
    await teams.insertOne(legacy);
    try {
      await db.collection('clockevents').insertOne(shift);
      expect((await running()).parallel).toBe(enabled);
      const a = await start(ticketIds[0]);
      const b = await start(ticketIds[1]);
      const now = await running();
      expect(now.parallel).toBe(enabled);
      expect(now.sessions.map((s) => s.id).sort()).toEqual(enabled ? [a.id, b.id].sort() : [b.id]);
    } finally {
      await db.collection('timers').deleteMany({ clockEventId: shift._id.toHexString() });
      await db.collection('clockevents').deleteOne({ _id: shift._id });
      await teams.deleteOne({ _id: legacyId });
    }
  });
});

describe('Work week totals', () => {
  it('splits overnight work in the requested zone before merging overlaps, even across weeks', async () => {
    const db = await getDb();
    await db.collection('timers').deleteMany({ userId });
    const hour = 3_600_000;
    const midnight = Date.parse('2026-12-22T00:00:00-05:00');
    await db.collection('timers').insertMany([
      {
        userId,
        workItemId: 'a',
        date: '2026-12-21',
        startTime: midnight - hour,
        endTime: midnight + hour,
        durationSeconds: 7200,
      },
      {
        userId,
        workItemId: 'b',
        date: '2026-12-22',
        startTime: midnight,
        endTime: midnight + hour,
        durationSeconds: 3600,
      },
      // Sunday's run ended before this week but was edited to last into Monday.
      {
        userId,
        workItemId: 'c',
        date: '2026-12-20',
        startTime: midnight - 25 * hour,
        endTime: midnight - 24.5 * hour,
        durationSeconds: 5400,
      },
    ]);
    const week = async (date: string, tz = 'America/Indiana/Indianapolis') => {
      const result = await wormhole<{ days: { date: string; totalSeconds: number }[] }>(
        'timers.getWeek',
        { date, tz },
        jwt,
      );
      expect(result.ok).toBe(true);
      return result.result.days;
    };
    const current = await week('2026-12-21');
    expect(current).toHaveLength(7);
    expect(current.slice(0, 2)).toEqual([
      { date: '2026-12-21', totalSeconds: 5400 },
      { date: '2026-12-22', totalSeconds: 3600 },
    ]);
    expect((await week('2026-12-14'))[6]).toEqual({ date: '2026-12-20', totalSeconds: 3600 });
    expect((await week('2026-12-21', 'UTC')).map((day) => day.totalSeconds)).toEqual([
      5400, 7200, 0, 0, 0, 0, 0,
    ]);
  });

  it('count the time of timers that ran side by side once', async () => {
    const db = await getDb();
    const date = '2026-01-05';
    await db.collection('timers').deleteMany({ userId });
    const at = Date.UTC(2026, 0, 5, 9);
    await db.collection('timers').insertMany([
      {
        userId,
        workItemId: 'w1',
        date,
        startTime: at,
        endTime: at + 600_000,
        durationSeconds: 600,
      },
      // Edited down to five minutes after it ran: its duration is what counts.
      {
        userId,
        workItemId: 'w2',
        date,
        startTime: at + 300_000,
        endTime: at + 1_200_000,
        durationSeconds: 300,
      },
    ]);

    const res = await wormhole<{ days: { date: string; totalSeconds: number }[] }>(
      'timers.getWeek',
      { date },
      jwt,
    );
    expect(res.ok).toBe(true);
    expect(res.result.days[0]).toEqual({ date, totalSeconds: 600 });
  });
});
