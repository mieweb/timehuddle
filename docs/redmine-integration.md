# TimeHuddle ↔ Redmine

## The goal

**You shouldn't have to open Redmine to do your day's work.** Connect your Redmine account once, and your Redmine issues appear in TimeHuddle alongside your Huddle tickets — to find, to work on, to time, to create and to update. The hours you track are sent to Redmine as "Spent time" when you say so.

This page is the overview: what the integration does and what it needs. The reasoning behind its rules is in [`redmine-design.md`](./redmine-design.md).

---

## What you can do

### 1. Connect your Redmine account

Settings → Redmine: paste your **personal Redmine API key**. TimeHuddle confirms who you are in Redmine and remembers the link. The key is encrypted and never sent back to the browser.

Everything below happens **as you**: TimeHuddle uses your own key, so Redmine applies your permissions and records you as the author of anything you change. There is no shared admin account.

### 2. See your Redmine issues beside Huddle tickets

`/app/tickets` shows one table of your team's Huddle tickets and **your** Redmine issues: the ones assigned to you, plus any other issue you have started a timer on. Source is a column and a filter, not a mode you switch into. Search, sorting, per-column filters and the Open/Closed switch all work across both.

### 3. Find any other issue from the search bar

Click into the Tickets search bar and suggestions open under it: your assigned issues plus the ones you logged time on, worked on recently or watch, each marked with why it is there. Typing filters the table as before and narrows the suggestions; after a pause, **More from Redmine** adds matching issues that are not in your table yet.

The search bar understands words from a title, **#1234**, a pasted Redmine link, and **@name** for what someone is working on.

From a suggestion you can open the issue, start a timer on it (**Shift+Enter**), or hide it. Hiding only removes the suggestion, for 15 days; **Settings → Redmine → Hidden suggestions** brings one back sooner.

### 4. Put work on My Board

Select the tickets and issues you plan to work on and move them to **My Board**, your personal shortlist. Anything on the board stays in your table, even after the issue is closed or reassigned.

### 5. Track time against a Redmine issue

Start a timer from My Board, a search suggestion, the Work page or the issue’s own page. If you’re clocked out, TimeHuddle offers to clock you in first. You’ll go to the Clock page if your team requires a plan.

By default, starting another ticket stops the previous timer. If your organization enables **Run several ticket timers at once** under **Team defaults**, they can run together. Taking a break pauses all running timers. Resuming restarts them, and clocking out stops them all. Stopping a ticket timer no longer opens a send prompt.

You can review timer history on the Work page, under the shift in your Dashboard timesheet, and in **Activity** on the issue’s page.

On a TimeHuddle ticket linked to Redmine, **Open linked GitHub work** lists open issues and pull requests mentioned in either description. When you edit a description and save, check that the list shows the updated link. Remove the link and save again to take it off the list, provided the other description doesn’t mention it.

