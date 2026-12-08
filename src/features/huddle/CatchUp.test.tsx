import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Notification } from '@lib/api';

import { CatchUp, CatchUpButton, sortCards, UNDO_WINDOW_MS } from './CatchUp';
import type { CatchUpCard } from './useNotificationTopics';

const inbox = vi.hoisted(() => ({
  unread: { total: 3, byTeam: { t1: 2, t2: 1 } as Record<string, number> },
  markRead: vi.fn(),
  loading: false,
  loadError: false,
  reload: vi.fn(),
}));

vi.mock('../notifications/NotificationInboxContext', () => ({ useNotificationInbox: () => inbox }));
vi.mock('../notifications/NoticeActions', () => ({
  NoticeActions: ({ notificationId }: { notificationId: string }) => (
    <p>actions for {notificationId}</p>
  ),
  noticeActionsMedia: (n: Notification) =>
    n.data?.type === 'team-join-request' ? [{}] : undefined,
}));
vi.mock('@ui/AppModal', () => ({
  AppModal: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
}));
vi.mock('@mieweb/ui', () => {
  const Slot = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Badge: Slot,
    Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
      <button {...props}>{children}</button>
    ),
    ButtonGroup: Slot,
    Card: ({ children, ...props }: React.ComponentProps<'section'>) => (
      <section {...props}>{children}</section>
    ),
    CardContent: Slot,
    CardHeader: Slot,
    CheckIcon: () => null,
    ModalBody: Slot,
    ModalClose: () => null,
    ModalFooter: Slot,
    ModalHeader: Slot,
    ModalTitle: Slot,
    Progress: () => null,
    Spinner: ({ label }: { label?: string }) => <p role="status">{label}</p>,
    Text: Slot,
  };
});

const note = (id: string, body = id, type = 'ticket-assigned') =>
  ({ id, body, title: 'Huddle', data: { type } }) as unknown as Notification;
const card = (id: string, over: Partial<CatchUpCard> = {}): CatchUpCard => ({
  id,
  title: `Card ${id}`,
  unread: [note(`${id}-1`)],
  mention: false,
  newestAt: '2026-11-02T10:00:00.000Z',
  ...over,
});

const cards = [
  card('old', { newestAt: '2026-11-02T08:00:00.000Z' }),
  card('new', { newestAt: '2026-11-02T12:00:00.000Z' }),
  card('mentioned', { mention: true, newestAt: '2026-11-02T09:00:00.000Z' }),
];
const teams = [
  { id: 't1', name: 'Alpha' },
  { id: 't2', name: 'Beta' },
];

type Props = Omit<React.ComponentProps<typeof CatchUp>, 'open' | 'onOpenChange'>;

// The page owns whether the dialog is open, as Huddle does.
function Harness(props: Props) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <CatchUpButton teamId={props.teamId} teamIds={['t1', 't2']} onClick={() => setOpen(true)} />
      <CatchUp {...props} open={open} onOpenChange={setOpen} />
    </>
  );
}

function renderCatchUp(over: Partial<Props> = {}) {
  const props = {
    cards,
    teams,
    teamId: 't1',
    onTeamChange: vi.fn(),
    onOpenConversation: vi.fn(),
    onOpenNotifications: vi.fn(),
    ...over,
  };
  render(<Harness {...props} />);
  fireEvent.click(screen.getByRole('button', { name: /^catch up, \d+ unread/i }));
  return props;
}
const shownCard = () => screen.getByRole('region').getAttribute('aria-label');
const press = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

describe('sortCards', () => {
  it('puts topics with a mention first, then the newest; Recent ignores mentions', () => {
    expect(sortCards(cards, 'mentions').map((c) => c.id)).toEqual(['mentioned', 'new', 'old']);
    expect(sortCards(cards, 'recent').map((c) => c.id)).toEqual(['new', 'mentioned', 'old']);
  });
});

