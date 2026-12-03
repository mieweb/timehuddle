/**
 * Sending time to Redmine, end to end on the server (#688) — wormhole REST
 * integration tests against a stand-in Redmine.
 *
 * A sent entry is permanent, so these cover what no stub at the browser can:
 * what the server actually posts (hours, activity, comment), that it records
 * the entry, and that the two ways of sending — one ticket-day when a timer
 * ends, and the bulk push — cannot both send the same time.
 *
 * The stand-in is a small HTTP server in this process. The test backend must
 * be started pointing at it, and able to read the test's stored key:
 *   REDMINE_BASE_URL=http://127.0.0.1:3998 REDMINE_ENCRYPTION_KEY=<any>
 * with the same two values in this process. Without them the suite is skipped.
 */
import { createServer, type Server } from 'node:http';

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

import { deriveKey, encryptSecret } from '../server/redmine-crypto';

import { createUserAndGetJwt, wormhole, getDb, closeDb, purgeUser, ObjectId } from './helpers';

const KEY = process.env.REDMINE_ENCRYPTION_KEY;
const BASE_URL = process.env.REDMINE_BASE_URL;
const USER = { name: 'Send User', email: 'wh-redmine-send@test.dev', password: 'Password1!' };
const today = new Date().toISOString().split('T')[0];
const MINUTE = 60 * 1000;
const DEVELOPMENT = { id: 9, name: 'Development', is_default: true, active: true };
const QA = { id: 10, name: 'QA', active: true };
/** The issue whose project requires Billable on its time entries (#686). */
const BILLABLE_ISSUE = 915;
const BILLABLE = { id: 7, name: 'Billable status', value: '1' };
/** Members who preview time with and without an administrator's key (#786). */
const DEFINITION_MEMBERS = [
  'wh-billable-other-field@test.dev',
  'wh-billable-admin@test.dev',
  'wh-billable-member@test.dev',
  'wh-billable-picker@test.dev',
  'wh-billable-seen@test.dev',
  'wh-billable-seen-too@test.dev',
  'wh-billable-reconnect@test.dev',
];

type Outcome = {
  ticketId?: string | null;
  ok: boolean;
  reason?: string;
  detail?: string[];
  entryId?: number;
  activityName?: string;
};
type Created = {
  issue_id: number;
  hours: number;
  activity_id: number;
  spent_on: string;
  comments?: string;
  custom_fields?: { id: number; value: string | string[] }[];
};

