/**
 * The session time log (#981) — wormhole REST tests for `timeLog.*`.
 *
 * Sessions, breaks, work items and timers are written straight to the
 * database, so every time is known and the budget can be checked exactly.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const USER = { name: 'Time Log User', email: 'wh-time-log@test.dev', password: 'Password1!' };
const OTHER = {
  name: 'Time Log Other',
  email: 'wh-time-log-other@test.dev',
  password: 'Password1!',
};
const PR = 'https://github.com/mieweb/timehuddle/pull/981';
const MIN = 60_000;
const day = new Date(Date.now() - 24 * 60 * MIN);
const at = (h: number, m: number) =>
  Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m);
const date = new Date(at(0, 0)).toISOString().split('T')[0];

type Period = {
  start: number;
  end: number;
  final: boolean;
  interface: string;
  budget: number;
  workedMinutes: number;
  tickets: {
    key: string;
    title: string | null;
    manual?: { date: string; issueId: string | null };
    timerSeconds: number;
    evenMinutes: number;
    github: { url: string }[];
  }[];
  entries: { key: string; minutes: number }[];
  savedAt: number | null;
};

let jwt: string;
let otherJwt: string;
let userId: string;
let teamId: string;
let ended: string;
let open: string;
const ticketIds: string[] = [];
const keys = () => ticketIds.map((id) => `huddle:${id}`);

async function addSession(startTime: number, endTime: number | null) {
  const db = await getDb();
  const { insertedId } = await db.collection('clockevents').insertOne({
    userId,
    teamId,
    startTime,
    endTime,
    accumulatedTime: 0,
    createdAt: new Date(startTime),
  });
  return insertedId.toHexString();
}

async function addTimer(
  clockEventId: string,
  ticketId: string,
  startTime: number,
  endTime: number | null,
) {
  const db = await getDb();
  const { insertedId } = await db
    .collection('workitems')
    .insertOne({ userId, teamId, ticketId, date, createdAt: new Date(startTime) });
  await db.collection('timers').insertOne({
    workItemId: insertedId.toHexString(),
    userId,
    clockEventId,
    date,
    startTime,
    endTime,
    durationSeconds: endTime ? (endTime - startTime) / 1000 : null,
  });
  return insertedId.toHexString();
}

beforeAll(async () => {
  await purgeUser(USER.email);
  await purgeUser(OTHER.email);
  jwt = (await createUserAndGetJwt(USER)).jwt;
  otherJwt = (await createUserAndGetJwt(OTHER)).jwt;
  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);
  const team = {
    _id: new ObjectId(),
    name: 'WH Time Log',
    members: [userId],
    admins: [userId],
    code: 'WHTIMELOG',
  };
  await db.collection('teams').insertOne(team);
  teamId = team._id.toHexString();
  for (const [title, description] of [
    ['Parallel timers', `Work: ${PR} and again ${PR}`],
    ['Session log', ''],
  ]) {
    const { insertedId } = await db.collection('tickets').insertOne({
      teamId,
      title,
      description,
      status: 'open',
      createdBy: userId,
      createdAt: new Date(),
    });
    ticketIds.push(insertedId.toHexString());
  }

  // 8:12–4:47 with a 30-minute lunch: 8h 5m worked.
  ended = await addSession(at(8, 12), at(16, 47));
  await db.collection('clockbreaks').insertOne({
    clockEventId: ended,
    startTime: at(12, 0),
    endTime: at(12, 30),
    type: 'meal',
  });
  await addTimer(ended, ticketIds[0], at(8, 20), at(12, 0));
  await addTimer(ended, ticketIds[1], at(9, 0), at(16, 0));

  open = await addSession(Date.now() - 60 * MIN, null);
  await addTimer(open, ticketIds[0], Date.now() - 50 * MIN, null);
});

afterAll(async () => {
  const db = await getDb();
  await db.collection('timelogs').deleteMany({ userId });
  await db.collection('timers').deleteMany({ userId });
  await db.collection('workitems').deleteMany({ userId });
  await db.collection('clockbreaks').deleteMany({ clockEventId: { $in: [ended, open] } });
  await db.collection('tickets').deleteMany({ teamId });
  await db.collection('teams').deleteMany({ code: 'WHTIMELOG' });
  await purgeUser(USER.email);
  await purgeUser(OTHER.email);
  await closeDb();
});

describe('timeLog.forPeriod', () => {
  it('shares an ended session’s worked time evenly across the tickets worked', async () => {
    const res = await wormhole<Period>('timeLog.forPeriod', { clockEventId: ended }, jwt);
    expect(res.ok).toBe(true);
    const period = res.result;
    expect(period).toMatchObject({
      start: at(8, 12),
      end: at(16, 47),
      final: true,
      interface: 'github',
    });
    expect(period.budget).toBe(485);
    expect(period.tickets.map((t) => t.key)).toEqual(keys());
    expect(period.tickets[0]).toMatchObject({ title: 'Parallel timers', timerSeconds: 220 * 60 });
    // Not a Redmine user: the GitHub card lists no linked work, so none is looked up.
    expect(period.tickets[0].github).toEqual([]);
    expect(period.entries.map((e) => e.minutes)).toEqual([243, 242]);
    expect(period.tickets.map((t) => t.evenMinutes)).toEqual([243, 242]);
    expect(period.savedAt).toBeNull();
  });

  it('has no final period while the session is open, and none for someone else', async () => {
    expect((await wormhole('timeLog.forPeriod', { clockEventId: open }, jwt)).ok).toBe(false);
    expect((await wormhole('timeLog.forPeriod', { clockEventId: ended }, otherJwt)).ok).toBe(false);
  });
});

describe('timeLog.save', () => {
  it('refuses entries over the budget or for tickets not worked', async () => {
    const [a, b] = keys();
    const over = await wormhole(
      'timeLog.save',
      {
        clockEventId: ended,
        entries: [
          { key: a, minutes: 300 },
          { key: b, minutes: 186 },
        ],
      },
      jwt,
    );
    expect(over.ok).toBe(false);
    const stranger = await wormhole(
      'timeLog.save',
      { clockEventId: ended, entries: [{ key: 'huddle:nope', minutes: 1 }] },
      jwt,
    );
    expect(stranger.ok).toBe(false);
    const githubOver = await wormhole(
      'timeLog.save',
      {
        clockEventId: ended,
        entries: [{ key: a, minutes: 10, github: [{ url: PR, minutes: 11 }] }],
      },
      jwt,
    );
    expect(githubOver.ok).toBe(false);
  });

  it('saves entries and reads them back', async () => {
    const [a, b] = keys();
    const entries = [
      { key: a, minutes: 300, github: [{ url: PR, minutes: 120 }] },
      { key: b, minutes: 185, github: [] },
    ];
    const saved = await wormhole<{ savedAt: number }>(
      'timeLog.save',
      { clockEventId: ended, entries },
      jwt,
    );
    expect(saved.ok).toBe(true);
    const period = (await wormhole<Period>('timeLog.forPeriod', { clockEventId: ended }, jwt))
      .result;
    expect(period.entries).toEqual(entries.map((entry) => ({ ...entry, redmineIssueId: null })));
    expect(period.savedAt).toBe(saved.result.savedAt);
    const logs = (await getDb()).collection('timelogs');
    const key = { userId, clockEventId: ended, cutAt: null };
    expect(await logs.findOne(key)).toMatchObject({ createdAt: saved.result.savedAt });
    const revised = await wormhole<{ savedAt: number }>(
      'timeLog.save',
      { clockEventId: ended, entries },
      jwt,
    );
    expect(await logs.findOne(key)).toMatchObject({
      createdAt: saved.result.savedAt,
      savedAt: revised.result.savedAt,
    });
  });
});

describe('reporting reviewed local time', () => {
  it('combines relinked rows under the original ticket when saving without a Redmine account', async () => {
    const db = await getDb();
    const { insertedId } = await db.collection('tickets').insertOne({ title: 'Relinked', teamId });
    const ticketId = insertedId.toHexString();
    const key = `huddle:${ticketId}`;
    const clockEventId = await addSession(at(2, 0), at(3, 0));
    for (const [startTime, endTime, redmineIssueId] of [
      [at(2, 0), at(2, 10), '101'],
      [at(2, 10), at(2, 30), '202'],
    ] as const) {
      await addTimer(clockEventId, ticketId, startTime, endTime);
      await db
        .collection('timers')
        .updateOne({ clockEventId, startTime }, { $set: { redmineIssueId } });
    }

    // Edited timer time sets the destination weights even without a Redmine account.
    await db
      .collection('timers')
      .updateOne({ clockEventId, redmineIssueId: '101' }, { $set: { durationSeconds: 300 } });
    const entries = [
      { key, baseKey: key, redmineIssueId: '101', minutes: 30 },
      { key: `${key}|redmine:202`, baseKey: key, redmineIssueId: '202', minutes: 30 },
    ];
    expect((await wormhole('timeLog.save', { clockEventId, entries }, jwt)).ok).toBe(true);
    const saved = await wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
    expect(saved.result.entries).toMatchObject(entries);
    expect(saved.result.tickets).toMatchObject([
      { redmineIssueId: '101', timerSeconds: 600, destinationSeconds: 300, evenMinutes: 12 },
      { redmineIssueId: '202', timerSeconds: 1200, destinationSeconds: 1200, evenMinutes: 48 },
    ]);

    const ticket = { source: 'huddle', ticketId };
    const page = await wormhole('timers.getTicketTotal', ticket, jwt);
    const list = await wormhole('timers.getTicketTotals', { tickets: [ticket] }, jwt);
    expect(page.result).toMatchObject({ totalSeconds: 3600 });
    expect(list.result).toMatchObject({ totals: { [key]: 3600 } });
    const sheet = await wormhole(
      'clock.timesheet',
      { userId, startMs: at(2, 0), endMs: at(3, 0) },
      jwt,
    );
    expect(sheet.result).toMatchObject({
      sessions: [
        {
          id: clockEventId,
          ticketAllocations: [
            {
              ...ticket,
              allocatedSeconds: 3600,
              redmineIssueId: '101',
              parts: [
                { redmineIssueId: '101', reviewedSeconds: 1800, unreviewed: [] },
                { redmineIssueId: '202', reviewedSeconds: 1800, unreviewed: [] },
              ],
            },
          ],
        },
      ],
    });
  });

  it('keeps a moved timer covered until the local allocation is revised', async () => {
    const db = await getDb();
    const tickets: { source: string; ticketId: string }[] = [];
    for (const title of ['Original ticket', 'Moved timer']) {
      const { insertedId } = await db.collection('tickets').insertOne({ teamId, title });
      tickets.push({ source: 'huddle', ticketId: insertedId.toHexString() });
    }
    const [a, b] = tickets;
    const [original, moved] = tickets.map(({ ticketId }) => `huddle:${ticketId}`);
    const start = at(3, 0);
    const end = at(4, 0);
    const clockEventId = await addSession(start, end);
    const entryId = await addTimer(clockEventId, a.ticketId, start, end);
    const save = (key: string) =>
      wormhole('timeLog.save', { clockEventId, entries: [{ key, minutes: 60 }] }, jwt);
    expect((await save(original)).ok).toBe(true);
    const move = await wormhole('timers.updateEntry', { entryId, ticketId: b.ticketId }, jwt);
    expect(move.ok).toBe(true);

    const sheet = await wormhole('clock.timesheet', { userId, startMs: start, endMs: start }, jwt);
    expect(sheet.result).toMatchObject({
      sessions: [
        {
          id: clockEventId,
          ticketSessions: [{ ...b, durationSeconds: 3600 }],
          ticketAllocations: [
            { ...a, allocatedSeconds: 3600 },
            { ...b, allocatedSeconds: 0, parts: [{ reviewedSeconds: 0, unreviewed: [] }] },
          ],
        },
      ],
    });
    // B must find the saved split even if A isn't on the same page.
    const list = async (page: typeof tickets) =>
      (await wormhole('timers.getTicketTotals', { tickets: page }, jwt)).result;
    const detail = async (ticket: typeof a) =>
      (await wormhole('timers.getTicketTotal', ticket, jwt)).result;
    expect(await list([b])).toEqual({ totals: {} });
    expect(await list(tickets)).toEqual({ totals: { [original]: 3600 } });
    expect(await detail(a)).toEqual({ totalSeconds: 3600 });
    expect(await detail(b)).toEqual({ totalSeconds: 0 });

    const reopened = await wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
    expect(reopened.result.tickets).toMatchObject([{ key: moved, evenMinutes: 60 }]);
    expect(reopened.result.entries).toMatchObject([{ key: original, minutes: 60 }]);
    expect((await save(moved)).ok).toBe(true);
    expect(await list(tickets)).toEqual({ totals: { [moved]: 3600 } });
  });

  it('keeps the issue of a saved single-destination ticket after its timer moves away', async () => {
    const db = await getDb();
    const tickets: { source: string; ticketId: string }[] = [];
    for (const title of ['Linked once', 'Never linked', 'Timer moves here']) {
      const { insertedId } = await db.collection('tickets').insertOne({ teamId, title });
      tickets.push({ source: 'huddle', ticketId: insertedId.toHexString() });
    }
    const [linked, plain, target] = tickets;
    const start = at(5, 0);
    const end = at(6, 0);
    const clockEventId = await addSession(start, end);
    const linkedTimer = await addTimer(clockEventId, linked.ticketId, start, at(5, 30));
    await addTimer(clockEventId, plain.ticketId, at(5, 30), end);
    await db
      .collection('timers')
      .updateOne({ clockEventId, startTime: start }, { $set: { redmineIssueId: '101' } });
    const entries = [linked, plain].map(({ ticketId }) => ({
      key: `huddle:${ticketId}`,
      minutes: 30,
      github: [],
    }));
    expect((await wormhole('timeLog.save', { clockEventId, entries }, jwt)).ok).toBe(true);

    // Each saved row names the issue it went to, or null when unlinked, so that
    // later changes to the timers cannot decide where the minutes belong.
    const row = await db.collection('timelogs').findOne({ userId, clockEventId, cutAt: null });
    expect(row?.entries).toMatchObject([
      { key: entries[0].key, redmineIssueId: '101' },
      { key: entries[1].key, redmineIssueId: null },
    ]);

    const move = await wormhole(
      'timers.updateEntry',
      { entryId: linkedTimer, ticketId: target.ticketId },
      jwt,
    );
    expect(move.ok).toBe(true);
    const sheet = await wormhole<{
      sessions: {
        ticketAllocations: {
          ticketId: string;
          parts: { redmineIssueId: string | null; reviewedSeconds: number }[];
        }[];
      }[];
    }>('clock.timesheet', { userId, startMs: start, endMs: start }, jwt);
    const original = sheet.result.sessions[0].ticketAllocations.find(
      (each) => each.ticketId === linked.ticketId,
    );
    expect(original?.parts.find((part) => part.reviewedSeconds > 0)).toMatchObject({
      redmineIssueId: '101',
      reviewedSeconds: 1800,
    });
  });

  it('keeps a run the older dialog sent beside the time a saved split covers', async () => {
    const db = await getDb();
    const issue = '7301';
    const start = at(7, 0);
    const end = at(7, 30);
    const clockEventId = await addSession(start, end);
    const { insertedId } = await db
      .collection('workitems')
      .insertOne({ userId, teamId, source: 'redmine', ticketId: issue, date, createdAt: new Date() });
    for (const [from, to] of [
      [at(7, 0), at(7, 15)],
      [at(7, 15), at(7, 30)],
    ]) {
      await db.collection('timers').insertOne({
        workItemId: insertedId.toHexString(),
        userId,
        clockEventId,
        date,
        startTime: from,
        endTime: to,
        durationSeconds: (to - from) / 1000,
      });
    }
    // The push dialog sent the first run before the session log was saved.
    const dialogEntry = (Date.now() % 1_000_000_000) + 600_000_000;
    await db.collection('redmine_time_syncs').insertOne({
      userId,
      ticketId: issue,
      date,
      redmineTimeEntryId: dialogEntry,
      syncedSeconds: 900,
      syncedHours: 0.25,
      lastAttemptAt: new Date(at(7, 20)),
    });

    const key = `redmine:${issue}`;
    const period = await wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
    expect(period.result.budget).toBe(15);
    expect(
      (await wormhole('timeLog.save', { clockEventId, entries: [{ key, minutes: 15 }] }, jwt)).ok,
    ).toBe(true);

    const sheet = await wormhole<{
      sessions: {
        ticketAllocations: { ticketId: string; allocatedSeconds: number }[];
      }[];
    }>('clock.timesheet', { userId, startMs: start, endMs: start }, jwt);
    const allocation = sheet.result.sessions[0].ticketAllocations.find(
      (each) => each.ticketId === issue,
    );
    // 15 minutes the dialog sent, plus the 15 the split covers.
    expect(allocation?.allocatedSeconds).toBe(1800);
    await db.collection('redmine_time_syncs').deleteOne({ redmineTimeEntryId: dialogEntry });
  });

  it('replaces parallel timer totals, preserves the raw runs and counts a missed ticket once', async () => {
    const db = await getDb();
    const ids: string[] = [];
    for (const title of ['Development', 'Review', 'Meeting']) {
      const ticket = await db.collection('tickets').insertOne({ title, teamId });
      ids.push(ticket.insertedId.toHexString());
    }
    const from = at(1, 0);
    const end = at(2, 0);
    const id = await addSession(from, end);
    await addTimer(id, ids[0], from, end);
    await addTimer(id, ids[1], from, end);
    const tickets = ids.map((ticketId) => ({ ticketId, source: 'huddle' }));
    const keys = ids.map((ticketId) => `huddle:${ticketId}`);
    const totals = async () => {
      const all = await wormhole<{ totals: Record<string, number> }>(
        'timers.getTicketTotals',
        { tickets },
        jwt,
      );
      const seconds = await Promise.all(
        tickets.map(
          async (ticket) =>
            (await wormhole<{ totalSeconds: number }>('timers.getTicketTotal', ticket, jwt)).result
              .totalSeconds,
        ),
      );
      expect(seconds).toEqual(keys.map((key) => all.result.totals[key] ?? 0));
      return seconds;
    };
    expect(await totals()).toEqual([3600, 3600, 0]);
    const save = (minutes: number[]) =>
      wormhole(
        'timeLog.save',
        {
          clockEventId: id,
          entries: minutes.map((m, i) => ({
            key: keys[i],
            minutes: m,
            ...(i === 2 && { manual: { date, issueId: null } }),
          })),
        },
        jwt,
      );
    expect((await save([45, 15])).ok).toBe(true);
    expect(await totals()).toEqual([2700, 900, 0]);
    expect((await save([45, 10, 5])).ok).toBe(true);
    expect(await totals()).toEqual([2700, 600, 300]);
    const sheet = await wormhole<{
      sessions: {
        id: string;
        ticketSessions: { durationSeconds: number }[];
        ticketAllocations: { allocatedSeconds: number }[];
      }[];
    }>('clock.timesheet', { userId, startMs: from, endMs: end + 1 }, jwt);
    const shift = sheet.result.sessions.find((row) => row.id === id)!;
    expect(shift.ticketSessions.map((t) => t.durationSeconds)).toEqual([3600, 3600]);
    expect(shift.ticketAllocations.map((t) => t.allocatedSeconds)).toEqual([2700, 600, 300]);
    await db.collection('clockevents').deleteOne({ _id: new ObjectId(id) });
    expect(await totals()).toEqual([3600, 3600, 0]);
  });
});

describe('adding a ticket without a timer', () => {
  it('keeps the local date of an untimed session without changing recorded activity', async () => {
    const db = await getDb();
    const clockEventId = await addSession(at(6, 0), at(8, 0));
    // 06:00–08:00 UTC is 20:00–22:00 the previous day in Honolulu.
    const localDate = new Date(at(0, 0) - 24 * 60 * MIN).toISOString().slice(0, 10);
    const activity = () =>
      Promise.all(
        ['clockevents', 'timers', 'workitems', 'huddlePosts'].map((name) =>
          db.collection(name).find({ userId }).sort({ _id: 1 }).toArray(),
        ),
      );
    const before = await activity();
    const ref = { clockEventId, tz: 'Pacific/Honolulu' };
    const [key] = keys();
    const preview = await wormhole<Period['tickets'][number]>(
      'timeLog.previewTicket',
      { ...ref, key },
      jwt,
    );
    expect(preview.result).toMatchObject({
      key,
      title: 'Parallel timers',
      timerSeconds: 0,
      manual: { date: localDate, issueId: null },
    });
    expect(await db.collection('timelogs').countDocuments({ clockEventId })).toBe(0);
    const entries = [{ key, minutes: 120, github: [], manual: preview.result.manual }];
    expect((await wormhole('timeLog.save', { ...ref, entries }, jwt)).ok).toBe(true);
    const read = await wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
    expect(read.result).toMatchObject({
      budget: 120,
      entries,
      tickets: [{ key, timerSeconds: 0, manual: { date: localDate, issueId: null } }],
    });
    expect(await activity()).toEqual(before);
  });

  it('checks the session, ticket, date, uniqueness and budget on the server', async () => {
    const db = await getDb();
    const clockEventId = await addSession(at(5, 0), at(6, 0));
    const ref = { clockEventId, tz: 'UTC' };
    const [key] = keys();
    const entry = { key, minutes: 60, manual: { date, issueId: null } };
    const preview = (args: object, token = jwt) =>
      wormhole('timeLog.previewTicket', { ...ref, key, ...args }, token);
    expect((await preview({}, otherJwt)).ok).toBe(false);
    expect((await preview({ clockEventId: open })).ok).toBe(false);
    expect((await preview({ key: 'unknown:1' })).ok).toBe(false);
    expect((await preview({ key: 'huddle:invalid' })).ok).toBe(false);
    const save = (entries: unknown[], id = clockEventId) =>
      wormhole('timeLog.save', { ...ref, clockEventId: id, entries }, jwt);
    expect((await save([{ ...entry, minutes: 485 }], ended)).ok).toBe(false);
    const half = { ...entry, minutes: 30 };
    expect((await save([half, half])).ok).toBe(false);
    expect((await save([half])).error).toMatch(/allocate the full time/i);
    expect((await save([{ ...entry, minutes: 61 }])).ok).toBe(false);
    expect((await save([{ ...entry, key: 'unknown:1' }])).ok).toBe(false);
    const wrongDate = { ...entry.manual, date: '2000-01-01' };
    expect((await save([{ ...entry, manual: wrongDate }])).ok).toBe(false);
    expect(await db.collection('timelogs').countDocuments({ clockEventId })).toBe(0);
  });

  it('rechecks ticket access on save if the caller lost access after preview', async () => {
    const db = await getDb();
    const clockEventId = await addSession(at(4, 0), at(5, 0));
    const ref = { clockEventId, tz: 'UTC' };
    const { insertedId } = await db.collection('tickets').insertOne({ teamId, title: 'Moved' });
    const key = `huddle:${insertedId.toHexString()}`;
    const preview = () =>
      wormhole<Period['tickets'][number]>('timeLog.previewTicket', { ...ref, key }, jwt);
    try {
      const first = await preview();
      expect(first.ok).toBe(true);
      const entries = [{ key, minutes: 60, manual: first.result.manual }];
      expect((await wormhole('timeLog.save', { ...ref, entries }, jwt)).ok).toBe(true);
      await db
        .collection('tickets')
        .updateOne({ _id: insertedId }, { $set: { teamId: new ObjectId().toHexString() } });
      expect((await preview()).ok).toBe(false);
      const read = await wormhole<Period>('timeLog.forPeriod', { clockEventId }, jwt);
      expect(read.result.tickets).toMatchObject([{ key, title: null, url: null, github: [] }]);
      expect(read.result.entries).toMatchObject(entries);
      expect((await wormhole('timeLog.save', { ...ref, entries }, jwt)).ok).toBe(false);
    } finally {
      await db.collection('tickets').deleteOne({ _id: insertedId });
    }
  });
});

describe('Send time so far: timeLog.cut and timeLog.cancelCut', () => {
  it('freezes a cut on the open session that can be read and dropped', async () => {
    const cut = await wormhole<{ cutAt: number }>('timeLog.cut', { clockEventId: open }, jwt);
    expect(cut.ok).toBe(true);
    const { cutAt } = cut.result;
    const period = (await wormhole<Period>('timeLog.forPeriod', { clockEventId: open, cutAt }, jwt))
      .result;
    expect(period).toMatchObject({ end: cutAt, final: false });
    expect(period.tickets.map((t) => t.key)).toEqual([keys()[0]]);
    expect(period.budget).toBe(60);

    const cancelled = await wormhole<{ cancelled: boolean }>(
      'timeLog.cancelCut',
      { clockEventId: open, cutAt },
      jwt,
    );
    expect(cancelled.result.cancelled).toBe(true);
    expect((await wormhole('timeLog.forPeriod', { clockEventId: open, cutAt }, jwt)).ok).toBe(
      false,
    );
  });

  it('can’t cut an ended session', async () => {
    expect((await wormhole('timeLog.cut', { clockEventId: ended }, jwt)).ok).toBe(false);
  });
});
