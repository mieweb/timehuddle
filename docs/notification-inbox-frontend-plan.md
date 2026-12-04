# Notifications in the Huddle Inbox, Without New Data — Implementation Plan (#914)

Issue: [mieweb/timehuddle#914 — Show the Real Unread Count on the App Badge and Add a Catch Up View for All Notifications](https://github.com/mieweb/timehuddle/issues/914)
Prototype (web + phone, press Play): [Huddle Inbox-First Notifications](https://claude.ai/artifact/Edq28kMx7c9YFEbR3CtruG)
Related: [`notification-topics-914-plan.md`](https://github.com/mieweb/timehuddle/pull/928) (PR #928) stores topics on the server. **This plan is the version that stores nothing new.** Build this one first. #928 can follow later as Phase 2, reusing the same topic keys.

> **How to use this plan.** Work the milestones in order. Each milestone is **one PR**
> off `main` (or off the previous milestone's branch while it is in review).
> Tick a box only when the item is done _and_ verified, and commit this file with the
> ticks in the same PR. If the code doesn't match what this plan says, **stop and ask**:
> don't invent a different design. Keep each change small. No new libraries.

---

## Goal in one paragraph

Today every notification is a row on the Notifications page, the app icon badge is stuck at **1**, and Huddle doesn't show what is unread. We make the **Huddle inbox show every notification**, grouped into **topics**, which are the same idea as the prototype. The difference is that **those topics are built in the browser** from the notifications the app already loads. Nothing new is saved. A ticket's notifications appear together in one "TH-142 …" topic. Requests that need an answer appear in a **Requests** topic with **Approve / Decline**. The shift-end reminder appears in a **Clock reminders** topic with **Clock out / Keep working**. Opening a topic marks its notifications read. The **app badge** shows the real unread total, and **Catch up** walks through unread topics one card at a time.

```mermaid
flowchart LR
    Live[notifications.liveForUser<br/>already live, newest 200]
    Keys[notificationTopics.ts<br/>topic key for each notification]
    Virtual[Virtual topics<br/>Ticket · Requests · Clock reminders]
    Real[Real Huddle conversations<br/>posts, mentions, comments]
    Inbox[SuperChat inbox<br/>current layout]
    Catch[Catch up cards]
    Server[Existing + new server methods<br/>markManyRead · unreadCount · approve · decline · respondShiftReminder]
    Badge[App badge<br/>real unread total]

    Live --> Keys
    Keys --> Virtual
    Keys --> Real
    Virtual --> Inbox
    Real --> Inbox
    Virtual --> Catch
    Real --> Catch
    Inbox -->|open / act| Server
    Catch -->|mark read / act| Server
    Server --> Badge

    classDef client fill:#fff1e0,stroke:#8a4b00,color:#5c3200
    classDef server fill:#e6f7fc,stroke:#0b6a91,color:#0b3a4f
    class Keys,Virtual,Inbox,Catch client
    class Live,Real,Server,Badge server
```

---

## The one rule: no new data

Server **code** may change. **Collections, schemas and stored data may not.**

| ✅ Allowed                                                                                      | ❌ Not allowed                                                             |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| New Meteor methods that **read** (`notifications.unreadCount`)                                  | New collections                                                            |
| `notifications.markManyRead`, which writes only the existing `read` / `readAt` fields           | New fields on any document (no `topicKey`, no `data.conversationId`, etc.) |
| One index on `notifications` `{ userId, read }`. It changes no document and can be dropped      | Migrations or scripts that rewrite existing rows                           |
| Push payload changes (badge number)                                                             | A `markUnread` method (it would break #804's "first read wins" `readAt`)   |
| Fixing the **URL text** `clockOutUrl` builds for **new** notifications (same field, same shape) | Storing topics or conversations for notifications                          |

If a step seems to need something from the right-hand column, **stop and ask**.

---

## Decisions already made (don't reopen these)

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Keep the current Huddle UI**: team picker, Group by, conversation list. **No** chip rows of teams or filters in the header or above the list.                                                                                                                                                                                                                           |
| D2  | Topics for notifications are **virtual**: the frontend groups notifications by a **topic key** (table below). The same key always gives the same topic, so a second TH-142 update joins the existing "TH-142" topic and never makes a second one.                                                                                                                         |
| D3  | Notifications about a Huddle post, mention or comment don't get a virtual topic. They count as unread on the **real conversation** that post belongs to.                                                                                                                                                                                                                  |
| D4  | Virtual topics are **personal**: each person sees topics built from their own notifications only. Topics are never closed.                                                                                                                                                                                                                                                |
| D5  | A ticket topic's label is the ticket's **current** title, so a rename shows up without anything stored.                                                                                                                                                                                                                                                                   |
| D6  | **Read and pending are different things.** _Read_ belongs to the notification: opening a topic or a Catch up card marks its notifications read, and they leave the badge and Catch up. _Pending_ belongs to the request itself: Approve / Decline and Clock out / Keep working stay until someone answers, and that comes from the request's own status, not from `read`. |
| D7  | Approvals and the shift reminder are answered **inside the topic** using the **existing** methods.                                                                                                                                                                                                                                                                        |
| D8  | The **app badge** is the user's total unread notifications, counted on the server.                                                                                                                                                                                                                                                                                        |
| D9  | **Catch up** shows one card per topic with unread items, one team at a time, with a team switch on the card, Sort (Mentions first / Recent), **Mark read**, **Undo** and **Open conversation**. **Undo works by waiting**: Mark read is sent only after the undo window closes, so nothing ever has to be marked unread.                                                  |
| D10 | Clock-out alerts always open Huddle. `clockOutUrl` is fixed on the server.                                                                                                                                                                                                                                                                                                |
| D11 | A notification whose team isn't in the user's team list (for example, a declined join request) has no topic. It stays on the **Notifications page** only.                                                                                                                                                                                                                 |

---

## Where every notification goes

`data.type` comes from each `createNotification(...)` call on the server. Find them with:
`grep -rn "type: '" meteor-backend/server --include='*.js' | grep -v test`

| `data.type`                                                                                                                                        | Topic key (frontend) | Shows in                           | In the topic                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `huddle-post`, `huddle-mention`, `huddle-group-mention`, `huddle-comment`, `huddle-comment-mention`                                                | _(none, D3)_         | the post's real conversation       | unread count on that conversation, **@** when it's a mention            |
| `clock-in`, `clock-out`, `clock-out-self`                                                                                                          | _(none)_             | the team's workday conversation    | unread count on the workday                                             |
| `ticket-assigned`, `ticket-link-changed`                                                                                                           | `ticket:<ticketId>`  | "TH-142 &lt;current title&gt;"     | one message per notification, linking to the ticket                     |
| `timesheet-change-request`, `team-join-request`                                                                                                    | `requests`           | **Requests** (in that team)        | message + **Approve / Decline** while pending                           |
| `timesheet-change-approved` / `-rejected`, `timesheet-entry-changed`, `clock-session-changed`, `team-setting-change`, `team-join-request-approved` | `requests`           | **Requests** (in that team)        | message only, no buttons                                                |
| `shift-end-reminder`, `auto-clock-out`                                                                                                             | `reminders`          | **Clock reminders** (in that team) | message + **Clock out / Keep working** while the reminder is unanswered |
| `team-join-request-declined`, anything with a team the user isn't on                                                                               | _(none, D11)_        | Notifications page only            | —                                                                       |
| anything not in this table                                                                                                                         | _(none)_             | Notifications page only            | — and add it to this table in your PR                                   |

Every virtual topic belongs to the notification's `data.teamId`, so it only shows when that team is picked. Ticket notifications carry `ticketId`. Post and comment notifications carry `postId`, not a conversation id (see "Things that will bite you").

---

## Things that will bite you (read before starting)

- **The real backend is `meteor-backend/`**, not the Fastify `backend/` described in CLAUDE.md. Pure rules go in a `*-core.js` file (no Meteor, unit-tested); Meteor methods go in the matching `.js` file.
- **A new Meteor method returns 404 over REST until you register it** with `Wormhole.expose(...)` in `meteor-backend/server/main.js`.
- **Post notifications carry `postId`, not `conversationId`.** To find a post's conversation, look the post up in the posts Huddle has already loaded (each has `conversationId`). If it isn't loaded, still count it in the team total and open it with Huddle's `?post=<postId>` link. **Don't add `conversationId` to notifications**: that's new data.
- **Some answers delete the notification.** `clock.respondShiftReminder` deletes the reminder row, and answering a join request removes its row (`team-join-requests.js` ~282). The message then disappears from the topic. That is expected; don't keep a copy.
- **The live feed only reports additions** (see `src/features/notifications/liveInbox.ts`). Read changes made on another device arrive through `notifications.unreadCount`, not the feed.
- **Only the newest 200 notifications are loaded.** Topics are built from those. Totals (badge, Catch up header) come from `notifications.unreadCount`, so they are exact even past 200.
- **Vitest isn't run in CI.** Run the Vitest suite locally before each PR and paste the result in the PR description.
- **Never run two e2e suites at once.** They share `timehuddle_test` and wipe each other's logins.
- **The vendored `@mieweb/ui`**: if you change `vendor/ui`, rebuild with `npm run ui:build`, then remove `node_modules/@mieweb/ui` **and** `node_modules/.vite`, reinstall, and restart the frontend.
- **UI rules**: every component from `@mieweb/ui` (icons too), all strings in a `*_TEXT` / `*_STRINGS` object (no inline copy), ARIA labels on icon buttons, `aria-live` for announcements.
- **Release note**: user-visible milestones add to `release-notes/<next version>.md`. Read `release-notes/README.md` first.

---

## Milestone 0 — Set up (no PR)

- [x] `nvm use && npm install`, start the backend and frontend, and log in at `http://localhost:3000`.
- [ ] Open the [prototype](https://claude.ai/artifact/Edq28kMx7c9YFEbR3CtruG) and press Play on the Web board. Use the **Demo** bar: "TH-142" joins the existing topic, while "TH-150" and "Shift-end reminder" create new ones. In this plan that happens in the browser, not the database.
- [ ] Read `meteor-backend/server/notifications.js` (`markRead`, `liveForUser`, the methods) and `docs/notification-read-time-804-plan.md` ("first read wins").
- [ ] Read `src/features/notifications/` (`liveInbox.ts`, `notificationEvents.ts`, `ShiftReminderContext.tsx`) and how `src/pages/Huddle.tsx` builds `conversations` for `SuperChatInbox` (`useConversationTopics`).
- [ ] Create branch `feat/914-inbox-m1` from `main`.

---

## Milestone 1 — Clock-out alerts open the right place (warm-up, tiny PR)

**Why:** tapping a clock-out alert sometimes opens the profile Work tab instead of Huddle. `clockOutUrl` in `meteor-backend/server/notify-core.js` falls back to `/app/profile/<userId>?tab=work` when there's no session post.

- [x] Change the fallback to open Huddle on that team: `/app/huddle?team=<teamId>`. Check `src/ui/ROUTING.md` for the param names Huddle reads. (One `huddleUrl` helper in `huddle-url-core.js` now serves clock-in, clock-out and the 8h auto clock-out notices; clock-in had the same Work-tab fallback.)
- [x] Unit test both branches (with and without `sessionPost`).
- [ ] Manual check: clock out with no session post, tap the notification, and it lands in Huddle.
- [ ] PR title: `fix(notifications): clock-out alerts always open Huddle (#914)`.

**Done when:** no new notification URL points at `/app/profile/...?tab=work`. Old rows keep their old URL (no data changes).

---

## Milestone 2 — Index, unread count and mark-many-read (backend only, no visible change)

**Files:** `meteor-backend/server/notifications.js`, `main.js`, `src/lib/api.ts` (`notificationApi`).

- [x] On startup, create the index `{ userId: 1, read: 1 }` named `unread_by_user`, the same way `notification-prefs.js` creates its index in `Meteor.startup`. Log and carry on if it fails; don't crash the server.
- [x] Method **`notifications.unreadCount`** returns `{ total, byTeam: { [teamId]: n } }` for the signed-in user, with one aggregation on `{ userId, read: { $ne: true } }` grouped by `data.teamId`. Expose it in `main.js`.
- [x] Method **`notifications.markManyRead({ ids })`** marks those ids read **through the existing `markRead` helper**, with filter `{ _id: { $in: ids }, userId }`. Reject an empty or non-array `ids`, cap it at 200, and return `{ ok, readAt }`. Expose it.
- [x] Add both to `notificationApi` in `src/lib/api.ts`.
- [x] Tests: another user's ids are never touched, and an already-read row keeps its first `readAt`.
- [x] Run `db.notifications.getIndexes()` on a local DB and confirm the index exists.

**Rollback:** `db.notifications.dropIndex('unread_by_user')`. Nothing else to undo.

---

## Milestone 3 — The real number on the app icon

**Files:** `meteor-backend/server/push.js`, `notifications.js`, `src/lib/nativePush.ts`, `src/main.tsx` (or wherever the app starts listening for notifications).

- [x] Add one helper `unreadTotal(userId)` (in `push.js`) (a `countDocuments` on `{ userId, read: { $ne: true } }`) and use it everywhere below.
- [x] `push.js` `sendApns`: replace `note.badge = 1` (~line 154) with `unreadTotal(userId)`, counted **after** the new notification is inserted.
- [x] `push.js` `sendFcm`: set `android.notification.notificationCount` to the same total.
- [x] Helper **`syncBadge(userId)`**: sends a **silent** APNs push (no alert, no sound, `badge: <total>`) to that user's iOS devices. Call it after `markOneRead`, `markAllRead` and `markManyRead`. Don't let a push failure fail the method.
- [x] Android: when the frontend's unread total reaches 0, call `PushNotifications.removeAllDeliveredNotifications()` (the plugin is already installed). This ships as an **OTA**; no store build.
- [x] Web: when the total changes, call `navigator.setAppBadge(total)` (or `clearAppBadge()` at 0) if the browser has it.
- [ ] Device check (use the `iphone-test` skill or TestFlight): with 5 unread, the icon shows 5. Read 2 on the web, and the phone icon drops to 3 without opening the app.

---

> The inbox now lives in one `NotificationInboxProvider` (`NotificationInboxContext.tsx`): it owns the live list and the exact `unreadCount`, and drives the badge. The Notifications page, and later Huddle and Catch up, read from it instead of loading their own copy.

## Milestone 4 — Read is not the same as pending (D6)

**Why:** today the shift-end popup comes back on reload only while its notification is **unread**, so **Mark all read** hides it and the user can miss their clock out. From now on, opening a topic marks things read, so this has to be fixed first.

**Files:** `src/features/notifications/ShiftReminderContext.tsx` (+ test), `notificationEvents.ts` (+ test), the frontend clock event type.

- [x] Add `shiftReminderResponse: 'agreed' | 'disagreed' | null` to the frontend clock event type. The server already sends it (`meteor-backend/server/clock-core.js` ~230).
- [x] In `ShiftReminderContext.tsx` (~line 95), which now reads the shared inbox instead of fetching its own copy, bring the popup back when there is a `shift-end-reminder` for the **open** clock event **and** that event's `shiftReminderResponse` is empty. Stop checking `n.read`.
- [x] In `notificationEvents.ts`, remove the `shift-end-reminder` skip in `markTappedNotificationRead`. Tapping the reminder now marks it read like any other.
- [x] Tests: a read but unanswered reminder still brings the popup back; an answered one doesn't.
- [ ] Manual check: get a shift reminder, press **Mark all read** on the Notifications page, reload, and the popup still appears.

---

## Milestone 5 — Topic keys (frontend only, no visible change)

**Files:** new `src/features/notifications/notificationTopics.ts` (+ `notificationTopics.test.ts`).

- [x] `topicFor(notification, myTeamIds)` returns one of:
  - `{ kind: 'post', teamId, postId, mention: boolean }` for Huddle post, mention and comment types;
  - `{ kind: 'workday', teamId }` for clock-in / clock-out;
  - `{ kind: 'virtual', teamId, key }` where `key` is `ticket:<ticketId>`, `requests` or `reminders`;
  - `null` for everything else, and for any `teamId` not in `myTeamIds` (D11).
- [x] `groupVirtualTopics(notifications, teamId)` returns one entry per key: key, label inputs, notifications newest first, unread count, newest time.
- [x] Follow the table in "Where every notification goes" exactly. A type not in it returns `null`.
- [x] Tests for every row of the table, including two TH-142 notifications giving **one** topic, and the same ticket id in two teams giving two.

---

## Milestone 6 — Virtual topics and unread counts in the Huddle inbox

**Files:** `src/pages/Huddle.tsx`, `src/features/huddle/superChatFeed.ts`, a new hook `src/features/huddle/useNotificationTopics.ts` (+ test).

- [x] `useNotificationTopics(teamId)` reads the live notifications (the same feed the Notifications page uses) and returns the virtual topics for the picked team, as SuperChat conversations.
- [x] Virtual topic ids are prefixed (`notice:ticket:<id>`, `notice:requests`, `notice:reminders`) so they never collide with a real conversation id. They sit in the list with the real conversations, sorted by their newest notification, and follow Group by.
- [x] Labels: ticket topics show the ticket key and **current** title, using the tickets the app already loads for the team, and falling back to the newest notification's title (D5). Requests: "Requests". Reminders: "Clock reminders". Put the strings in a `*_TEXT` object.
- [x] Opening a virtual topic shows its notifications as messages (title, body, time, a link to `data.url`). It has **no composer**: nobody can post into it.
- [x] Opening a virtual topic calls `markManyRead` with its unread ids (one call). The badge, unread count and Catch up update without a reload.
- [x] Real conversations: set SuperChat's unread badge (already supported, gaps doc row 1.16) from that conversation's unread post notifications (D3). Show an **@** marker when one is a mention. (SuperChat's list rows have no slot for a marker, so the @ is not shown yet; see `docs/superchat-inbox-gaps.md`.) Opening the conversation calls `markManyRead` for them.
- [x] Tests for the hook: grouping, labels, the unread count and the mark-read call.
- [ ] Manual check: assign TH-142 to user A twice. A sees **one** "TH-142" topic with 2 unread, opens it, and it goes to 0 on web and phone.

---

> Topics are listed in every Group by, after the real conversations (SuperChat orders by last activity). Personal has none. A clock-in/out notice counts on the conversation holding its session's post (found by `postId` in its link, or its `clockEventId`).

## Milestone 7 — Approve, decline and clock out inside the topic

**Files:** `src/pages/Huddle.tsx` (`renderMessageMedia`, ~line 910), a new `src/features/notifications/NoticeActions.tsx` (+ test).

- [x] In `renderMessageMedia`, for a virtual topic message, render `NoticeActions` with `@mieweb/ui` `Button`s.
- [x] Each action calls an **existing** method:
  - `timesheet-change-request` → `timesheetApprovalApi.approve(requestId)` / `reject(requestId, note)` in `src/lib/api.ts`. **Reject needs a note**, so ask for one the way `TimesheetApprovalsPanel.tsx` does;
  - `team-join-request` → `notificationApi.respondToJoinRequest(id, 'approve' | 'decline')`;
  - `shift-end-reminder` → `notificationApi.respondShiftReminder(...)`, exactly as `ShiftReminderContext` does.
- [x] Pending state comes from the item, not from `read` (D6):
  - timesheet request: `status` from `timesheetApprovalApi.get(requestId)`;
  - join request: `notificationApi.getJoinRequestPreview`;
  - shift reminder: the open clock event's `shiftReminderResponse`.
    When it's no longer pending, show the outcome ("Approved") instead of the buttons.
- [x] Buttons are disabled while a call runs. An error shows inline and is announced with `aria-live`.
- [x] If SuperChat can't render buttons in a message well enough, **stop and ask**. Don't work around it in CSS. Add the gap to `docs/superchat-inbox-gaps.md`.
- [ ] Manual check, as an admin: approve a timesheet change from the Requests topic, and the requester's timesheet updates.

---

> Asked and decided: a message that needs buttons carries a placeholder media attachment, and `renderMessageMedia` draws `NoticeActions` for it. The blank tile it adds to the Photos & videos view is logged in `docs/superchat-inbox-gaps.md` (4.15). The shift-reminder answer is shared with the pop-up (`shiftReminderAnswer.ts`).

## Milestone 8 — Catch up

**Files:** new `src/features/huddle/CatchUp.tsx` (+ `CatchUp.test.tsx`), `src/pages/Huddle.tsx` (button).

- [x] **Catch up** button in the Huddle header showing the total from `unreadCount`. It opens a `@mieweb/ui` `Modal` on web and full screen on phone.
- [x] Cards come from `topicFor` / `groupVirtualTopics` plus real conversations with unread items, for one team. Each card shows the topic name, unread count and up to 3 unread items (mentions first).
- [x] Sort: **Mentions first** (topics with a mention, then newest) or **Recent**.
- [x] **Mark read** moves to the next card and shows **Undo** for 5 seconds. `markManyRead` is sent only when that time passes, or when the dialog closes (D9). Undo just puts the card back; nothing is sent.
- [x] **Open conversation** marks the card read straight away and opens the topic.
- [x] The Milestone 7 buttons also work on the card.
- [x] Team switch on the card (teams with counts from `unreadCount.byTeam`). When a team is empty, show "<Team> is all caught up" and a **Next: <Team> (n)** button. When everything is read, show "You're all caught up".
- [x] Keyboard and screen reader: `role="dialog"`, focus trap (from `Modal`), `aria-pressed` on sort and team buttons, and `aria-live` after each Mark read and Undo.
- [x] Unit tests for card order and Undo (nothing sent before the window ends). One Playwright e2e: open Catch up, Mark read, Undo, and the count comes back.
- [x] Release note entry with a screenshot (see the release-notes README for where images go).

---

> Catch up reads from the same conversation list as the inbox (`useNotificationTopics` returns its `cards`), so a card for a real conversation needs that team's feed loaded: switching team on the card selects the team in Huddle. The button sits in the conversation header, where the Start huddle button used to be (that button, its strings and `huddleApi.startWorkday` are removed).

## Milestone 9 — Wrap up

- [x] Add anything SuperChat couldn't do (action buttons in a message, a topic with no composer, etc.) to `docs/superchat-inbox-gaps.md`.
- [ ] Update #914's description so it matches what shipped, and link this plan.
- [x] Full check: `npm run test:all`, `npm run lint && npm run typecheck`, `npm run format`, then a browser smoke test at `http://localhost:3000` on web and phone sizes.

---

## Changes made after review (PR #931)

Where the build differs from the plan above, or goes past it:

- **Rows and count stay in step.** The inbox loads again whenever its rows and the exact unread count disagree (a read or delete on another device, an answered request, more unread than one load holds), once per disagreement. `getInbox({ withUnread })` returns every older unread too, up to 1000.
- **Deletes refresh the badge.** Every path that deletes notifications (`deleteMany`, join-request and timesheet answers, `respondShiftReminder`) goes through one `deleteNotifications` helper in `push.js`.
- **`markManyRead` returns each row's stored read time** (`readAts`), not one time for the batch.
- **"Agree to Clock Out" is an answer.** The server records `shiftReminderResponse: 'agreed'` with the flag, and the client reads either. Clock out in a topic uses the same `agreeClockout` as the pop-up, never `respondShiftReminder('agree')`.
- **Catch up** shows one team at a time across every organization, counts the picked team plus unread that no team holds, and shows those in a "Not tied to a team" card that opens the Notifications page. It is also available in the Personal view, replaces the Start huddle button, and keeps a card hidden while its Mark read request is in flight.
- **No reading in a hidden tab** or while Catch up is open.
- **Known limits.** The @ marker is not shown on conversation rows (SuperChat has no slot). Android gets a new badge count only with the next push, as a background update after a read needs a store build. Opening a topic marks all its notifications read (D6), not only those scrolled into view.

## Out of scope (don't build these)

- Storing topics, `topicKey`, `data.conversationId` or any other new field. That's plan #928 (Phase 2).
- A `markUnread` method (D9 uses a delay instead).
- Sharing virtual topics with teammates (D4).
- Changing which events notify, or adding new notification types.
- Filter chips in the Huddle list or header (D1).
- Email digests.

## Questions? Ask before guessing

If a notification type isn't in the table, a method name doesn't exist, or a step would need a new library, collection or field, **stop and ask the lead**. Don't guess.
