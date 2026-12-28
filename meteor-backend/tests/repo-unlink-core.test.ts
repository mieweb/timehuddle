/** Unlinking a repository and removing its ticket details (#939). */
import { describe, expect, it } from 'vitest';

import {
  bareNumberOf,
  labelWithout,
  postTextWithout,
  textWithout,
} from '../server/repo-unlink-core';

describe('what a ticket is called without its details', () => {
  it('is its issue number alone', () => {
    expect(bareNumberOf('https://github.com/acme/payroll/issues/482')).toBe('#482');
    expect(bareNumberOf('https://github.com/acme/payroll/pull/7')).toBe('#7');
  });

  it('is #? when the address names no number', () => {
    expect(bareNumberOf('')).toBe('#?');
    expect(bareNumberOf('https://github.com/acme/payroll')).toBe('#?');
  });
});

describe('a Huddle update', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const other = 'bbbbbbbbbbbbbbbbbbbbbbbb';

  it('names the ticket by its number only', () => {
    const text = `*Working on [payroll-482: Fix payroll export](/app/tickets/${id})*`;
    expect(postTextWithout(text, id, '#482')).toBe(`*Working on [#482](/app/tickets/${id})*`);
  });

  it('copes with a title whose brackets were escaped', () => {
    const text = `*Worked 1h on [payroll-482: Fix \\[urgent\\] export](/app/tickets/${id})*`;
    expect(postTextWithout(text, id, '#482')).toBe(`*Worked 1h on [#482](/app/tickets/${id})*`);
  });

  it('leaves links to other tickets alone', () => {
    const text = `[TH-1: Keep me](/app/tickets/${other}) and [payroll-482: Go](/app/tickets/${id})`;
    expect(postTextWithout(text, id, '#482')).toBe(
      `[TH-1: Keep me](/app/tickets/${other}) and [#482](/app/tickets/${id})`,
    );
  });
});

describe('a stored line of text', () => {
  it('loses the title and the repository name', () => {
    expect(
      textWithout(
        'Ada assigned you "Fix payroll export" in acme/payroll',
        ['Fix payroll export', 'acme/payroll'],
        '#482',
      ),
    ).toBe('Ada assigned you "#482" in #482');
  });

  it('loses a whole title that holds the issue address, whatever the order given', () => {
    const address = 'https://github.com/acme/payroll/issues/482';
    const title = `Investigate ${address} for SecretClient`;
    expect(textWithout(`Ada assigned you "${title}"`, [address, title], '#482')).toBe(
      'Ada assigned you "#482"',
    );
  });

  it('treats a title as plain text, not a pattern', () => {
    expect(textWithout('Fix (a+b) — 2026-12-10', ['Fix (a+b)'], '#3')).toBe('#3 — 2026-12-10');
  });
});

describe('a timesheet change request label', () => {
  it('keeps its date and drops the title, even one GitHub renamed since', () => {
    expect(labelWithout('Old name — 2026-12-10', '#482')).toBe('#482 — 2026-12-10');
    expect(labelWithout('A — B — 2026-12-10', '#482')).toBe('#482 — 2026-12-10');
  });

  it('is only the number when there is no date', () => {
    expect(labelWithout('Old name', '#482')).toBe('#482');
  });
});
