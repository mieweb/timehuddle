# Parallel Ticket Timers and Session Time Logs — Implementation Plan (#981)

Issue: [mieweb/timehuddle#981 — Run Ticket Timers in Parallel and Log the Session's Time After Clock-Out](https://github.com/mieweb/timehuddle/issues/981)
Prototype: [`prototypes/parallel-timers/`](../prototypes/parallel-timers/README.md), published at https://claude.ai/artifact/AUS3M2ovgV3ABSmNDP7dET

> **How to use this plan.** Work the milestones in order (5 and 6 can start once 1 is merged). Each milestone is one PR with its tests and, where user-visible, a `release-notes/` entry. If the code does not match what this plan says, stop and ask rather than improvising a different design. The issue holds the same plan; keep the two in step.

---

## Overview

People work on several tickets at once (waiting on a build for one while reviewing another), but TimeHuddle lets only one ticket timer run per person: starting a ticket silently stops the running one. Time also goes to Redmine rounded per ticket per day, so short tickets inflate the total. This issue lets timers run in parallel (an organization setting) and logs time per **session**: the session's worked time (not the sum of overlapping timers) is shared across the tickets worked, by typing times or dragging a slider per ticket, and rounded up once on the session's running total. Redmine users split and send it in the existing **Send time to Redmine** prompt, grown from one ticket to the whole session, at clock-out or partway through with **Send time so far**; GitHub users keep it as their record. The Clock page's **Send work entries to Redmine** dialog stays as it is.

**Clickable prototype** (real `@mieweb/ui` components and the app's real `RedmineEntryCard`, fake in-memory data): https://claude.ai/artifact/AUS3M2ovgV3ABSmNDP7dET. Use the switch at the top for the Redmine and GitHub interfaces, **Load a finished day** to open the clock-out prompt (the day includes a lunchtime send), or clock in, start timers, skip ahead and press **Send time so far**. Source: [`prototypes/parallel-timers/`](../prototypes/parallel-timers/README.md).

## Decisions

| Question                             | Decision                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rounding                             | **Per session, for every Redmine organization**, replacing per-ticket-day rounding. The session's running total is rounded up to the org's step and what was already sent comes off it, so a session never logs more than one step above what was worked.                           |
| Default split                        | Equal across the tickets worked in the period; users adjust with sliders or typed times.                                                                                                                                                                                            |
| Sending mid-session                  | Allowed with **Send time so far**: the cut-off freezes when pressed, the clock and timers keep running.                                                                                                                                                                             |
| Where Redmine time is split and sent | The existing **Send time to Redmine** prompt (`RedmineSendPrompt`, #688), grown from one ticket to every ticket of the period. It opens after clock-out and from **Send time so far**, no longer after each stopped timer (a ticket's share isn't known until the period is split). |
| Clock page dialog                    | **Send work entries to Redmine** (`RedminePushPanel`) **stays as it is**. Time sent from a session never shows up in it again.                                                                                                                                                      |
| Linked GitHub work                   | A collapsed dropdown under each Redmine ticket in the prompt: "Linked GitHub work (2) · 1:00 of 1:25 assigned".                                                                                                                                                                     |
| Parallel timers                      | **Organization setting**, off by default. With it off, starting a ticket still switches, as today. The session log, per-session rounding and Send time so far apply to everyone.                                                                                                    |
| Huddle                               | One "Working on …" post per timer start, in time order; stops keep their "Stopped …" post.                                                                                                                                                                                          |
| Split bar                            | Neutral segments labelled with the ticket and its share; no per-ticket colours.                                                                                                                                                                                                     |

## Current State

- One running timer per person; starting a ticket switches and stops the previous one (#95), posting "Working on …" for the new ticket (no "Stopped …" for the one left). The server assumes one open timer per user (`closeRunningForUser`, `timers.getRunning`, `findOne({ userId, endTime: null })`).
- Each timer start posts "Working on …"; each stop posts "Stopped …" (`timer-updates-core.js`).
- Redmine time is rounded **per ticket per day** (`owedMinutes`, `unsentTotals` in `redmine-time-entries.js`), with the org's step per Redmine server in `organizations.sourcePrefixes[].rounding` (`up5` / `up10` / `up15`). Three tickets × 7 minutes at a 15-minute step sends 45 minutes for 21 minutes of work.
- Time is sent from the **Redmine time ready to send** panel on the Clock page (only when clocked out with no timer running) and from a prompt after each stopped Redmine timer (`RedmineSendPrompt`). Every entry sent is a row in the `redmine-time-sync` ledger (`syncedSeconds`), which later sends subtract.
- GitHub users have no place to say how a session's time was spent across their tickets.

## Proposed Changes

### 1. Parallel Timers (Organization Setting)

- New org setting **Run several ticket timers at once**, off by default, on the organization settings page.
- With it on: starting a ticket never stops another; starting one that's already running is a no-op. No cap.
- Stopping stops only that ticket. A stint under 2 minutes still asks "Keep this update?" (**Discard update** / **Keep update**).
- **Take a break** pauses every running timer; **Resume** restarts every timer the break paused.
- Clock-out (manual or the 8-hour auto clock-out) stops all running timers; the warning names them all.
- The ticket lock handles many timers per person.
- Clock page while clocked in: one badge per running ticket ("Ticket title · 00:42:10").
- Everywhere that sums timer durations for a day (daily totals, Work week, usage, timesheet approvals) counts overlapping time once.

### 2. Huddle Updates in Time Order

- Every timer start posts its own "_Working on [RM-4512: Parallel ticket timers]_" update with a live time pill.
- Stopping keeps its "Stopped …" post.
- Discarding a short stint deletes its post.
- Resume posts one update per resumed ticket; each pill counts on from the ticket's earlier time this session. Restarting a stopped ticket does the same.

### 3. Logging a Period's Time

A **period** is the stretch of a session logged in one go: from the session's start (or its last mid-session send) to clock-out, or to the moment **Send time so far** was pressed.

- **Budget:** round up the session's worked time from its start to the period's end to the org's step, then subtract minutes already sent from this session. GitHub: exact minutes.
  - Example: send at noon after 3h 5m → 3:15 sent. Clock out at 8h 5m → 8:15 − 3:15 = **5:00** to share.
- Worked time = span minus deducted (≥ 20-minute) breaks, in whole minutes.
- Header (prompt or card): "Dec 21 · 12:00 PM–4:47 PM · 4h 17m worked", then the rounding line: "Session so far: 8h 5m worked, rounded up to 8:15 (15-minute steps). 4:00 already sent, so 4:15 is left to share." Earlier sends are listed ("4:00 sent to Redmine at 12:00 PM").
- Start with tickets whose timers ran in the period, in the order first worked. Include worked time without a timer in the total. The user can add permitted tickets they missed, even if no timer ran. Adding a ticket creates no timer or Huddle post.
- The split helps people estimate how they divided their attention while multitasking. Each person remains responsible for checking and correcting their own time. See [How to split your time across tickets](./time-allocation.md).
- Progress bar ("6:30 of 8:15 logged"), and the **split bar**: neutral segments with "RM-4512 · 33%" inside; hover or focus shows the full name, share and time.
- **Equal split** by default; **sliders** keep the total at the budget (raising one lowers the others in proportion, whole minutes, 5-minute steps); **typed times** (`1:30`, `1.5`, `90m`, `1h 30m`, `2h`) apply on Enter or blur and rebalance the same way; **Split evenly** resets.
- Validation: "Enter a time like 1:30"; "The tickets add up to 1:15 more than the session." Send/Save stay disabled while anything is invalid.
- A period with a budget of 0 says "Nothing left to send: what you already sent covers this session's rounded time."

### 4. Where It Appears

- **Redmine, after clock-out:** the **Send time to Redmine** prompt opens by itself for the latest ended session with tickets left to log, as it opens today after a timer stops. Never blocks clock-out. **Later** closes it; the Clock page then says "This session's time hasn't been sent to Redmine yet." with a **Send time to Redmine** button to reopen it. After a send it says "Sent to Redmine at 4:47 PM".
- **Redmine, while clocked in:** a **Send time so far** button beside **Clock out** (disabled on a break) freezes the cut-off and opens the same prompt for the time so far. **Later** drops that draft; clocking out drops it too and the clock-out prompt covers its time. Earlier sends are listed on the Clock page ("1:00 sent to Redmine at 9:12 AM").
- **GitHub, after clock-out:** a "Log your session's time" card on the Clock page.

### 5. Redmine Interface

The **Send time to Redmine** prompt keeps what it has today (title, `RedmineEntryCard`, Activity, Billable where required, Comment, "A sent entry can only be changed in Redmine.", Cmd/Ctrl+Enter, **Later** / **Send**) and grows to the whole period:

- At the top: the period, the rounding line, earlier sends, the logged progress bar and the split bar.
- One `RedmineEntryCard` per ticket. Its hours (time ↔ Redmine hours toggle) are the ticket's share; a **Share** row under it holds the slider, the percent and the typed time.
- Under the share, a **Linked GitHub work** dropdown, closed by default, lists the PRs and issues found in the ticket's descriptions (deduplicated), each with a duration box. Its header reads "Linked GitHub work (2) · 1:00 of 1:25 assigned"; over the ticket → "Its GitHub items add up to more than the ticket." Tickets with no links have no dropdown.
- The **Comment** starts as the GitHub split (`mieweb/timehuddle#981 1:00, mieweb/timehuddle#975 0:25`) until the user types their own.
- Footer: **Split evenly**, **Later**, **Send 3 entries · 4:15**. Sending closes the prompt with a toast, as today; a failed entry stays unsent and the prompt can be reopened to retry.
- "Never send" is not offered for session entries: every minute goes to some ticket.

### 6. GitHub Interface

- Row badge **GitHub** with the PR/issue icon and its `owner/repo#123` link; no sub-rows.
- **Split evenly** and **Save time log**; editable and re-savable. Nothing is sent anywhere; it shows on the user's timesheet.

### 7. What Goes Away

- Opening the **Send time to Redmine** prompt after each stopped Redmine timer: it opens at clock-out and from **Send time so far** instead.
- Per-ticket-day rounding for session time.

### 8. Data Model and API

- **Timers:** shape unchanged; several open timers per user become valid when the org allows it. Each keeps its `huddlePostId`.
- **New `timelogs` collection,** one row per period: `{ userId, clockEventId, teamId, cutAt, entries: [{ key, minutes, manual?: { date, issueId }, github: [{ url, minutes }] }], savedAt, sentToRedmineAt }`. `cutAt` is the period's end (`null` for the clock-out period until the session ends). Unique on `userId` + `clockEventId` + `cutAt`. Titles, budgets, percentages and timer totals are computed at read time.
- **Ledger:** `redmine-time-sync` rows gain `timeLogId`; minutes already sent from a session are summed from them.
- **Methods** (exposed over the Wormhole REST bridge): `timeLog.forPeriod({ clockEventId, cutAt? })`, `timeLog.cut()` (server stamps `cutAt`), `timeLog.save({ id, entries })`, `timeLog.send({ id, entries: [{ key, activityId, billableValue?, comment }] })`, `timeLog.cancelCut({ id })`.
- **The server re-checks** every save and send: the period is closed, only tickets worked in it, whole non-negative minutes, sum ≤ budget, GitHub items ≤ their ticket, not already sent.
- `timers.getRunning` returns `{ session, sessions[] }` (`session` = newest, for older app versions).
- **Org setting:** `organizations.parallelTimers: boolean`.
- Server time only: `cutAt`, `savedAt` and `sentToRedmineAt` come from the server's clock, read once per action.

### Edge Cases

- A ticket's post goes to that ticket's own team.
- Overnight sessions: each entry's `spent_on` is the day its period's work was done; a period crossing midnight is split by day.
- A Redmine org changing its step between a send and clock-out: the clock-out budget uses the new step, never below zero.
- Sessions with no tickets show no prompt or card; after an auto clock-out the prompt (Redmine) or card (GitHub) appears on the next visit.
- A description linking the same PR twice lists it once.

## Milestones

Each milestone is one PR (or a short stack), ships behind nothing it doesn't need, and includes its tests and, where user-visible, a `release-notes/` entry.

### Milestone 1: Session Time Logs on the Server

Backend only; no user-visible change.

- `timelogs` collection, indexes, and the period model (`clockEventId` + `cutAt`).
- Pure core module (`time-log-core.js`): worked time in a period, budget with running-total rounding, equal split, validation. Unit-tested with the examples above (8h 5m → 8:15; 3:15 sent at noon → 5:00 left; step change; budget 0).
- Methods `timeLog.forPeriod`, `timeLog.cut`, `timeLog.cancelCut`, `timeLog.save`, registered with the Wormhole bridge.
- **Done when:** the core tests pass and the methods answer over REST for a test user.

### Milestone 2: Shared Split Controls and the GitHub Card

- Shared pieces: the period summary (rounding line, earlier sends, progress, neutral split bar), the share row (slider, percent, typed time) and the Linked GitHub work dropdown, with one hook for the split state and its validation.
- The GitHub "Log your session's time" card on the Clock page after clock-out, with **Split evenly** and **Save time log** through `timeLog.save`.
- **Done when:** a GitHub user's clocked-out session shows the card, the split saves and reloads, and the server rejects invalid saves.

### Milestone 3: Session Send in the Send Time to Redmine Prompt

- Grow `RedmineSendPrompt` from one ticket to a period: the summary, one `RedmineEntryCard` per ticket with its share row and Linked GitHub work dropdown, Activity, Billable and Comment per ticket, **Split evenly** / **Later** / **Send N entries**.
- Open it after clock-out (not after each stopped timer); the Clock page line and **Send time to Redmine** button reopen it after Later.
- `timeLog.send` creates one Redmine entry per ticket and writes ledger rows with `timeLogId`; failures stay retryable.
- Per-session rounding for session time. **`RedminePushPanel` stays as it is**, and the ticket-day totals it offers leave out time covered by a sent session, so nothing is ever offered twice. Time tracked before the release still goes out through it, rounded per ticket-day as today.
- A ticket's logged time (#916) shows its logged minutes once its period is logged, raw timer time before.
- **Done when:** a clock-out send creates the right entries in a test Redmine, the ledger matches, the panel then offers nothing for that session, and pre-release unsent time can still be sent exactly once.

### Milestone 4: Send Time So Far

- A **Send time so far** button beside **Clock out** (disabled on a break).
- `timeLog.cut` freezes the period and opens the prompt for it; **Later** cancels the cut.
- The clock-out prompt starts from the last send and lists earlier sends; the Clock page lists them while clocked in.
- **Done when:** send at noon, keep working, clock out: the two sends add up to the session rounded once, and clocking out with an unsent draft drops it.

### Milestone 5: Parallel Timers (Org Setting)

- `organizations.parallelTimers` and its toggle on the org settings page (admins only).
- Server: several open timers per user when on; start never closes another; stop, break, resume and clock-out handle many; ticket lock handles many; `timers.getRunning` returns `sessions[]` with `session` kept.
- Client: My Board and the Clock page show every running timer; the clock-out warning names them all; starting another ticket no longer asks anything.
- Daily totals, Work week, usage and timesheet approvals count overlapping time once.
- **Done when:** with the setting on, three timers run at once and every total still equals clocked time; with it off, today's switch behaviour is unchanged.

### Milestone 6: Huddle Posts in Time Order (Dropped)

Dropped: today's posts already give one "Working on …" per start, including each ticket on Resume, with no "Switched to …" post, and a discarded short stint already removes its post. Stopping a timer keeps posting "Stopped …".

- One "Working on …" post per start, including each ticket on Resume; pills count on from earlier time this session.
- Stop posts nothing and freezes the pill; no "Switched to …" post; discarding a short stint deletes its post.
- **Done when:** three starts at 8:12, 8:27 and 8:42 give three posts in that order, and stops add none.

### Milestone 7: Clean-Up and Rollout

- Decide whether `RedminePushPanel` still needs per-ticket-day rounding once no pre-release unsent time remains; the panel itself stays.
- Update docs and the deploy notes, and turn the setting on for one pilot organization before wider rollout.
- **Done when:** the pilot org has run a week of sessions without logging issues and no time was sent twice.

Order: 1 → 2 → 3 → 4 deliver per-session logging to everyone; 5 → 6 add parallel timers. 5 and 6 can start once 1 is merged.

## Acceptance Criteria

- [ ] With parallel timers on, ▶ on three tickets runs three timers; each row and the Clock page show their own times. With it off, starting a ticket still switches.
- [ ] Day totals, Work week, usage and timesheets count overlapping timer time once.
- [ ] Three starts at different times post three "Working on …" updates in time order; discarding a short stint removes its post.
- [ ] A break pauses all timers; Resume restarts them all, each with its own post.
- [ ] A two-hour session with one timer can be corrected to 90 minutes on that ticket and 30 minutes on a missed ticket. No timer or Huddle post is added.
- [ ] After clock-out the prompt (Redmine) or card (GitHub) shares the period's budget equally across its tickets.
- [ ] Sliders and typed times rebalance the other tickets so the total equals the budget; Split evenly restores the equal split.
- [ ] Hovering or focusing a split-bar segment shows the ticket's name, percentage and time; segments have no per-ticket colours.
- [ ] A Redmine ticket's linked GitHub PRs and issues sit in a dropdown that is closed by default.
- [ ] Redmine: the session is rounded once on its running total; sends at noon and at clock-out add up to the session's rounded time.
- [ ] Redmine: the **Send time to Redmine** prompt opens after clock-out with one card per ticket (share row, Linked GitHub work dropdown, Activity, Billable where required, Comment pre-filled with the GitHub split); Later closes it and the Clock page can reopen it.
- [ ] Redmine: the prompt no longer opens after each stopped timer.
- [ ] Redmine: **Send time so far** freezes the cut-off while the clock and timers keep running; Later drops it; clock-out drops an unsent draft.
- [ ] Redmine: the Clock page's **Send work entries to Redmine** dialog is unchanged, and never offers time already sent from a session.
- [ ] Redmine: time tracked before the release can still be sent once, and never twice.
- [ ] GitHub: exact minutes, GitHub badges and links, no sub-rows, only Split evenly and Save time log.
- [ ] The server rejects saves and sends for open periods, tickets not worked in the period, invalid minutes, totals over budget, and changes after a send.
- [ ] Older app versions still see one running timer via `session`.

## Out of Scope (for Now)

- Sessions mixing Redmine and GitHub tickets.
- Writing anything to GitHub (comments, time).
- A cap on parallel timers.
- Splitting time automatically by overlap windows or timer proportions (equal split is the default).
- Sliders for the GitHub items nested under a Redmine ticket (typed times only).
- "Never send" for session entries.
- Weekly or multi-session logging.
- Editing a log after it was sent to Redmine.
