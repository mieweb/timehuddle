/**
 * Unit tests for redmine-receipts-core (server/redmine-receipts-core.js): what
 * a day's time on a Redmine issue shows as having reached Redmine (#916).
 */
import { describe, it, expect } from 'vitest';

import {
  buildReceipts,
  redmineIssueOfSession,
  dayLogUrl,
} from '../server/redmine-receipts-core';

const BASE = 'https://redmine.example.org/';
const DAY = { issueId: '42', date: '2026-12-02' };
const total = (seconds: number) => ({ ticketId: '42', date: '2026-12-02', seconds, runSeconds: [seconds] });
const held = (seconds: number, discardedSeconds = 0) =>
  new Map([['42|2026-12-02', { seconds, discardedSeconds, minutes: 0 }]]);
const sent = (id: number, hours: number) => ({
  ticketId: '42',
  date: '2026-12-02',
  redmineTimeEntryId: id,
  syncedHours: hours,
});

describe('redmineIssueOfSession', () => {
  it('is the issue the session was stamped with', () => {
    expect(redmineIssueOfSession({ redmineIssueId: '42' }, { source: 'huddle', ticketId: 'abc' })).toBe('42');
  });

  it('is the issue itself for a work item on a Redmine issue', () => {
    expect(redmineIssueOfSession({}, { source: 'redmine', ticketId: '7' })).toBe('7');
  });

  it('is null for time that never goes to Redmine', () => {
    expect(redmineIssueOfSession({}, { source: 'huddle', ticketId: 'abc' })).toBeNull();
    expect(redmineIssueOfSession({}, null)).toBeNull();
  });

  it('leaves out linked time when the account is on another Redmine', () => {
    expect(redmineIssueOfSession({ redmineIssueId: '42' }, null, { includeLinked: false })).toBeNull();
    expect(redmineIssueOfSession({}, { source: 'redmine', ticketId: '7' }, { includeLinked: false })).toBe('7');
  });
});

describe('dayLogUrl', () => {
  it("opens the issue's spent time for that day and that person, without a doubled slash", () => {
    expect(dayLogUrl(BASE, '42', '2026-12-02')).toBe(
      'https://redmine.example.org/time_entries?set_filter=1&issue_id=42&user_id=me&spent_on=2026-12-02',
    );
  });
});

describe('buildReceipts', () => {
  it('lists every entry sent for the day with its hours, and links the day', () => {
    const receipts = buildReceipts([DAY], [sent(1, 0.5), sent(2, 0.25)], [total(2700)], held(2700), BASE);
    expect(receipts.get('42|2026-12-02')).toEqual({
      issueId: '42',
      date: '2026-12-02',
      url: 'https://redmine.example.org/time_entries?set_filter=1&issue_id=42&user_id=me&spent_on=2026-12-02',
      entries: [
        { id: 1, hours: 0.5 },
        { id: 2, hours: 0.25 },
      ],
      discarded: false,
      unsentSeconds: 0,
    });
  });

  it('says how much of the day is still waiting after a send', () => {
    const receipts = buildReceipts([DAY], [sent(1, 0.5)], [total(3000)], held(1800), BASE);
    expect(receipts.get('42|2026-12-02')?.unsentSeconds).toBe(1200);
  });

  it('says nothing is waiting when Redmine already holds it, as the Send does (#916)', () => {
    // 10m sent as 15m at a 15-minute step; one more minute is covered by it.
    const sentRounded = new Map([['42|2026-12-02', { seconds: 600, discardedSeconds: 0, minutes: 15 }]]);
    const steps = new Map([['42|2026-12-02', 15]]);
    const receipts = buildReceipts([DAY], [sent(1, 0.25)], [total(660)], sentRounded, BASE, steps);
    expect(receipts.get('42|2026-12-02')?.unsentSeconds).toBe(0);
  });

  it('marks a day whose time was never sent and is all waiting', () => {
    const receipts = buildReceipts([DAY], [], [total(600)], new Map(), BASE);
    expect(receipts.get('42|2026-12-02')).toMatchObject({ entries: [], discarded: false, unsentSeconds: 600 });
  });

  it('marks a day the user chose never to send', () => {
    const discard = { ticketId: '42', date: '2026-12-02', redmineTimeEntryId: null, discardedAt: new Date() };
    const receipts = buildReceipts([DAY], [discard], [total(600)], held(600, 600), BASE);
    expect(receipts.get('42|2026-12-02')).toMatchObject({ entries: [], discarded: true, unsentSeconds: 0 });
  });

  it('ignores rows for other issue-days', () => {
    const other = { ...sent(3, 1), date: '2026-12-01' };
    const receipts = buildReceipts([DAY], [other], [total(600)], new Map(), BASE);
    expect(receipts.get('42|2026-12-02')?.entries).toEqual([]);
  });

  it('leaves out a day with nothing sent, discarded or waiting', () => {
    expect(buildReceipts([DAY], [], [], new Map(), BASE).size).toBe(0);
  });
});
