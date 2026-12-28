# Ticket detail pages

The in-app page for one ticket. Every ticket is a TimeHuddle ticket (#736); a Redmine issue's old address redirects to the ticket carrying it. `src/ui/AppLayout.tsx` renders the matching page.

| File                        | Role                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TicketDetailPage.tsx`      | A Huddle ticket (`/app/tickets/:id`). Everything is editable, with attachments and delete.                                                                                                                                                             |
| `RedmineIssueRedirect.tsx`  | `/app/tickets/redmine/:id`: finds or creates the issue's ticket in the selected team (`../carryIssue.ts`) and replaces the URL with its page.                                                                                                          |
| `BackToTicketsButton.tsx`   | The "← TICKETS" pill both pages share.                                                                                                                                                                                                                 |
| `TicketAttachmentsCard.tsx` | The Attachments card both pages share: links plus a Pulse video. Stored in TimeHuddle's `attachments` collection under kind `ticket`; nothing is uploaded to Redmine.                                                                                  |
| `TicketActivityCard.tsx`    | The Activity card both pages share. It sizes to its content, is capped at the viewport height, and scrolls inside.                                                                                                                                     |
| `activityEntries.ts`        | Pure builders that turn each kind of history into one timeline: Huddle activity events, the viewer's own timer sessions, and a carried issue's conversation (comments, changes, time logged in its source). Each entry says whether the viewer did it. |
| `useOutsideIssue.ts`        | The issue a ticket carries, read once per page through the driver engine (`tickets.outsideRecord`, #757) with the viewer's own key, and edits written back (`tickets.writeOutside`).                                                                   |
| `outsideStrings.ts`         | User-facing text for the carried issue's parts of the page.                                                                                                                                                                                            |

**A carried ticket shows its issue as the source has it** (#757): the status (changed only to the moves the source allows the viewer), the priority, the description (edited in place) and the history come from the issue, read with the viewer's own key. The title is the issue's too: edits go to the source, and the ticket's saved title follows the source whenever someone who can read the issue opens it, so the Tickets list catches up. The page reads the issue again on return to the tab and every few minutes, but not while an edit is open. A viewer who can't read it sees the ticket as TimeHuddle has it.

**Redmine time entries are everyone's, the newest 10**, minus the ones TimeHuddle pushed for the viewer (matched by id in `redmine_time_syncs`): that time already shows as the viewer's own sessions.

**Time sessions are the viewer's own.** `timers.getTicketSessions` is scoped to the caller, like `timers.getTicketTotal`, so nobody sees another person's sessions here.

**Your time on the ticket, and what reached Redmine** (#916): the header shows your total (`timers.getTicketTotal`) and the timer offers to resume it. Each of your finished sessions says what of its day was sent to Redmine, with links to the entries (`redmine-receipts.js` on the server, `RedmineReceiptNote` here and on the timesheet).
