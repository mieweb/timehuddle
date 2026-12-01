/**
 * Close or reopen tickets from the bulk bar.
 *
 * Each ticket changes the status its row shows, as the row's own Change Status
 * does: a linked Redmine issue the viewer can read moves to the first status
 * its workflow allows that is closed (or open); any other ticket gets the
 * Huddle `closed` or `open`. A ticket relinked since the list loaded, or whose
 * issue didn't store the status, counts as failed.
 */
import { outsideIssueKey, outsideRefKey, ticketApi } from '../../lib/api';
import { linkedIssueKey } from './sources/linkedTickets';
import type { UnifiedTicket } from './sources/types';

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

export const bulkStatusText = {
  close: 'Close Issues',
  reopen: 'Open Issues',
  failed: (count: number, close: boolean) =>
    `${count} ${plural(count, 'ticket', 'tickets')} couldn't be ${close ? 'closed' : 'reopened'}.`,
};

async function setClosed(ticket: UnifiedTicket, close: boolean): Promise<void> {
  if (!ticket.linked?.status) {
    await ticketApi.updateStatusPriority(ticket.id, { status: close ? 'closed' : 'open' });
    return;
  }
  const issue = await ticketApi.outsideIssue(ticket.id);
  // Relinked since the list loaded: never change an issue that wasn't selected.
  if (`${issue.kind}:${outsideRefKey(issue.record.ref)}` !== linkedIssueKey(ticket)) {
    throw new Error('Relinked');
  }
  const status = issue.choices.status.find((choice) => choice.isClosed === close);
  if (!status) throw new Error('No status allowed');
  const { mismatches } = await ticketApi.writeOutside(
    ticket.id,
    { issue: outsideIssueKey(issue), updated: issue.record.dates.updated ?? '' },
    { status: status.id ?? status.native },
  );
  // Redmine can accept the write without storing the status.
  if (mismatches.length) throw new Error('Status not stored');
}

/** Close (or reopen) every ticket; resolves to how many failed. */
export async function setTicketsClosed(tickets: UnifiedTicket[], close: boolean): Promise<number> {
  const results = await Promise.allSettled(tickets.map((t) => setClosed(t, close)));
  return results.filter((r) => r.status === 'rejected').length;
}
