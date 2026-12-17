import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Team } from '@lib/api';

const carryLink = vi.fn();
const carryIssueUrl = vi.fn();
const addToBoard = vi.fn();
const toastError = vi.fn();

vi.mock('@lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@lib/api')>()),
  ticketApi: {
    carryLink: (...a: unknown[]) => carryLink(...a),
    carryIssueUrl: (...a: unknown[]) => carryIssueUrl(...a),
  },
}));
vi.mock('@mieweb/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mieweb/ui')>()),
  useToast: () => ({ error: toastError }),
}));
vi.mock('../tickets/useBoardActions', () => ({ useBoardActions: () => ({ add: addToBoard }) }));

const { useIssueLinkTickets } = await import('./useIssueLinkTickets');

const team = {
  id: 'team-1',
  ticketPrefix: 'TH',
  sourcePrefixes: [{ host: 'redmine.example.com', prefix: 'PM', type: 'redmine' }],
} as unknown as Team;

const GH = 'https://github.com/mieweb/timehuddle/issues/971';
const RM = 'https://redmine.example.com/issues/223';
const ghTicket = { id: 't1', title: 'Paste links', number: 5, github: GH, linkIsIssue: true };
const rmTicket = {
  id: 't2',
  title: 'Fix login',
  number: 6,
  linkedIssue: { source: 'redmine', id: '223', host: 'redmine.example.com' },
};

const sendWith =
  (withTeam = true) =>
  (text: string) =>
    renderHook(() => useIssueLinkTickets()).result.current(text, withTeam ? team : undefined);

afterEach(() => vi.clearAllMocks());

describe('useIssueLinkTickets (#971)', () => {
  it("posts each address as its ticket's link and puts the tickets on My Board", async () => {
    carryLink.mockResolvedValue({ ticket: ghTicket, created: true });
    carryIssueUrl.mockResolvedValue({ ticket: rmTicket, created: false });

    const text = await sendWith()(`On ${GH} and ${RM}, again ${GH}`);

    expect(text).toBe(
      'On [timehuddle-971: Paste links](/app/tickets/t1) and [PM-223: Fix login](/app/tickets/t2), ' +
        'again [timehuddle-971: Paste links](/app/tickets/t1)',
    );
    expect(carryLink).toHaveBeenCalledTimes(1);
    expect(carryLink).toHaveBeenCalledWith('team-1', GH);
    expect(carryIssueUrl).toHaveBeenCalledWith('team-1', RM);
    expect(addToBoard).toHaveBeenCalledWith(['huddle:t1', 'huddle:t2']);
  });

  it('keeps an address whose ticket cannot be had, and says why', async () => {
    carryLink.mockRejectedValue(new Error('offline'));
    carryIssueUrl.mockResolvedValue({ ticket: rmTicket, created: false });

    const text = await sendWith()(`${GH} ${RM}`);

    expect(text).toBe(`${GH} [PM-223: Fix login](/app/tickets/t2)`);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(addToBoard).toHaveBeenCalledWith(['huddle:t2']);
  });

  it('makes no request for text with no addresses, or with no team', async () => {
    expect(await sendWith()('just words https://example.com')).toBe(
      'just words https://example.com',
    );
    expect(await sendWith(false)(GH)).toBe(GH);
    expect(carryLink).not.toHaveBeenCalled();
    expect(addToBoard).not.toHaveBeenCalled();
  });
});
