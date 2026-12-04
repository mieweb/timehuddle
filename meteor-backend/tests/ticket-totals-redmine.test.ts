/**
 * A ticket's logged time where it meets Redmine (#916) — wormhole REST
 * integration tests against a stand-in Redmine:
 *
 * - time that goes to Redmine counts each day rounded up to the step the
 *   organization set for the server, as a send rounds it;
 * - the caller's own time logged in Redmine that this TimeHuddle did not send
 *   is added, and an entry this TimeHuddle sent is not counted twice.
 *
 * The stand-in is a small HTTP server in this process. The test backend must
 * be started pointing at it, and able to read the test's stored key:
 *   REDMINE_BASE_URL=http://<host>:<port> REDMINE_ENCRYPTION_KEY=<any>
 * with the same two values in this process. Without them the suite is skipped.
 */
import { createServer, type Server } from 'node:http';

import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { deriveKey, encryptSecret } from '../server/redmine-crypto';

import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const KEY = process.env.REDMINE_ENCRYPTION_KEY;
const BASE_URL = process.env.REDMINE_BASE_URL;
const USER = {
  name: 'Totals User',
  email: 'wh-ticket-totals-redmine@test.dev',
  password: 'Password1!',
};
const today = new Date().toISOString().split('T')[0];
const MINUTE = 60 * 1000;

// Issue ids no other suite uses.
const ROUNDED_ISSUE = '97001';
const LINKED_ISSUE = '97002';
const REDMINE_ONLY_ISSUE = '97003';
const KEPT_ISSUE = '97004';
const KEPT_LINKED_ISSUE = '97005';
/** An entry this TimeHuddle sent: in the ledger, so never counted from Redmine. */
const SENT_ENTRY = 50_002;