![The saved Redmine description and Open linked GitHub work both show acme/clock#351.](./pr-assets/983/review/links-after-desktop.png)

When you resume several timers, TimeHuddle looks up their GitHub links together. If the trackers take too long, your timers still resume and the Huddle updates can appear without links.

If you use a personal Redmine server, the same issue number can refer to different work on your team’s server. In this example, **TH-501** keeps the link from its own description. The link from personal issue **#4102** appears only on that issue’s update.

![The team ticket lists acme/clock#327. The personal Redmine issue lists demo/flights#351.](./pr-assets/983/review/host-after-desktop.png)

### 6. Send your time to Redmine

**At clock-out**, review **Send time to Redmine**. It groups the day’s unsent sessions with Redmine work and combines repeated tickets. If your shift ended automatically while the app was closed, the review opens when you return to Clock and your latest session has time waiting. If several days are waiting, use **Day** to choose one. **Later** closes the prompt without sending. This browser remembers which sessions you’ve already reviewed. Reopen it from **Clock → Send work entries to Redmine**.

![On returning to Clock, the latest session opens for review with a Later button.](./pr-assets/983/review/return-after-desktop.png)

If the list fails to load, choose **Try again**. If a particular day doesn’t open, select **Send work entries to Redmine** again. TimeHuddle refreshes the list. If you already sent that day from another device, the next available day opens.

![A warning above Recent sessions offers Try again.](./pr-assets/983/review/retry-after-desktop.png)

Check the date at the top of the review. In this example, December 28 was sent from a second device, so reopening the review brings up December 27.

![The remaining December 27 review shows two hours waiting for confirmation.](./pr-assets/983/review/stale-after-mobile.png)

**During a shift**, choose **Send time so far** on the Clock page. You can review time up to that moment while the clock and ticket timers continue. **Later** drops that draft and leaves the time available. After a successful send, you’ll see the amount and time under the button.

![The Clock page shows 1 hour 15 minutes sent to Redmine beneath Send time so far.](./pr-assets/981/clock-sent-so-far.png)

If the review fails to load, choose **Try again**. TimeHuddle keeps the original cutoff. For example, retrying at 11:15 AM still opens the review through 11 AM. The next 15 minutes remain available for a later review. **Later** dismisses the new draft without sending anything.

![A warning identifies the 11 AM cutoff and offers Later and Try again.](./pr-assets/983/review/newcut-after-mobile.png)

![After retrying, the review still covers the two hours from 9 AM to 11 AM.](./pr-assets/983/review/newcut-recovered-desktop.png)

If only some entries went through, choose **Send again** beside that attempt. If the review doesn’t open, check your connection and choose **Try again**. Opening the review sends no time.

![The Clock page offers Send again beside the unfinished 11 AM send.](./pr-assets/983/review/cut-retry-mobile.png)

Check which entries are marked **Sent**. Confirm the remaining entries or choose **Later** to leave them for another attempt.

![The review marks issue 4101 as Sent and offers to send only the hour for issue 4102.](./pr-assets/983/review/cut-after-desktop.png)

**Before sending**, [check the split and add any missed tickets](./time-allocation.md). Review each issue, the hours, the project’s allowed **Activity**, and the **Comment**. If you assign minutes under **Linked GitHub work**, they count toward that issue’s share and fill in its comment unless you write your own. A ticket without a Redmine issue keeps its share in TimeHuddle.

If you changed a ticket’s Redmine link during the shift, expand **Linked GitHub work** under each issue. Links from the TimeHuddle description can appear on both. Each issue also shows links from its own Redmine description. Check the suggested comments before you send.

![Issue 4101 shows GitHub pull request 327 and issue 4102 shows pull request 351. Each comment names its own pull request.](./pr-assets/983/review/issue-after-desktop.png)

GitHub can show the same pull request under an issue link and a pull request link. Within one Redmine issue, TimeHuddle combines the minutes saved under both links. Here the earlier entries of 20 and 10 minutes appear as a single **0:30**. You can edit that amount before sending.

![One field and one suggested comment show 30 minutes for acme/clock#327.](./pr-assets/983/review/alias-after-desktop.png)

When a ticket spans midnight, each entry’s generated comment shows only that date’s GitHub minutes. For example, two hours on one pull request split evenly across midnight appear as **1:00** on each date. If you type your own comment, TimeHuddle uses it on every date. Clear the field to send without a comment.

If Redmine can’t load an issue or its project has no activity available, you can’t send minutes for that issue. Check that you have access and that the project allows time entries. Choose **Later** to close the review without sending. Leave the issue at zero only if that matches the work you did.

![The 30-minute issue is unavailable, so Send is disabled and the shares are still editable.](./pr-assets/983/review/missing-after-desktop.png)

- **Billable.** Choose a status when required. TimeHuddle uses the most recent status it can find on the issue, in the project or on your own entries as a starting point. Redmine exposes the full list of choices only to administrators. Until an administrator previews time, choices may be limited to values visible on recent entries.
- **Rounding.** Organization owners can set a 5-, 10- or 15-minute step for each server under **Settings → Organization → Ticket IDs**. TimeHuddle rounds each session’s worked total up to that step, subtracts prior sends, then adds the remaining amounts for the day. For example, three consecutive 7-minute tickets in one 21-minute session give you 30 minutes to divide at a 15-minute step.
- **Confirmation.** Choose **Send** or press Cmd/Ctrl+Enter. The first attempt locks the split. TimeHuddle creates entries and reads them back to check the hours. If Redmine rejects one, review the message and retry that entry. Corrections to submitted entries must be made in Redmine.

If the connection drops, TimeHuddle checks whether the send started. Choose **Check send status** if it still can’t tell. This check sends no time. If the send never started, you can keep editing. If only some entries went through, the original amounts and saved GitHub links stay in place for the retry. **Finish send** closes a log that already has all its receipts. Check any unconfirmed entries in Redmine. If you switch Redmine servers, reconnect to the original server to finish a partial send. The same issue number can mean different things on different servers.

Before posting each entry, TimeHuddle checks which entries already exist in Redmine. If the reply is lost, the next send looks for a single new match. An entry that was already there never counts as the new submission. If the check is incomplete or the match is ambiguous, that entry waits. Check Redmine before retrying.

When you approve a split locally, TimeHuddle remembers which timers the older dialog already handled. Reconnecting Redmine won’t add those minutes again to the approved split.

![The split is read-only while the result is unknown. Check send status checks for receipts.](./pr-assets/983/review/network-after-desktop.png)

The day picker looks back seven days for completed sessions you haven’t reviewed. A send you already started stays available until you finish it, even after seven days. The older dialog keeps those issues and dates out of its list so you won’t send the same time again. To review older timer history, clock out and stop all timers. Use **Review other entries** if you also have a session waiting, or **Send work entries to Redmine** if you don’t.

![The Clock card offers Review other entries alongside Send work entries to Redmine.](./pr-assets/983/review/panel-after-desktop.png)

The older dialog excludes issues and dates reserved for session review. It rounds each issue’s time separately, so review overlapping time carefully. **Never send** leaves the selected time in TimeHuddle and removes it from the send list.

![The older dialog lists an independent issue with its own activity, comment and Never send action.](./pr-assets/983/review/other-entries-after-desktop.png)

### 7. Create and update Redmine issues

- **New Ticket** asks whether you want a TimeHuddle ticket or a Redmine issue. The Redmine form covers project, tracker, subject, description, assignee (defaults to you) and priority.
- Each Redmine issue has its **own page inside TimeHuddle**, with a link to the issue in Redmine. From it you can change **status, priority, assignee and description**, and start or stop its timer.
- The status list only offers the changes your Redmine role and the project's workflow allow.
- If someone changed the issue in Redmine after you opened the page, your save is refused and you're offered a reload, so you can't quietly overwrite their edit. Only the fields you actually changed are sent.
- **Activity** shows the time people logged on the issue in Redmine, the issue's Redmine history, and your own TimeHuddle timers.
- **Attachments** (a link, or a video recorded with Pulse) are stored in TimeHuddle only. They are not added to the issue in Redmine.
- **Delete** removes a Redmine issue from your table and My Board. It never deletes anything in Redmine.

---

## How it flows

```mermaid
flowchart TD
    Settings["⚙️ Settings<br/>connect with a personal API key"]
    Tickets["📋 Tickets page<br/>Huddle tickets + your Redmine issues, one table"]
    Search["🔎 Search suggestions<br/>find and time any other issue"]
    Board["⭐ My Board<br/>your shortlist"]
    Clock["⏱️ Clock page<br/>clock in, break, clock out"]
    Sessions[("Sessions recorded in TimeHuddle<br/>starts, stops, breaks, several per day")]
    Detail["📄 Issue page in TimeHuddle<br/>status · priority · assignee · description"]
    Confirm["✅ Send time to Redmine<br/>review shares and confirm"]
    Redmine[("Redmine<br/>issues · Spent time")]

    Settings --> Tickets
    Redmine -->|"issues, read live"| Tickets
    Tickets --> Search
    Tickets --> Board
    Tickets --> Detail
    Clock -->|"a timer needs an open shift"| Sessions
    Board -->|"start / stop"| Sessions
    Search -->|"start"| Sessions
    Detail -->|"start / stop"| Sessions
    Sessions -->|"at clock-out or Send time so far"| Confirm
    Confirm -->|"creates time entries, then reads them back"| Redmine
    Detail -->|"creates and updates issues, as you"| Redmine

    classDef huddle fill:#e0f2fe,stroke:#0369a1,color:#0c4a6e
    classDef redmine fill:#fee2e2,stroke:#b91c1c,color:#7f1d1d
    classDef action fill:#dcfce7,stroke:#15803d,color:#14532d

    class Settings,Tickets,Search,Board,Clock,Sessions,Detail huddle
    class Redmine redmine
    class Confirm action
```

## How the numbers fit together

- The **shift clock** determines how much time you have to divide after deductible breaks. Work without a running ticket timer still counts.
- **Ticket timers** show how long each timer ran. Overlapping timers can add up to more than your shift.
- Your **confirmed split** determines how much time goes to each Redmine issue. Review it against the work you actually did. The underlying timers and clock history stay in TimeHuddle.

---

## What you need

**As a user**

- A Redmine account with a **personal API key** (Redmine → My account → API access key).
- Permission to **log time** on the projects you track against. Without it, sending time fails with a clear message.
- To create or edit issues, the matching Redmine permissions (**Add issues** / **Edit issues**). Assigning an issue to someone else requires that their role can be assigned issues.

**As an administrator**

Redmine 5.0 or newer, with the REST API enabled, and these settings on the backend:

| Variable                          | Purpose                                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `REDMINE_BASE_URL`                | The Redmine instance every user connects to. Left empty, Redmine is simply unavailable — not an error.          |
| `REDMINE_ENCRYPTION_KEY`          | Secret used to encrypt each user's personal API key at rest.                                                    |
| `REDMINE_ENCRYPTION_KEY_PREVIOUS` | Set only while rotating `REDMINE_ENCRYPTION_KEY`, so existing keys can still be read and are re-encrypted.      |
| `REDMINE_ALLOWED_HOSTS`           | Extra hosts the server may send Redmine requests to in production. `REDMINE_BASE_URL`'s host is always allowed. |
| `REDMINE_ALLOW_CUSTOM_URL`        | Dev/test only: lets each user link a Redmine URL of their own. **Never enable in production.**                  |

---

## Not in this version

- **Tags and custom fields.** If a project requires a custom field, Redmine rejects the new issue and shows its own message.
- **Deleting issues in Redmine, or editing and deleting logged time** from TimeHuddle.
- **Anything flowing back from Redmine into TimeHuddle's own data.** Redmine issues are read live each time; their content is not stored in TimeHuddle's database, and there is no background sync.
- **Team-wide views of Redmine work.** A Redmine issue is only ever read through one person's key, so it stays out of team-level screens. An admin reading someone's timesheet sees an issue's title only if their own Redmine account can see it.
- **Personal-workspace users** logging Redmine time, since a ticket timer requires a team shift.
- Redmine comments, Redmine-side attachments and issue relations.
- **More than one Redmine instance.** Issue numbers are not tied to an instance, so a deployment is expected to keep one fixed `REDMINE_BASE_URL`.
