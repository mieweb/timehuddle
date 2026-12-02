import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ticketApi, type OutsideIssue } from '../../lib/api';
import { setTicketsClosed } from './bulkStatus';
import type { UnifiedTicket } from './sources/types';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    outsideIssueKey: actual.outsideIssueKey,
    outsideRefKey: actual.outsideRefKey,
    ticketApi: { updateStatusPriority: vi.fn(), outsideIssue: vi.fn(), writeOutside: vi.fn() },
  };
});

const updateStatus = vi.mocked(ticketApi.updateStatusPriority);
const outsideIssue = vi.mocked(ticketApi.outsideIssue);
const writeOutside = vi.mocked(ticketApi.writeOutside);

const plain = { id: 't1', linked: null } as UnifiedTicket;
const linked = {
  id: 't2',
  linked: { sourceId: 'redmine', id: '7', status: { native: 'New' } },
} as unknown as UnifiedTicket;

const issue = (statuses: { id: string; native: string; isClosed: boolean }[]) =>
  ({
    kind: 'redmine',
    record: { ref: { server: 'rm', key: '7' }, dates: { updated: '2026-12-01' } },
    choices: { status: statuses },
  }) as unknown as OutsideIssue;

describe('setTicketsClosed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writeOutside.mockResolvedValue({ mismatches: [] } as never);
  });

  it('sets a plain ticket’s Huddle status', async () => {
    expect(await setTicketsClosed([plain], true)).toBe(0);
    expect(updateStatus).toHaveBeenCalledWith('t1', { status: 'closed' });
    await setTicketsClosed([plain], false);
    expect(updateStatus).toHaveBeenLastCalledWith('t1', { status: 'open' });
  });

  it('moves a linked issue to the first closed status its workflow allows', async () => {
    outsideIssue.mockResolvedValue(
      issue([
        { id: '1', native: 'New', isClosed: false },
        { id: '5', native: 'Closed', isClosed: true },
      ]),
    );
    expect(await setTicketsClosed([linked], true)).toBe(0);
    expect(writeOutside).toHaveBeenCalledWith(
      't2',
      { issue: 'redmine:rm:7', updated: '2026-12-01' },
      { status: '5' },
    );
    expect(updateStatus).not.toHaveBeenCalled();
  });

  it('refuses an issue the ticket was relinked to, and a status Redmine did not store', async () => {
    const closeable = [
      { id: '1', native: 'New', isClosed: false },
      { id: '5', native: 'Closed', isClosed: true },
    ];
    outsideIssue.mockResolvedValueOnce({
      ...issue(closeable),
      record: { ref: { server: 'rm', key: '8' }, dates: { updated: '' } },
    } as unknown as OutsideIssue);
    expect(await setTicketsClosed([linked], true)).toBe(1);
    expect(writeOutside).not.toHaveBeenCalled();

    outsideIssue.mockResolvedValueOnce(issue(closeable));
    writeOutside.mockResolvedValueOnce({ mismatches: ['status_id'] } as never);
    expect(await setTicketsClosed([linked], true)).toBe(1);
  });

  it('counts a ticket with no allowed status, or a failed write, as failed', async () => {
    outsideIssue.mockResolvedValue(issue([{ id: '1', native: 'New', isClosed: false }]));
    updateStatus.mockRejectedValue(new Error('locked'));
    expect(await setTicketsClosed([linked, plain], true)).toBe(2);
    expect(writeOutside).not.toHaveBeenCalled();
  });
});
