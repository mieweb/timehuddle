import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMarkdownRenderer } from '@mieweb/ui/components/SuperChat';
import { createReferencesPlugin } from '@mieweb/ui/components/SuperChat/plugins';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HuddleTicketChip } from '../../lib/api';
import { PlanStartProvider, withPlanStart, type PlanStart } from './planStartPlugin';
import { PERSON_LINKS, TICKET_LINKS } from './referenceTriggers';

afterEach(cleanup);

const renderText = createMarkdownRenderer({
  plugins: [withPlanStart(createReferencesPlugin({ triggers: [PERSON_LINKS, TICKET_LINKS] }))],
});
const PLAN =
  '[TH-1: Alpha](/app/tickets/t1)\n\n[TH-2: Bravo](/app/tickets/t2)\n\n[@Pam](/app/profile/u1)';

function renderPost(messageId: string, plan: Partial<PlanStart> = {}, text = PLAN) {
  const toggle = vi.fn();
  const value: PlanStart = {
    ticketChips: new Map(),
    postIds: new Set(['plan-post']),
    toggle,
    isBusy: () => false,
    busy: false,
    isRunning: () => false,
    startLabel: (title) => `Start timer for ${title}`,
    stopLabel: (title) => `Stop timer for ${title}`,
    ...plan,
  };
  render(
    <PlanStartProvider value={value}>
      {renderText(text, { messageId, streaming: false, role: 'user' })}
    </PlanStartProvider>,
  );
  return toggle;
}

