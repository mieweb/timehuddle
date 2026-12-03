import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HuddleConversation } from '@lib/api';
import { DestinationPicker } from './DestinationPicker';

const base = { teamId: 't', displayLabel: null, myLabel: null } as const;
const open = {
  ...base,
  id: 'a'.repeat(24),
  kind: 'workday',
  dateKey: '2026-12-01',
  closedAt: null,
};
const recent = {
  ...base,
  id: 'b'.repeat(24),
  kind: 'workday',
  dateKey: '2026-11-30',
  closedAt: new Date(Date.now() - 3_600_000).toISOString(),
};
const team = { ...base, id: 'c'.repeat(24), kind: 'group', displayLabel: 'Release planning' };
const dm = { ...base, id: 'd'.repeat(24), kind: 'direct', displayLabel: 'Bob' };
const options = [open, recent, team, dm] as HuddleConversation[];

function renderPicker(overrides: Partial<Parameters<typeof DestinationPicker>[0]> = {}) {
  const onChoose = vi.fn();
  const onOpen = vi.fn();
  render(
    <DestinationPicker
      label="To: Dev Team › Tue, Dec 1"
      current={options[0]}
      options={options}
      windowHours={168}
      openWorkdayId={open.id}
      onChoose={onChoose}
      onOpen={onOpen}
      {...overrides}
    />,
  );
  return { onChoose, onOpen };
}

describe('DestinationPicker', () => {
  afterEach(cleanup);

  it('lists every conversation that takes posts, grouped, with when a closed workday stops', async () => {
    renderPicker();
    await userEvent.click(screen.getByRole('button', { name: /Choose where this post goes/ }));
    expect(screen.getByText('Workdays')).toBeTruthy();
    expect(screen.getByText('Conversations')).toBeTruthy();
    expect(screen.getByText('Direct messages')).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Release planning/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Bob/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /posts until/ })).toBeTruthy();
  });

  it('chooses a destination and closes the menu', async () => {
    const { onChoose } = renderPicker();
    await userEvent.click(screen.getByRole('button', { name: /Choose where this post goes/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: /Release planning/ }));
    expect(onChoose).toHaveBeenCalledWith(team.id);
    expect(screen.queryByRole('menuitem', { name: /Release planning/ })).toBeNull();
  });

  it('opens the conversation the post goes to', async () => {
    const { onOpen } = renderPicker();
    await userEvent.click(screen.getByRole('button', { name: /Choose where this post goes/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: /^Open / }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('asks for a destination while there is none', () => {
    renderPicker({ label: 'Choose where to post', current: null });
    expect(screen.getByRole('button', { name: 'Choose where to post' })).toBeTruthy();
  });
});
