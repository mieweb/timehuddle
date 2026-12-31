/**
 * The sending side of issue addresses in a post (#971, see `issueLinks.ts`).
 * Each GitHub or Redmine issue address in the text is looked up in the team:
 * its ticket is found, or created with the address on it (`tickets.carryLink`,
 * `tickets.carryIssue`), and put on the sender's My Board. The address is then
 * posted as a link to that ticket, which the post draws as its chip.
 *
 * If the lookup fails, keep the original link and explain why. The post
 * still goes out and Huddle can draw a GitHub chip from the URL alone.
 */
import { useCallback, useRef } from 'react';
import { useToast } from '@mieweb/ui';
import { ApiError, ticketApi, type Team, type Ticket } from '@lib/api';

import { ticketKey } from '../tickets/sources';
import { useBoardActions } from '../tickets/useBoardActions';
import { issueLinksIn, replaceIssueLinks, type IssueLink } from './issueLinks';
import { planTicketName, ticketLinkMarkdown } from './planItems';

/** User-facing copy, kept together for translation. */
export const ISSUE_LINK_TEXT = {
  failed: "Couldn't add a ticket for a link. The post keeps the original link.",
};

async function carry(teamId: string, issue: IssueLink): Promise<Ticket> {
  const { ticket } =
    issue.kind === 'github'
      ? await ticketApi.carryLink(teamId, issue.url)
      : await ticketApi.carryIssueUrl(teamId, issue.url);
  return ticket;
}

/**
 * Resolves `text` with its issue addresses as links to `team`'s tickets.
 * The team is the one the post goes to, passed at send time, so a team
 * switched while a send waits on a dialog can't take its tickets elsewhere.
 * Text with none comes back as it is, with no request made.
 */
export function useIssueLinkTickets() {
  const toast = useToast();
  const { add: addToBoard } = useBoardActions();
  const latest = useRef({ toast, addToBoard });
  latest.current = { toast, addToBoard };

  return useCallback(async (text: string, current: Team | undefined): Promise<string> => {
    const { toast: notify, addToBoard: putOnBoard } = latest.current;
    if (!current) return text;
    const links = issueLinksIn(text, current.sourcePrefixes);
    if (links.length === 0) return text;

    // One lookup per address, however often it appears.
    const urls = [...new Set(links.map((link) => link.url))];
    const settled = await Promise.allSettled(
      urls.map((url) =>
        carry(
          current.id,
          links.find((link) => link.url === url)!,
        ),
      ),
    );
    const tickets = new Map<string, Ticket>();
    settled.forEach((result, i) => {
      if (result.status === 'fulfilled') tickets.set(urls[i], result.value);
    });

    const failure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failure) {
      const reason = failure.reason;
      notify.error(
        reason instanceof ApiError && reason.message ? reason.message : ISSUE_LINK_TEXT.failed,
      );
    }
    if (tickets.size > 0) {
      // Best-effort: a refused add (board full) is toasted by the board itself.
      void putOnBoard([...tickets.values()].map((ticket) => ticketKey('huddle', ticket.id)));
    }

    return replaceIssueLinks(text, links, (link) => {
      const ticket = tickets.get(link.url);
      return ticket
        ? ticketLinkMarkdown({ id: ticket.id, name: planTicketName(ticket, current) })
        : null;
    });
  }, []);
}
