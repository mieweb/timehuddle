/**
 * Timers — wormhole REST integration tests.
 *
 * Fixture: USER in a team with a ticket, clocked in for the whole file. The
 * clock-in is not incidental: since M3 a ticket timer may only start while a
 * shift is running, so every `startNow: true` below depends on it. The gate
 * itself is asserted in "requires an active shift".
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createUserAndGetJwt,
  wormhole,
  getDb,
  closeDb,
  purgeUser,
  ObjectId,
} from './helpers';

const USER = { name: 'Timer User', email: 'wh-timer-user@test.dev', password: 'Password1!' };

let jwt: string;
let userId: string;
let teamId: string;
let ticketId: string;

beforeAll(async () => {
  await purgeUser(USER.email);
  const auth = await createUserAndGetJwt(USER);
  jwt = auth.jwt;

  const db = await getDb();
  userId = String((await db.collection('users').findOne({ 'emails.address': USER.email }))!._id);

  // Create team
  const teamDoc = {
    _id: new ObjectId(),
    name: 'WH Timer Team',
    members: [userId],
    admins: [userId],
    code: 'WHTIMER',
    isPersonal: false,
    settings: { requirePlanForClock: false },
    createdAt: new Date(),
  };
  await db.collection('teams').insertOne(teamDoc);
  teamId = teamDoc._id.toHexString();

  // Create ticket
  const ticketDoc = {
    _id: new ObjectId(),
    teamId,
    title: 'Timer Test Ticket',
    status: 'open',
    priority: 'medium',
    createdBy: userId,
    assignedTo: userId,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.collection('tickets').insertOne(ticketDoc);
  ticketId = ticketDoc._id.toHexString();

  const clockIn = await wormhole('clock.start', { teamId }, jwt);
  expect(clockIn.ok).toBe(true);
});

afterAll(async () => {
  await wormhole('clock.stop', { teamId }, jwt);
  const db = await getDb();
  await db.collection('clockevents').deleteMany({ userId });
  await db.collection('teams').deleteMany({ code: 'WHTIMER' });
  await db.collection('tickets').deleteMany({ teamId });
  await db.collection('workitems').deleteMany({ userId });
  await db.collection('timers').deleteMany({ userId });
  await purgeUser(USER.email);
  await closeDb();
});

describe('timers (wormhole)', () => {
  it('creates a work item when starting timer for the first time', async () => {
    const today = new Date().toISOString().split('T')[0];
    
    const res = await wormhole<{ entry: { id: string }; session: { id: string } | null }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        startNow: true,
        notifyAdmins: false,
      },
      jwt
    );

    expect(res.ok).toBe(true);
    expect(res.result.entry).toBeDefined();
    expect(res.result.entry.id).toBeDefined();
    expect(res.result.session).toBeDefined();
    expect(res.result.session?.id).toBeDefined();

    // Verify work item exists in database
    const db = await getDb();
    const workItems = await db
      .collection('workitems')
      .find({ userId, ticketId, date: today })
      .toArray();
    expect(workItems).toHaveLength(1);

    // Verify timer session exists
    const sessions = await db
      .collection('timers')
      .find({ userId, workItemId: res.result.entry.id })
      .toArray();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].endTime).toBeNull();
  });

  it('reuses existing work item when starting timer multiple times (no duplicates)', async () => {
    const today = new Date().toISOString().split('T')[0];
    const db = await getDb();

    // Get count of work items before
    const beforeCount = await db.collection('workitems').countDocuments({
      userId,
      ticketId,
      date: today,
    });

    // Start timer (this should reuse the existing work item)
    const res1 = await wormhole<{ entry: { id: string }; session: { id: string } | null }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        startNow: true,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res1.ok).toBe(true);
    const entryId1 = res1.result.entry.id;

    // Stop the timer
    if (res1.result.session?.id) {
      await wormhole('timers.stopSession', { sessionId: res1.result.session.id }, jwt);
    }

    // Start timer again (should reuse the same work item)
    const res2 = await wormhole<{ entry: { id: string }; session: { id: string } | null }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        startNow: true,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res2.ok).toBe(true);
    const entryId2 = res2.result.entry.id;

    // Stop the timer
    if (res2.result.session?.id) {
      await wormhole('timers.stopSession', { sessionId: res2.result.session.id }, jwt);
    }

    // Start timer a third time (should still reuse the same work item)
    const res3 = await wormhole<{ entry: { id: string }; session: { id: string } | null }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        startNow: true,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res3.ok).toBe(true);
    const entryId3 = res3.result.entry.id;

    // All three calls should return the SAME work item ID
    expect(entryId1).toBe(entryId2);
    expect(entryId2).toBe(entryId3);

    // Verify still only ONE work item exists for this ticket+date
    const afterCount = await db.collection('workitems').countDocuments({
      userId,
      ticketId,
      date: today,
    });
    expect(afterCount).toBe(beforeCount); // No new work items created

    // Verify multiple timer sessions were created for the same work item
    const sessions = await db
      .collection('timers')
      .find({ userId, workItemId: entryId1 })
      .toArray();
    expect(sessions.length).toBeGreaterThanOrEqual(3); // At least 3 timer sessions
  });

  it("starts and stops at the server's time, not one the client sends (#959)", async () => {
    const today = new Date().toISOString().split('T')[0];
    const db = await getDb();
    const entry = await wormhole<{ entry: { id: string } }>(
      'timers.createEntry',
      { ticketId, date: today, notifyAdmins: false },
      jwt,
    );
    expect(entry.ok).toBe(true);

    const before = Date.now();
    const started = await wormhole<{ session: { id: string } }>(
      'timers.startSession',
      { entryId: entry.result.entry.id, now: before - 60 * 60 * 1000 },
      jwt,
    );
    expect(started.ok).toBe(true);
    const stopped = await wormhole(
      'timers.stopSession',
      { sessionId: started.result.session.id, now: before + 60 * 60 * 1000 },
      jwt,
    );
    expect(stopped.ok).toBe(true);
    const after = Date.now();

    const session = await db
      .collection('timers')
      .findOne({ _id: new ObjectId(started.result.session.id) });
    expect(session!.startTime).toBeGreaterThanOrEqual(before);
    expect(session!.endTime).toBeGreaterThanOrEqual(session!.startTime);
    expect(session!.endTime).toBeLessThanOrEqual(after);
    // One time for the session and the update that announced it.
    expect(session!.createdAt.getTime()).toBe(session!.startTime);
    if (session!.huddlePostId) {
      const update = await db
        .collection('huddlePosts')
        .findOne({ _id: new ObjectId(session!.huddlePostId) });
      expect(update!.createdAt.getTime()).toBe(session!.startTime);
    }
  });

  it('creates separate work items for different dates', async () => {
    const db = await getDb();
    const today = new Date().toISOString().split('T')[0];
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    // Create work item for yesterday (without starting timer to avoid date validation error)
    const res1 = await wormhole<{ entry: { id: string } }>(
      'timers.createEntry',
      {
        ticketId,
        date: yesterday,
        startNow: false,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res1.ok).toBe(true);

    // Create work item for today
    const res2 = await wormhole<{ entry: { id: string } }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        startNow: false,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res2.ok).toBe(true);

    // Should have different entry IDs
    expect(res1.result.entry.id).not.toBe(res2.result.entry.id);

    // Verify two separate work items exist
    const workItems = await db
      .collection('workitems')
      .find({ userId, ticketId })
      .toArray();
    const dates = workItems.map((w) => w.date).sort();
    expect(dates).toContain(yesterday);
    expect(dates).toContain(today);
  });

  it('updates note on existing work item when provided', async () => {
    const db = await getDb();
    const today = new Date().toISOString().split('T')[0];
    const testNote = 'Updated timer note';

    // Get existing work item (should exist from previous tests)
    const existing = await db.collection('workitems').findOne({ userId, ticketId, date: today });
    expect(existing).toBeDefined();

    // Create entry with note (should update existing work item)
    const res = await wormhole<{ entry: { id: string; note?: string } }>(
      'timers.createEntry',
      {
        ticketId,
        date: today,
        note: testNote,
        startNow: false,
        notifyAdmins: false,
      },
      jwt
    );
    expect(res.ok).toBe(true);

    // Verify the work item was updated, not duplicated
    const workItems = await db
      .collection('workitems')
      .find({ userId, ticketId, date: today })
      .toArray();
    expect(workItems).toHaveLength(1);
    expect(workItems[0].note).toBe(testNote);
  });

  it('stamps the running shift on each session and tags the entry as Huddle-sourced', async () => {
    const db = await getDb();
    const today = new Date().toISOString().split('T')[0];

    const shift = await db.collection('clockevents').findOne({ userId, endTime: null });
    expect(shift).not.toBeNull();

    const res = await wormhole<{
      entry: { id: string; source: string; displayTitle: string | null };
      session: { id: string; clockEventId: string | null } | null;
    }>('timers.createEntry', { ticketId, date: today, startNow: true, notifyAdmins: false }, jwt);

    expect(res.ok).toBe(true);
    expect(res.result.entry.source).toBe('huddle');
    expect(res.result.entry.displayTitle).toBe('Timer Test Ticket');
    expect(res.result.session?.clockEventId).toBe(String(shift!._id));

    await wormhole('timers.stopSession', { sessionId: res.result.session!.id }, jwt);
  });

  it('keeps a Redmine issue id in its own namespace, separate from a Huddle ticket', async () => {
    const db = await getDb();
    const today = new Date().toISOString().split('T')[0];

    // Unlinked account, so the source-aware path stops at the Redmine
    // connection check — which already proves the id did not fall through to
    // the Huddle `Tickets` lookup that would have 404'd on a numeric id.
    const res = await wormhole('timers.createEntry', {
      ticketId: '424242',
      source: 'redmine',
      date: today,
      startNow: false,
      notifyAdmins: false,
    }, jwt);

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Redmine/i);

    const created = await db.collection('workitems').findOne({ userId, ticketId: '424242' });
    expect(created).toBeNull();
  });

  it('requires an active shift to start a timer', async () => {
    const today = new Date().toISOString().split('T')[0];
    const clockOut = await wormhole('clock.stop', { teamId }, jwt);
    expect(clockOut.ok).toBe(true);

    try {
      const res = await wormhole('timers.createEntry', {
        ticketId,
        date: today,
        startNow: true,
        notifyAdmins: false,
      }, jwt);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Clock in to start a ticket timer/i);

      // The WorkItem itself is still fine to create — only the session is gated.
      const entryOnly = await wormhole('timers.createEntry', {
        ticketId,
        date: today,
        startNow: false,
        notifyAdmins: false,
      }, jwt);
      expect(entryOnly.ok).toBe(true);
    } finally {
      await wormhole('clock.start', { teamId }, jwt);
    }
  });

  it('lists only the caller’s own sessions on a ticket, newest first', async () => {
    const db = await getDb();
    const sharedTicketId = new ObjectId().toHexString();
    const otherUserId = 'wh-timer-sessions-other';
    const date = new Date().toISOString().split('T')[0];
    const now = Date.now();

    const seed = async (ownerId: string, startTime: number, endTime: number | null) => {
      const workItemId = new ObjectId();
      await db.collection('workitems').insertOne({
        _id: workItemId,
        userId: ownerId,
        ticketId: sharedTicketId,
        source: 'redmine',
        date,
      });
      await db.collection('timers').insertOne({
        userId: ownerId,
        workItemId: workItemId.toHexString(),
        date,
        startTime,
        endTime,
        durationSeconds: endTime ? Math.round((endTime - startTime) / 1000) : undefined,
      });
    };

    try {
      await seed(userId, now - 7_200_000, now - 3_600_000);
      await seed(userId, now - 600_000, null);
      await seed(otherUserId, now - 300_000, now - 60_000);

      const res = await wormhole<{
        sessions: Array<{ startTime: number; endTime: number | null; durationSeconds: number | null }>;
      }>('timers.getTicketSessions', { ticketId: sharedTicketId, source: 'redmine' }, jwt);
      expect(res.ok).toBe(true);
      expect(res.result.sessions).toHaveLength(2);
      expect(res.result.sessions[0]).toMatchObject({ endTime: null, durationSeconds: null });
      expect(res.result.sessions[1].durationSeconds).toBe(3600);

      // The same id under the Huddle source is a different ticket.
      const huddle = await wormhole<{ sessions: unknown[] }>(
        'timers.getTicketSessions',
        { ticketId: sharedTicketId, source: 'huddle' },
        jwt,
      );
      expect(huddle.result.sessions).toEqual([]);
    } finally {
      await db.collection('workitems').deleteMany({ ticketId: sharedTicketId });
      await db.collection('timers').deleteMany({ userId: otherUserId });
    }
  });

  it('requires a ticket id to list sessions', async () => {
    const res = await wormhole('timers.getTicketSessions', {}, jwt);
    expect(res.ok).toBe(false);
  });

  it('totals only the caller’s own time on a ticket', async () => {
    const db = await getDb();
    const sharedTicketId = new ObjectId().toHexString();
    const otherUserId = 'wh-timer-other-user';
    const date = new Date().toISOString().split('T')[0];

    const insertClosedSession = async (ownerId: string, durationSeconds: number) => {
      const workItemId = new ObjectId();
      await db.collection('workitems').insertOne({
        _id: workItemId,
        userId: ownerId,
        ticketId: sharedTicketId,
        source: 'huddle',
        date,
      });
      await db.collection('timers').insertOne({
        userId: ownerId,
        workItemId: workItemId.toHexString(),
        startTime: new Date(Date.now() - durationSeconds * 1000),
        endTime: new Date(),
        durationSeconds,
      });
    };

    try {
      await insertClosedSession(userId, 120);
      await insertClosedSession(otherUserId, 3600);

      const res = await wormhole<{ totalSeconds: number }>(
        'timers.getTicketTotal',
        { ticketId: sharedTicketId },
        jwt,
      );
      expect(res.ok).toBe(true);
      expect(res.result.totalSeconds).toBe(120);
    } finally {
      await db.collection('workitems').deleteMany({ userId: otherUserId });
      await db.collection('timers').deleteMany({ userId: otherUserId });
    }
  });

  it('totals the caller’s own time on several tickets at once (#916)', async () => {
    const db = await getDb();
    const [first, second, untouched] = [1, 2, 3].map(() => new ObjectId().toHexString());
    const otherUserId = 'wh-timer-other-user-totals';
    const date = new Date().toISOString().split('T')[0];
    const insertClosedSession = async (
      ownerId: string,
      ticketId: string,
      seconds: number,
      { source = 'huddle', redmineIssueId }: { source?: string; redmineIssueId?: string } = {},
    ) => {
      const workItemId = new ObjectId();
      await db.collection('workitems').insertOne({
        _id: workItemId,
        userId: ownerId,
        ticketId,
        source,
        date,
      });
      await db.collection('timers').insertOne({
        userId: ownerId,
        workItemId: workItemId.toHexString(),
        startTime: Date.now() - seconds * 1000,
        endTime: Date.now(),
        durationSeconds: seconds,
        ...(redmineIssueId ? { redmineIssueId } : {}),
      });
    };

    try {
      await insertClosedSession(userId, first, 120);
      await insertClosedSession(userId, first, 60);
      await insertClosedSession(userId, second, 300);
      await insertClosedSession(otherUserId, second, 3600);

      const res = await wormhole<{ totals: Record<string, number> }>(
        'timers.getTicketTotals',
        { tickets: [first, second, untouched].map((ticketId) => ({ source: 'huddle', ticketId })) },
        jwt,
      );
      expect(res.ok).toBe(true);
      expect(res.result.totals).toEqual({ [`huddle:${first}`]: 180, [`huddle:${second}`]: 300 });

      // A Redmine issue: its own time, and a TimeHuddle ticket's while linked to it.
      const issue = String(900_000 + Math.floor(Math.random() * 99_999));
      const linkedTicket = new ObjectId().toHexString();
      await insertClosedSession(userId, issue, 100, { source: 'redmine' });
      await insertClosedSession(userId, linkedTicket, 50, { redmineIssueId: issue });
      const mixed = await wormhole<{ totals: Record<string, number> }>(
        'timers.getTicketTotals',
        {
          tickets: [
            { source: 'redmine', ticketId: issue },
            { source: 'huddle', ticketId: linkedTicket },
            { source: 'github', ticketId: 'mieweb/timehuddle#1' },
          ],
        },
        jwt,
      );
      expect(mixed.ok && mixed.result.totals).toEqual({
        [`redmine:${issue}`]: 150,
        [`huddle:${linkedTicket}`]: 50,
      });
      await db.collection('workitems').deleteMany({ ticketId: { $in: [issue, linkedTicket] } });
    } finally {
      await db.collection('workitems').deleteMany({ ticketId: { $in: [first, second] } });
      await db.collection('timers').deleteMany({ userId: otherUserId });
    }
  });

  it('refuses a totals call without a list of tickets', async () => {
    const res = await wormhole('timers.getTicketTotals', {}, jwt);
    expect(res.ok).toBe(false);
  });

  describe('time on a ticket linked to a Redmine issue (#636)', () => {
    const today = new Date().toISOString().split('T')[0];
    let linkedTicketId: string;

    const setLink = async (issueId: string | null) => {
      const db = await getDb();
      await db
        .collection('tickets')
        .updateOne(
          { _id: new ObjectId(linkedTicketId) },
          issueId
            ? { $set: { linkedIssue: { source: 'redmine', id: issueId } } }
            : { $unset: { linkedIssue: '' } },
        );
    };

    /** The stamps on this ticket's sessions, oldest first. */
    const stamps = async () => {
      const db = await getDb();
      const items = await db.collection('workitems').find({ userId, ticketId: linkedTicketId }).toArray();
      const sessions = await db
        .collection('timers')
        .find({ workItemId: { $in: items.map((item) => item._id.toHexString()) } })
        .sort({ startTime: 1 })
        .toArray();
      return sessions.map((session) => session.redmineIssueId ?? null);
    };

    const startNow = () =>
      wormhole<{ entry: { id: string }; session: { id: string } }>(
        'timers.createEntry',
        { ticketId: linkedTicketId, date: today, startNow: true, notifyAdmins: false },
        jwt,
      );
    const stop = (sessionId: string) => wormhole('timers.stopSession', { sessionId }, jwt);

    beforeAll(async () => {
      const db = await getDb();
      const doc = {
        _id: new ObjectId(),
        teamId,
        title: 'Linked Timer Ticket',
        status: 'open',
        createdBy: userId,
        assignedTo: [userId],
        createdAt: new Date(),
      };
      await db.collection('tickets').insertOne(doc);
      linkedTicketId = doc._id.toHexString();
    });

    it('remembers the issue each session was logged under, whatever the ticket is linked to later', async () => {
      await setLink('482');
      const first = await startNow();
      expect(first.ok).toBe(true);
      await stop(first.result.session.id);

      // Relinked between two sessions on the same work item, the same day.
      await setLink('500');
      const second = await wormhole<{ session: { id: string } }>(
        'timers.startSession',
        { entryId: first.result.entry.id },
        jwt,
      );
      expect(second.ok).toBe(true);
      await stop(second.result.session.id);

      await setLink(null);
      const third = await startNow();
      await stop(third.result.session.id);

      expect(await stamps()).toEqual(['482', '500', null]);
    });

    it('stamps the session a break ends with from the link at that moment', async () => {
      const db = await getDb();
      await setLink('482');
      const started = await startNow();
      expect(started.ok).toBe(true);

      // The break closes the session, which is when the link may change.
      expect((await wormhole('clock.pause', { teamId }, jwt)).ok).toBe(true);
      await setLink('500');
      expect((await wormhole('clock.resume', { teamId }, jwt)).ok).toBe(true);

      const running = await db.collection('timers').findOne({ userId, endTime: null });
      expect(running?.redmineIssueId).toBe('500');
      await stop(running!._id.toHexString());
      expect((await stamps()).slice(-2)).toEqual(['482', '500']);
    });

    it('shows that time on the Redmine issue it was logged under', async () => {
      const onIssue = await wormhole<{ sessions: unknown[] }>(
        'timers.getTicketSessions',
        { ticketId: '482', source: 'redmine' },
        jwt,
      );
      // One from each test above was stamped 482.
      expect(onIssue.result.sessions).toHaveLength(2);

      const onTicket = await wormhole<{ sessions: unknown[] }>(
        'timers.getTicketSessions',
        { ticketId: linkedTicketId, source: 'huddle' },
        jwt,
      );
      expect(onTicket.result.sessions).toHaveLength(5);
    });

    it('reports nothing to send to Redmine for a user with no linked account (#688)', async () => {
      // The prompt for a comment is only for time that can be sent. The field is
      // always present, and null here; a stop or a switch must not fail over it.
      await setLink('688');
      const first = await startNow();
      const switched = await wormhole<{ session: { id: string }; unsentRedmine: unknown }>(
        'timers.createEntry',
        { ticketId, date: today, startNow: true, notifyAdmins: false },
        jwt,
      );
      expect(switched.ok).toBe(true);
      expect(switched.result.unsentRedmine).toBeNull();

      const stopped = await wormhole<{ unsentRedmine: unknown }>(
        'timers.stopSession',
        { sessionId: switched.result.session.id },
        jwt,
      );
      expect(stopped.ok).toBe(true);
      expect(stopped.result.unsentRedmine).toBeNull();

      const restarted = await wormhole<{ session: { id: string }; unsentRedmine: unknown }>(
        'timers.startSession',
        { entryId: first.result.entry.id },
        jwt,
      );
      expect(restarted.ok).toBe(true);
      expect(restarted.result.unsentRedmine).toBeNull();
      await stop(restarted.result.session.id);
      await setLink(null);
    });

    describe('moving an entry to another linked ticket', () => {
      const SENT_ENTRY_ID = 990_000_636;
      let fromId: string;
      let toId: string;

      const ticketLinkedTo = async (issueId: string) => {
        const db = await getDb();
        const doc = {
          _id: new ObjectId(),
          teamId,
          title: `Move Ticket ${issueId}`,
          status: 'open',
          createdBy: userId,
          assignedTo: [userId],
          linkedIssue: { source: 'redmine', id: issueId },
          createdAt: new Date(),
        };
        await db.collection('tickets').insertOne(doc);
        return doc._id.toHexString();
      };

      /** Time a session on `fromId`, move its entry to `toId`, and return the session's stamp. */
      const stampAfterMove = async () => {
        const started = await wormhole<{ entry: { id: string }; session: { id: string } }>(
          'timers.createEntry',
          { ticketId: fromId, date: today, startNow: true, notifyAdmins: false },
          jwt,
        );
        expect(started.ok).toBe(true);
        await stop(started.result.session.id);
        const moved = await wormhole(
          'timers.updateEntry',
          { entryId: started.result.entry.id, ticketId: toId, notifyAdmins: false },
          jwt,
        );
        expect(moved.ok).toBe(true);
        const db = await getDb();
        const session = await db
          .collection('timers')
          .findOne({ _id: new ObjectId(started.result.session.id) });
        return session?.redmineIssueId ?? null;
      };

      beforeAll(async () => {
        toId = await ticketLinkedTo('900');
      });

      afterAll(async () => {
        const db = await getDb();
        await db.collection('redmine_time_syncs').deleteMany({ redmineTimeEntryId: SENT_ENTRY_ID });
      });

      it('moves unsent time to the new ticket\u2019s issue', async () => {
        fromId = await ticketLinkedTo('700');
        expect(await stampAfterMove()).toBe('900');
      });

      it('leaves time on an issue-day that was already sent, so it is not sent twice', async () => {
        fromId = await ticketLinkedTo('701');
        const db = await getDb();
        await db.collection('redmine_time_syncs').insertOne({
          userId,
          ticketId: '701',
          date: today,
          source: 'redmine',
          redmineTimeEntryId: SENT_ENTRY_ID,
          syncedSeconds: 60,
          syncedHours: 0.02,
          lastAttemptAt: new Date(),
          failureReason: null,
        });
        expect(await stampAfterMove()).toBe('701');
      });
    });
  });
});
