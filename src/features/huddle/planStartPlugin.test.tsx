import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMarkdownRenderer } from '@mieweb/ui/components/SuperChat';
import { createReferencesPlugin } from '@mieweb/ui/components/SuperChat/plugins';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
    const toggle = renderPost('plan-post', {}, `- [ ] [${name}](/app/tickets/t1) (merged)`);
    const chip = screen.getByRole('link', { name });
    expect(chip.textContent).toBe('#881');
    expect(chip.closest('.plan-ticket-start')?.textContent).toBe('#881');
    expect(screen.getByRole('listitem').textContent).toContain(
      '#881 Record notes: follow up (merged)',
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

  it.each([
    ['TimeHuddle-881', '#881'],
    ['timehuddle-web-42: Fix login', 'timehuddle-web-42'],
    ['RMX-150: Prepare slides', 'RMX-150'],
    ['#3fa2c: Plan review', '#3fa2c'],
    ['Notes: see details', 'Notes: see details'],
  ])('renders the ticket label "%s" as "%s"', (name, chip) => {
    renderPost('another-post', {}, `[${name}](/app/tickets/t1)`);
    expect(screen.getByRole('link', { name }).textContent).toBe(chip);
  });
});
