import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MissedTicketPicker } from './MissedTicketPicker';

const { huddle, redmine, session } = vi.hoisted(() => ({
  huddle: vi.fn(),
  redmine: vi.fn(),
  session: { user: { id: 'u1' } as { id: string } | null },
}));
vi.mock('../../lib/api', () => ({
  ticketApi: { search: huddle },
  redmineApi: { issues: { search: redmine } },
}));
vi.mock('../../lib/useSession', () => ({ useSession: () => session }));
vi.mock('../../lib/TeamContext', () => ({
  useTeam: () => ({ allTeams: [{ id: 'team', name: 'Engineering', ticketPrefix: 'TH' }] }),
}));

const ticket = { id: 't1', teamId: 'team', number: 4, title: 'Fix login' };
const issue = { id: 4, subject: 'Fix password reset', project: { name: 'Accounts' } };
const field = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Add missed ticket' });
const search = (value: string) => fireEvent.change(field(), { target: { value } });

beforeEach(() => {
  session.user = { id: 'u1' };
  huddle.mockResolvedValue({ tickets: [ticket] });
  redmine.mockResolvedValue({ connected: true, issues: [issue] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('adding a missed ticket', () => {
  it('offers the caller’s Redmine result without duplicating a ticket already in the log', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<MissedTicketPicker existingKeys={['huddle:t1']} includeRedmine onAdd={onAdd} />);
    search('  #4  ');
    const option = await screen.findByRole('option', {
      name: /Redmine #4.*Fix password reset.*Accounts/,
    });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(huddle).toHaveBeenCalledWith('#4');
    expect(redmine).toHaveBeenCalledWith('#4');
    fireEvent.click(option);
    expect(onAdd).toHaveBeenCalledWith('redmine:4');
    await waitFor(() => expect(field().value).toBe(''));
  });

  it('adds a GitHub-backed TimeHuddle ticket by keyboard without sending the dialog', async () => {
    huddle.mockResolvedValue({
      tickets: [{ ...ticket, github: 'https://github.com/org/app/issues/4' }],
    });
    const onAdd = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.ctrlKey && event.key === 'Enter') send();
        }}
      >
        <MissedTicketPicker existingKeys={[]} includeRedmine={false} onAdd={onAdd} />
      </div>,
    );
    search('4');
    await screen.findByRole('option', { name: /app-4.*Fix login.*Engineering/ });
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    expect(send).not.toHaveBeenCalled();
    expect(onAdd).toHaveBeenCalledWith('huddle:t1');
    expect(redmine).not.toHaveBeenCalled();
    await waitFor(() => expect(field().value).toBe(''));
  });

  it('keeps local matches when Redmine fails and shows a rejected add inline', async () => {
    redmine.mockRejectedValue(new Error('Unavailable'));
    const onAdd = vi.fn().mockRejectedValue(new Error('Access to the ticket changed.'));
    render(<MissedTicketPicker existingKeys={[]} includeRedmine onAdd={onAdd} />);
    search('4');
    expect((await screen.findByRole('alert')).textContent).toContain('Redmine');
    fireEvent.click(screen.getByRole('option', { name: /TH-4.*Fix login/ }));
    await screen.findByText('Access to the ticket changed.');
    expect(field().disabled).toBe(false);
    expect(field().value).toBe('4');
  });

  it('ignores late results and clears private search state on account changes', async () => {
    let finish!: (value: unknown) => void;
    huddle.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    huddle.mockResolvedValue({ tickets: [] });
    const view = <MissedTicketPicker existingKeys={[]} includeRedmine={false} onAdd={vi.fn()} />;
    const { rerender } = render(view);
    search('4');
    await waitFor(() => expect(huddle).toHaveBeenCalledWith('4'));
    search('45');
    await screen.findByText('No matching tickets found.');
    await act(async () => finish({ tickets: [ticket] }));
    expect(screen.queryByRole('option')).toBeNull();
    session.user = { id: 'u2' };
    rerender(<MissedTicketPicker {...view.props} />);
    expect(field().value).toBe('');
    session.user = null;
    rerender(<MissedTicketPicker {...view.props} />);
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});
