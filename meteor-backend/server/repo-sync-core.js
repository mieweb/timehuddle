/**
 * Pure rules for syncing a linked GitHub repository into a team's tickets (#939).
 *
 * Each open issue (pull requests aren't issues here) has one ticket in the
 * team, displayed as that issue. A ticket the team already had for it, say one
 * a member added from search, is taken over rather than duplicated. Titles
 * follow GitHub. An issue closed on GitHub leaves its ticket as it is.
 *
 * No Meteor imports, so this is unit-testable (tests/repo-sync-core.test.ts).
 */

/** Open issues as the sync reads them: `{ url, number, title }`, pull requests left out. */
export function openIssuesOf(items) {
  return (items ?? [])
    .filter((item) => !item.pull_request && item.state === 'open' && item.html_url)
    .map((item) => ({
      url: item.html_url,
      number: item.number,
      title: String(item.title ?? '').trim() || `GitHub issue #${item.number}`,
    }));
}

/**
 * Whether another link synced `ticket`. It stays that link's, even when a
 * member pointed it at an issue of this one: unlinking the other link must
 * still find it to remove the titles it brought in. This link makes its own.
 */
export function ownedElsewhere(ticket, linkId) {
  return Boolean(ticket.repoLinkId) && ticket.repoLinkId !== linkId;
}

/**
 * What to change so every open issue has its ticket, given the team's live
 * tickets displayed as any of them (`{ _id, github, title, repoLinkId?,
 * repoIssueUrl? }`, oldest first, since the oldest is the one actions land on).
 *
 * A ticket another link synced is left to that link (`ownedElsewhere`).
 *
 * Returns `{ create, adopt, retitle }`: issues with no ticket yet,
 * `{ ticketId, url }` for tickets to mark as this link's issue `url`, and
 * `{ ticketId, title }` for titles GitHub changed.
 */
export function planSync(issues, tickets, linkId) {
  const byUrl = new Map();
  for (const ticket of tickets) {
    if (!ownedElsewhere(ticket, linkId) && !byUrl.has(ticket.github))
      byUrl.set(ticket.github, ticket);
  }
  const plan = { create: [], adopt: [], retitle: [] };
  for (const issue of issues) {
    const ticket = byUrl.get(issue.url);
    if (!ticket) {
      plan.create.push(issue);
      continue;
    }
    if (ticket.repoLinkId !== linkId || ticket.repoIssueUrl !== issue.url)
      plan.adopt.push({ ticketId: ticket._id, url: issue.url });
    if (ticket.title !== issue.title)
      plan.retitle.push({ ticketId: ticket._id, title: issue.title });
  }
  return plan;
}
