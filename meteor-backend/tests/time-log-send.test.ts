/**
 * Sending a session's time log to Redmine (#981) — wormhole REST integration
 * tests against a stand-in Redmine.
 *
 * Like redmine-send.test.ts, the test backend must be started pointing at the
 * stand-in and able to read the test's stored key:
 *   REDMINE_BASE_URL=http://127.0.0.1:3998 REDMINE_ENCRYPTION_KEY=<any>
 * with the same two values in this process. Without them the suite is skipped.
 * The stand-in answers for GitHub too, so start the backend with
 *   GITHUB_API_URL=http://127.0.0.1:3998
 * for the linked GitHub work test.
 */
import { createServer, type Server } from 'node:http';

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

import { deriveKey, encryptSecret } from '../server/redmine-crypto';

import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const KEY = process.env.REDMINE_ENCRYPTION_KEY;
const BASE_URL = process.env.REDMINE_BASE_URL;
const USER = { name: 'Session Send', email: 'wh-time-log-send@test.dev', password: 'Password1!' };
const DEVELOPMENT = { id: 9, name: 'Development', is_default: true, active: true };
const MIN = 60_000;
const TEAM = new ObjectId().toHexString();
const HUDDLE_TICKET = `huddle:${new ObjectId().toHexString()}`;
const day = new Date(Date.now() - 24 * 60 * MIN);
const at = (h: number, m: number) =>
  Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m);
const date = new Date(at(0, 0)).toISOString().split('T')[0];
/** A time `daysAgo` days back, and that day's date, for the by-day sends. */
const atDay = (daysAgo: number, h: number, m: number) => at(h, m) - (daysAgo - 1) * 24 * 60 * MIN;
const dateOf = (daysAgo: number) => new Date(atDay(daysAgo, 0, 0)).toISOString().split('T')[0];
const OPEN_PR = 'https://github.com/o/r/pull/1';
const CLOSED_ISSUE = 'https://github.com/o/r/issues/2';

type Created = { issue_id: number; hours: number; spent_on: string; comments?: string };
type Result = { key: string; ok: boolean; reason?: string; entryId?: number };
type Sent = { results: Result[]; sentToRedmineAt: number | null };
type Period = {
  interface: string;
  budget: number;
  tickets: {
    key: string;
    manual?: { date: string; issueId: string | null };
    sent: boolean;
    redmine: { subject: string; activityName: string } | null;
    github: { url: string; label: string; isPR: boolean }[];
  }[];
  entries: { key: string; minutes: number; github: [] }[];
  sendStartedAt: number | null;
};

