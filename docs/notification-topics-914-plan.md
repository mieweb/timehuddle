# Notification Topics, Unread Counts and Catch Up — Implementation Plan (#914)

Issue: [mieweb/timehuddle#914 — Show the Real Unread Count on the App Badge and Add a Catch Up View for All Notifications](https://github.com/mieweb/timehuddle/issues/914)
Prototype (web + phone, press Play): [Huddle Inbox-First Notifications](https://claude.ai/artifact/Edq28kMx7c9YFEbR3CtruG)
Earlier prototype, for the badge and Catch up card only: [Huddle Catch Up & Unread Badge](https://claude.ai/artifact/HgbDAFMHeNaeUiYx9QiqMC)

> **How to use this plan.** Work the milestones in order. Each milestone is **one PR**
> off `main` (or off the previous milestone's branch while it is in review).
> Tick a box only when the item is done _and_ verified, and commit this file with the
> ticks in the same PR. If the code doesn't match what this plan says, **stop and ask**:
> don't invent a different design. Keep each change small. No new libraries.

---

## Goal in one paragraph

Today every notification is a row in the Notifications page, the app icon badge is stuck at **1**, and nothing in Huddle shows what is unread. We make **Huddle the place where every notification lives**. When a notification is created, the server works out which **conversation topic** it belongs to. If that topic already exists, the notification is added to it. If not, the topic is created first (**find or create**, never a duplicate). Each conversation in the Huddle list shows its **unread count**, the **app badge** shows the real total, and a **Catch up** view lets people work through unread topics one card at a time, with **Mark read**, **Undo**, and team switching. Approvals (timesheet changes, join requests) and the shift-end reminder get their buttons **right inside the topic**.

```mermaid
flowchart TD
    Event[Something happens<br/>ticket assigned, timesheet request, clock-out…]
    Route[routeToTopic<br/>picks the topic key]
    Find{Topic with this<br/>teamId + topicKey?}
    Create[Create the topic<br/>group conversation, label, members]
    Join[Add the recipient to memberIds]
    Post[Insert one notice post<br/>in the topic]
    Notify[createNotification per recipient<br/>data.conversationId + data.postId]
    Badge[Push with the real<br/>unread total as badge]
    Huddle[Huddle list: unread count per topic<br/>Catch up: unread topics as cards]

    Event --> Route --> Find
    Find -- yes --> Join
    Find -- no --> Create --> Join
    Join --> Post --> Notify --> Badge
    Notify --> Huddle

    classDef server fill:#e6f7fc,stroke:#0b6a91,color:#0b3a4f
    classDef client fill:#fff1e0,stroke:#8a4b00,color:#5c3200
    class Route,Find,Create,Join,Post,Notify,Badge server
    class Huddle client
```

---

## Decisions already made (don't reopen these)

| #   | Decision                                                                                                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Keep the current Huddle UI**: team picker, Group by, conversation list. **No** chip rows of teams or filters in the header or above the list.                                                                                               |
| D2  | Every notification lands in a **conversation topic**. The server **finds the topic by `teamId + topicKey`, or creates it**. A second event for the same ticket goes into the **same** topic.                                                  |
| D3  | Topics are real, stored conversations (`conversations` collection, `kind: 'group'`) with a new `topicKey` field, made unique per team with an index. This is the same pattern `directKey` uses today.                                         |
| D4  | **Topics are never closed or archived** automatically, not even when a ticket is done.                                                                                                                                                        |
| D5  | **Renaming a ticket renames its topic.**                                                                                                                                                                                                      |
| D6  | **Who is in a topic depends on the notification.** Each notification adds **its recipient** to the topic's `memberIds`. Whoever a notification goes to can see the topic, and nobody else.                                                    |
| D7  | Approvals and the shift reminder are answered **inside the topic** (Approve / Decline, Clock out / Keep working), using the **existing** server methods.                                                                                      |
| D8  | The **unread count** of a topic is the number of that user's unread notifications pointing at it. The **app badge** is the user's total unread notifications.                                                                                 |
| D9  | **Catch up** shows one card per topic with unread items, one team at a time, with a team switch on the card, Sort (Mentions first / Recent), **Mark read**, **Undo** and **Open conversation**. When a team is done, it offers the next team. |

> ⚠️ **Assumptions to confirm before Milestone 4.** Ask the lead if unsure:
>
> - A1. `team-join-request-approved` / `-declined` go **only** to the Notifications page, with no topic. A declined person isn't on the team, so they can't see a team topic.
> - A2. Info-only notifications for one person (`timesheet-change-approved/rejected`, `timesheet-entry-changed`, `clock-session-changed`, `team-setting-change`) go to that person's **Requests** topic, with no buttons.

---

## Where every notification goes

Notification types come from `data.type` in each `createNotification(...)` call. Find them with:
`grep -rn "type: '" meteor-backend/server --include='*.js' | grep -v test`

| `data.type`                                                                                                          | Created in                                                                                                        | Topic key                                       | Topic (label)        | Who gets added (D6) | In the topic                                           |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | -------------------- | ------------------- | ------------------------------------------------------ |
| `huddle-post`, `huddle-mention`, `huddle-group-mention`                                                              | `huddle-delivery.js`                                                                                              | _(none: the post already has `conversationId`)_ | the post's own topic | —                   | the post is the unread item                            |
| `huddle-comment`, `huddle-comment-mention`                                                                           | `huddle.js` (~line 1536)                                                                                          | _(none: parent post's topic)_                   | parent post's topic  | —                   | the reply                                              |
| `clock-in`, `clock-out`, `clock-out-self`                                                                            | `clock.js` ~966, `notify-core.js` `notifyClockOut`                                                                | _(none: the workday)_                           | that day's workday   | —                   | clock event (session post)                             |
| `ticket-assigned`                                                                                                    | `tickets.js` ~97                                                                                                  | `ticket:<ticketId>`                             | ticket title         | assignee            | notice post                                            |
| `ticket-link-changed`                                                                                                | `ticket-links.js` ~134                                                                                            | `ticket:<ticketId>`                             | ticket title         | each recipient      | notice post                                            |
| `timesheet-change-request`                                                                                           | `timesheet-change-requests.js` ~246                                                                               | `requests:<recipientId>`                        | "Requests"           | the reviewer        | notice + **Approve / Decline**                         |
| `team-join-request`                                                                                                  | `team-join-requests.js` ~45, `teams.js` ~530                                                                      | `requests:<recipientId>`                        | "Requests"           | each admin          | notice + **Approve / Decline**                         |
| `timesheet-change-approved` / `-rejected`, `timesheet-entry-changed`, `clock-session-changed`, `team-setting-change` | `timesheet-change-requests.js` ~293, `timers.js` ~161, `notify-core.js` `notifyClockAdmins`, `settings/notify.js` | `requests:<recipientId>`                        | "Requests"           | the recipient       | notice (info, no buttons), **A2**                      |
| `shift-end-reminder`, `auto-clock-out`                                                                               | `agenda.js` ~73/125/257                                                                                           | `reminders:<recipientId>`                       | "Clock reminders"    | the recipient       | notice + **Clock out / Keep working** (shift-end only) |
| `team-join-request-approved` / `-declined`                                                                           | `team-join-requests.js` ~149/197                                                                                  | _(no topic)_                                    | —                    | —                   | Notifications page only, **A1**                        |

"Requests" and "Clock reminders" belong to **one person** (only that user is in `memberIds`), so they show a lock and "Only you" in the list.

---

## Things that will bite you (read before starting)

- **The real backend is `meteor-backend/`**, not the Fastify `backend/` described in CLAUDE.md. Follow the existing pattern there: pure rules in a `*-core.js` file (no Meteor, unit-tested), and Meteor methods plus database work in the matching `.js` file. Example: `conversations-core.js` and `conversations.js`.
- **A new Meteor method returns 404 over REST until you register it** with `Wormhole.expose(...)` in `meteor-backend/server/main.js`. Every new method in this plan needs that line.
- **Copy the race-safe find-or-create** from `createConversation` in `conversations.js` (direct branch): insert, and on a duplicate-key error read the existing row. Don't do "find, then insert".
- **Vitest isn't run in CI.** Run `npm test` / the Vitest suite locally before each PR and paste the result in the PR description.
- **Never run two e2e suites at once.** They share `timehuddle_test` and wipe each other's logins.
- **The vendored `@mieweb/ui`**: if you change anything in `vendor/ui`, rebuild with `npm run ui:build`, then remove `node_modules/@mieweb/ui` **and** `node_modules/.vite`, reinstall, and restart the frontend. Otherwise you'll test stale code.
- **UI rules**: every component from `@mieweb/ui` (icons too), all strings in a `*_TEXT` / `*_STRINGS` object (no inline copy), ARIA labels on icon buttons, `aria-live` for announcements.
- **Release note**: user-visible milestones add to `release-notes/<next version>.md`. Read `release-notes/README.md` first.

---

## Milestone 0 — Set up (no PR)

- [ ] `nvm use && npm install`, start the backend and frontend, and log in at `http://localhost:3000`.
- [ ] Open the [prototype](https://claude.ai/artifact/Edq28kMx7c9YFEbR3CtruG) and press Play on the Web board. Use the **Demo** bar: "TH-142" joins the existing topic, while "TH-150" and "Shift-end reminder" create new ones.
- [ ] Read `meteor-backend/server/conversations-core.js` (top comment), `conversations.js` (`ensureConversationIndexes`, `createConversation`, `renameConversation`) and `notify-core.js` (`createNotification`).
- [ ] Read `docs/notification-read-time-804-plan.md` for how `markRead` / `readAt` work ("first read wins").
- [ ] Create branch `feat/914-notification-topics-m1` from `main`.

---

## Milestone 1 — Clock-out alerts open the right place (warm-up, tiny PR)

**Why:** Tapping a clock-out alert sometimes opens the profile Work tab instead of Huddle. `clockOutUrl` falls back to `/app/profile/<userId>?tab=work` when there's no session post.

- [ ] In `meteor-backend/server/notify-core.js`, change `clockOutUrl` so the fallback opens Huddle on the team's workday: `/app/huddle?teamId=<teamId>`, plus `&conversationId=<workdayId>` when known. Check `src/ui/ROUTING.md` for the exact param names Huddle reads.
- [ ] Unit test the two branches (with and without `sessionPost`).
- [ ] Manual check: clock out with no session post, tap the notification, and it lands in Huddle.
- [ ] PR title: `fix(notifications): clock-out alerts always open Huddle (#914)`.

**Done when:** no notification URL points at `/app/profile/...?tab=work`.

---

## Milestone 2 — Find-or-create topics (backend only, no visible change)

**Files:** new `meteor-backend/server/notification-topics-core.js` (pure) + `notification-topics-core.test.js`; new `meteor-backend/server/notification-topics.js` (database); `conversations.js` (index).

- [ ] **Index.** In `ensureConversationIndexes()` add:
  ```js
  // One notification topic per key on a team (#914).
  await conversations.createIndex(
    { teamId: 1, topicKey: 1 },
    {
      unique: true,
      partialFilterExpression: { topicKey: { $type: 'string' } },
      name: 'one_topic_per_key',
    },
  );
  ```
- [ ] **Pure helpers** in `notification-topics-core.js`, each with tests:
  - [ ] `topicKeyFor(type, data, recipientId)` returns `ticket:<id>`, `requests:<recipientId>`, `reminders:<recipientId>`, or `null` (no topic: Huddle types, clock types, A1 types). Use the table above, and give every type in it a test row.
  - [ ] `topicLabelFor(key, { ticketTitle })` returns the ticket title, `"Requests"` or `"Clock reminders"`. Put the strings in a `TOPIC_TEXT` object.
  - [ ] `isPersonalTopic(key)` is true for `requests:` and `reminders:`.
- [ ] **`findOrCreateTopic({ teamId, topicKey, label, memberId })`** in `notification-topics.js`:
  - [ ] Inserts `{ teamId, kind: 'group', topicKey, label, memberIds: [memberId], createdBy: 'system', createdAt }`.
  - [ ] On a duplicate-key error, reads the existing row (copy the pattern from `createConversation`'s direct branch).
  - [ ] Either way, runs `$addToSet: { memberIds: memberId }` so the recipient can see it (D6).
  - [ ] Returns the topic row.
- [ ] **Never closes** (D4): don't set `closedAt` on these topics. Check that `isOpen` / `acceptsPosts` in `conversations-core.js` treat a `group` with `topicKey` as always open, and add a test.
- [ ] Tests: called twice with the same key gives one row; `Promise.all` of two calls also gives one row; a second recipient ends up in `memberIds`; another team gets its own topic.
- [ ] `npm test` passes locally, and `npm run lint && npm run typecheck`.

**Done when:** `findOrCreateTopic` is tested and nothing calls it yet.

---

## Milestone 3 — Ticket notifications go to their ticket topic (+ rename follows)

**Files:** `notification-topics.js`, `tickets.js`, `ticket-links.js`, `huddle.js` (if you need a helper to insert a notice post), `src/features/huddle/` (rendering).

- [ ] **`deliverToTopic({ teamId, type, data, recipients, actorId, text })`** in `notification-topics.js`:
  1. `key = topicKeyFor(type, data, recipient)`. For ticket keys it is the same for every recipient.
  2. `findOrCreateTopic(...)` once per recipient (adds each to `memberIds`).
  3. Insert **one** notice post into `huddlePosts` for the event: `{ teamId, userId: actorId, conversationId, content: { text }, notice: { type, ref: { ticketId } }, ticketIds: [ticketId], createdAt }`. Use the same fields `createHuddlePost` writes. Look at the `doc` in `huddle.js` around line 932.
  4. Call `createNotification` per recipient with `data.conversationId` and `data.postId` added, and `data.url = /app/huddle?teamId=…&postId=…`.
- [ ] Switch `ticket-assigned` (`tickets.js`) and `ticket-link-changed` (`ticket-links.js`) to `deliverToTopic`. Keep their titles and bodies as they are.
- [ ] **Rename follows (D5):** in `'tickets.update'` (`tickets.js` ~378), when `title` changes, `updateMany({ topicKey: 'ticket:<id>' }, { $set: { label: newTitle } })`. Add a test.
- [ ] **Client:** a post with `notice` shows in the feed with a small "Ticket update" tag. Find where posts become SuperChat messages in `src/features/huddle/superChatFeed.ts`.
- [ ] Manual check: assign a ticket to a second user. A topic named after the ticket appears **for that user only**. Assign again, and no second topic appears. Rename the ticket, and the topic name changes.
- [ ] Release note entry (one line).

**Done when:** ticket events never create a second topic for the same ticket on a team.

---

## Milestone 4 — Requests and Clock reminders topics, with buttons inside

> Confirm **A1** and **A2** with the lead before starting.

**Files:** `timesheet-change-requests.js`, `team-join-requests.js`, `teams.js`, `timers.js`, `notify-core.js`, `settings/notify.js`, `agenda.js`, client Huddle files.

- [ ] Switch every type in the table that has a `requests:` or `reminders:` key to `deliverToTopic`. Each personal topic gets **one** member, the recipient.
- [ ] Store what the buttons act on in the notice: `notice: { type, ref: { requestId } }` (timesheet), `{ joinRequestId }` (join), `{ clockEventId, notificationId }` (shift reminder).
- [ ] **Status at read time (don't store copies).** When posts are read for the feed, look up the request's current status (pending / approved / declined) and return it next to the post. Don't save the status on the post.
- [ ] **Client buttons.** First try rendering the action row through the existing `renderMessageMedia` slot (`src/pages/Huddle.tsx` ~928), which already draws custom content inside a message:
  - [ ] Timesheet request: **Approve** → `timesheetApprovals.approve`, **Decline** → `timesheetApprovals.reject`.
  - [ ] Join request: **Approve** → `teams.approveJoinRequest`, **Decline** → `teams.declineJoinRequest`.
  - [ ] Shift reminder: **Clock out** / **Keep working** → `clock.respondShiftReminder` with the same `action` values the Notifications page sends today.
  - [ ] After a click, show "Approved by you" / "Declined by you" / "You clocked out" / "You kept working", announced through `aria-live`.
  - [ ] If `renderMessageMedia` can't hold buttons, **stop**. Add the gap to `docs/superchat-inbox-gaps.md` and raise it with the lead (it becomes a mieweb/ui PR).
- [ ] Personal topics show a lock icon and "Only you" in the list (use a `@mieweb/ui` icon).
- [ ] Manual check: a member asks to change a timesheet entry. The admin's **Requests** topic gets it, and Approve works from Huddle. A second request lands in the same Requests topic.
- [ ] Release note entry.

---

## Milestone 5 — Unread counts in Huddle, read when opened

**Files:** `meteor-backend/server/notifications.js` (methods), `main.js` (expose), `src/features/huddle/api.ts`, `superChatFeed.ts`, `src/pages/Huddle.tsx`.

- [ ] Index: `notifications.createIndex({ userId: 1, read: 1, 'data.conversationId': 1 })`.
- [ ] Every Huddle notification (`huddle-post`, mentions, comments, clock) also sets `data.conversationId` when it is created. Check `huddle-delivery.js` and `huddle.js`.
- [ ] Method **`notifications.unreadCounts`** returns `{ total, byTeam: { [teamId]: n }, byConversation: { [conversationId]: { unread, mentions } } }` for the signed-in user, using one aggregation. Expose it in `main.js`.
- [ ] Method **`notifications.markConversationRead({ conversationId })`** marks all of the user's unread notifications for that topic read, through the existing `markRead` helper (first read wins, sets `readAt`). Expose it.
- [ ] Client: pass each conversation's `unread` to SuperChat's unread badge (already supported, see gaps doc row 1.16). Show an **@** marker when `mentions > 0`.
- [ ] Opening a conversation calls `markConversationRead`, and the count updates without a reload. Reuse the live `notifications.liveForUser` publication if it fits, and don't poll.
- [ ] The team picker menu shows each team's unread count. The Huddle nav item and the mobile tab show `total`.
- [ ] Tests for the aggregation (core function) and for "first read wins" staying true.
- [ ] Manual check: post from user B. User A sees the count go up, opens the topic, and it goes to 0 on web and phone.

---

## Milestone 6 — The real number on the app icon

**Files:** `meteor-backend/server/push.js`, `notify-core.js`, `notifications.js`.

- [ ] `push.js` line ~154: replace `note.badge = 1` with the user's unread total (`countDocuments({ userId, read: { $ne: true } })`), counted **after** the new notification is inserted.
- [ ] FCM: set `android.notification.notificationCount` to the same total.
- [ ] When notifications are marked read (`markOneRead`, `markAllRead`, `markConversationRead`, Catch up), send a **silent** APNs push (`contentAvailable: true`, `badge: <new total>`, no alert) to that user's iOS devices. Put this in one helper, `syncBadge(userId)`, and call it from all four.
- [ ] Muted teams (#784 preferences) don't create inbox rows, so they're already excluded. Verify with one mute test.
- [ ] Device check (use the `iphone-test` skill or TestFlight): with 5 unread, the icon shows 5. Read 2 on the web, and the phone icon drops to 3 without opening the app.

---

## Milestone 7 — Catch up

**Files:** new `src/features/huddle/CatchUp.tsx` (+ `CatchUp.test.tsx`), `src/pages/Huddle.tsx` (button), `meteor-backend/server/notifications.js` (methods).

- [ ] Method **`notifications.catchUp({ teamId, sort })`** returns topics with unread items for that team. For each: id, label, kind, unread count, mention count, newest time, and up to 3 unread posts (mentions first). Sort is `mentions` (topics with mentions first, then newest) or `recent`. Expose it.
- [ ] Method **`notifications.markUnread({ ids })`** for **Undo**. It sets `read: false` and unsets `readAt` on exactly those ids, owned by the caller. Expose it.
- [ ] **Catch up** button in the Huddle header with the total. It opens a `@mieweb/ui` `Modal` on web and full screen on phone.
- [ ] Card stack: the top card plus two cards peeking behind it. Header: "<Team> · N topics left · M unread across teams".
- [ ] **Mark read** (marks every unread item on the card, through `markConversationRead`), **Open conversation**, and **Undo** (a stack of the ids last marked read, several steps back).
- [ ] The Approve / Decline / Clock out buttons from Milestone 4 also work on the card.
- [ ] Team switch on the card (teams with counts). When a team is empty, show "<Team> is all caught up" and a **Next: <Team> (n)** button. When everything is read, show "You're all caught up".
- [ ] Keyboard and screen reader: `role="dialog"`, focus trap (from `Modal`), `aria-pressed` on sort and team buttons, and `aria-live` after each Mark read and Undo.
- [ ] Unit tests for card ordering and Undo. One Playwright e2e: open Catch up, Mark read, Undo, and the count comes back.
- [ ] Release note entry with a screenshot (see the release-notes README for where images go).

---

## Milestone 8 — Wrap up

- [ ] Add anything SuperChat couldn't do (action buttons, lock label, etc.) to `docs/superchat-inbox-gaps.md`.
- [ ] Update #914's description so it matches what shipped, and link this plan.
- [ ] Full check: `npm run test:all`, `npm run lint && npm run typecheck`, `npm run format`, then a browser smoke test at `http://localhost:3000` on web and phone sizes.

---

## Out of scope (don't build these)

- Closing, archiving or cleaning up old topics (D4).
- Letting users choose what the badge counts.
- New notification types, or changing which events notify.
- Email digests.
- Filter chips in the Huddle list or header (D1).

## Questions? Ask before guessing

If a notification type isn't in the table, a method name doesn't exist, or a step would need a new library or collection, **stop and ask the lead**. Don't guess.
