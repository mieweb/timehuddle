# Admin-Started Standups — Implementation Plan (#957)

Issue: [mieweb/timehuddle#957 — Let Team Admins Start Standups Instead of Clock-ins Opening Workdays](https://github.com/mieweb/timehuddle/issues/957)
Builds on: [#866](https://github.com/mieweb/timehuddle/issues/866) (workday conversations), [#784](notification-preferences-784-plan.md) (notification preferences)
Branch: `feat/957-standups` (from `main`)

> **How to use this plan.** Work the milestones in order. Tick a box only when the
> item is done _and_ verified, and commit at the end of each milestone. If the code
> doesn't match what this plan says, stop and ask rather than improvising a different design.
>
> **Keep the change small.** No new collections, no new Meteor methods, no new REST
> routes, no new libraries, and no data migration. This change **deletes more code than it adds**:
> the rule that tied a shift to its workday goes away on both the server and the client.

---

## Goal in One Paragraph

The dated Huddle threads (`kind: 'workday'`) are renamed **Standups**. Only someone
who runs the team can start a new one, using a **Start standup** button. Clock-ins and posts never open
or close a standup any more: every post goes to the standup that is **open at the
moment it is posted**. Each standup shows its time range and whether it is **Live** or
**Closed**, and starting one notifies the team.

## Decisions (Agreed 2026-12-14)

| #   | Decision                                                                                                                                                                                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | The **Group by** option "Conversation" is renamed **"Standup"**, and the inbox and picker group header is **"Standups"**. Users no longer see the word "workday" anywhere. The stored `kind: 'workday'` and the method names stay as they are.                                                  |
| D2  | A standup reads **"Mon, Dec 14 (9:30 AM – 10:05 AM) · Closed"**, or **"(9:30 AM – now) · Live"** while open. If the end falls on another day, the end time shows its date too. A legacy row with no `startedAt` shows its date only.                                                            |
| D3  | **Who can start a standup:** team admins, plus organization **owners or admins** who are members of the team. If the team has **zero admins**, every member can. The server enforces this.                                                                                                      |
| D4  | One standup a day is normal, but an admin may start **another on the same day**. Before that, the button asks to confirm.                                                                                                                                                                       |
| D5  | If the open standup was started **less than 60 s ago**, a second start returns it instead of opening a new one. This stops two admins who press at once from creating two.                                                                                                                      |
| D6  | **Clocking in never opens or closes a standup.** If an admin forgets to start one, posts keep going into the previous one; that is accepted.                                                                                                                                                    |
| D7  | **A team that has never had a standup gets one created automatically** by its first post or clock-in, with `startedBy: null`. Every later standup is started by a person.                                                                                                                       |
| D8  | **Every post goes to the standup that is open when it is posted.** That includes clock-ins, timer updates, plans and wraps. A clock-in before the standup starts lands in the old one, and the wrap after it lands in the new one. An overnight shift wraps into whatever standup is open then. |
| D9  | **A clock line appears in the standup whose time span contains it.** "Clocked in" shows in the standup open at clock-in. "Clocked out" and "still clocked in" show in the standup open at that moment.                                                                                          |
| D10 | **A closed standup keeps the team's `huddleClosedWorkdayHours` window** (2 weeks by default). People can still choose it and post into it during that window, but automatic posts never go there.                                                                                               |
| D11 | **Team and direct conversations never close.** This change doesn't touch them.                                                                                                                                                                                                                  |
| D12 | **Starting a standup notifies the rest of the team: "Standup started by X".** It goes to the bell inbox and as a push. It is its own #784 event, `standupStarted`, on for desktop and phone by default. The automatic first standup (D7) sends nothing.                                         |
| D13 | **The plan and the wrap-up are separate posts.** Clocking out posts the wrap-up as a new post in the standup open then; it never edits the plan, which stays in the standup it was posted to. This reverses 92177bc2 (#887), which made the wrap-up update the plan post again.                 |

---

## How It Works After This Change

```mermaid
flowchart TD
    Post([Any post: clock-in, update, plan, wrap, typed]) --> Picked{Writer picked<br/>a conversation?}
    Picked -- yes --> Accepts{Open, or closed<br/>inside the window?}
    Accepts -- yes --> Chosen[Post there]
    Accepts -- no --> Refuse[Refuse: conversation-closed]
    Picked -- no --> OpenOne{Team has an<br/>open standup?}
    OpenOne -- yes --> Open[Post to the open standup]
    OpenOne -- no --> First[Create the team's first standup<br/>startedBy: null, no notification]
    First --> Open

    Admin([Start standup]) --> Allowed{canStartStandup?}
    Allowed -- no --> Forbidden[forbidden]
    Allowed -- yes --> Recent{Open one started<br/>less than 60 s ago by a person?}
    Recent -- yes --> Same[Return it]
    Recent -- no --> Roll[Close the open one, open a new one]
    Roll --> Notify[Notify the team]

    classDef refuse fill:#fde2e2,stroke:#c0392b
    classDef ok fill:#e2f5e9,stroke:#27ae60
    class Refuse,Forbidden refuse
    class Chosen,Open,Same,Notify ok
```

```mermaid
sequenceDiagram
    participant Member
    participant Admin
    participant Server
    participant OldStandup as Fri standup
    participant NewStandup as Mon standup

    Member->>Server: Clock in, Mon 9:00
    Server->>OldStandup: Plan + "clocked in 9:00"
    Admin->>Server: Start standup, Mon 9:30
    Server->>OldStandup: closedAt = 9:30
    Server->>NewStandup: open, startedBy = Admin
    Server-->>Member: "Standup started by Admin"
    Member->>Server: Timer update 11:00, wrap 17:00
    Server->>NewStandup: Update, wrap + "clocked out 17:00"
```

---

## What Gets Deleted

The shift-to-workday tie is the main thing removed. Each item below is replaced by
the single rule D8, "post to the open standup", which `currentWorkday` already implements.

| Where                                                         | Removed                                                                                                                                                    |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [conversations.js](../meteor-backend/server/conversations.js) | `startWorkdayOnClockIn`, `movePlanToWorkday`, `shiftWorkdayId`, `movePlanToShiftWorkday`, the `shiftConversationId` exception in `resolvePostConversation` |
| [clock.js](../meteor-backend/server/clock.js)                 | The `startWorkdayOnClockIn` call, writing `conversationId` onto the clock event, and the `movePlanToShiftWorkday` call                                     |
| [clock-core.js](../meteor-backend/server/clock-core.js)       | `conversationId` in `toPublicClockEvent`                                                                                                                   |
| [huddle.js](../meteor-backend/server/huddle.js)               | `shiftConversationId`. `inShiftsWorkday` becomes "is a workday and is open" (the existing fallback).                                                       |
| [timer-updates.js](../meteor-backend/server/timer-updates.js) | The `shiftWorkdayId(...) ??` branch. Updates call `currentWorkday` directly.                                                                               |
| [ddp.ts](../src/lib/ddp.ts)                                   | Mapping `conversationId` on clock-event docs                                                                                                               |
| [Huddle.tsx](../src/pages/Huddle.tsx)                         | The `shiftWorkdayId` memo, its two call sites, and `followsShift`                                                                                          |
| [superChatFeed.ts](../src/features/huddle/superChatFeed.ts)   | The `shiftWorkdayId` parameter of `postDestination` and the `session.conversationId` filter in `collectSessions`                                           |

The `conversationId` already stored on old clock events is left in place. Nothing reads it
any more, so no migration is needed.

---

## Milestones

### M1 — Server: Who Can Start a Standup, Same-Day Restart, Double-Press Guard

Pure rules go in `conversations-core.js` so they can be unit-tested. The Mongo wiring goes in `conversations.js`.

- [x] **`conversations-core.js`: add `canStartStandup(team, userId, orgRole)`** (D3).
  - It returns true if the user is a team admin, or `orgRole` is `owner` or `admin` and the user is a team member, or the team has no admins and the user is a member.
- [x] **`conversations-core.js`: add `RESTART_GUARD_MS = 60_000` and `isFreshStart(workday, now)`** (D5).
  - It returns true when the workday has a `startedBy` and was started less than `RESTART_GUARD_MS` ago.
- [x] **`conversations.js`: rename `isTeamAdminOrOrgOwner` to `runsTeam(team, userId)`.**
  - It reads the caller's `orgMembers` role once and returns `canStartStandup(team, userId, role)`.
  - Rename permission uses it too, so org admins gain rename alongside org owners. That is the same people as D3, keeping one rule for both.
- [x] **`conversations.js` `startWorkday`:**
  - Throw `forbidden` unless `runsTeam`.
  - Replace `if (current?.dateKey === dateKey) return current;` with `if (current && isFreshStart(current, now)) return current;` (D4, D5).
  - Keep `checkStartDateKey` and the R2 adoption branch as they are.
  - Return `{ workday, started: boolean }`, so M3 notifies only when a new standup was actually opened.
- [x] **`listConversations`: return `{ conversations, canStartStandup }`** so the client has a single source of truth for showing the button. `huddle.conversations.list` passes it through.
- [x] **Tests** in `meteor-backend/tests/conversations-core.test.ts` and `conversations.test.ts`:
  - `canStartStandup`: team admin, org owner on the team, org admin on the team, org admin **not** on the team, plain member, and a member of a team with no admins.
  - The same-day restart opens a second standup.
  - Two starts within 60 s return the same standup.
  - A non-admin gets `forbidden`.
- [x] Commit: "Let only team admins start a standup, and allow a second one the same day"

### M2 — Server: Clock-ins Stop Opening Standups, and Posts Go to the Open One

- [x] **Delete the server rows of "What Gets Deleted"**: conversations.js, clock.js, clock-core.js, huddle.js and timer-updates.js.
- [x] **Do not change `currentWorkday`.** It already opens a standup only when none is open, which is now only the brand-new-team case (D7).
- [x] **Update the tests:**
  - In `conversations.test.ts`, drop the `startWorkdayOnClockIn` and plan-move cases.
  - In `timer-updates.test.ts` and `conversations-access.test.ts`, replace the shift-workday cases with: "a clock-in before a new standup stays in the old one; a later update and the wrap go to the new one".
- [x] **Add one test** that clocking in on a new date leaves the open standup open.
- [x] Commit: "Send every post to the open standup and stop clock-ins opening one"

### M3 — Server: Notify the Team When a Standup Starts

- [x] **`notification-prefs-core.js`: add `standupStarted: { types: ['standup-started'], desktop: true, phone: true }`** to `EVENTS`, after `huddleGroupMention`.
  - The team's Huddle level applies as it does for other Huddle events: `mute` drops it, and `mentions` keeps it, because a standup start is not a new-post alert.
- [x] **`huddle-url-core.js`: give `huddleUrl` an optional `conversationId`** that links to `/app/huddle?team=…&conversation=…`. This extends the one helper rather than adding a second.
- [x] **`notify-core.js`: add `notifyStandupStarted(team, starterId, workday)`.**
  - It sends "Standup started by {name}" to every member and admin except the starter, de-duplicated, through `createNotification`.
  - It is called fire-and-forget from `huddle.startWorkday`, and only when `started` is true.
- [x] **Tests:**
  - In `notification-prefs-core.test.ts`: the default delivery, and that `mute` drops it.
  - In `huddle-url-core.test.ts`: the conversation link.
- [x] Commit: "Tell the team when a standup starts"

### M4 — Client: One Routing Rule, and Clock Lines by Time

- [x] **Delete the client rows of "What Gets Deleted"**: ddp.ts, Huddle.tsx and superChatFeed.ts.
  - `postDestination` falls back to the open thread, then to the open standup.
- [x] **`superChatFeed.ts`: add `inStandupSpan(topic, epochMs)`** (D9).
  - It returns true when the topic isn't a workday, or has no `startedAt` (legacy rows behave as today), or `startedAt ≤ epochMs < (closedAt ?? ∞)`.
  - `systemMessagesForSession` takes the thread's topic and drops any clock line whose time is outside its span. One helper covers the clock-in, still-in and clock-out lines.
- [x] **`notificationTopics.ts`: add `'standup-started'` to `WORKDAY_TYPES`**, so the bell opens the standup.
- [x] **Tests** in `superChatFeed.test.ts`:
  - `postDestination` without a shift.
  - A session that straddles a standup start shows "clocked in" only in the old standup and "clocked out" only in the new one.
  - A legacy workday still shows both lines.
- [x] Commit: "Route Huddle posts and clock lines to the standup open at the time"

### M5 — Client: Standups Name, Time Range, Live/Closed, Start Button

- [x] **`superChatFeed.ts` copy** (D1):
  - `groupWorkdays: 'Standups'`
- [x] **`Huddle.tsx` `THREAD_BY_LABELS`: `conversation: 'Standup'`** (D1). Only the label changes: the `conversation` key, the stored preference and `?` URL values stay. Its description already says "Stand-up to stand-up threads…"; keep it free of another option's label (e2e picks menu items by name), and update e2e tests that click "Conversation".
  - `newWorkday: 'a new standup'`
  - `lockedPlaceholder: 'This standup is closed. Choose where to post.'`
  - `emptyWorkday: 'No updates yet in this standup. …'`
  - Add `live: 'Live'`, `closed: 'Closed'`, `startStandup: 'Start standup'`, `startAnother: (time) => \`A standup started at ${time}. Start another?\``, and `standupStarted: 'Standup started'` for the live region.
- [x] **`settingsCopy.ts`: reword the three closed-window strings** from "workday" to "standup".
- [x] **`superChatFeed.ts` `topicTitle`** (D2):
  - A workday with `startedAt` reads `"{day} ({start} – {end or 'now'})"`.
  - Reuse `formatDayLabel` and `formatClockTime`, and add the end's day when its date differs.
  - Every place that names a standup (inbox, picker, composer, closed note) picks this up, and it tells apart two standups on the same day.
- [x] **The inbox row title appends `· Live` or `· Closed`** for workdays. This happens where `conversations` are built from topics, which is the only place that needs the state.
- [x] **`api.ts`:**
  - Add `startStandup(teamId)` → `wormholeCall('huddle.startWorkday', { teamId, dateKey: localDateKey(now) })`. The REST route is already exposed in `main.js`.
  - `listConversations` returns `canStartStandup`.
- [x] **`useConversationTopics.ts`: expose `canStartStandup`.**
- [x] **`Huddle.tsx`: add a `Start standup` button** from `@mieweb/ui` to `inboxControls`, which is already portaled into the inbox header.
  - It shows only when `canStartStandup` is true.
  - It has an `aria-label`, and is disabled while the request runs.
  - If the open standup started today, it asks first. Reuse the existing confirm-prompt pattern (`elsewherePrompt` / `ScheduleDialog` style, an `@mieweb/ui` modal); don't add a new dialog component.
  - On success it opens the new standup's thread and announces "Standup started" in the page's existing `aria-live` region.
- [x] **Errors:** a `forbidden` error appears in `ComposerError`, using the server's message.
- [x] **Check** that this needs no change to `DestinationPicker.tsx`, which already groups by `kind`.
- [x] Commit: "Rename workdays to Standups and let admins start one from the inbox"

### M6 — Release Note and Hand-off

- [x] Add `release-notes/<next version>.md` following [release-notes/README.md](../release-notes/README.md):
  - Standups replace workdays.
  - Admins start them.
  - Clock-ins no longer open a new day.
  - The new notification.
- [x] `npm run lint && npm run typecheck && npm run format`
- [x] Run the meteor-backend unit tests and the Vitest suite. Vitest runs in no CI workflow, so run it locally.
- [x] **Browser smoke test** at `localhost:3000`, with two users (an admin and a member):
  1. The member sees no button. The admin sees **Start standup**.
  2. The member clocks in: the post lands in the live standup, and no new standup appears.
  3. The admin starts a standup. The member is notified, the old standup reads `(… – …) · Closed`, and the new one reads `(… – now) · Live`.
  4. The member posts an update and clocks out. Both land in the new standup, with the clock-out line in the new standup and the clock-in line in the old one.
  5. The admin presses Start again: the confirmation appears, and confirming opens a second standup for today.
  6. The member picks the closed standup in the destination picker and posts into it: accepted.
  7. In a team with no admins, the member sees the button.
- [ ] Capture before and after screenshots for the PR, following the repo's PR description and screenshot instructions in [AGENTS.md](../AGENTS.md#pull-request-descriptions).

---

## Risks and How Each Is Handled

| Risk                                                                                 | Handling                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two admins press Start together.                                                     | D5's 60-second guard covers it, and the `one_open_workday_per_team` unique index still prevents two open standups.                                                                          |
| A post arrives between the close and the open.                                       | The existing R2 branch in `startWorkday` adopts that row as the new standup. This is unchanged.                                                                                             |
| An admin forgets to start one, possibly for days.                                    | Accepted (D6). Posts pile into the last standup, and its title shows `· Live` with an old date, which makes it obvious.                                                                     |
| An older phone app is still installed.                                               | All routing is on the server, so older apps follow it as soon as the backend is deployed. They just don't show the button until an OTA update. Ship the backend first, then the OTA bundle. |
| A shift is running at deploy time, with `conversationId` already on its clock event. | That field is ignored from now on, so the rest of that shift goes to the open standup. A shift that started before the deploy loses its stickiness once; acceptable.                        |
| An old `day:` link (`Huddle.tsx` `day:` mapping) opens a day with two standups.      | It opens the first one for that date, which is fine for an old link.                                                                                                                        |
| Org admins can now also rename team conversations.                                   | Intentional, so there is one "runs the team" rule (M1).                                                                                                                                     |
| The bell sends more pushes.                                                          | The event has its own switch, and `mute` drops it.                                                                                                                                          |

## Out of Scope

Same as the issue:

- Scheduled or automatic standups, and reminders to an admin who forgot.
- Renaming the stored `kind` or the API methods.
- Calendar or video-call integration.
- Any change to team or direct conversations.
- Moving existing posts between standups.