describe.skipIf(!KEY || !BASE_URL)('sending time to Redmine', () => {
  let redmine: Server;
  let jwt: string;
  let userId: string;
  /** Every time entry the stand-in was asked to create in this test, in order. */
  const created: Created[] = [];
  // Entry ids, as Redmine gives them: never reused, here or across runs (the
  // ledger holds each id once).
  let lastEntryId = Date.now() % 1_000_000_000;
  const hoursById = new Map<number, number>();
  /** How long the stand-in takes to create an entry, to hold a send open. */
  let createDelayMs = 0;
  /**
   * What `/custom_fields.json` answers: the fields, as to an administrator's
   * key, or null for the 403 every other key gets (#786).
   */
  let customFields: unknown[] | null = null;
  /** The newest entries across every project, as an unfiltered `/time_entries.json` answers. */
  let recentEntries: unknown[] = [];

  const issue = (id: number) => ({
    id,
    subject: `Issue ${id}`,
    project: { id: 1, name: 'Test project' },
    tracker: { id: 1, name: 'Bug' },
    status: { id: 1, name: 'New', is_closed: false },
    priority: { id: 2, name: 'Normal' },
    created_on: '2026-10-01T00:00:00Z',
    updated_on: '2026-10-01T00:00:00Z',
  });

  /** Redmine, as far as sending time needs it. */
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
          // The enterprise instance's rule, on the one issue that has Billable.
          if (entry.issue_id === BILLABLE_ISSUE && !entry.custom_fields?.length) {
            return json(422, { errors: ['Billable status cannot be blank'] });
          }
          created.push(entry);
          const id = ++lastEntryId;
          hoursById.set(id, entry.hours);
          setTimeout(() => json(201, { time_entry: { id, hours: entry.hours } }), createDelayMs);
          return;
        }
        const readBack = url.pathname.match(/^\/time_entries\/(\d+)\.json$/);
        if (readBack) {
          const id = Number(readBack[1]);
          return json(200, { time_entry: { id, hours: hoursById.get(id) } });
        }
        if (url.pathname === '/time_entries.json') {
          // Earlier entries on the Billable issue carry the field; nothing else has one.
          const unfiltered = !['issue_id', 'project_id', 'user_id'].some((name) =>
            url.searchParams.has(name),
          );
          if (unfiltered) return json(200, { time_entries: recentEntries });
          const onIssue = url.searchParams.get('issue_id') === String(BILLABLE_ISSUE);
          return json(200, {
            time_entries: onIssue
              ? [
                  {
                    id: 1,
                    issue: { id: BILLABLE_ISSUE },
                    comments: 'Patient Jane Doe',
                    custom_fields: [BILLABLE],
                  },
                ]
              : [],
          });
        }
        if (url.pathname === '/issues.json') {
          const ids = (url.searchParams.get('issue_id') ?? '').split(',').filter(Boolean);
          return json(200, { issues: ids.map((id) => issue(Number(id))), total_count: ids.length });
        }
        if (url.pathname === '/enumerations/time_entry_activities.json') {
          return json(200, { time_entry_activities: [DEVELOPMENT, QA] });
        }
        if (/^\/projects\/\d+\.json$/.test(url.pathname)) {
          return json(200, { project: { id: 1, time_entry_activities: [DEVELOPMENT, QA] } });
        }
        if (url.pathname === '/custom_fields.json') {
          return customFields ? json(200, { custom_fields: customFields }) : json(403, {});
        }
        if (url.pathname === '/users/current.json') return json(200, { user: { id: 1 } });
        return json(404, {});
      });
    });
    return new Promise((resolve) =>
      server.listen(Number(new URL(BASE_URL!).port), () => resolve(server)),
    );
  }

  /** Ten minutes of closed time on a Redmine issue today. */
  async function loggedTime(ticketId: string, minutes = 10, forUserId = userId) {
    const db = await getDb();
    const item = {
      _id: new ObjectId(),
      userId: forUserId,
      source: 'redmine',
      ticketId,
      date: today,
      createdAt: new Date(),
    };
    await db.collection('workitems').insertOne(item);
    const end = Date.now() - MINUTE;
    await db.collection('timers').insertOne({
      _id: new ObjectId(),
      workItemId: item._id.toHexString(),
      userId: forUserId,
      date: today,
      startTime: end - minutes * MINUTE,
      endTime: end,
      durationSeconds: minutes * 60,
      createdAt: new Date(),
    });
  }

  const send = (ticketId: string, extra: Record<string, unknown> = {}, asJwt = jwt) =>
    wormhole<Outcome>(
      'redmine.timeEntries.sendTicketDay',
      { ticketId, date: today, ...extra },
      asJwt,
    );

  /** A member with a key of their own, signed in. */
  async function connectedMember(email: string) {
    await purgeUser(email);
    const member = await createUserAndGetJwt({
      name: 'Billable Member',
      email,
      password: 'Password1!',
    });
    const db = await getDb();
    const id = String((await db.collection('users').findOne({ 'emails.address': email }))!._id);
    await db.collection('redmine_links').insertOne({
      _id: new ObjectId(),
      userId: id,
      apiKey: encryptSecret('not-a-real-key', deriveKey(KEY!)),
      redmineUserId: 1,
      createdAt: new Date(),
    });
    return { jwt: member.jwt, userId: id };
  }

  const ledger = async (ticketId: string) =>
    (await getDb())
      .collection('redmine_time_syncs')
      .find({ userId, ticketId, redmineTimeEntryId: { $type: 'number' } })
      .toArray();

  beforeAll(async () => {
    redmine = await startRedmine();
    // A definition kept by an earlier run would give every row a dropdown.
    await (await getDb()).collection('redmine_field_definitions').deleteMany({});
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

  beforeEach(() => {
    created.length = 0;
    createDelayMs = 0;
    customFields = null;
    recentEntries = [];
  });

  afterAll(async () => {
    const db = await getDb();
    await db.collection('redmine_links').deleteMany({ userId });
    await db.collection('redmine_time_syncs').deleteMany({ userId });
    await db.collection('timers').deleteMany({ userId });
    await db.collection('workitems').deleteMany({ userId });
    await db.collection('redmine_field_definitions').deleteMany({});
    for (const member of DEFINITION_MEMBERS) {
      const found = await db.collection('users').findOne({ 'emails.address': member });
      if (found) {
        for (const name of ['redmine_links', 'redmine_time_syncs', 'timers', 'workitems']) {
          await db.collection(name).deleteMany({ userId: String(found._id) });
        }
      }
      await purgeUser(member);
    }
    await purgeUser(USER.email);
    await closeDb();
    await new Promise((resolve) => redmine.close(resolve));
  });

  it('sends one entry with the hours, the project’s activity and the trimmed comment, and records it', async () => {
    await loggedTime('910');

    const res = await send('910', { comment: '  Fixed the intake form  ' });

    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({
      ok: true,
      entryId: lastEntryId,
      activityName: 'Development',
    });
    expect(created).toEqual([
      {
        issue_id: 910,
        hours: 0.17,
        activity_id: 9,
        spent_on: today,
        comments: 'Fixed the intake form',
      },
    ]);
    expect(await ledger('910')).toHaveLength(1);
  });

  it('sends nothing the second time: the time is no longer unsent', async () => {
    const again = await send('910', { comment: 'Again' });

    expect(again.result).toMatchObject({ ok: false, reason: 'already-synced-or-gone' });
    expect(created).toEqual([]);
    expect(await ledger('910')).toHaveLength(1);
  });

  it('says it was logged by TimeHuddle when no comment is written', async () => {
    await loggedTime('911');

    await send('911');

    expect(created[0].comments).toBe('Logged by TimeHuddle');
  });

  it('sends under another activity the project allows, and refuses one it does not', async () => {
    await loggedTime('912');

    const refused = await send('912', { activityId: 999 });
    expect(refused.result).toMatchObject({ ok: false, reason: 'invalid-activity' });
    expect(created).toEqual([]);

    const sent = await send('912', { activityId: QA.id });
    expect(sent.result).toMatchObject({ ok: true, activityName: 'QA' });
    expect(created[0].activity_id).toBe(QA.id);
  });

  it('copies Billable from an earlier entry on the issue, shows it, and sends it', async () => {
    await loggedTime(String(BILLABLE_ISSUE));

    const preview = await wormhole<{ rows: { billable: unknown }[] }>(
      'redmine.timeEntries.preview',
      { ticketId: String(BILLABLE_ISSUE), date: today },
      jwt,
    );
    expect(preview.ok && preview.result.rows[0].billable).toEqual(BILLABLE);

    const res = await send(String(BILLABLE_ISSUE));

    expect(res.result).toMatchObject({ ok: true });
    expect(created[0].custom_fields).toEqual([{ id: BILLABLE.id, value: BILLABLE.value }]);
    // Only the field travels: not the earlier entry's comment.
    expect(JSON.stringify(preview)).not.toContain('Patient');
  });

  it('sends when the Billable it was shown is still the one Redmine has', async () => {
    await loggedTime(String(BILLABLE_ISSUE));

    const res = await send(String(BILLABLE_ISSUE), {
      billable: { id: BILLABLE.id, value: BILLABLE.value },
    });

    expect(res.result).toMatchObject({ ok: true });
    expect(created).toHaveLength(1);
  });

  it('sends nothing when the Billable shown is not the one Redmine has now', async () => {
    await loggedTime(String(BILLABLE_ISSUE));
    const recordedBefore = (await ledger(String(BILLABLE_ISSUE))).length;

    const res = await send(String(BILLABLE_ISSUE), { billable: { id: BILLABLE.id, value: '0' } });

    expect(res.result).toMatchObject({ ok: false, reason: 'billable-changed' });
    expect(created).toHaveLength(0);
    // Still unsent, so the next preview offers it again with the new value.
    expect(await ledger(String(BILLABLE_ISSUE))).toHaveLength(recordedBefore);
  });

  it.each(['0', 'Internal Meeting', ['Client A', 'Client B']].map((value) => [value]))(
    'sends an explicit Billable edit (%j) using the discovered field id',
    async (billableValue) => {
      await loggedTime(String(BILLABLE_ISSUE));

      const res = await send(String(BILLABLE_ISSUE), { billable: BILLABLE, billableValue });

      expect(res.result).toMatchObject({ ok: true });
      expect(created).toHaveLength(1);
      expect(created[0].custom_fields).toEqual([{ id: BILLABLE.id, value: billableValue }]);
    },
  );

  it('sends a picked status even when the default it replaced has moved since', async () => {
    await loggedTime(String(BILLABLE_ISSUE));
    const res = await send(String(BILLABLE_ISSUE), {
      billable: { ...BILLABLE, value: 'old' },
      billableValue: 'Internal Meeting',
    });
    expect(res.result).toMatchObject({ ok: true });
    expect(created[0].custom_fields).toEqual([{ id: BILLABLE.id, value: 'Internal Meeting' }]);
  });

  it('cannot pick a status for a field it knows nothing of', async () => {
    await loggedTime('916');
    const res = await send('916', { billableValue: 'Internal Meeting' });
    expect(res.result).toMatchObject({ ok: false, reason: 'invalid-billable' });
    expect(created).toHaveLength(0);
  });

  it('the bulk push sends an explicit Billable edit', async () => {
    await loggedTime(String(BILLABLE_ISSUE));
    const res = await wormhole<{ results: Outcome[] }>(
      'redmine.timeEntries.push',
      {
        entries: [
          {
            ticketId: String(BILLABLE_ISSUE),
            date: today,
            billable: BILLABLE,
            billableValue: '0',
          },
        ],
      },
      jwt,
    );
    expect(res.ok && res.result.results[0].ok).toBe(true);
    expect(created[0].custom_fields).toEqual([{ id: BILLABLE.id, value: '0' }]);
  });

  it('rejects malformed Billable edits before sending any bulk entries', async () => {
    await loggedTime('916');
    await loggedTime(String(BILLABLE_ISSUE));
    const res = await wormhole(
      'redmine.timeEntries.push',
      {
        entries: [
          { ticketId: '916', date: today },
          { ticketId: String(BILLABLE_ISSUE), date: today, billableValue: { id: 99, value: '1' } },
        ],
      },
      jwt,
    );
    expect(res.ok).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('sends nothing when no Billable was shown but Redmine has one now', async () => {
    await loggedTime(String(BILLABLE_ISSUE));

    const res = await send(String(BILLABLE_ISSUE), { billable: null });

    expect(res.result).toMatchObject({ ok: false, reason: 'billable-changed' });
    expect(created).toHaveLength(0);
  });

  it('sends when none was shown and Redmine has none', async () => {
    await loggedTime('916');

    const res = await send('916', { billable: null });

    expect(res.result).toMatchObject({ ok: true });
    expect(created).toHaveLength(1);
    expect(created[0].custom_fields).toBeUndefined();
  });

  it('the bulk push also turns away an entry whose Billable moved, and sends the rest', async () => {
    await loggedTime(String(BILLABLE_ISSUE));
    await loggedTime('917');

    const bulk = await wormhole<{ results: Outcome[] }>(
      'redmine.timeEntries.push',
      {
        entries: [
          {
            ticketId: String(BILLABLE_ISSUE),
            date: today,
            billable: { id: BILLABLE.id, value: '0' },
          },
          { ticketId: '917', date: today, billable: null },
        ],
      },
      jwt,
    );

    expect(bulk.ok && bulk.result.results.map((r) => [r.ticketId, r.ok, r.reason])).toEqual([
      [String(BILLABLE_ISSUE), false, 'billable-changed'],
      ['917', true, undefined],
    ]);
    expect(created).toHaveLength(1);
  });

  it('refuses a Billable that is not an id and a value', async () => {
    await loggedTime('918');

    const res = await send('918', { billable: { id: 'seven', value: 1 } });

    expect(res.ok).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('a send and a bulk push at the same moment create one entry between them', async () => {
    await loggedTime('913');
    // Long enough for the second request to arrive while the first holds the lock.
    createDelayMs = 400;

    const [one, bulk] = await Promise.all([
      send('913', { comment: 'From the prompt' }),
      wormhole<{ results: Outcome[] }>(
        'redmine.timeEntries.push',
        { entries: [{ ticketId: '913', date: today, comment: 'From the dialog' }] },
        jwt,
      ),
    ]);

    // Exactly one of them wrote it. The other was turned away by the lock, or
    // found nothing left once it got in.
    expect(created).toHaveLength(1);
    expect(await ledger('913')).toHaveLength(1);
    const sentByOne = one.ok && one.result.ok === true;
    const sentByBulk = bulk.ok && bulk.result.results[0]?.ok === true;
    expect([sentByOne, sentByBulk].filter(Boolean)).toHaveLength(1);
  });

  it('two sends of the same ticket-day at the same moment create one entry', async () => {
    await loggedTime('914');
    createDelayMs = 400;

    await Promise.all([send('914'), send('914')]);

    expect(created).toHaveLength(1);
    expect(await ledger('914')).toHaveLength(1);
  });

  describe("Redmine's own Billable choices (#786)", () => {
    /** The definition as an administrator's key reads it: required, yes or no. */
    const DEFINITION = {
      id: 7,
      name: 'Billable status',
      customized_type: 'time_entry',
      field_format: 'bool',
      is_required: true,
      multiple: false,
      possible_values: [
        { value: '1', label: 'Yes' },
        { value: '0', label: 'No' },
      ],
    };
    const EXPECTED = {
      id: 7,
      name: 'Billable status',
      required: true,
      multiple: false,
      options: [
        { value: '1', label: 'Yes' },
        { value: '0', label: 'No' },
      ],
    };
    // Issue 917 has no entries to copy Billable from: a fresh server's case.
    const FRESH_ISSUE = '917';

    const preview = (asJwt: string) =>
      wormhole<{ rows: { ticketId: string; billable: unknown; billableField: unknown }[] }>(
        'redmine.timeEntries.preview',
        {},
        asJwt,
      );

    it("reads the choices with an administrator's key, and keeps them for every member", async () => {
      const admin = await connectedMember(DEFINITION_MEMBERS[0]);
      await loggedTime(FRESH_ISSUE, 10, admin.userId);
      customFields = [DEFINITION];
      const read = await preview(admin.jwt);
      expect(read.ok && read.result.rows[0].billableField).toEqual(EXPECTED);

      // A member whose key may not list custom fields gets what was kept.
      customFields = null;
      const member = await connectedMember(DEFINITION_MEMBERS[1]);
      await loggedTime(FRESH_ISSUE, 10, member.userId);
      const kept = await preview(member.jwt);
      expect(kept.ok && kept.result.rows[0].billableField).toEqual(EXPECTED);
    });

    it('sends nothing until a required status is picked, nor one Redmine does not offer', async () => {
      const member = await connectedMember(DEFINITION_MEMBERS[2]);
      await loggedTime(FRESH_ISSUE, 10, member.userId);

      const none = await send(FRESH_ISSUE, {}, member.jwt);
      expect(none.result).toMatchObject({ ok: false, reason: 'billable-required' });
      const unknown = await send(FRESH_ISSUE, { billableValue: 'Maybe' }, member.jwt);
      expect(unknown.result).toMatchObject({ ok: false, reason: 'invalid-billable' });
      expect(created).toHaveLength(0);

      const picked = await send(FRESH_ISSUE, { billableValue: '0' }, member.jwt);
      expect(picked.result).toMatchObject({ ok: true });
      expect(created[0].custom_fields).toEqual([{ id: 7, value: '0' }]);
    });

    it("without an administrator's read, offers the statuses seen on recent entries", async () => {
      await (await getDb()).collection('redmine_field_definitions').deleteMany({});
      const status = (value: string) => ({
        id: 60,
        issue: { id: 999 },
        comments: 'Patient Jane Doe',
        custom_fields: [{ id: 3, name: 'Billable status', value }],
      });
      recentEntries = [status('Non-Billable'), status('Billable')];
      const seenBy = await connectedMember(DEFINITION_MEMBERS[4]);
      await loggedTime(FRESH_ISSUE, 10, seenBy.userId);
      const SEEN = {
        id: 3,
        required: true,
        options: [
          { value: 'Billable', label: 'Billable' },
          { value: 'Non-Billable', label: 'Non-Billable' },
        ],
      };
      const read = await preview(seenBy.jwt);
      expect(read.ok && read.result.rows[0]).toMatchObject({ billable: null, billableField: SEEN });

      const none = await send(FRESH_ISSUE, {}, seenBy.jwt);
      expect(none.result).toMatchObject({ ok: false, reason: 'billable-required' });
      const unseen = await send(FRESH_ISSUE, { billableValue: 'Internal Meeting' }, seenBy.jwt);
      expect(unseen.result).toMatchObject({ ok: false, reason: 'invalid-billable' });
      expect(created).toHaveLength(0);

      // Never shared: a member whose own key sees no status has no dropdown.
      recentEntries = [];
      const member = await connectedMember(DEFINITION_MEMBERS[5]);
      await loggedTime(FRESH_ISSUE, 10, member.userId);
      const other = await preview(member.jwt);
      expect(other.ok && other.result.rows[0].billableField).toBeNull();

      const picked = await send(FRESH_ISSUE, { billableValue: 'Non-Billable' }, seenBy.jwt);
      expect(picked.result).toMatchObject({ ok: true });
      expect(created[0].custom_fields).toEqual([{ id: 3, value: 'Non-Billable' }]);
    });

    it("reads the choices again with a new key, not an hour after the old one's refusal", async () => {
      await (await getDb()).collection('redmine_field_definitions').deleteMany({});
      const member = await connectedMember(DEFINITION_MEMBERS[6]);
      await loggedTime(FRESH_ISSUE, 10, member.userId);
      const before = await preview(member.jwt);
      expect(before.ok && before.result.rows[0].billableField).toBeNull();

      customFields = [DEFINITION];
      const connected = await wormhole('redmine.connect', { apiKey: 'an-admin-key' }, member.jwt);
      expect(connected.ok).toBe(true);
      const after = await preview(member.jwt);
      expect(after.ok && after.result.rows[0].billableField).toEqual(EXPECTED);
    });

    it("drops a copied status that belongs to another Billable field, so Redmine never refuses it", async () => {
      // Issue 915's entries carry field 7; Redmine now defines Billable as field 9.
      const admin = await connectedMember(DEFINITION_MEMBERS[3]);
      await loggedTime(String(BILLABLE_ISSUE), 10, admin.userId);
      customFields = [{ ...DEFINITION, id: 9 }];
      const read = await preview(admin.jwt);
      const row = read.ok ? read.result.rows.find((each) => each.ticketId === String(BILLABLE_ISSUE)) : null;
      expect(row).toMatchObject({ billable: null, billableField: { id: 9 } });

      const none = await send(String(BILLABLE_ISSUE), {}, admin.jwt);
      expect(none.result).toMatchObject({ ok: false, reason: 'billable-required' });
      expect(created).toHaveLength(0);
    });
  });
});
