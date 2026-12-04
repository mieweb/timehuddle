import { describe, expect, it } from 'vitest';

import type { RedmineReceipt } from '../../lib/api';

import { distinctReceipts, receiptLine } from './redmineReceipt';

const receipt = (over: Partial<RedmineReceipt> = {}): RedmineReceipt => ({
  issueId: '42',
  date: '2026-12-02',
  url: 'https://rm.example/issues/42/time_entries?set_filter=1&user_id=me&spent_on=2026-12-02',
  entries: [],
  discarded: false,
  unsentSeconds: 0,
  ...over,
});
const entry = (id: number, hours: number) => ({ id, hours });

describe('receiptLine', () => {
  it("sums the hours of every entry sent and links the day's time in Redmine", () => {
    const line = receiptLine(receipt({ entries: [entry(1, 1), entry(2, 0.25)] }));
    expect(line.state).toBe('sent');
    expect(line.text).toBe('Sent 1.25 h to Redmine');
    expect(line.link).toEqual({
      href: 'https://rm.example/issues/42/time_entries?set_filter=1&user_id=me&spent_on=2026-12-02',
      text: 'View in Redmine',
      label: 'View the time sent on Dec 2, 2026 in Redmine (opens in a new tab)',
    });
  });

  it('says what is still waiting after a send', () => {
    const line = receiptLine(receipt({ entries: [entry(1, 0.5)], unsentSeconds: 1200 }));
    expect(line).toMatchObject({
      state: 'waiting',
      text: 'Sent 0.5 h to Redmine, 20m not sent yet',
    });
  });

  it('says nothing was sent yet', () => {
    expect(receiptLine(receipt({ unsentSeconds: 600 }))).toMatchObject({
      state: 'waiting',
      text: '10m not sent to Redmine yet',
      link: null,
    });
  });

  it('says the time was marked never send', () => {
    expect(receiptLine(receipt({ discarded: true })).state).toBe('never');
  });
});

describe('distinctReceipts', () => {
  it('keeps one receipt per issue-day and drops sessions without one', () => {
    const first = receipt();
    const otherDay = receipt({ date: '2026-12-03' });
    expect(distinctReceipts([first, null, receipt(), undefined, otherDay])).toHaveLength(2);
  });
});