describe.skipIf(!KEY || !BASE_URL)('sending a session’s time log to Redmine', () => {
  let redmine: Server;
  let jwt: string;
  let userId: string;
  const created: Created[] = [];
  /** Issues the stand-in refuses entries on, as Redmine refuses a bad one. */
  const refusing = new Set<number>();
  /** Issues whose entry is created but whose reply never arrives, or whose request never does. */
  const losingReply = new Set<number>();
  const losingRequest = new Set<number>();
  /** How the stand-in answers a lookup of one issue's entries. */
  let lookup: 'ok' | 'failing' | 'malformed' | 'incomplete' = 'ok';
  /** Subtask issues by parent: Redmine's issue filter includes their entries. */
  const subtasks = new Map<number, number[]>();
  type Stored = {
    id: number;
    issue: { id: number };
    spent_on: string;
    hours: number;
    comments?: string;
    created_on: string;
  };
  const stored: Stored[] = [];
  let beforeIssueReply: (() => Promise<void>) | undefined;
  const refusingDates = new Set<string>();
  let lastEntryId = (Date.now() % 1_000_000_000) + 500_000_000;
  const hoursById = new Map<number, number>();

  function startRedmine(): Promise<Server> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', BASE_URL);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        if (req.method === 'POST' && url.pathname === '/time_entries.json') {
          const entry = JSON.parse(raw).time_entry as Created;
          if (refusing.has(entry.issue_id) || refusingDates.has(entry.spent_on))
            return json(422, { errors: ['Refused'] });
          if (losingRequest.has(entry.issue_id)) return req.socket.destroy();
          created.push(entry);
          const id = ++lastEntryId;
          hoursById.set(id, entry.hours);
          stored.push({
            id,
            issue: { id: entry.issue_id },
            spent_on: entry.spent_on,
            hours: entry.hours,
            comments: entry.comments,
            created_on: new Date().toISOString(),
          });
          if (losingReply.has(entry.issue_id)) return req.socket.destroy();
          return json(201, { time_entry: { id, hours: entry.hours } });
        }
        const readBack = url.pathname.match(/^\/time_entries\/(\d+)\.json$/);
        if (readBack) {
          const id = Number(readBack[1]);
          return json(200, { time_entry: { id, hours: hoursById.get(id) } });
        }
        if (url.pathname === '/time_entries.json') {
          // Only a lookup of one issue's entries sees what was stored.
          const issue = Number(url.searchParams.get('issue_id'));
          if (!issue) return json(200, { time_entries: [] });
          if (lookup === 'failing') return json(500, {});
          if (lookup === 'malformed') return json(200, { time_entries: 'none' });
          const day = url.searchParams.get('spent_on');
          const limit = Number(url.searchParams.get('limit') ?? 25);
          const offset = Number(url.searchParams.get('offset') ?? 0);
          if (lookup === 'incomplete') {
            return json(200, { time_entries: [], total_count: 500, limit, offset });
          }
          const issues = [issue, ...(subtasks.get(issue) ?? [])];
          const matching = stored
            .filter((each) => issues.includes(each.issue.id) && (!day || each.spent_on === day))
            .sort((a, b) => b.id - a.id);
          return json(200, {
            time_entries: matching.slice(offset, offset + limit),
            total_count: matching.length,
            limit,
            offset,
          });
        }
        const singleIssue = url.pathname.match(/^\/issues\/(\d+)\.json$/);
        if (singleIssue) {
          const id = singleIssue[1];
          const reply = () => json(200, { issue: { id: Number(id), subject: `Issue ${id}` } });
          if (beforeIssueReply) return beforeIssueReply().then(reply, () => json(500, {}));
          return reply();
        }
        if (url.pathname === '/issues.json') {
          const ids = (url.searchParams.get('issue_id') ?? '').split(',').filter(Boolean);
          const descriptions: Record<string, string> = {
            '921': `Work: ${OPEN_PR}, ${CLOSED_ISSUE} and ${OPEN_PR}`,
            '4101': 'https://github.com/acme/clock/pull/327',
            '4102': 'https://github.com/acme/clock/pull/351',
          };
          return json(200, {
            issues: ids.map((id) => ({
              id: Number(id),
              subject: `Issue ${id}`,
              description: descriptions[id] ?? '',
              project: { id: 1, name: 'Test project' },
              tracker: { id: 1, name: 'Bug' },
              status: { id: 1, name: 'New', is_closed: false },
            })),
            total_count: ids.length,
          });
        }
        if (url.pathname === '/enumerations/time_entry_activities.json') {
          return json(200, { time_entry_activities: [DEVELOPMENT] });
        }
        if (/^\/projects\/\d+\.json$/.test(url.pathname)) {
          return json(200, { project: { id: 1, time_entry_activities: [DEVELOPMENT] } });
        }
        // GitHub, for the linked work's state.
        if (
          url.pathname === '/repos/o/r/issues/1' ||
          /^\/repos\/acme\/clock\/issues\/(327|351)$/.test(url.pathname)
        ) {
          return json(200, { state: 'open', pull_request: {} });
        }
        if (url.pathname === '/repos/o/r/issues/2') return json(200, { state: 'closed' });
        if (url.pathname === '/custom_fields.json') return json(403, {});
        if (url.pathname === '/users/current.json') return json(200, { user: { id: 1 } });
        return json(404, {});
      });
    });
    return new Promise((resolve) =>
      server.listen(Number(new URL(BASE_URL!).port), () => resolve(server)),
    );
  }

  /** An ended session with a timer per ticket: `[ticketKey, from, to, date?, redmineIssueId?]`. */
  async function session(
    start: number,
    end: number,
    runs: [string, number, number, string?, string?][],
    onDate = date,
    tz?: string,
  ) {
    const db = await getDb();
    const { insertedId } = await db
      .collection('clockevents')
      .insertOne({ userId, teamId: TEAM, startTime: start, endTime: end, accumulatedTime: 0 });
    const clockEventId = insertedId.toHexString();
    for (const [key, from, to, runDate = onDate, redmineIssueId] of runs) {
      const [source, ticketId] = key.split(':');
      const item = await db
        .collection('workitems')
        .insertOne({ userId, source, ticketId, date: runDate, createdAt: new Date() });
      await db.collection('timers').insertOne({
        workItemId: item.insertedId.toHexString(),
        userId,
        clockEventId,
        date: runDate,
        ...(tz && { tz }),
        ...(redmineIssueId && { redmineIssueId }),
        startTime: from,
        endTime: to,
        durationSeconds: (to - from) / 1000,
      });
    }
    return clockEventId;
  }

  const forPeriod = (clockEventId: string) =>
    wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
  const send = (clockEventId: string, entries?: unknown, sends: unknown[] = []) =>
    wormhole<Sent>('timeLog.send', { clockEventId, entries, sends }, jwt);
  const forDay = (day: string) =>
    wormhole<Period & { sessions: number }>('timeLog.forDay', { date: day }, jwt);
  type ShownDay = { clockEventIds?: string[]; budget?: number };
  /** Sends a day as the prompt would, with the day as just read unless `shown`. */
  const sendDay = async (
    day: string,
    entries?: unknown,
    sends: unknown[] = [],
    shown?: ShownDay,
  ) => {
    const read: ShownDay = shown ?? (await forDay(day)).result ?? {};
    return wormhole<Sent>(
      'timeLog.sendDay',
      { date: day, entries, sends, clockEventIds: read.clockEventIds, budget: read.budget },
      jwt,
    );
  };
  const unsentDays = async () =>
    (await wormhole<{ days: { date: string; sessions: number }[] }>('timeLog.days', {}, jwt)).result
      .days;
  const ledger = async (filter: object) =>
    (await getDb())
      .collection('redmine_time_syncs')
      .find({ userId, ...filter })
      .toArray();
  const legacyEntry = async (ticketId: string) =>
    (await getDb()).collection('redmine_time_syncs').insertOne({
      userId,
      ticketId,
      date,
      source: 'redmine',
      redmineTimeEntryId: ++lastEntryId,
      syncedSeconds: 30 * 60,
      syncedHours: 0.5,
      lastAttemptAt: new Date(),
      failureReason: null,
    });
  /** The ticket page and the list must agree, including when no timer exists. */
  async function expectLogged(key: string, minutes: number) {
    const [source, ticketId] = key.split(':');
    const ticket = { source, ticketId };
    const page = await wormhole<{ totalSeconds: number }>('timers.getTicketTotal', ticket, jwt);
    const list = await wormhole<{ totals: Record<string, number> }>(
      'timers.getTicketTotals',
      { tickets: [ticket] },
      jwt,
    );
    expect(page.result.totalSeconds).toBe(minutes * 60);
    // The list omits tickets with no logged time. The timesheet keeps the zero.
    expect(list.result.totals).toEqual(minutes ? { [key]: minutes * 60 } : {});
  }

  beforeAll(async () => {
    redmine = await startRedmine();
  });

  // A fresh account keeps the real per-user Redmine request budget in force
  // without sharing it (or outstanding days and ledger rows) across scenarios.
  beforeEach(async () => {
    created.length = 0;
    stored.length = 0;
    losingReply.clear();
    losingRequest.clear();
    lookup = 'ok';
    subtasks.clear();
    beforeIssueReply = undefined;
    refusing.clear();
    refusingDates.clear();
    await purgeUser(USER.email);
    jwt = (await createUserAndGetJwt(USER)).jwt;
    const db = await getDb();
    userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);
    await db.collection('redmine_links').insertOne({
      _id: new ObjectId(),
      userId,
      apiKey: encryptSecret('not-a-real-key', deriveKey(KEY!)),
      redmineUserId: 1,
      createdAt: new Date(),
    });
  });

  afterEach(async () => {
    const db = await getDb();
    for (const name of [
      'redmine_links',
      'redmine_time_syncs',
      'timers',
      'workitems',
      'clockevents',
      'timelogs',
      'timelogdays',
    ]) {
      await db.collection(name).deleteMany({ userId });
    }
    await purgeUser(USER.email);
  });

  afterAll(async () => {
    await closeDb();
    await new Promise((resolve) => redmine.close(resolve));
  });

  it.each(['period', 'day'] as const)(
    'pins a partial %s to its original Redmine without blocking other pending time',
    async (kind) => {
      const db = await getDb();
      const id = await session(at(9, 0), at(10, 0), [
        ['redmine:1201', at(9, 0), at(9, 30)],
        ['redmine:1202', at(9, 30), at(10, 0)],
      ]);
      const entries = [
        { key: 'redmine:1201', minutes: 30 },
        { key: 'redmine:1202', minutes: 30 },
      ];
      const shown = { clockEventIds: [id], budget: 60 };
      const attempt = () =>
        kind === 'day' ? sendDay(date, entries, [], shown) : send(id, entries);
      refusing.add(1202);
      expect((await attempt()).result.sentToRedmineAt).toBeNull();
      expect(created.map((row) => row.issue_id)).toEqual([1201]);
      refusing.clear();

      const logs = db.collection(kind === 'day' ? 'timelogdays' : 'timelogs');
      const original = new URL(BASE_URL!).origin;
      expect((await logs.findOne({ userId }))?.redmineBaseUrl).toBe(original);
      // Simulate having frozen this log on another instance at the same host.
      // The stand-in runs with custom URLs disabled, just like production.
      await logs.updateOne({ userId }, { $set: { redmineBaseUrl: original + '/other' } });
      let requests = 0;
      const countRequests = () => {
        requests += 1;
      };
      redmine.on('request', countRequests);
      try {
        const ref = kind === 'day' ? { date, clockEventIds: [id] } : { clockEventId: id };
        const status = await wormhole('timeLog.sendStatus', ref, jwt);
        expect(status.error).toMatch(/original Redmine server/);
        expect((await forPeriod(id)).error).toMatch(/original Redmine server/);
        if (kind === 'day') expect((await forDay(date)).error).toMatch(/original Redmine server/);
        expect((await attempt()).error).toMatch(/original Redmine server/);
        expect(requests).toBe(0);
      } finally {
        redmine.off('request', countRequests);
      }
      expect(await ledger({ ticketId: '1202' })).toHaveLength(0);
      const next = await session(
        atDay(2, 10, 0),
        atDay(2, 11, 0),
        [['redmine:1203', atDay(2, 10, 0), atDay(2, 11, 0)]],
        dateOf(2),
      );
      const queue = await wormhole('timeLog.days', {}, jwt);
      expect(queue.result).toMatchObject({
        days: [{ date: dateOf(2), clockEventIds: [next] }],
        cuts: [],
        reservedEntries: expect.arrayContaining([{ ticketId: '1202', date }]),
      });

      // Canonically equivalent URLs can resume, using only the missing receipt.
      await logs.updateOne({ userId }, { $set: { redmineBaseUrl: original + '/' } });
      const retry = await attempt();
      expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect(retry.result.results).toMatchObject([{ key: 'redmine:1202', ok: true }]);
      expect(created.map((row) => row.issue_id)).toEqual([1201, 1202]);
    },
  );

  it('returns a historical timer without live metadata after team access is revoked', async () => {
    const db = await getDb();
    const { insertedId: team } = await db.collection('teams').insertOne({
      name: 'Historical ticket',
      members: [userId],
      admins: [],
    });
    const teamId = team.toHexString();
    try {
      const { insertedId } = await db.collection('tickets').insertOne({
        teamId,
        title: 'Original',
        description: OPEN_PR,
      });
      const key = `huddle:${insertedId.toHexString()}`;
      const id = await session(at(1, 0), at(1, 30), [[key, at(1, 0), at(1, 30)]]);
      expect((await forPeriod(id)).result.tickets).toMatchObject([
        { key, title: 'Original', github: [{ url: OPEN_PR }] },
      ]);
      await db.collection('teams').updateOne({ _id: team }, { $set: { members: [] } });
      await db
        .collection('tickets')
        .updateOne(
          { _id: insertedId },
          { $set: { title: 'Private', description: `New link ${OPEN_PR}` } },
        );
      const history = (await forPeriod(id)).result;
      expect(history.tickets).toMatchObject([
        { key, timerSeconds: 1800, title: null, url: null, github: [] },
      ]);
      expect(history.entries).toMatchObject([{ key, minutes: 30 }]);
    } finally {
      await db.collection('tickets').deleteMany({ teamId });
      await db.collection('teams').deleteOne({ _id: team });
    }
  });

  it('checks exactly the send whose response was lost, without writing or retrying it', async () => {
    const db = await getDb();
    const [a, b, c] = [1, 2, 3].map(() => new ObjectId().toHexString());
    const status = (ref: Record<string, unknown>) =>
      wormhole<{ state: string }>('timeLog.sendStatus', ref, jwt);
    const period = { clockEventId: a, cutAt: at(1, 0) };
    const shown = { date, clockEventIds: [a, b] };
    const rows = [db.collection('timelogs'), db.collection('timelogdays')];
    try {
      expect((await status(period)).result.state).toBe('not-started');
      await rows[0].insertOne({ ...period, userId, sendStartedAt: Date.now() });
      await rows[1].insertOne({ ...shown, userId, sendStartedAt: Date.now() });
      expect((await status(period)).result.state).toBe('partial');
      expect((await status({ ...period, cutAt: null })).result.state).toBe('not-started');
      expect((await status({ date, clockEventIds: [b, a] })).result.state).toBe('partial');
      expect((await status({ date, clockEventIds: [a] })).result.state).toBe('not-started');
      expect((await status({ date, clockEventIds: [a, a] })).ok).toBe(false);
      expect((await status({ date, clockEventIds: [a, c] })).result.state).toBe('not-started');
      await rows[0].updateOne({ userId, ...period }, { $set: { sentToRedmineAt: Date.now() } });
      await rows[1].updateOne({ userId, ...shown }, { $set: { sentToRedmineAt: Date.now() } });
      expect((await status(period)).result.state).toBe('complete');
      expect((await status(shown)).result.state).toBe('complete');
      await db
        .collection('redmine_links')
        .updateOne({ userId }, { $set: { pushingSince: new Date() } });
      expect((await status(period)).ok).toBe(false);
      expect(created).toEqual([]);
    } finally {
      await db.collection('redmine_links').updateOne({ userId }, { $set: { pushingSince: null } });
      await rows[0].deleteOne({ userId, ...period });
      await rows[1].deleteOne({ userId, ...shown });
    }
  });

  describe('when Redmine’s answer to a send is lost', () => {
    /** One hour on one issue, sent as a period or as its day. */
    async function sendHour(kind: 'period' | 'day', issue: number) {
      const id = await session(at(9, 0), at(10, 0), [[`redmine:${issue}`, at(9, 0), at(10, 0)]]);
      const entries = [{ key: `redmine:${issue}`, minutes: 60 }];
      const shown = { clockEventIds: [id], budget: 60 };
      return () => (kind === 'day' ? sendDay(date, entries, [], shown) : send(id, entries));
    }

    it.each(['period', 'day'] as const)(
      'finds the entry a lost reply left in Redmine instead of sending a %s again',
      async (kind) => {
        const attempt = await sendHour(kind, 1401);
        losingReply.add(1401);
        const first = await attempt();
        expect(first.result.sentToRedmineAt).toBeNull();
        expect(first.result.results[0]).toMatchObject({ ok: false, reason: 'unreachable' });
        expect(created).toHaveLength(1);

        losingReply.clear();
        const retry = await attempt();
        expect(created).toHaveLength(1);
        expect(retry.result.results[0]).toMatchObject({ ok: true, entryId: stored[0].id });
        expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
        expect(await ledger({ ticketId: '1401' })).toHaveLength(1);
      },
    );

    it.each(['period', 'day'] as const)(
      'does not credit an identical pre-existing entry to a lost %s request',
      async (kind) => {
        const attempt = await sendHour(kind, 1409);
        const id = ++lastEntryId;
        hoursById.set(id, 1);
        stored.push({
          id,
          issue: { id: 1409 },
          spent_on: date,
          hours: 1,
          comments: 'Logged by TimeHuddle',
          created_on: new Date(Date.now() - 5 * MIN).toISOString(),
        });
        losingRequest.add(1409);
        expect((await attempt()).result.results[0].reason).toBe('unreachable');
        losingRequest.clear();

        const retry = await attempt();
        expect(created).toHaveLength(1);
        expect(retry.result.results[0]).toMatchObject({ ok: true, entryId: stored[1].id });
        expect(await ledger({ ticketId: '1409' })).toMatchObject([
          { redmineTimeEntryId: stored[1].id },
        ]);
      },
    );

    it('holds a matching entry for an older attempt with no snapshot', async () => {
      const attempt = await sendHour('period', 1411);
      losingReply.add(1411);
      await attempt();
      losingReply.clear();
      const db = await getDb();
      await db
        .collection('timelogs')
        .updateOne({ userId }, { $unset: { 'attempts.0.existingIds': '' } });

      const retry = await attempt();
      expect(retry.result.results[0].reason).toBe('send-unconfirmed');
      expect(retry.result.sentToRedmineAt).toBeNull();
      expect(created).toHaveLength(1);
      expect(await ledger({ ticketId: '1411' })).toHaveLength(0);
    });

    it('does not post without a complete pre-send snapshot', async () => {
      const attempt = await sendHour('period', 1410);
      lookup = 'incomplete';
      expect((await attempt()).result.results[0].reason).toBe('send-check-failed');
      expect(created).toHaveLength(0);
      lookup = 'ok';
      expect((await attempt()).result.results[0].ok).toBe(true);
      expect(created).toHaveLength(1);
    });

    it('sends again when Redmine never received the first request', async () => {
      const attempt = await sendHour('period', 1402);
      losingRequest.add(1402);
      const first = await attempt();
      expect(first.result.results[0]).toMatchObject({ ok: false, reason: 'unreachable' });
      expect(created).toHaveLength(0);

      losingRequest.clear();
      const retry = await attempt();
      expect(created).toHaveLength(1);
      expect(retry.result.results[0]).toMatchObject({ ok: true });
    });

    it('holds a retry back until Redmine can say whether the entry exists', async () => {
      const attempt = await sendHour('period', 1403);
      losingReply.add(1403);
      await attempt();
      losingReply.clear();

      lookup = 'failing';
      const blocked = await attempt();
      expect(blocked.result.results[0]).toMatchObject({ ok: false, reason: 'send-check-failed' });
      expect(blocked.result.sentToRedmineAt).toBeNull();
      expect(created).toHaveLength(1);

      lookup = 'ok';
      const retry = await attempt();
      expect(created).toHaveLength(1);
      expect(retry.result.results[0]).toMatchObject({ ok: true, entryId: stored[0].id });
    });

    it.each(['malformed', 'incomplete'] as const)(
      'holds a retry back when the lookup answer is %s',
      async (answer) => {
        const attempt = await sendHour('period', 1405);
        losingReply.add(1405);
        await attempt();
        losingReply.clear();

        lookup = answer;
        const blocked = await attempt();
        expect(blocked.result.results[0]).toMatchObject({ ok: false, reason: 'send-check-failed' });
        expect(created).toHaveLength(1);
        expect(await ledger({ ticketId: '1405' })).toHaveLength(0);
      },
    );

    it('finds the entry when it is on a later page of the lookup', async () => {
      const attempt = await sendHour('period', 1406);
      losingReply.add(1406);
      await attempt();
      losingReply.clear();
      const lost = stored[0];
      // 120 newer entries, none of them ours, push the lost one to the second page.
      for (let i = 1; i <= 120; i++) {
        stored.push({ ...lost, id: lost.id + i, hours: 0.25, comments: 'Other' });
      }

      const retry = await attempt();
      expect(created).toHaveLength(1);
      expect(retry.result.results[0]).toMatchObject({ ok: true, entryId: lost.id });
    });

    it('holds a retry back when a matching entry has no creation time', async () => {
      const attempt = await sendHour('period', 1408);
      losingReply.add(1408);
      await attempt();
      losingReply.clear();
      stored[0].created_on = '';

      const blocked = await attempt();
      expect(blocked.result.results[0]).toMatchObject({ ok: false, reason: 'send-unconfirmed' });
      expect(created).toHaveLength(1);
      expect(await ledger({ ticketId: '1408' })).toHaveLength(0);
    });

    it('does not take a subtask’s entry for the parent’s', async () => {
      const attempt = await sendHour('period', 14070);
      // The request never reached Redmine, but a subtask has an entry that looks the same.
      losingRequest.add(14070);
      await attempt();
      losingRequest.clear();
      subtasks.set(14070, [14071]);
      const child = {
        id: lastEntryId + 5_000,
        issue: { id: 14071 },
        spent_on: date,
        hours: 1,
        comments: 'Logged by TimeHuddle',
        created_on: new Date().toISOString(),
      };
      stored.push(child);

      const retry = await attempt();
      expect(created.map((row) => row.issue_id)).toEqual([14070]);
      expect(retry.result.results[0]).toMatchObject({ ok: true });
      expect(retry.result.results[0].entryId).not.toBe(child.id);
    });

    it('does not guess between several matching entries', async () => {
      const attempt = await sendHour('period', 1404);
      losingReply.add(1404);
      await attempt();
      losingReply.clear();
      stored.push({ ...stored[0], id: stored[0].id + 1_000 });

      const blocked = await attempt();
      expect(blocked.result.results[0]).toMatchObject({ ok: false, reason: 'send-unconfirmed' });
      expect(created).toHaveLength(1);
      expect(await ledger({ ticketId: '1404' })).toHaveLength(0);
    });
  });

  it('sends one entry per Redmine ticket, records it, and leaves nothing for the push dialog', async () => {
    // 9:00–12:00, no breaks: 180 minutes, exact (no rounding set).
    const id = await session(at(9, 0), at(12, 0), [
      ['redmine:921', at(9, 0), at(10, 30)],
      ['redmine:922', at(10, 30), at(11, 40)],
      [HUDDLE_TICKET, at(11, 40), at(12, 0)],
    ]);
    const reserved = async () =>
      (
        await wormhole<{ reservedEntries: { ticketId: string; date: string }[] }>(
          'timeLog.days',
          {},
          jwt,
        )
      ).result.reservedEntries;
    expect(await reserved()).toEqual(
      expect.arrayContaining([
        { ticketId: '921', date },
        { ticketId: '922', date },
      ]),
    );
    const read = await forPeriod(id);
    expect(read.error).toBeUndefined();
    const period = read.result;
    expect(period.interface).toBe('redmine');
    expect(period.budget).toBe(180);
    expect(period.tickets.map((t) => t.redmine?.subject ?? null)).toEqual([
      'Issue 921',
      'Issue 922',
      null,
    ]);

    const entries = [
      { key: 'redmine:921', minutes: 90, github: [] },
      { key: 'redmine:922', minutes: 60, github: [] },
      { key: HUDDLE_TICKET, minutes: 30, github: [] },
    ];
    const res = await send(id, entries, [{ key: 'redmine:921', comment: '  Intake form  ' }]);
    expect(res.ok).toBe(true);
    expect(await reserved()).not.toContainEqual({ ticketId: '921', date });
    expect(res.result.results.map((r) => [r.key, r.ok])).toEqual([
      ['redmine:921', true],
      ['redmine:922', true],
    ]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created).toEqual([
      expect.objectContaining({
        issue_id: 921,
        hours: 1.5,
        spent_on: date,
        comments: 'Intake form',
      }),
      expect.objectContaining({ issue_id: 922, hours: 1, spent_on: date }),
    ]);

    // The ledger counts each ticket's own timer seconds as sent.
    const rows = await ledger({ ticketId: { $in: ['921', '922'] } });
    expect(rows.map((r) => [r.ticketId, r.syncedSeconds, r.ticketKey])).toEqual([
      ['921', 90 * 60, 'redmine:921'],
      ['922', 70 * 60, 'redmine:922'],
    ]);
    const preview = await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt);
    expect(preview.result.rows).toEqual([]);

    const again = await forPeriod(id);
    expect(again.result.tickets.map((t) => t.sent)).toEqual([true, true, false]);

    // Logged time shows what was logged: 922 ran 70 minutes and was given 60 (#916).
    const totals = await wormhole<{ totals: Record<string, number> }>(
      'timers.getTicketTotals',
      { tickets: [{ source: 'redmine', ticketId: '922' }] },
      jwt,
    );
    expect(totals.result.totals['redmine:922']).toBe(60 * 60);
  });

  it('lists the open GitHub work linked in a Redmine issue’s description', async () => {
    const id = await session(at(13, 0), at(14, 0), [
      ['redmine:921', at(13, 0), at(13, 30)],
      ['redmine:922', at(13, 30), at(14, 0)],
    ]);
    const period = (await forPeriod(id)).result;

    // Each item once; the closed issue left out.
    expect(period.tickets.map((t) => t.github)).toEqual([
      [{ url: OPEN_PR, label: 'o/r#1', isPR: true }],
      [],
    ]);
  });

  it('keeps GitHub work with each recorded destination after a ticket is relinked', async () => {
    const db = await getDb();
    const { insertedId: team } = await db.collection('teams').insertOne({
      name: 'Relinked ticket',
      members: [userId],
      admins: [],
    });
    const teamId = team.toHexString();
    try {
      const { insertedId } = await db.collection('tickets').insertOne({
        teamId,
        title: 'Update the clock page',
        description: OPEN_PR,
        linkedIssue: { source: 'redmine', id: '4102' },
      });
      const key = `huddle:${insertedId.toHexString()}`;
      const id = await session(at(9, 0), at(10, 0), [
        [key, at(9, 0), at(9, 20), date, '4101'],
        [key, at(9, 20), at(9, 40), date, '4102'],
        [key, at(9, 40), at(10, 0)],
      ]);
      for (const view of [(await forPeriod(id)).result, (await forDay(date)).result]) {
        expect(view.tickets.map((ticket) => ticket.github.map((item) => item.label))).toEqual([
          ['o/r#1', 'acme/clock#327'],
          ['o/r#1', 'acme/clock#351'],
          ['o/r#1'],
        ]);
      }
    } finally {
      await db.collection('tickets').deleteMany({ teamId });
      await db.collection('teams').deleteOne({ _id: team });
    }
  });

  it.each(['period', 'day'])(
    'leaves a %s editable until the send allocates all available minutes',
    async (kind) => {
      const id = await session(at(13, 0), at(14, 0), [
        ['redmine:923', at(13, 0), at(13, 30)],
        ['redmine:924', at(13, 30), at(14, 0)],
      ]);
      const shown = { clockEventIds: [id], budget: 60 };
      const attempt = (entries: unknown[]) =>
        kind === 'day' ? sendDay(date, entries, [], shown) : send(id, entries);
      const first = { key: 'redmine:923', minutes: 30 };
      for (const entries of [[], [{ ...first, minutes: 0 }], [first]]) {
        expect((await attempt(entries)).error).toMatch(/allocate the full time/i);
      }
      expect(created).toHaveLength(0);
      expect(await ledger({})).toHaveLength(0);
      const preview = kind === 'day' ? await forDay(date) : await forPeriod(id);
      expect(preview.result.sendStartedAt).toBeNull();
      expect(preview.result.budget).toBe(60);
      const sent = await attempt([first, { key: 'redmine:924', minutes: 30 }]);
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect(created).toHaveLength(2);
    },
  );

  it('refuses to send or change a period again once it went', async () => {
    const id = await session(at(13, 0), at(13, 30), [['redmine:923', at(13, 0), at(13, 30)]]);
    const entries = [{ key: 'redmine:923', minutes: 30, github: [] }];
    expect((await send(id, entries)).result.sentToRedmineAt).toEqual(expect.any(Number));
    const twice = await send(id, entries);
    expect(twice.ok).toBe(false);
    expect(twice.error).toMatch(/already been sent/);
    const save = await wormhole('timeLog.save', { clockEventId: id, entries }, jwt);
    expect(save.error).toMatch(/only be changed in Redmine/);
    expect(created).toHaveLength(1);
  });

  it.each(['period', 'day'])(
    'rejects a late save if a %s froze during ticket validation',
    async (kind) => {
      const clockEventId = await session(at(13, 0), at(14, 0), [
        ['redmine:1306', at(13, 0), at(14, 0)],
      ]);
      const db = await getDb();
      const logs = db.collection('timelogs');
      const key = { userId, clockEventId, cutAt: null };
      const original = [{ key: 'redmine:1306', minutes: 60, github: [] }];
      const frozen = {
        userId,
        entries: original,
        shares: [{ key: 'redmine:1306', issueId: '1306', date, minutes: 60, seconds: 3600 }],
        redmineBaseUrl: BASE_URL,
        sendStartedAt: Date.now(),
        sentToRedmineAt: null,
      };
      // Simulate a different tab winning the freeze after the save's first
      // read but before the response to its manual ticket lookup arrives.
      beforeIssueReply = async () => {
        if (kind === 'period') await logs.insertOne({ ...key, ...frozen });
        else
          await db
            .collection('timelogdays')
            .insertOne({ ...frozen, date, clockEventIds: [clockEventId] });
      };
      const late = await wormhole(
        'timeLog.save',
        {
          clockEventId,
          entries: [
            { key: 'redmine:1306', minutes: 15 },
            { key: 'redmine:1307', minutes: 45, manual: { date, issueId: '1307' } },
          ],
        },
        jwt,
      );
      expect(late.error).toMatch(/only be changed in Redmine/);
      if (kind === 'period') {
        expect(await logs.findOne(key)).toMatchObject(frozen);
      } else {
        expect(await logs.findOne(key)).toBeNull();
        expect(await db.collection('timelogdays').findOne({ userId })).toMatchObject(frozen);
      }
    },
  );

  it.each([
    ['day', 'day'],
    ['day', 'period'],
    ['period', 'day'],
  ])('rejects a stale %s send after another tab sent the %s', async (first, next) => {
    const db = await getDb();
    const id = await session(at(13, 0), at(14, 0), [['redmine:1308', at(13, 0), at(14, 0)]]);
    const shown = { clockEventIds: [id], budget: 60 };
    const attempt = (kind: string, entries: unknown[]) =>
      kind === 'day' ? sendDay(date, entries, [], shown) : send(id, entries);
    // Let a second request take over while the first waits for Redmine to
    // verify a manually added issue. No real two-minute timeout is needed.
    beforeIssueReply = async () => {
      beforeIssueReply = undefined;
      await db
        .collection('redmine_links')
        .updateOne({ userId }, { $set: { pushingSince: new Date(Date.now() - 3 * MIN) } });
      const winner = await attempt(next, [{ key: 'redmine:1308', minutes: 60 }]);
      expect(winner.result.sentToRedmineAt).toEqual(expect.any(Number));
    };
    const late = await attempt(first, [
      { key: 'redmine:1308', minutes: 15 },
      { key: 'redmine:1309', minutes: 45, manual: { date, issueId: '1309' } },
    ]);
    expect(late.error).toMatch(/interrupted/);
    expect(created.map((row) => [row.issue_id, row.hours])).toEqual([[1308, 1]]);
    expect(await db.collection('timelogdays').countDocuments({ userId })).toBe(
      next === 'day' ? 1 : 0,
    );
    expect(await db.collection('timelogs').countDocuments({ userId })).toBe(
      next === 'period' ? 1 : 0,
    );
    expect(await unsentDays()).toEqual([]);
  });

  it('checks every session for a competing final log before freezing a day', async () => {
    const db = await getDb();
    const a = await session(at(9, 0), at(9, 30), [['redmine:1310', at(9, 0), at(9, 30)]]);
    const b = await session(at(10, 0), at(10, 30), [['redmine:1310', at(10, 0), at(10, 30)]]);
    // A settlement written outside the push lock can also claim a final period.
    beforeIssueReply = async () => {
      const now = Date.now();
      await db.collection('timelogs').insertOne({
        userId,
        clockEventId: b,
        cutAt: null,
        sendStartedAt: now,
        sentToRedmineAt: now,
        entries: [],
        shares: [],
      });
    };
    const late = await sendDay(
      date,
      [
        { key: 'redmine:1310', minutes: 30 },
        { key: 'redmine:1311', minutes: 30, manual: { date, issueId: '1311' } },
      ],
      [],
      { clockEventIds: [a, b], budget: 60 },
    );
    expect(late.error).toMatch(/already in another send/);
    expect(await db.collection('timelogdays').findOne({ userId })).toBeNull();
    expect(created).toEqual([]);
  });

  it('retries only what failed, with the entries frozen at the first send', async () => {
    const id = await session(at(14, 0), at(15, 0), [
      ['redmine:924', at(14, 0), at(14, 30)],
      ['redmine:925', at(14, 30), at(15, 0)],
    ]);
    refusing.add(925);
    const first = await send(id, [
      { key: 'redmine:924', minutes: 20, github: [] },
      { key: 'redmine:925', minutes: 40, github: [] },
    ]);
    expect(first.result.results.map((r) => [r.key, r.ok, r.reason])).toEqual([
      ['redmine:924', true, undefined],
      ['redmine:925', false, 'rejected-by-redmine'],
    ]);
    expect(first.result.sentToRedmineAt).toBeNull();
    expect((await forPeriod(id)).result.sendStartedAt).toEqual(expect.any(Number));

    refusing.clear();
    // A changed split is ignored: Redmine already has 924's 20 minutes.
    const retry = await send(id, [
      { key: 'redmine:924', minutes: 30, github: [] },
      { key: 'redmine:925', minutes: 30, github: [] },
    ]);
    expect(retry.result.results.map((r) => [r.key, r.ok])).toEqual([['redmine:925', true]]);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => [c.issue_id, c.hours])).toEqual([
      [924, 0.33],
      [925, 0.67],
    ]);
  });

  it('sends time so far, then the rest at clock-out, adding up to the session (milestone 4)', async () => {
    const db = await getDb();
    const start = Date.now() - 90 * MIN;
    const id = await session(start, start, [['redmine:927', start, Date.now() - 5 * MIN]]);
    await db
      .collection('clockevents')
      .updateOne({ _id: new ObjectId(id) }, { $set: { endTime: null } });

    const cut = await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId: id }, jwt);
    const cutAt = cut.result.cutAt;
    const draft = await wormhole<Period>('timeLog.forPeriod', { clockEventId: id, cutAt }, jwt);
    expect(draft.result.budget).toBe(90);
    const sent = await wormhole<Sent>(
      'timeLog.send',
      { clockEventId: id, cutAt, entries: [{ key: 'redmine:927', minutes: 90, github: [] }] },
      jwt,
    );
    expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
    const sends = await wormhole<{ sends: { minutes: number }[] }>(
      'timeLog.sends',
      { clockEventId: id },
      jwt,
    );
    expect(sends.result.sends.map((each) => each.minutes)).toEqual([90]);

    // 30 more minutes, then clock out: the final period starts at the cut.
    await db
      .collection('clockevents')
      .updateOne({ _id: new ObjectId(id) }, { $set: { endTime: cutAt + 30 * MIN } });
    await db
      .collection('timers')
      .updateOne(
        { clockEventId: id },
        { $set: { endTime: cutAt + 30 * MIN, durationSeconds: 120 * 60 } },
      );
    const rest = (await forPeriod(id)).result as Period & {
      start: number;
      sentMinutes: number;
      earlierSends: unknown[];
    };
    expect(rest.start).toBe(cutAt);
    expect([rest.sentMinutes, rest.budget]).toEqual([90, 30]);
    expect(rest.earlierSends).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps a cut reserved after shortening the shift past it (unfinished: %s)',
    async (unfinished) => {
      const db = await getDb();
      const key = 'redmine:1314';
      const start = Date.now() - 120 * MIN;
      const clockEventId = await session(start, start, [[key, start, start + 120 * MIN]]);
      const clock = db.collection('clockevents');
      const selector = { _id: new ObjectId(clockEventId) };
      await clock.updateOne(selector, { $set: { endTime: null } });
      const { cutAt } = (await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId }, jwt))
        .result;
      const ref = { clockEventId, cutAt };
      if (unfinished) refusing.add(1314);
      const first = await wormhole<Sent>(
        'timeLog.send',
        { ...ref, entries: [{ key, minutes: 120 }] },
        jwt,
      );
      expect(first.result.sentToRedmineAt).toEqual(unfinished ? null : expect.any(Number));

      await clock.updateOne(selector, { $set: { endTime: cutAt + 5 * MIN } });
      const endTime = start + 90 * MIN;
      expect((await wormhole('clock.updateTimes', { clockEventId, endTime }, jwt)).ok).toBe(true);
      expect((await forPeriod(clockEventId)).result).toMatchObject({
        start: endTime,
        end: endTime,
        workedMinutes: 0,
        sentMinutes: 120,
        budget: 0,
        earlierSends: [{ cutAt, minutes: 120, unfinished }],
      });
      expect((await send(clockEventId, [{ key, minutes: 90 }])).ok).toBe(false);
      expect(await unsentDays()).toEqual([]);

      if (unfinished) {
        refusing.clear();
        const retry = await wormhole<Sent>('timeLog.send', ref, jwt);
        expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
      }
      expect(created.map((row) => [row.issue_id, row.hours])).toEqual([[1314, 2]]);
    },
  );

  it('rolls back a zero-budget settlement if coverage fails and retries it exactly once', async () => {
    const db = await getDb();
    const cutAt = at(9, 15);
    // The final 20 seconds still round to the 15 minutes sent at the cut.
    const clockEventId = await session(at(9, 0), cutAt + 20_000, [
      ['redmine:1301', cutAt, cutAt + 10_000],
      ['redmine:1302', cutAt + 10_000, cutAt + 20_000],
    ]);
    const logs = db.collection('timelogs');
    await logs.insertOne({
      userId,
      clockEventId,
      teamId: TEAM,
      cutAt,
      entries: [{ key: 'redmine:1300', minutes: 15, github: [] }],
      redmineBaseUrl: BASE_URL,
      savedAt: cutAt,
      sendStartedAt: cutAt,
      sentToRedmineAt: cutAt,
      createdAt: cutAt,
    });
    const final = { userId, clockEventId, cutAt: null };
    const syncs = db.collection('redmine_time_syncs');
    // Refuse the second coverage row for this test user only. Both writes
    // and the completed log must roll back, even on a duplicate-key error.
    const index = await syncs.createIndex(
      { timeLogId: 1 },
      {
        name: `fail_second_coverage_${userId}`,
        unique: true,
        partialFilterExpression: { userId, coveredAt: { $type: 'date' } },
      },
    );
    try {
      expect((await wormhole('timeLog.days', {}, jwt)).ok).toBe(false);
      expect(await logs.findOne(final)).toBeNull();
      expect(await ledger({})).toEqual([]);
    } finally {
      await syncs.dropIndex(index);
    }

    const reads = await Promise.all([unsentDays(), unsentDays()]);
    expect(reads).toEqual([[], []]);
    const settled = await logs.findOne(final);
    expect(settled?.sentToRedmineAt).toEqual(expect.any(Number));
    expect(await ledger({ timeLogId: settled!._id.toHexString() })).toMatchObject([
      { ticketId: '1301', syncedSeconds: 10, syncedHours: 0, coveredAt: expect.any(Date) },
      { ticketId: '1302', syncedSeconds: 10, syncedHours: 0, coveredAt: expect.any(Date) },
    ]);
    const preview = await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt);
    expect(preview.result.rows).toEqual([]);
    expect(created).toEqual([]);
  });

  it('drops a cut not sent by clock-out', async () => {
    const db = await getDb();
    const start = Date.now() - 60 * MIN;
    const id = await session(start, start, [['redmine:928', start, Date.now() - MIN]]);
    await db
      .collection('clockevents')
      .updateOne({ _id: new ObjectId(id) }, { $set: { endTime: null } });
    const { cutAt } = (await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId: id }, jwt))
      .result;
    await db
      .collection('clockevents')
      .updateOne({ _id: new ObjectId(id) }, { $set: { endTime: Date.now() } });
    const late = await wormhole('timeLog.forPeriod', { clockEventId: id, cutAt }, jwt);
    expect(late.ok).toBe(false);
    expect((await forPeriod(id)).result.budget).toBe(60);
  });

  it('leaves out a ticket-day the push dialog already sent, and skips one it sends after a freeze', async () => {
    // Sent from the dialog before anything froze: not this log's to send.
    const id = await session(at(16, 0), at(16, 30), [
      ['redmine:926', at(16, 0), at(16, 15)],
      ['redmine:927', at(16, 15), at(16, 30)],
    ]);
    await legacyEntry('926');
    const read = (await forPeriod(id)).result;
    expect(read.tickets.map((t) => t.key)).toEqual(['redmine:927']);
    expect(read.budget).toBe(15);

    // Frozen by a send that failed, then sent from the dialog: skipped on retry.
    refusing.add(927);
    const first = await send(id, [{ key: 'redmine:927', minutes: 15, github: [] }]);
    expect(first.result.sentToRedmineAt).toBeNull();
    await legacyEntry('927');
    refusing.clear();
    const retry = await send(id);
    expect(retry.result.results).toEqual([
      expect.objectContaining({ key: 'redmine:927', ok: false, reason: 'sent-from-panel' }),
    ]);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created).toEqual([]);
  });

  it('sends a day’s clocked-out sessions as one entry per ticket', async () => {
    const day2 = dateOf(2);
    const first = await session(
      atDay(2, 9, 0),
      atDay(2, 10, 0),
      [
        ['redmine:931', atDay(2, 9, 0), atDay(2, 9, 40)],
        [HUDDLE_TICKET, atDay(2, 9, 40), atDay(2, 10, 0)],
      ],
      day2,
    );
    const second = await session(
      atDay(2, 13, 0),
      atDay(2, 13, 30),
      [['redmine:931', atDay(2, 13, 0), atDay(2, 13, 30)]],
      day2,
    );

    expect(await unsentDays()).toContainEqual({
      date: day2,
      sessions: 2,
      clockEventIds: [first, second],
    });
    const read = (await forDay(day2)).result;
    expect([read.sessions, read.budget]).toEqual([2, 90]);
    expect(read.tickets.map((t) => t.key)).toEqual(['redmine:931', HUDDLE_TICKET]);

    const res = await sendDay(day2, [
      { key: 'redmine:931', minutes: 70, github: [] },
      { key: HUDDLE_TICKET, minutes: 20, github: [] },
    ]);
    expect(res.result.results.map((r) => [r.key, r.ok])).toEqual([['redmine:931', true]]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created).toEqual([
      expect.objectContaining({ issue_id: 931, hours: 1.17, spent_on: day2 }),
    ]);

    // The day is gone, and its sessions can't go again on their own.
    expect((await unsentDays()).map((each) => each.date)).not.toContain(day2);
    expect((await forDay(day2)).ok).toBe(false);
    const alone = await send(first, [{ key: 'redmine:931', minutes: 40, github: [] }]);
    expect(alone.error).toMatch(/only be changed in Redmine/);
    expect(created).toHaveLength(1);
  });

  it('keeps relinked runs independent through edits, a partial send and a retry', async () => {
    const key = `huddle:${new ObjectId().toHexString()}`;
    const id = await session(at(6, 0), at(7, 0), [
      [key, at(6, 0), at(6, 20), date, '1101'],
      [key, at(6, 20), at(7, 0), date, '1102'],
    ]);
    const read = (await forPeriod(id)).result;
    const other = read.tickets[1].key;
    expect(other).not.toBe(key);
    expect(read.tickets).toMatchObject([
      {
        key,
        baseKey: key,
        redmineIssueId: '1101',
        evenMinutes: 20,
        redmine: { subject: 'Issue 1101' },
      },
      {
        key: other,
        baseKey: key,
        redmineIssueId: '1102',
        evenMinutes: 40,
        redmine: { subject: 'Issue 1102' },
      },
    ]);
    // A pre-relink prompt, or a changed first destination with unchanged row keys.
    expect((await send(id, [{ key, minutes: 60 }])).ok).toBe(false);
    expect(
      (
        await send(id, [
          { key, minutes: 30, redmineIssueId: '1103' },
          { key: other, minutes: 30, redmineIssueId: '1102' },
        ])
      ).ok,
    ).toBe(false);
    expect(created).toEqual([]);
    expect((await forPeriod(id)).result.sendStartedAt).toBeNull();

    refusing.add(1102);
    const partial = await send(id, [
      { key, minutes: 30, redmineIssueId: '1101' },
      { key: other, minutes: 30, redmineIssueId: '1102' },
    ]);
    expect(partial.result.sentToRedmineAt).toBeNull();
    expect(created.map((row) => row.issue_id)).toEqual([1101]);
    // A later edit cannot redirect the retry to a third issue or change its coverage.
    await (
      await getDb()
    )
      .collection('timers')
      .updateOne(
        { clockEventId: id, redmineIssueId: '1102' },
        { $set: { redmineIssueId: '1103' } },
      );
    expect((await forPeriod(id)).result.tickets).toMatchObject([
      { key, baseKey: key, redmineIssueId: '1101', sent: true },
      { key: other, baseKey: key, redmineIssueId: '1102', sent: false },
    ]);
    refusing.clear();
    const retry = await send(id);
    expect(retry.result.results).toMatchObject([{ key: other, ok: true }]);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((row) => [row.issue_id, row.spent_on, row.hours])).toEqual([
      [1101, date, 0.5],
      [1102, date, 0.5],
    ]);
    expect(await ledger({ ticketKey: key })).toMatchObject([
      { ticketId: '1101', date, syncedSeconds: 1200, syncedHours: 0.5 },
      { ticketId: '1102', date, syncedSeconds: 2400, syncedHours: 0.5 },
    ]);
  });

  it('keeps a relink across sessions separate and covers a zero share on its own issue', async () => {
    const day4 = dateOf(4);
    const key = `huddle:${new ObjectId().toHexString()}`;
    await session(atDay(4, 5, 0), atDay(4, 5, 30), [
      [key, atDay(4, 5, 0), atDay(4, 5, 30), day4, '1104'],
    ]);
    await session(atDay(4, 6, 0), atDay(4, 7, 0), [
      [key, atDay(4, 6, 0), atDay(4, 7, 0), day4, '1105'],
    ]);
    const read = (await forDay(day4)).result;
    expect(read.entries).toMatchObject([
      { key, redmineIssueId: '1104', minutes: 30 },
      { redmineIssueId: '1105', minutes: 60 },
    ]);
    const sent = await sendDay(day4, [
      { ...read.entries[0], minutes: 90 },
      { ...read.entries[1], minutes: 0 },
    ]);
    expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((row) => [row.issue_id, row.spent_on, row.hours])).toEqual([
      [1104, day4, 1.5],
    ]);
    expect(await ledger({ ticketKey: key })).toMatchObject([
      { ticketId: '1104', date: day4, syncedSeconds: 1800, syncedHours: 1.5 },
      {
        ticketId: '1105',
        date: day4,
        syncedSeconds: 3600,
        syncedHours: 0,
        coveredAt: expect.any(Date),
      },
    ]);
    const preview = await wormhole<{ rows: { ticketId: string }[] }>(
      'redmine.timeEntries.preview',
      {},
      jwt,
    );
    expect(preview.result.rows.filter((row) => ['1104', '1105'].includes(row.ticketId))).toEqual(
      [],
    );
  });

  it('can save a local-only day and cover every zero-minute Redmine timer without posting', async () => {
    const workDate = dateOf(4);
    const start = atDay(4, 8, 0);
    const end = atDay(4, 9, 0);
    const clockEventId = await session(
      start,
      end,
      [
        ['redmine:1120', start, end],
        [HUDDLE_TICKET, start, end],
      ],
      workDate,
    );
    const save = (minutes: number) =>
      wormhole<Sent>(
        'timeLog.sendDay',
        {
          date: workDate,
          clockEventIds: [clockEventId],
          budget: 60,
          entries: [
            { key: 'redmine:1120', minutes, github: [] },
            { key: HUDDLE_TICKET, minutes: 60 - minutes, github: [] },
          ],
          sends: [],
          localOnly: true,
        },
        jwt,
      );
    expect((await save(1)).error).toMatch(/now includes Redmine time/);
    expect((await forDay(workDate)).result.sendStartedAt).toBeNull();
    expect((await save(0)).result).toEqual({ results: [], sentToRedmineAt: expect.any(Number) });
    expect(created).toEqual([]);
    expect(await ledger({ ticketId: '1120' })).toMatchObject([
      {
        syncedSeconds: 3600,
        syncedHours: 0,
        redmineTimeEntryId: null,
        coveredAt: expect.any(Date),
      },
    ]);
    expect((await unsentDays()).map((each) => each.date)).not.toContain(workDate);
  });

  it('keeps a running timer on its original ticket after a mid-session send', async () => {
    const db = await getDb();
    const start = Date.now() - 30 * MIN;
    const clockEventId = await session(start, start, [[HUDDLE_TICKET, start, start, date, '101']]);
    const shift = { _id: new ObjectId(clockEventId) };
    await db.collection('clockevents').updateOne(shift, { $set: { endTime: null } });
    const run = await db
      .collection('timers')
      .findOneAndUpdate({ clockEventId }, { $set: { endTime: null, durationSeconds: null } });
    const { insertedId } = await db.collection('tickets').insertOne({
      title: 'Move destination',
      linkedIssue: { source: 'redmine', id: '202' },
    });
    const move = (entryId: string) =>
      wormhole('timers.updateEntry', { entryId, ticketId: insertedId.toHexString() }, jwt);
    try {
      const { cutAt } = (await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId }, jwt))
        .result;
      const entries = [{ key: HUDDLE_TICKET, minutes: 30 }];
      const sent = await wormhole<Sent>('timeLog.send', { clockEventId, cutAt, entries }, jwt);
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect((await move(run!.workItemId)).error).toMatch(/already included in a time log/i);
      expect(await db.collection('timers').findOne({ clockEventId })).toMatchObject({
        redmineIssueId: '101',
      });

      const endTime = cutAt + 30 * MIN;
      const durationSeconds = Math.floor((endTime - start) / 1000);
      await db.collection('clockevents').updateOne(shift, { $set: { endTime } });
      await db
        .collection('timers')
        .updateOne({ clockEventId }, { $set: { endTime, durationSeconds } });
      expect((await send(clockEventId, entries)).result.sentToRedmineAt).toEqual(
        expect.any(Number),
      );
      expect(created.map((row) => [row.issue_id, row.hours])).toEqual([
        [101, 0.5],
        [101, 0.5],
      ]);
      expect((await move(run!.workItemId)).error).toMatch(/already included in a time log/i);
      await expectLogged(HUDDLE_TICKET, 60);
      const preview = await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt);
      expect(preview.result.rows).toEqual([]);
    } finally {
      await db.collection('tickets').deleteOne({ _id: insertedId });
    }
  });

  it('allows moving a new run that started exactly at a sent cut', async () => {
    const db = await getDb();
    const cutAt = at(9, 30);
    const clockEventId = await session(at(9, 0), at(10, 0), [
      [HUDDLE_TICKET, cutAt, at(10, 0), date, '101'],
    ]);
    const run = await db.collection('timers').findOne({ clockEventId });
    await db
      .collection('timelogs')
      .insertOne({ userId, clockEventId, cutAt, sendStartedAt: cutAt });
    const { insertedId } = await db.collection('tickets').insertOne({
      title: 'Move destination',
      linkedIssue: { source: 'redmine', id: '202' },
    });
    try {
      const moved = await wormhole(
        'timers.updateEntry',
        { entryId: run!.workItemId, ticketId: insertedId.toHexString() },
        jwt,
      );
      expect(moved.ok).toBe(true);
      expect(await db.collection('timers').findOne({ clockEventId })).toMatchObject({
        redmineIssueId: '202',
      });
    } finally {
      await db.collection('tickets').deleteOne({ _id: insertedId });
    }
  });

  it('counts a mid-session send on the first open run and only the remainder when it stops', async () => {
    const db = await getDb();
    const start = Date.now() - 30 * MIN;
    const local = `huddle:${new ObjectId().toHexString()}`;
    const clockEventId = await session(start, start, [
      [HUDDLE_TICKET, start, start, date, '1125'],
      [local, start, start + 10 * MIN],
    ]);
    await db
      .collection('clockevents')
      .updateOne({ _id: new ObjectId(clockEventId) }, { $set: { endTime: null } });
    await db
      .collection('timers')
      .updateOne(
        { clockEventId, redmineIssueId: '1125' },
        { $set: { endTime: null, durationSeconds: null } },
      );

    const { cutAt } = (await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId }, jwt))
      .result;
    const sent = await wormhole<Sent>(
      'timeLog.send',
      {
        clockEventId,
        cutAt,
        entries: [
          { key: HUDDLE_TICKET, minutes: 20 },
          { key: local, minutes: 10 },
        ],
      },
      jwt,
    );
    expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
    const covered = Math.floor((cutAt - start) / 1000);
    expect(await ledger({ ticketId: '1125' })).toMatchObject([
      { syncedSeconds: covered, syncedHours: 0.33 },
    ]);

    // Only the approved 20 minutes are logged while the timer is running.
    await expectLogged('redmine:1125', 20);
    await expectLogged(HUDDLE_TICKET, 20);

    const endTime = cutAt + 10 * MIN;
    await db
      .collection('timers')
      .updateOne(
        { clockEventId, redmineIssueId: '1125' },
        { $set: { endTime, durationSeconds: covered + 10 * 60 } },
      );
    await expectLogged('redmine:1125', 30);
    await expectLogged(HUDDLE_TICKET, 30);
  });

  it.each(['same', 'different'])(
    'keeps a closed run on the %s ticket alongside a sent open run on one Redmine issue',
    async (which) => {
      const db = await getDb();
      const start = Date.now() - 30 * MIN;
      const issueId = '1126';
      const same = which === 'same';
      const other = same ? HUDDLE_TICKET : `huddle:${new ObjectId().toHexString()}`;
      // A prior run on this same ticket must also survive a later mid-session send.
      if (same)
        await session(start - 10 * MIN, start, [[other, start - 10 * MIN, start, date, issueId]]);
      const clockEventId = await session(start, start, [
        [HUDDLE_TICKET, start, start, date, issueId],
      ]);
      await db
        .collection('clockevents')
        .updateOne({ _id: new ObjectId(clockEventId) }, { $set: { endTime: null } });
      await db
        .collection('timers')
        .updateOne({ clockEventId }, { $set: { endTime: null, durationSeconds: null } });
      const { cutAt } = (await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId }, jwt))
        .result;
      const sent = await wormhole<Sent>(
        'timeLog.send',
        { clockEventId, cutAt, entries: [{ key: HUDDLE_TICKET, minutes: 30 }] },
        jwt,
      );
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));

      if (!same) {
        // A second ticket starts and stops after the cut while the first keeps running.
        const item = await db.collection('workitems').insertOne({
          userId,
          source: 'huddle',
          ticketId: other.split(':')[1],
          date,
          createdAt: new Date(),
        });
        await db.collection('timers').insertOne({
          userId,
          clockEventId,
          workItemId: item.insertedId.toHexString(),
          date,
          redmineIssueId: issueId,
          startTime: cutAt,
          endTime: cutAt + 10 * MIN,
          durationSeconds: 600,
        });
        await expectLogged(other, 10);
      }
      await expectLogged(HUDDLE_TICKET, same ? 40 : 30);
      await expectLogged(`redmine:${issueId}`, 40);

      // Closing the first run adds just its time since the cut.
      const endTime = cutAt + 15 * MIN;
      await db
        .collection('timers')
        .updateOne(
          { clockEventId, endTime: null },
          { $set: { endTime, durationSeconds: Math.floor((endTime - start) / 1000) } },
        );
      await expectLogged(HUDDLE_TICKET, same ? 55 : 45);
      await expectLogged(`redmine:${issueId}`, 55);
    },
  );

  describe('reporting frozen splits', () => {
    async function missedTicket(issueId?: string) {
      const db = await getDb();
      await db.collection('teams').insertOne({
        _id: new ObjectId(TEAM),
        name: 'Review team',
        members: [userId],
        admins: [userId],
      });
      const { insertedId } = await db.collection('tickets').insertOne({
        teamId: TEAM,
        title: 'Missed ticket',
        ...(issueId && { linkedIssue: { source: 'redmine', id: issueId } }),
      });
      return `huddle:${insertedId.toHexString()}`;
    }

    afterEach(async () => {
      const db = await getDb();
      await db.collection('tickets').deleteMany({ teamId: TEAM });
      await db.collection('teams').deleteOne({ _id: new ObjectId(TEAM) });
    });

    async function allocations(startMs: number, endMs: number) {
      type Allocation = { source: string; ticketId: string; allocatedSeconds: number };
      type Shift = { id: string; ticketAllocations: Allocation[] };
      const sheet = await wormhole<{ sessions: Shift[] }>(
        'clock.timesheet',
        { userId, startMs, endMs },
        jwt,
      );
      return Object.fromEntries(
        sheet.result.sessions.map(({ id, ticketAllocations }) => {
          const byTicket = Object.fromEntries(
            ticketAllocations.map((row) => [`${row.source}:${row.ticketId}`, row.allocatedSeconds]),
          );
          expect(Object.keys(byTicket)).toHaveLength(ticketAllocations.length);
          return [id, byTicket] as const;
        }),
      );
    }

    it.each(['period', 'day'])(
      'keeps timed and missed linked shares from an approved %s after disconnecting Redmine',
      async (kind) => {
        const missed = await missedTicket('1128');
        const id = await session(at(8, 0), at(9, 0), [
          [HUDDLE_TICKET, at(8, 0), at(9, 0), date, '1127'],
        ]);
        const entries = [
          { key: HUDDLE_TICKET, minutes: 15 },
          { key: missed, minutes: 45, manual: { date, issueId: '1128' } },
        ];
        const sent = kind === 'day' ? await sendDay(date, entries) : await send(id, entries);
        expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
        await expectLogged(HUDDLE_TICKET, 15);
        await expectLogged(missed, 45);

        expect((await wormhole('redmine.disconnect', {}, jwt)).result).toMatchObject({
          connected: false,
        });
        await expectLogged(HUDDLE_TICKET, 15);
        await expectLogged(missed, 45);
        expect(await allocations(at(8, 0), at(9, 0))).toEqual({
          [id]: { [HUDDLE_TICKET]: 900, [missed]: 2700 },
        });

        // The saved split leaves subsequent unreviewed time intact.
        await session(at(9, 0), at(9, 10), [[HUDDLE_TICKET, at(9, 0), at(9, 10), date, '1127']]);
        await expectLogged(HUDDLE_TICKET, 25);
      },
    );

    it.each(['period', 'day'])(
      'reports a local split with a direct issue until a %s send replaces it',
      async (kind) => {
        const issue = 'redmine:1141';
        const clockEventId = await session(at(9, 0), at(10, 0), [
          [issue, at(9, 0), at(9, 30)],
          [HUDDLE_TICKET, at(9, 30), at(10, 0)],
        ]);
        const split = (minutes: number) => [
          { key: issue, minutes },
          { key: HUDDLE_TICKET, minutes: 60 - minutes },
        ];
        const save = (entries: unknown[]) =>
          wormhole('timeLog.save', { clockEventId, entries }, jwt);
        const check = async (minutes: number) => {
          expect(await allocations(at(9, 0), at(10, 0))).toEqual({
            [clockEventId]: { [issue]: minutes * 60, [HUDDLE_TICKET]: (60 - minutes) * 60 },
          });
          await expectLogged(HUDDLE_TICKET, 60 - minutes);
          await expectLogged(issue, minutes);
        };

        // A draft intended for Redmine does not become a local approval on disconnect.
        expect((await save(split(5))).ok).toBe(true);
        expect((await wormhole('redmine.disconnect', {}, jwt)).ok).toBe(true);
        await expectLogged(HUDDLE_TICKET, 30);
        await expectLogged(issue, 30);
        expect((await save(split(15))).ok).toBe(true);
        await check(15);

        expect((await wormhole('redmine.connect', { apiKey: 'not-a-real-key' }, jwt)).ok).toBe(
          true,
        );
        await check(15);
        expect(await ledger({})).toEqual([]);
        expect(created).toHaveLength(0);
        const sent =
          kind === 'day' ? await sendDay(date, split(20)) : await send(clockEventId, split(20));
        expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
        await check(20);
        expect(created).toHaveLength(1);
        expect((await wormhole('redmine.disconnect', {}, jwt)).ok).toBe(true);
        await check(20);
      },
    );

    it.each(['period', 'day'])(
      'counts an omitted overlapping TimeHuddle ticket as zero on a %s send',
      async (kind) => {
        const issue = 'redmine:1143';
        const id = await session(at(9, 0), at(10, 0), [
          [issue, at(9, 0), at(10, 0)],
          [HUDDLE_TICKET, at(9, 0), at(10, 0)],
        ]);
        const entries = [{ key: issue, minutes: 60 }];
        const sent = kind === 'day' ? await sendDay(date, entries) : await send(id, entries);
        expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
        expect(created).toMatchObject([{ issue_id: 1143, hours: 1 }]);
        await expectLogged(issue, 60);
        await expectLogged(HUDDLE_TICKET, 0);
        expect(await allocations(at(9, 0), at(10, 0))).toEqual({
          [id]: { [issue]: 3600, [HUDDLE_TICKET]: 0 },
        });
      },
    );

    it('keeps omitted issues at zero only for a complete local approval', async () => {
      const issue = 'redmine:1142';
      const clockEventId = await session(at(9, 0), at(10, 0), [
        [issue, at(9, 0), at(9, 30)],
        [HUDDLE_TICKET, at(9, 30), at(10, 0)],
      ]);
      const save = (minutes: number) =>
        wormhole('timeLog.save', { clockEventId, entries: [{ key: HUDDLE_TICKET, minutes }] }, jwt);
      expect((await wormhole('redmine.disconnect', {}, jwt)).ok).toBe(true);
      expect((await save(60)).ok).toBe(true);
      await expectLogged(issue, 0);
      await expectLogged(HUDDLE_TICKET, 60);
      expect((await save(10)).ok).toBe(true);
      await expectLogged(issue, 30);
      await expectLogged(HUDDLE_TICKET, 30);
      expect((await save(60)).ok).toBe(true);
      expect((await wormhole('redmine.connect', { apiKey: 'not-a-real-key' }, jwt)).ok).toBe(true);
      await expectLogged(issue, 0);
      // A Redmine draft is still a draft when the direct row was omitted.
      expect((await save(60)).ok).toBe(true);
      await expectLogged(issue, 30);
      await expectLogged(HUDDLE_TICKET, 30);
    });

    it('keeps a local approval stable when reconnecting reveals an earlier dialog send', async () => {
      const id = await session(at(8, 0), at(8, 30), [
        [HUDDLE_TICKET, at(8, 0), at(8, 15), date, '1140'],
        [HUDDLE_TICKET, at(8, 15), at(8, 30), date, '1140'],
      ]);
      const db = await getDb();
      await db.collection('redmine_time_syncs').insertOne({
        userId,
        ticketId: '1140',
        date,
        redmineTimeEntryId: ++lastEntryId,
        syncedSeconds: 900,
        syncedHours: 0.25,
        lastAttemptAt: new Date(at(8, 15)),
      });
      expect((await wormhole('redmine.disconnect', {}, jwt)).ok).toBe(true);
      const entries = [{ key: HUDDLE_TICKET, minutes: 30 }];
      expect((await wormhole('timeLog.save', { clockEventId: id, entries }, jwt)).ok).toBe(true);
      const approved = { [id]: { [HUDDLE_TICKET]: 1800 } };
      expect(await allocations(at(8, 0), at(8, 30))).toEqual(approved);
      expect((await wormhole('redmine.connect', { apiKey: 'not-a-real-key' }, jwt)).ok).toBe(true);
      expect(await allocations(at(8, 0), at(8, 30))).toEqual(approved);
    });

    it('rounds only unreviewed linked time after reconnecting to Redmine', async () => {
      const db = await getDb();
      const { insertedId } = await db.collection('organizations').insertOne({
        name: 'Rounding org',
        sourcePrefixes: [
          { host: new URL(BASE_URL!).hostname, prefix: 'RT', type: 'redmine', rounding: 'up15' },
        ],
      });
      try {
        await db.collection('teams').insertOne({
          _id: new ObjectId(TEAM),
          name: 'Review team',
          orgId: insertedId.toHexString(),
          members: [userId],
          admins: [userId],
        });
        const timed = (hour: number, minutes: number) =>
          session(at(hour, 0), at(hour, minutes), [
            [HUDDLE_TICKET, at(hour, 0), at(hour, 7), date, '1139'],
          ]);
        expect((await wormhole('redmine.disconnect', {}, jwt)).ok).toBe(true);
        const clockEventId = await timed(8, 10);
        const entries = [{ key: HUDDLE_TICKET, minutes: 10 }];
        expect((await wormhole('timeLog.save', { clockEventId, entries }, jwt)).ok).toBe(true);
        await expectLogged(HUDDLE_TICKET, 10);

        const connected = await wormhole('redmine.connect', { apiKey: 'not-a-real-key' }, jwt);
        expect(connected.result).toMatchObject({ connected: true });
        await expectLogged(HUDDLE_TICKET, 10);
        await expectLogged('redmine:1139', 10);
        expect(await allocations(at(8, 0), at(8, 10))).toEqual({
          [clockEventId]: { [HUDDLE_TICKET]: 600 },
        });

        // A second seven-minute timer rounds up to 15 on its own. A third
        // run with a session receipt adds only its approved minutes.
        await timed(9, 7);
        await expectLogged(HUDDLE_TICKET, 25);
        await expectLogged('redmine:1139', 25);
        const sent = await send(await timed(10, 15), [{ key: HUDDLE_TICKET, minutes: 15 }]);
        expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
        await expectLogged(HUDDLE_TICKET, 40);
        await expectLogged('redmine:1139', 40);
      } finally {
        await db.collection('organizations').deleteOne({ _id: insertedId });
      }
    });

    it('keeps a missed local ticket and the zero-minute Redmine timer after Save split', async () => {
      const key = await missedTicket();
      const issue = 'redmine:1121';
      const id = await session(at(8, 0), at(9, 0), [[issue, at(8, 0), at(9, 0)]]);
      const saved = await wormhole<Sent>(
        'timeLog.sendDay',
        {
          date,
          clockEventIds: [id],
          budget: 60,
          localOnly: true,
          entries: [
            { key: issue, minutes: 0 },
            { key, minutes: 60, manual: { date, issueId: null } },
          ],
        },
        jwt,
      );
      expect(saved.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect(created).toEqual([]);
      await expectLogged(key, 60);
      await expectLogged(issue, 0);
      expect(await allocations(at(8, 0), at(9, 0))).toEqual({
        [id]: { [key]: 3600, [issue]: 0 },
      });
      const db = await getDb();
      expect(await db.collection('timers').countDocuments({ clockEventId: id })).toBe(1);
    });

    it('shares the approved day across both shifts without duplicating the linked or missed time', async () => {
      const key = await missedTicket();
      const first = await session(at(8, 0), at(9, 0), [
        [HUDDLE_TICKET, at(8, 0), at(9, 0), date, '1122'],
      ]);
      const second = await session(at(13, 0), at(14, 0), [
        [HUDDLE_TICKET, at(13, 0), at(14, 0), date, '1122'],
      ]);
      const sent = await sendDay(date, [
        { key: HUDDLE_TICKET, minutes: 90 },
        { key, minutes: 30, manual: { date, issueId: null } },
      ]);
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect(await ledger({ ticketId: '1122' })).toMatchObject([
        { syncedSeconds: 7200, syncedHours: 1.5 },
      ]);
      await expectLogged(HUDDLE_TICKET, 90);
      await expectLogged('redmine:1122', 90);
      await expectLogged(key, 30);

      const both = await allocations(at(8, 0), at(14, 0));
      for (const ticket of [key, HUDDLE_TICKET]) {
        const seconds = (both[first][ticket] ?? 0) + (both[second][ticket] ?? 0);
        expect(seconds).toBe(ticket === key ? 1800 : 5400);
      }
      for (const id of [first, second]) {
        expect(Object.values(both[id]).reduce((a, b) => a + b, 0)).toBe(3600);
      }
      // Selecting just one shift must not give it the entire day's split.
      expect(await allocations(at(8, 0), at(9, 0))).toEqual({ [first]: both[first] });
      expect(await allocations(at(13, 0), at(14, 0))).toEqual({ [second]: both[second] });
    });

    it('combines linked and unlinked runs of one ticket only after accounting for the ledger', async () => {
      const id = await session(at(8, 0), at(9, 0), [
        [HUDDLE_TICKET, at(8, 0), at(8, 20), date, '1123'],
        [HUDDLE_TICKET, at(8, 20), at(8, 30)],
      ]);
      const sent = await send(id, [
        { key: HUDDLE_TICKET, redmineIssueId: '1123', minutes: 45 },
        { key: `${HUDDLE_TICKET}|redmine:none`, redmineIssueId: null, minutes: 15 },
      ]);
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
      expect(await ledger({ ticketId: '1123' })).toMatchObject([
        { syncedSeconds: 1200, syncedHours: 0.75 },
      ]);
      await expectLogged('redmine:1123', 45);
      await expectLogged(HUDDLE_TICKET, 60);
      expect(await allocations(at(8, 0), at(9, 0))).toEqual({ [id]: { [HUDDLE_TICKET]: 3600 } });
      const sheet = await wormhole(
        'clock.timesheet',
        { userId, startMs: at(8, 0), endMs: at(9, 0) },
        jwt,
      );
      expect(sheet.result).toMatchObject({
        sessions: [
          {
            id,
            ticketAllocations: [
              {
                redmineIssueId: null,
                parts: [
                  { redmineIssueId: '1123', reviewedSeconds: 2700, unreviewed: [] },
                  { redmineIssueId: null, reviewedSeconds: 900, unreviewed: [] },
                ],
              },
            ],
          },
        ],
      });
    });

    it.each(['period', 'day'])(
      'keeps the cut and counts only the remaining time in a final %s split',
      async (final) => {
        const db = await getDb();
        const start = Date.now() - 60 * MIN;
        const issue = 'redmine:1124';
        const id = await session(start, start, [
          [issue, start, start + 60 * MIN],
          [HUDDLE_TICKET, start, start + 60 * MIN],
        ]);
        const event = { _id: new ObjectId(id) };
        await db.collection('clockevents').updateOne(event, { $set: { endTime: null } });
        await db
          .collection('timers')
          .updateMany({ clockEventId: id }, { $set: { endTime: null, durationSeconds: null } });
        const { cutAt } = (
          await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId: id }, jwt)
        ).result;
        const split = (minutes: number) => [
          { key: issue, minutes },
          { key: HUDDLE_TICKET, minutes: 60 - minutes },
        ];
        const cut = await wormhole<Sent>(
          'timeLog.send',
          {
            clockEventId: id,
            cutAt,
            entries: split(0),
            localOnly: true,
          },
          jwt,
        );
        expect(cut.result.sentToRedmineAt).toEqual(expect.any(Number));
        const endTime = start + 120 * MIN;
        await db.collection('clockevents').updateOne(event, { $set: { endTime } });
        await db
          .collection('timers')
          .updateMany({ clockEventId: id }, { $set: { endTime, durationSeconds: 7200 } });

        // The cut should leave the unreviewed remainder of each run intact.
        const remaining = 7200 - Math.floor((cutAt - start) / 1000);
        expect(await allocations(start, endTime)).toEqual({
          [id]: { [HUDDLE_TICKET]: 3600 + remaining, [issue]: remaining },
        });
        const sent =
          final === 'period' ? await send(id, split(30)) : await sendDay(date, split(30));
        expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
        await expectLogged(HUDDLE_TICKET, 90);
        await expectLogged(issue, 30);
        expect(await allocations(start, endTime)).toEqual({
          [id]: { [HUDDLE_TICKET]: 5400, [issue]: 1800 },
        });
      },
    );
  });

  it('covers a ticket given no minutes, so the push dialog doesn’t offer it again', async () => {
    const day4 = dateOf(4);
    await session(
      atDay(4, 9, 0),
      atDay(4, 10, 0),
      [
        ['redmine:941', atDay(4, 9, 0), atDay(4, 10, 0)],
        ['redmine:942', atDay(4, 9, 0), atDay(4, 10, 0)],
      ],
      day4,
    );
    const res = await sendDay(day4, [
      { key: 'redmine:941', minutes: 60, github: [] },
      { key: 'redmine:942', minutes: 0, github: [] },
    ]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => c.issue_id)).toEqual([941]);
    const [covered] = await ledger({ ticketId: '942' });
    expect(covered).toMatchObject({
      redmineTimeEntryId: null,
      syncedSeconds: 3600,
      coveredAt: expect.any(Date),
    });
    const preview = await wormhole<{ rows: { ticketId: string }[] }>(
      'redmine.timeEntries.preview',
      {},
      jwt,
    );
    expect(preview.result.rows.map((row) => row.ticketId)).not.toContain('942');
  });

  it('covers a worked ticket left out of the entries as given no minutes', async () => {
    const day4 = dateOf(4);
    await session(
      atDay(4, 11, 0),
      atDay(4, 12, 0),
      [
        ['redmine:943', atDay(4, 11, 0), atDay(4, 12, 0)],
        ['redmine:944', atDay(4, 11, 0), atDay(4, 12, 0)],
      ],
      day4,
    );
    const res = await sendDay(day4, [{ key: 'redmine:943', minutes: 60, github: [] }]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => c.issue_id)).toEqual([943]);
    const [covered] = await ledger({ ticketId: '944' });
    expect(covered).toMatchObject({ syncedSeconds: 3600, coveredAt: expect.any(Date) });
  });

  it('splits a ticket worked across midnight into an entry per day', async () => {
    const [before, after] = [dateOf(6), dateOf(5)];
    await session(
      atDay(6, 23, 0),
      atDay(5, 1, 0),
      [
        ['redmine:951', atDay(6, 23, 0), atDay(5, 0, 0), before],
        ['redmine:951', atDay(5, 0, 0), atDay(5, 1, 0), after],
      ],
      before,
    );
    const res = await sendDay(before, [{ key: 'redmine:951', minutes: 120, github: [] }]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => [c.issue_id, c.hours, c.spent_on])).toEqual([
      [951, 1, before],
      [951, 1, after],
    ]);
    const rows = await ledger({ ticketId: '951' });
    expect(rows.map((r) => [r.date, r.syncedSeconds, r.syncedHours])).toEqual([
      [before, 3600, 1],
      [after, 3600, 1],
    ]);
  });

  it('posts an uninterrupted overnight timer on both local dates and covers the original work item only once', async () => {
    const [before, after] = [dateOf(6), dateOf(5)];
    const from = atDay(6, 23, 0);
    const to = atDay(5, 1, 0);
    await session(from, to, [['redmine:952', from, to]], before, 'UTC');
    expect((await forDay(before)).result.tickets).toMatchObject([
      {
        redmineDays: [
          { date: before, minutes: 60, sent: false },
          { date: after, minutes: 60, sent: false },
        ],
      },
    ]);
    const res = await sendDay(before, [{ key: 'redmine:952', minutes: 120, github: [] }]);
    expect(res.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => [c.issue_id, c.hours, c.spent_on])).toEqual([
      [952, 1, before],
      [952, 1, after],
    ]);
    expect(await ledger({ ticketId: '952' })).toMatchObject([
      { date: before, syncedSeconds: 3600 },
      { date: after, syncedSeconds: 3600, coverage: [{ date: before, seconds: 3600 }] },
    ]);
    await expectLogged('redmine:952', 120);
    const preview = await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt);
    expect(preview.result.rows).toEqual([]);
    // New time on the second date is fully available. The previous night's
    // entry covered the first date's timer, not this new one.
    await session(to, to + 30 * MIN, [['redmine:952', to, to + 30 * MIN]], after, 'UTC');
    const later = await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt);
    expect(later.result.rows).toMatchObject([{ date: after, seconds: 1800, hours: 0.5 }]);
    await expectLogged('redmine:952', 150);
  });

  it('generates dated GitHub comments from the full frozen split even on a partial retry', async () => {
    const [before, after] = [dateOf(6), dateOf(5)];
    const from = atDay(6, 23, 0);
    const to = atDay(5, 1, 0);
    const key = 'redmine:954';
    await session(from, to, [[key, from, to]], before, 'UTC');
    const github = [
      { url: OPEN_PR, minutes: 61 },
      { url: 'https://github.com/o/r/issues/8', minutes: 59 },
    ];
    const choices = [{ key, generatedGithubComment: true }];
    refusingDates.add(after);
    const partial = await sendDay(before, [{ key, minutes: 120, github }], choices);
    expect(partial.result.sentToRedmineAt).toBeNull();
    expect(created).toMatchObject([
      { spent_on: before, hours: 1, comments: 'o/r#1 0:31, o/r#8 0:29' },
    ]);

    refusingDates.clear();
    // A new request cannot change the frozen work or move the first date's minutes.
    const retry = await sendDay(before, [{ key, minutes: 120, github: [] }], choices);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created).toMatchObject([
      { spent_on: before, hours: 1, comments: 'o/r#1 0:31, o/r#8 0:29' },
      { spent_on: after, hours: 1, comments: 'o/r#1 0:30, o/r#8 0:30' },
    ]);
  });

  it('keeps explicitly typed comments on every date, even when they look generated', async () => {
    const [before, after] = [dateOf(6), dateOf(5)];
    const from = atDay(6, 23, 0);
    const to = atDay(5, 1, 0);
    const key = 'redmine:955';
    const id = await session(from, to, [[key, from, to]], before, 'UTC');
    const comment = 'o/r#1 2:00';
    const result = await send(
      id,
      [{ key, minutes: 120, github: [{ url: OPEN_PR, minutes: 120 }] }],
      [{ key, comment }],
    );
    expect(result.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map(({ spent_on, comments }) => [spent_on, comments])).toEqual([
      [before, comment],
      [after, comment],
    ]);
  });

  it('merges work from two timer dates into one overnight entry without offering either again', async () => {
    const [before, after] = [dateOf(6), dateOf(5)];
    const start = atDay(6, 23, 0);
    const split = atDay(5, 1, 0);
    const end = atDay(5, 2, 0);
    await session(
      start,
      end,
      [
        ['redmine:953', start, split, before],
        ['redmine:953', split, end, after],
      ],
      before,
      'UTC',
    );
    const sent = await sendDay(before, [{ key: 'redmine:953', minutes: 180, github: [] }]);
    expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => [c.hours, c.spent_on])).toEqual([
      [1, before],
      [2, after],
    ]);
    expect(await ledger({ ticketId: '953', date: after })).toMatchObject([
      {
        syncedSeconds: 7200,
        coverage: expect.arrayContaining([
          { date: before, seconds: 3600 },
          { date: after, seconds: 3600 },
        ]),
      },
    ]);
    await expectLogged('redmine:953', 180);
    expect(
      (await wormhole<{ rows: unknown[] }>('redmine.timeEntries.preview', {}, jwt)).result.rows,
    ).toEqual([]);
  });

  it('starts a day’s split from each session’s own even split', async () => {
    const day5 = dateOf(5);
    await session(
      atDay(5, 9, 0),
      atDay(5, 10, 0),
      [['redmine:961', atDay(5, 9, 0), atDay(5, 10, 0)]],
      day5,
    );
    await session(
      atDay(5, 11, 0),
      atDay(5, 14, 0),
      [['redmine:962', atDay(5, 11, 0), atDay(5, 14, 0)]],
      day5,
    );
    const read = (await forDay(day5)).result;
    expect(read.entries.map((entry) => [entry.key, entry.minutes])).toEqual([
      ['redmine:961', 60],
      ['redmine:962', 180],
    ]);
  });

  it('leaves out time the push dialog marked Never send, and keeps what came after', async () => {
    const day6 = dateOf(6);
    await session(
      atDay(6, 8, 0),
      atDay(6, 9, 0),
      [
        ['redmine:971', atDay(6, 8, 0), atDay(6, 8, 30)],
        ['redmine:972', atDay(6, 8, 30), atDay(6, 9, 0)],
      ],
      day6,
    );
    // 971's half hour was marked "Never send" in the push dialog after the session.
    await (await getDb()).collection('redmine_time_syncs').insertOne({
      userId,
      ticketId: '971',
      date: day6,
      source: 'redmine',
      redmineTimeEntryId: null,
      syncedSeconds: 1800,
      syncedHours: 0,
      discardedAt: new Date(atDay(6, 9, 30)),
      lastAttemptAt: null,
      failureReason: null,
    });
    const read = (await forDay(day6)).result;
    expect(read.tickets.map((t) => t.key)).toEqual(['redmine:972']);
    expect(read.budget).toBe(30);
  });

  it('keeps a partial period and its reservations past the seven-day discovery window', async () => {
    const old = dateOf(9);
    const start = atDay(9, 9, 0);
    const end = atDay(9, 10, 0);
    const clockEventId = await session(
      start,
      end,
      [
        ['redmine:1303', start, end],
        ['redmine:1304', start, end],
      ],
      old,
    );
    // A second old shift never went to review, so its raw time is still
    // available to the older dialog and it must not appear in the queue.
    await session(end, end + 30 * MIN, [['redmine:1305', end, end + 30 * MIN]], old);
    refusing.add(1304);
    const first = await send(clockEventId, [
      { key: 'redmine:1303', minutes: 30 },
      { key: 'redmine:1304', minutes: 30 },
    ]);
    expect(first.result.sentToRedmineAt).toBeNull();
    const queue = async () =>
      (await wormhole<{ reservedEntries: unknown[] }>('timeLog.days', {}, jwt)).result;
    const pending = await queue();
    expect(pending).toEqual({
      days: [],
      cuts: [{ clockEventId, cutAt: null, date: old }],
      reservedEntries: expect.arrayContaining([
        { ticketId: '1303', date: old },
        { ticketId: '1304', date: old },
      ]),
    });
    expect(pending.reservedEntries).toHaveLength(2);
    refusing.clear();
    expect((await send(clockEventId)).result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map(({ issue_id, hours }) => [issue_id, hours])).toEqual([
      [1303, 0.5],
      [1304, 0.5],
    ]);
    expect(await queue()).toEqual({ days: [], cuts: [], reservedEntries: [] });
  });

  it('lists a mid-session send that didn’t finish once its session ended', async () => {
    const day1 = dateOf(1);
    const id = await session(
      atDay(1, 15, 0),
      atDay(1, 16, 0),
      [['redmine:981', atDay(1, 15, 0), atDay(1, 16, 0)]],
      day1,
    );
    const cutAt = atDay(1, 15, 30);
    await (await getDb()).collection('timelogs').insertOne({
      userId,
      clockEventId: id,
      teamId: TEAM,
      cutAt,
      entries: [{ key: 'redmine:981', minutes: 30, github: [] }],
      savedAt: cutAt,
      sendStartedAt: cutAt,
      sentToRedmineAt: null,
      createdAt: cutAt,
    });
    const days = await wormhole<{ cuts: { clockEventId: string; cutAt: number; date: string }[] }>(
      'timeLog.days',
      {},
      jwt,
    );
    expect(days.result.cuts).toContainEqual({ clockEventId: id, cutAt, date: day1 });
  });

  it('keeps one pending cut when two land at once, and drops one a later send passed', async () => {
    const db = await getDb();
    const { insertedId } = await db.collection('clockevents').insertOne({
      userId,
      teamId: TEAM,
      startTime: Date.now() - 60 * MIN,
      endTime: null,
      accumulatedTime: 0,
    });
    const clockEventId = insertedId.toHexString();
    const cut = () => wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId }, jwt);
    await Promise.all([cut(), cut()]);
    const pending = await db
      .collection('timelogs')
      .find({ userId, clockEventId, cutAt: { $ne: null }, sendStartedAt: null })
      .toArray();
    expect(pending).toHaveLength(1);

    // An older unsent cut left beside a later one whose send started is cancelled.
    const older = pending[0].cutAt as number;
    await db.collection('timelogs').insertOne({
      userId,
      clockEventId,
      teamId: TEAM,
      cutAt: older + 1000,
      entries: [],
      savedAt: older + 1000,
      sendStartedAt: older + 1000,
      sentToRedmineAt: null,
      createdAt: older + 1000,
    });
    const stale = await wormhole('timeLog.forPeriod', { clockEventId, cutAt: older }, jwt);
    expect(stale.error).toMatch(/cancelled/);
    await db
      .collection('clockevents')
      .updateOne({ _id: insertedId }, { $set: { endTime: Date.now() } });
  });

  it('retries a day with its frozen shares after a timer is edited', async () => {
    const day2 = dateOf(2);
    await session(
      atDay(2, 15, 0),
      atDay(2, 16, 0),
      [
        ['redmine:936', atDay(2, 15, 0), atDay(2, 15, 30)],
        ['redmine:937', atDay(2, 15, 30), atDay(2, 16, 0)],
      ],
      day2,
    );
    refusing.add(937);
    const first = await sendDay(day2, [
      { key: 'redmine:936', minutes: 30, github: [] },
      { key: 'redmine:937', minutes: 30, github: [] },
    ]);
    expect(first.result.sentToRedmineAt).toBeNull();
    // 937's timer is edited to 50 minutes after the split froze.
    await (
      await getDb()
    )
      .collection('timers')
      .updateOne(
        { userId, startTime: atDay(2, 15, 30) },
        { $set: { endTime: atDay(2, 16, 20), durationSeconds: 50 * 60 } },
      );
    refusing.clear();
    const retry = await sendDay(day2);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(created.map((c) => [c.issue_id, c.hours])).toEqual([
      [936, 0.5],
      [937, 0.5],
    ]);
    const [row] = await ledger({ ticketId: '937' });
    expect(row.syncedSeconds).toBe(30 * 60);
  });

  it('keeps a frozen ticket to retry after its work entry is deleted', async () => {
    const day3 = dateOf(3);
    await session(
      atDay(3, 15, 0),
      atDay(3, 16, 0),
      [
        ['redmine:938', atDay(3, 15, 0), atDay(3, 15, 30)],
        ['redmine:939', atDay(3, 15, 30), atDay(3, 16, 0)],
      ],
      day3,
    );
    refusing.add(939);
    const first = await sendDay(day3, [
      { key: 'redmine:938', minutes: 30, github: [] },
      { key: 'redmine:939', minutes: 30, github: [] },
    ]);
    expect(first.result.sentToRedmineAt).toBeNull();
    const db = await getDb();
    const item = await db.collection('workitems').findOne({ userId, ticketId: '939' });
    await db.collection('timers').deleteMany({ workItemId: item!._id.toHexString() });
    await db.collection('workitems').deleteOne({ _id: item!._id });

    // Another work entry relabelled onto a ticket the split never had.
    const moved = await session(
      atDay(3, 16, 0),
      atDay(3, 16, 30),
      [['redmine:940', atDay(3, 16, 0), atDay(3, 16, 30)]],
      day3,
    );
    const frozenDay = await db.collection('timelogdays').findOne({ userId, date: day3 });
    await db
      .collection<{ clockEventIds: string[] }>('timelogdays')
      .updateOne({ _id: frozenDay!._id }, { $push: { clockEventIds: moved } });

    const read = (await forDay(day3)).result;
    expect(read.tickets.map((t) => [t.key, t.sent])).toEqual([
      ['redmine:938', true],
      ['redmine:939', false],
    ]);
    refusing.clear();
    const retry = await sendDay(day3);
    expect(retry.result.results.map((r) => [r.key, r.ok])).toEqual([['redmine:939', true]]);
    expect(created.map((c) => [c.issue_id, c.hours])).toEqual([
      [938, 0.5],
      [939, 0.5],
    ]);
  });

  it('takes the minutes the push dialog logged off the session, not its raw time', async () => {
    const day4 = dateOf(4);
    await session(
      atDay(4, 16, 0),
      atDay(4, 16, 30),
      [
        ['redmine:973', atDay(4, 16, 0), atDay(4, 16, 10)],
        ['redmine:974', atDay(4, 16, 10), atDay(4, 16, 30)],
      ],
      day4,
    );
    // The dialog sent 973's 10 minutes rounded up to 15.
    await (await getDb()).collection('redmine_time_syncs').insertOne({
      userId,
      ticketId: '973',
      date: day4,
      source: 'redmine',
      redmineTimeEntryId: ++lastEntryId,
      syncedSeconds: 600,
      syncedHours: 0.25,
      lastAttemptAt: new Date(atDay(4, 17, 0)),
      failureReason: null,
    });
    const read = (await forDay(day4)).result;
    expect(read.tickets.map((t) => t.key)).toEqual(['redmine:974']);
    expect(read.budget).toBe(15);
  });

  it('retries a frozen day after one of its sessions is deleted', async () => {
    const day2 = dateOf(2);
    await session(
      atDay(2, 17, 0),
      atDay(2, 17, 30),
      [['redmine:945', atDay(2, 17, 0), atDay(2, 17, 30)]],
      day2,
    );
    const second = await session(
      atDay(2, 18, 0),
      atDay(2, 18, 30),
      [['redmine:946', atDay(2, 18, 0), atDay(2, 18, 30)]],
      day2,
    );
    refusing.add(946);
    const first = await sendDay(day2, [
      { key: 'redmine:945', minutes: 30, github: [] },
      { key: 'redmine:946', minutes: 30, github: [] },
    ]);
    expect(first.result.sentToRedmineAt).toBeNull();
    await (await getDb()).collection('clockevents').deleteOne({ _id: new ObjectId(second) });

    expect((await forDay(day2)).ok).toBe(true);
    refusing.clear();
    const retry = await sendDay(day2);
    expect(retry.result.results.map((r) => [r.key, r.ok])).toEqual([['redmine:946', true]]);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
  });

  it('refuses a day that changed since the prompt read it', async () => {
    const day1 = dateOf(1);
    const first = await session(at(16, 0), at(17, 0), [['redmine:991', at(16, 0), at(17, 0)]]);
    const shown = (await forDay(day1)).result;
    expect(shown).toMatchObject({ clockEventIds: [first], budget: 60 });
    // Another session of the day ends after the prompt opened.
    await session(
      atDay(1, 18, 0),
      atDay(1, 19, 0),
      [['redmine:991', atDay(1, 18, 0), atDay(1, 19, 0)]],
      day1,
    );
    const stale = await sendDay(day1, [], [], shown);
    expect(stale.error).toMatch(/changed since you opened it/);
    expect(created).toEqual([]);
  });

  it('refuses a day’s split over its budget, and retries a day with its entries frozen', async () => {
    const day3 = dateOf(3);
    await session(
      atDay(3, 9, 0),
      atDay(3, 10, 0),
      [
        ['redmine:934', atDay(3, 9, 0), atDay(3, 9, 30)],
        ['redmine:935', atDay(3, 9, 30), atDay(3, 10, 0)],
      ],
      day3,
    );
    const over = await sendDay(day3, [
      { key: 'redmine:934', minutes: 40, github: [] },
      { key: 'redmine:935', minutes: 40, github: [] },
    ]);
    expect(over.error).toMatch(/more than the session/);

    refusing.add(935);
    const firstTry = await sendDay(day3, [
      { key: 'redmine:934', minutes: 20, github: [] },
      { key: 'redmine:935', minutes: 40, github: [] },
    ]);
    expect(firstTry.result.sentToRedmineAt).toBeNull();
    expect((await forDay(day3)).result.sendStartedAt).toEqual(expect.any(Number));

    refusing.clear();
    const retry = await sendDay(day3, [{ key: 'redmine:934', minutes: 60, github: [] }]);
    expect(retry.result.results.map((r) => [r.key, r.ok])).toEqual([['redmine:935', true]]);
    expect(created.map((c) => [c.issue_id, c.hours])).toEqual([
      [934, 0.33],
      [935, 0.67],
    ]);
  });

  it('rejects a changed destination and keeps an untimed session available until retry succeeds', async () => {
    const clockEventId = await session(at(6, 0), at(7, 0), []);
    const ref = { clockEventId, tz: 'UTC' };
    const key = 'redmine:992';
    const preview = await wormhole<Period['tickets'][number]>(
      'timeLog.previewTicket',
      { ...ref, key },
      jwt,
    );
    expect(preview.result).toMatchObject({
      key,
      timerSeconds: 0,
      manual: { date, issueId: '992' },
      redmine: { subject: 'Issue 992', activityName: 'Development' },
    });
    const entry = { key, minutes: 60, github: [], manual: preview.result.manual };
    const forged = { ...entry, manual: { date, issueId: '993' } };
    const refused = await wormhole('timeLog.send', { ...ref, entries: [forged] }, jwt);
    expect(refused.ok).toBe(false);
    expect(created).toEqual([]);
    expect((await forPeriod(clockEventId)).result.sendStartedAt).toBeNull();

    const unfinished = async () =>
      (
        await wormhole<{ cuts: { clockEventId: string; cutAt: number | null; date: string }[] }>(
          'timeLog.days',
          {},
          jwt,
        )
      ).result.cuts.filter((cut) => cut.clockEventId === clockEventId);
    refusing.add(992);
    const first = await wormhole<Sent>('timeLog.send', { ...ref, entries: [entry] }, jwt);
    expect(first.result.sentToRedmineAt).toBeNull();
    // Verifying the missed issue takes a Redmine round trip, but the first
    // send creates and freezes this log in a single action.
    const log = await (await getDb()).collection('timelogs').findOne({ userId, clockEventId });
    expect(log).toMatchObject({ createdAt: log!.savedAt, sendStartedAt: log!.savedAt });
    expect(await unfinished()).toEqual([{ clockEventId, cutAt: null, date }]);
    // A legacy client sends a different run on the same issue and date.
    // It cannot have covered the hour with no timer that we are retrying.
    await session(at(7, 0), at(7, 30), [[key, at(7, 0), at(7, 30)]]);
    await legacyEntry('992');
    refusing.clear();
    const sent = await send(clockEventId);
    expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(await unfinished()).toEqual([]);
    expect((await forPeriod(clockEventId)).result.entries).toEqual([entry]);
    expect((await send(clockEventId, [entry])).ok).toBe(false);
    expect(created).toEqual([expect.objectContaining({ issue_id: 992, hours: 1, spent_on: date })]);
    expect(await ledger({ ticketKey: key })).toMatchObject([
      { syncedSeconds: 0, syncedHours: 1, ticketKey: key },
    ]);
    await expectLogged(key, 90);
  });

  it('retries only the missed ticket in a 90/30 split across two timed sessions', async () => {
    const day2 = dateOf(2);
    for (const hour of [6, 7]) {
      const from = atDay(2, hour, 0);
      const to = atDay(2, hour + 1, 0);
      await session(from, to, [['redmine:994', from, to]], day2);
    }
    const key = 'redmine:995';
    const preview = await wormhole<Period['tickets'][number]>(
      'timeLog.previewTicket',
      { date: day2, key },
      jwt,
    );
    expect(preview.result).toMatchObject({
      key,
      timerSeconds: 0,
      manual: { date: day2, issueId: '995' },
      redmine: { subject: 'Issue 995' },
    });
    const entries = [
      { key: 'redmine:994', minutes: 90, github: [] },
      { key, minutes: 30, github: [], manual: preview.result.manual },
    ];
    const wrongDay = { ...entries[1], manual: { date, issueId: '995' } };
    expect((await sendDay(day2, [entries[0], wrongDay])).ok).toBe(false);
    expect(created).toEqual([]);
    refusing.add(995);
    const first = await sendDay(day2, entries);
    expect(first.result.sentToRedmineAt).toBeNull();
    expect(first.result.results.map((r) => [r.key, r.ok])).toEqual([
      ['redmine:994', true],
      [key, false],
    ]);
    const frozen = (await forDay(day2)).result;
    expect(frozen.entries).toEqual(entries);
    expect(frozen.tickets).toContainEqual(
      expect.objectContaining({ key, sent: false, manual: preview.result.manual, timerSeconds: 0 }),
    );
    refusing.clear();
    const retry = await sendDay(day2);
    expect(retry.result.sentToRedmineAt).toEqual(expect.any(Number));
    expect(retry.result.results.map((r) => [r.key, r.ok])).toEqual([[key, true]]);
    expect(created.map((c) => [c.issue_id, c.hours, c.spent_on])).toEqual([
      [994, 1.5, day2],
      [995, 0.5, day2],
    ]);
    expect(await ledger({ ticketId: '994' })).toMatchObject([{ syncedSeconds: 7200 }]);
    expect(await ledger({ ticketId: '995' })).toMatchObject([
      { syncedSeconds: 0, syncedHours: 0.5 },
    ]);
    const db = await getDb();
    expect(await db.collection('workitems').countDocuments({ userId, ticketId: '995' })).toBe(0);
    expect((await forDay(day2)).ok).toBe(false);
    await expectLogged(key, 30);
  });

  it('counts a missed linked ticket on its own page and its issue, once even after a later run', async () => {
    const db = await getDb();
    const { insertedId: team } = await db.collection('teams').insertOne({
      name: 'Missed ticket team',
      members: [userId],
      admins: [userId],
    });
    const teamId = team.toHexString();
    try {
      const { insertedId } = await db.collection('tickets').insertOne({
        teamId,
        title: 'Missed linked ticket',
        linkedIssue: { source: 'redmine', id: '996' },
      });
      const key = `huddle:${insertedId.toHexString()}`;
      const id = await session(at(4, 0), at(4, 30), []);
      const sent = await send(id, [{ key, minutes: 30, manual: { date, issueId: '996' } }]);
      expect(sent.result.sentToRedmineAt).toEqual(expect.any(Number));
      await expectLogged(key, 30);
      await expectLogged('redmine:996', 30);

      const later = await session(at(4, 30), at(4, 40), [[key, at(4, 30), at(4, 40)]]);
      await db
        .collection('timers')
        .updateOne({ clockEventId: later }, { $set: { redmineIssueId: '996' } });
      await expectLogged(key, 40);
      await expectLogged('redmine:996', 40);
    } finally {
      await db.collection('tickets').deleteMany({ teamId });
      await db.collection('teams').deleteOne({ _id: team });
    }
  });
});