describe('sortCards with the notifications card', () => {
  it('keeps the card for what is in no conversation last, whatever the sort', () => {
    const other = card('other', {
      page: true,
      mention: true,
      newestAt: '2026-11-02T23:00:00.000Z',
    });
    expect(sortCards([other, ...cards], 'mentions').at(-1)?.id).toBe('other');
    expect(sortCards([other, ...cards], 'recent').at(-1)?.id).toBe('other');
    // Two such cards keep their given order, whatever their times.
    const older = card('older', { page: true, newestAt: '2026-11-02T01:00:00.000Z' });
    expect(
      sortCards([older, other], 'recent')
        .slice(-2)
        .map((c) => c.id),
    ).toEqual(['older', 'other']);
  });
});

describe('CatchUp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    inbox.markRead.mockReset().mockResolvedValue(undefined);
    inbox.unread = { total: 3, byTeam: { t1: 2, t2: 1 } };
    inbox.loading = false;
    inbox.loadError = false;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('counts the picked team and unread in no team on its button, and everything in Personal', () => {
    inbox.unread = { total: 7, byTeam: { t1: 2, t2: 1 } };
    const teamIds = ['t1', 't2'];
    const { unmount } = render(<CatchUpButton teamId="t2" teamIds={teamIds} onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Catch up, 5 unread' })).toBeTruthy();
    unmount();
    render(<CatchUpButton teamId={null} teamIds={teamIds} onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Catch up, 7 unread' })).toBeTruthy();
  });

  it('shows one card at a time, mentions first, and re-sorts on Recent', () => {
    renderCatchUp();
    expect(shownCard()).toBe('Card mentioned');
    expect(
      screen.getByRole('button', { name: /mentions first/i }).getAttribute('aria-pressed'),
    ).toBe('true');
    press(/^recent$/i);
    expect(shownCard()).toBe('Card new');
  });

  it('sends Mark read only after the undo window, and Undo sends nothing', () => {
    renderCatchUp();
    press(/^mark read$/i);
    expect(shownCard()).toBe('Card new');
    expect(inbox.markRead).not.toHaveBeenCalled();

    press(/^undo$/i);
    expect(shownCard()).toBe('Card mentioned');
    act(() => void vi.advanceTimersByTime(UNDO_WINDOW_MS * 2));
    expect(inbox.markRead).not.toHaveBeenCalled();

    press(/^mark read$/i);
    act(() => void vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(inbox.markRead).toHaveBeenCalledOnce();
    expect(inbox.markRead).toHaveBeenCalledWith(['mentioned-1']);
  });

  it('keeps a card hidden while its request is on its way, and brings it back with an error if it fails', async () => {
    vi.useRealTimers();
    let fail: (e: Error) => void = () => {};
    inbox.markRead.mockImplementation(() => new Promise<void>((_, reject) => (fail = reject)));
    vi.useFakeTimers();
    renderCatchUp();
    press(/^mark read$/i);
    await act(async () => void vi.advanceTimersByTime(UNDO_WINDOW_MS));
    // The window is over and the request is out: the card must not flash back.
    expect(shownCard()).toBe('Card new');

    await act(async () => fail(new Error('offline')));
    expect(shownCard()).toBe('Card mentioned');
    expect(screen.getByText(/could not mark card mentioned read/i)).toBeTruthy();
  });

  it('does not hide another team’s card that has the same id as one still being sent', async () => {
    let finish: () => void = () => {};
    inbox.markRead.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const requests = card('notice:requests', { title: 'Requests' });
    const props = {
      cards: [requests],
      teams,
      onTeamChange: vi.fn(),
      onOpenConversation: vi.fn(),
      onOpenNotifications: vi.fn(),
    };
    const { rerender } = render(<CatchUp {...props} teamId="t1" open onOpenChange={vi.fn()} />);
    press(/^mark read$/i);
    await act(async () => void vi.advanceTimersByTime(UNDO_WINDOW_MS));
    expect(screen.queryByRole('region')).toBeNull();

    // Team A's Requests is still in flight; team B has a Requests card of its own.
    rerender(<CatchUp {...props} teamId="t2" open onOpenChange={vi.fn()} />);
    expect(shownCard()).toBe('Requests');
    await act(async () => finish());
  });

  it('keeps the card of unread in no team hidden in every team while its request is out', async () => {
    inbox.markRead.mockImplementation(() => new Promise<void>(() => {}));
    const shared = card('no-team-notifications', { title: 'Not tied to a team', page: true });
    const props = {
      cards: [shared],
      teams,
      onTeamChange: vi.fn(),
      onOpenConversation: vi.fn(),
      onOpenNotifications: vi.fn(),
    };
    const { rerender } = render(<CatchUp {...props} teamId="t1" open onOpenChange={vi.fn()} />);
    press(/^mark read$/i);
    await act(async () => void vi.advanceTimersByTime(UNDO_WINDOW_MS));
    rerender(<CatchUp {...props} teamId="t2" open onOpenChange={vi.fn()} />);
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('shows that it is loading, not "all caught up", until the first load finishes', () => {
    inbox.loading = true;
    renderCatchUp({ cards: [] });
    expect(screen.getByText('Loading your notifications')).toBeTruthy();
    expect(screen.queryByText(/all caught up/i)).toBeNull();
  });

  it('says the notifications could not be loaded, not "all caught up", and retries', () => {
    inbox.loadError = true;
    renderCatchUp({ cards: [] });
    expect(screen.queryByText(/all caught up/i)).toBeNull();
    press(/try again/i);
    expect(inbox.reload).toHaveBeenCalledOnce();
  });

  it('sends what is still held as soon as the dialog closes', () => {
    renderCatchUp();
    press(/^mark read$/i);
    press(/^mark read$/i);
    expect(inbox.markRead).not.toHaveBeenCalled();
    cleanup();
    expect(inbox.markRead.mock.calls.map(([ids]) => ids)).toEqual([['mentioned-1'], ['new-1']]);
  });

  it('marks a card read at once when its conversation is opened', () => {
    const { onOpenConversation } = renderCatchUp();
    press(/open conversation/i);
    expect(inbox.markRead).toHaveBeenCalledWith(['mentioned-1']);
    expect(onOpenConversation).toHaveBeenCalledWith('mentioned');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows up to three items with their actions, and the rest as a count', () => {
    const many = card('busy', {
      unread: [note('a'), note('b', 'b', 'team-join-request'), note('c'), note('d')],
    });
    renderCatchUp({ cards: [many] });
    expect(screen.getByText('actions for b')).toBeTruthy();
    expect(screen.queryByText('d')).toBeNull();
    expect(screen.getByText('and 1 more')).toBeTruthy();
  });

  it('says a team is caught up and offers the next one, then that everything is', () => {
    const props = renderCatchUp({ cards: [] });
    expect(screen.getByText('Alpha is all caught up')).toBeTruthy();
    press(/next: beta \(1\)/i);
    expect(props.onTeamChange).toHaveBeenCalledWith('t2');
    cleanup();
    inbox.unread = { total: 0, byTeam: {} };
    render(
      <Harness
        cards={[]}
        teams={teams}
        teamId="t1"
        onTeamChange={vi.fn()}
        onOpenConversation={vi.fn()}
        onOpenNotifications={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /catch up/i }));
    expect(screen.getByText('You’re all caught up')).toBeTruthy();
  });

  it('opens the Notifications page for the card of unread that is in no conversation', () => {
    const { onOpenConversation, onOpenNotifications } = renderCatchUp({
      cards: [card('other', { title: 'Other notifications', page: true })],
    });
    press(/open notifications/i);
    expect(onOpenNotifications).toHaveBeenCalledOnce();
    expect(onOpenConversation).not.toHaveBeenCalled();
    // Only three summaries were shown and nothing was opened, so nothing is read.
    expect(inbox.markRead).not.toHaveBeenCalled();
  });

  it('points to the Notifications page, never "all caught up", for unread that names no team', () => {
    inbox.unread = { total: 3, byTeam: { t1: 2 } };
    const { onOpenNotifications } = renderCatchUp({ cards: [], teams: [teams[0]] });
    expect(screen.getByText('1 unread notification not tied to a team')).toBeTruthy();
    press(/open notifications/i);
    expect(onOpenNotifications).toHaveBeenCalledOnce();
  });
});
