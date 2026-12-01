/**
 * Close or reopen tickets from the bulk bar.
 *
 * Each ticket changes the status its row shows, as the row's own Change Status
 * does: a linked Redmine issue the viewer can read moves to the first status
 * its workflow allows that is closed (or open); any other ticket gets the
 * Huddle `closed` or `open`.
 */
import { outsideIssueKey, ticketApi } from '../../lib/api';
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
  const status = issue.choices.status.find((choice) => choice.isClosed === close);
  if (!status) throw new Error('No status allowed');
  await ticketApi.writeOutside(
    ticket.id,
    { issue: outsideIssueKey(issue), updated: issue.record.dates.updated ?? '' },
    { status: status.id ?? status.native },
  );
}

/** Close (or reopen) every ticket; resolves to how many failed. */
export async function setTicketsClosed(tickets: UnifiedTicket[], close: boolean): Promise<number> {
  const results = await Promise.allSettled(tickets.map((t) => setClosed(t, close)));
  return results.filter((r) => r.status === 'rejected').length;
}