describe.skipIf(!KEY || !BASE_URL)('logged time where it meets Redmine (#916)', () => {
  let redmine: Server;
  let jwt: string;
  let userId: string;
  let orgId: ObjectId;
  let teamId: ObjectId;
  let shiftId: ObjectId;
  let linkedTicketId: string;
  let redmineOnlyTicketId: string;
  let keptTicketId: string;

  /** The caller's own entries, as `/time_entries.json?user_id=me` lists them. */
  const OWN_ENTRIES = [
    { id: 50_001, issue: { id: Number(ROUNDED_ISSUE) }, hours: 0.5, comments: 'Patient Jane Doe' },
    { id: SENT_ENTRY, issue: { id: Number(ROUNDED_ISSUE) }, hours: 0.25 },
    { id: 50_003, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.25 },
    { id: 50_010, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.02 },
    { id: 50_011, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.02 },
    { id: 50_012, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.02 },
    { id: 50_013, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.02 },
    { id: 50_014, issue: { id: Number(REDMINE_ONLY_ISSUE) }, hours: 0.02 },
  ];

  function startRedmine(): Promise<Server> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', BASE_URL);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/time_entries.json' && url.searchParams.get('user_id') === 'me') {
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return json(200, { time_entries: offset ? [] : OWN_ENTRIES });
      }
      if (url.pathname === '/users/current.json') return json(200, { user: { id: 1 } });
      return json(200, {});
    });
    return new Promise((resolve) =>
      server.listen(Number(new URL(BASE_URL!).port), () => resolve(server)),
    );
  }

  /** A closed run of `minutes` today in the shift, on a work item of `source`. */
  async function loggedTime(
    ticketId: string,
    minutes: number,
    { source = 'huddle', redmineIssueId }: { source?: string; redmineIssueId?: string } = {},
  ) {
    const db = await getDb();
    const item = {
      _id: new ObjectId(),
      userId,
      source,
      ticketId,
      date: today,
      createdAt: new Date(),
    };
    await db.collection('workitems').insertOne(item);
    const end = Date.now() - MINUTE;
    await db.collection('timers').insertOne({
      _id: new ObjectId(),
      workItemId: item._id.toHexString(),
      userId,
      date: today,
      clockEventId: shiftId.toHexString(),
      startTime: end - minutes * MINUTE,
      endTime: end,
      durationSeconds: minutes * 60,
      ...(redmineIssueId ? { redmineIssueId } : {}),
      createdAt: new Date(),
    });
  }

  const totals = (tickets: { source: string; ticketId: string }[]) =>
    wormhole<{ totals: Record<string, number> }>('timers.getTicketTotals', { tickets }, jwt);
  const total = (ticketId: string, source: string) =>
    wormhole<{ totalSeconds: number }>('timers.getTicketTotal', { ticketId, source }, jwt);

  beforeAll(async () => {
    redmine = await startRedmine();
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

    // The organization rounds this Redmine up to 15 minutes; the shift is its team's.
    orgId = new ObjectId();
    teamId = new ObjectId();
    shiftId = new ObjectId();
    await db.collection('organizations').insertOne({
      _id: orgId,
      name: 'Totals Org',
      sourcePrefixes: [
        { host: new URL(BASE_URL!).hostname, prefix: 'RT', type: 'redmine', rounding: 'up15' },
      ],
    });
    await db.collection('teams').insertOne({
      _id: teamId,
      name: 'Totals Team',
      orgId: orgId.toHexString(),
      members: [userId],
      admins: [userId],
    });
    await db.collection('clockevents').insertOne({
      _id: shiftId,
      userId,
      teamId: teamId.toHexString(),
      startTimestamp: Date.now() - 60 * MINUTE,
      endTime: null,
    });

    const tickets = db.collection('tickets');
    linkedTicketId = new ObjectId().toHexString();
    redmineOnlyTicketId = new ObjectId().toHexString();
    keptTicketId = new ObjectId().toHexString();
    await tickets.insertMany([
      {
        _id: new ObjectId(linkedTicketId),
        title: 'Linked',
        teamId: teamId.toHexString(),
        linkedIssue: { source: 'redmine', id: LINKED_ISSUE },
      },
      {
        _id: new ObjectId(redmineOnlyTicketId),
        title: 'Logged in Redmine only',
        teamId: teamId.toHexString(),
        linkedIssue: { source: 'redmine', id: REDMINE_ONLY_ISSUE },
      },
      {
        _id: new ObjectId(keptTicketId),
        title: 'Kept from Redmine',
        teamId: teamId.toHexString(),
        linkedIssue: { source: 'redmine', id: KEPT_LINKED_ISSUE },
      },
    ]);

    // 7 minutes on the Redmine issue itself.
    await loggedTime(ROUNDED_ISSUE, 7, { source: 'redmine' });
    // On the linked ticket: 7 minutes that went to its issue, 3 before it was linked.
    await loggedTime(linkedTicketId, 7, { redmineIssueId: LINKED_ISSUE });
    await loggedTime(linkedTicketId, 3);
    // Time marked "Never send": 7 minutes on a Redmine issue, and 7 of a linked
    // ticket's 10 (3 before it was linked).
    await loggedTime(KEPT_ISSUE, 7, { source: 'redmine' });
    await loggedTime(keptTicketId, 7, { redmineIssueId: KEPT_LINKED_ISSUE });
    await loggedTime(keptTicketId, 3);
    const neverSend = (ticketId: string) => ({
      _id: new ObjectId(),
      userId,
      ticketId,
      date: today,
      source: 'redmine',
      redmineTimeEntryId: null,
      syncedSeconds: 7 * 60,
      syncedHours: 0,
      discardedAt: new Date(),
    });
    await db
      .collection('redmine_time_syncs')
      .insertMany([neverSend(KEPT_ISSUE), neverSend(KEPT_LINKED_ISSUE)]);
    await db.collection('redmine_time_syncs').insertOne({
      _id: new ObjectId(),
      userId,
      ticketId: ROUNDED_ISSUE,
      date: today,
      source: 'redmine',
      redmineTimeEntryId: SENT_ENTRY,
      syncedSeconds: 900,
      syncedHours: 0.25,
    });
  });

  afterAll(async () => {
    const db = await getDb();
    for (const name of [
      'redmine_links',
      'redmine_time_syncs',
      'timers',
      'workitems',
      'clockevents',
    ]) {
      await db.collection(name).deleteMany({ userId });
    }
    await db.collection('tickets').deleteMany({
      _id: {
        $in: [linkedTicketId, redmineOnlyTicketId, keptTicketId].map((id) => new ObjectId(id)),
      },
    });
    await db.collection('teams').deleteOne({ _id: teamId });
    await db.collection('organizations').deleteOne({ _id: orgId });
    await purgeUser(USER.email);
    await closeDb();
    await new Promise((resolve) => redmine.close(resolve));
  });

  it('rounds Redmine-bound days as a send would, and adds your own time logged only in Redmine', async () => {
    const res = await totals([
      { source: 'redmine', ticketId: ROUNDED_ISSUE },
      { source: 'huddle', ticketId: linkedTicketId },
      { source: 'huddle', ticketId: redmineOnlyTicketId },
    ]);
    expect(res.ok).toBe(true);
    expect(res.ok && res.result.totals).toEqual({
      // 7m rounded up to 15m, plus 30m logged in Redmine; the sent 15m entry is not counted again.
      [`redmine:${ROUNDED_ISSUE}`]: 15 * 60 + 30 * 60,
      // 7m that went to the issue rounds to 15m; the 3m before the link stays exact.
      [`huddle:${linkedTicketId}`]: 15 * 60 + 3 * 60,
      // No TimeHuddle time: 15m logged on its issue in Redmine, and five
      // one-minute entries Redmine reports as 0.02 h each, which are 5m, not 6m.
      [`huddle:${redmineOnlyTicketId}`]: 20 * 60,
    });
  });

  it('leaves out time marked "Never send", as Redmine never gets it', async () => {
    const res = await totals([
      { source: 'redmine', ticketId: KEPT_ISSUE },
      { source: 'huddle', ticketId: keptTicketId },
    ]);
    expect(res.ok && res.result.totals).toEqual({
      // All of the issue's time was kept back: no total at all.
      // Only the 3m before the link, which never goes to Redmine, is left.
      [`huddle:${keptTicketId}`]: 3 * 60,
    });
    expect((await total(KEPT_ISSUE, 'redmine')).result).toEqual({ totalSeconds: 0 });
    expect((await total(keptTicketId, 'huddle')).result).toEqual({ totalSeconds: 3 * 60 });
  });

  it("gives a ticket's page the same total as its row", async () => {
    expect((await total(ROUNDED_ISSUE, 'redmine')).result).toEqual({ totalSeconds: 45 * 60 });
    expect((await total(linkedTicketId, 'huddle')).result).toEqual({ totalSeconds: 18 * 60 });
    expect((await total(redmineOnlyTicketId, 'huddle')).result).toEqual({ totalSeconds: 20 * 60 });
  });
});