describe('direct GitHub links in chat (#1013)', () => {
  const pr = 'https://github.com/mieweb/timehuddle/pull/1000';

  it('shows a chip when the entire message is one pasted URL', () => {
    renderPost('post', {}, pr);
    const chip = screen.getByRole('link', { name: 'TH PR 1000' });
    expect(chip.getAttribute('data-reference-kind')).toBe('ticket');
    expect(chip.getAttribute('href')).toBe(pr);
  });

  it('preserves the Markdown title when the link text is the GitHub URL', () => {
    renderPost('post', {}, `[${pr}](${pr} "Review after CI")`);
    const chip = screen.getByRole('link', { name: 'TH PR 1000' });
    expect(chip.getAttribute('title')).toBe('Review after CI');
    expect(chip.getAttribute('href')).toBe(pr);
  });

  it('keeps the original destination, punctuation and prose without adding a timer', () => {
    const url = `${pr}/files?diff=split#discussion_r123`;
    renderPost('plan-post', {}, `Review ${url}, then merge.`);
    const chip = screen.getByRole('link', { name: 'TH PR 1000' });
    expect(chip.getAttribute('href')).toBe(url);
    expect(chip.getAttribute('title')).toBe(url);
    expect(chip.getAttribute('target')).toBe('_blank');
    expect(chip.getAttribute('rel')).toBe('noopener noreferrer');
    expect(chip.closest('p')?.textContent).toBe('Review TH PR 1000, then merge.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('distinguishes issues and PRs, with aliases scoped to the repository owner', () => {
    const issue = 'https://github.com/mieweb/timehuddle/issues/1013';
    const other = 'https://github.com/other/timehuddle/pull/7';
    const long = 'https://github.com/example/operations-dashboard/issues/54';
    renderPost('post', {}, `<${issue}> ${other} [${long}](${long})`);
    expect(screen.getAllByRole('link').map((el) => el.textContent)).toEqual([
      'TH #1013',
      'timehuddle PR 7',
      'operations… #54',
    ]);
  });

  it('preserves named links, code, repository pages and unrelated hosts', () => {
    const repo = 'https://github.com/mieweb/timehuddle';
    const other = 'https://example.org/mieweb/timehuddle/pull/1000';
    renderPost('post', {}, `[Review this](${pr}) \`${pr}\` ${repo} ${other}`);
    expect(screen.getByRole('link', { name: 'Review this' }).getAttribute('href')).toBe(pr);
    expect(screen.getByText(pr).tagName).toBe('CODE');
    expect(screen.getAllByRole('link').map((el) => el.textContent)).toEqual([
      'Review this',
      repo,
      other,
    ]);
  });
});

describe('starting tickets from the plan post (#886)', () => {
  it('puts a timer button in front of each ticket of the plan post; the running one stops', () => {
    const toggle = renderPost('plan-post', { isRunning: (id: string) => id === 't1' });
    fireEvent.click(screen.getByRole('button', { name: 'Stop timer for TH-1: Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start timer for TH-2: Bravo' }));
    expect(toggle.mock.calls).toEqual([
      ['t1', 'TH-1: Alpha'],
      ['t2', 'TH-2: Bravo'],
    ]);
  });

  it('keeps the full title out of the timer group and passes the original name on start', () => {
    const name = 'timehuddle-881: Record notes: follow up';
    const ticket: HuddleTicketChip = {
      id: 't1',
      ref: 'timehuddle-881',
      kind: 'pr',
      code: 'TH',
      key: '881',
    };
    const toggle = renderPost(
      'plan-post',
      { ticketChips: new Map([['plan-post', [ticket]]]) },
      `- [ ] [${name}](/app/tickets/t1) (merged)`,
    );
    const chip = screen.getByRole('link', { name: 'TH PR 881: Record notes: follow up' });
    expect(chip.getAttribute('title')).toBe(name);
    expect(chip.closest('.plan-ticket-start')?.textContent).toBe('TH PR 881');
    expect(screen.getByRole('listitem').textContent).toContain(
      'TH PR 881 Record notes: follow up (merged)',
    );
    fireEvent.click(screen.getByRole('button', { name: `Start timer for ${name}` }));
    expect(toggle).toHaveBeenCalledWith('t1', name);
  });

  it('shows a compact ticket without a start button outside the active plan', () => {
    renderPost('started-post', { isRunning: (id: string) => id === 't1' });
    expect(screen.getByRole('link', { name: 'TH-1: Alpha' }).textContent).toBe('TH-1');
    expect(screen.getByRole('link', { name: '@Pam' }).getAttribute('href')).toBe('/app/profile/u1');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each<[HuddleTicketChip, string]>([
    [{ id: 't1', ref: 'timehuddle-998', kind: 'issue', code: 'TH', key: '998' }, 'TH #998'],
    [{ id: 't1', ref: 'widget-42', kind: 'issue', code: 'widget', key: '42' }, 'widget #42'],
    [{ id: 't1', ref: 'widget-43', kind: 'pr', code: 'widget', key: '43' }, 'widget PR 43'],
    [
      { id: 't1', ref: 'timehuddle-web-42', kind: 'pr', code: 'timehuddle-web', key: '42' },
      'timehuddle… PR 42',
    ],
    [{ id: 't1', ref: 'TH-24', kind: 'internal' }, '⚑ 24'],
    [{ id: 't1', ref: 'OPS-24', kind: 'internal' }, '⚑ OPS-24'],
    [{ id: 't1', ref: 'THX-24', kind: 'internal' }, '⚑ THX-24'],
    [{ id: 't1', ref: '#3fa2c', kind: 'internal' }, '⚑ 3fa2c'],
    [{ id: 't1', ref: 'RMX-150', kind: 'issue', code: 'RMX', key: '150' }, 'RMX #150'],
    [{ id: 't1', ref: 'TH-27', kind: 'issue', code: 'Redmine', key: '151' }, 'Redmine #151'],
  ])('uses source metadata for %o in an attached ticket label', (ticket, expected) => {
    renderPost(
      'post:label',
      { ticketChips: new Map([['post', [ticket]]]) },
      `[${ticket.ref}: Title](/app/tickets/t1)`,
    );
    const link = screen.getByRole('link');
    expect(link.textContent).toBe(expected);
    expect(link.getAttribute('aria-label')).toBe(
      `${expected.replace(/^⚑ /, 'Internal ticket ')}: Title`,
    );
    expect(link.getAttribute('title')).toBe(`${ticket.ref}: Title`);
    expect(screen.getByText('Title').closest('a')).toBeNull();
  });

  it('recognizes an internal ID saved before the client knew the organization prefix', () => {
    const ticket: HuddleTicketChip = { id: 'abc3fa2c', kind: 'internal', ref: 'OPS-12' };
    renderPost(
      'post',
      { ticketChips: new Map([['post', [ticket]]]) },
      '[#3fa2c: Sync](/app/tickets/abc3fa2c)',
    );
    expect(screen.getByRole('link').textContent).toBe('⚑ 3fa2c');
  });

  it('does not substitute the current source for an older saved reference or another post', () => {
    const current: HuddleTicketChip = { id: 't1', ref: 'TH-2', kind: 'internal' };
    const other: HuddleTicketChip = {
      id: 't1',
      ref: 'widget-42',
      kind: 'pr',
      code: 'widget',
      key: '42',
    };
    renderPost(
      'here',
      {
        ticketChips: new Map([
          ['here', [current]],
          ['there', [other]],
        ]),
      },
      '[widget-42: Review](/app/tickets/t1)',
    );
    expect(screen.getByRole('link').textContent).toBe('widget-42');
  });

  it.each([
    ['TimeHuddle-881', 'TimeHuddle-881'],
    ['timehuddle-web-42: Fix login', 'timehuddle…-42'],
    ['RMX-150: Prepare slides', 'RMX-150'],
    ['#3fa2c: Plan review', '#3fa2c'],
    ['Notes: see details', 'Notes: see details'],
  ])('renders the ticket label "%s" as "%s"', (name, chip) => {
    renderPost('another-post', {}, `[${name}](/app/tickets/t1)`);
    expect(screen.getByRole('link', { name }).textContent).toBe(chip);
  });
});
