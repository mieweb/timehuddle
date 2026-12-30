# How to split your time across tickets

After clock-out, open **Clock** to review your time. With Redmine, you can also choose **Send time so far** during a shift. Your clock and timers keep running while you review the time up to that point.

**You’re always responsible for the accuracy of your time log.** When you multitask, use the timers as reminders and estimate how much attention each ticket took. A build running in the background may need only a few minutes of your time.

## Check the time available

Each session runs from clock-in to clock-out. TimeHuddle subtracts meal breaks and includes work without a ticket timer. Two timers running together for an hour still leave one hour to divide.

TimeHuddle shows worked time to the nearest minute. Any positive amount counts as at least one minute. If your organization rounds Redmine time, TimeHuddle rounds up each session’s running total and subtracts earlier sends.

For example, with 15-minute rounding, sending after **1:05** of work uses **1:15**. If you clock out after **2:05** of work, the rounded total is **2:15**. That leaves **1:00** to divide.

To check overnight work, open **Tickets → My Week**. Each date at the top shows the time covered by your timers in your current time zone. If one ran from 11 PM Monday to 1 AM Tuesday and another ran from midnight to 1 AM, you’ll see one hour on each day. The original work items stay on the dates they started. You still decide how to divide those two hours when you review the shift.

![My Week shows one hour on Monday and one on Tuesday, with Tuesday selected.](./pr-assets/983/review/week-after-desktop.png)

## Adjust the split

If the session log fails to load after clock-out, check your connection and choose **Try again** above **Recent sessions**. This reopens the log without saving or sending any time.

![A warning above Recent sessions offers Try again for the session time log.](./pr-assets/983/review/session-after-mobile.png)

Each session starts with an equal split. If you worked two hours, ran A’s timer for 90 minutes and B’s for 10 minutes, and worked 20 minutes without a timer, the starting estimate is **1:00 each**. You decide how much of those two hours belongs to each ticket.

The starting split is the same whether or not your organization runs several timers at once. When timers can’t overlap, their lengths are accurate, but they still don’t set the shares. After a session of 3 hours 5 minutes with 3 hours on A and 5 minutes on B, each ticket starts at about **1:33**. Type `3:00` for A and B takes the remaining time. TimeHuddle never assumes the equal split is right: check it before you save or send.

![The recovered two-hour session shows one hour on each ticket, with editable durations and a Save time log button.](./pr-assets/983/review/session-recovered-desktop.png)

Redmine’s day view adds each ticket’s shares across unsent sessions with Redmine work. For example, an hour shared between A and B followed by a separate 30-minute session on A gives **1:00 for A and 0:30 for B**.

Before you send, assign all the available minutes. You can give a ticket zero minutes if you spent that time on other work. When you send, any eligible timed ticket omitted from the split also counts as zero in reports. If you missed a ticket, add it before you confirm the split.

- Drag a slider or type a duration such as `0:30` or `30m`. Press Enter or leave the field to apply it. The other shares adjust to keep the total unchanged.
- **Split evenly** divides the total across the visible tickets when the log includes a manually added ticket. Otherwise it restores the original per-session split.

## Add a missed ticket

Use **Add missed ticket** to search by title, ticket ID or link. Choose a ticket you have permission to use. On the Clock page, you can do this for today’s latest completed session even if you ran no timers.

![The Clock page offers Add missed ticket for a two-hour session with no timers.](./pr-assets/983/untimed-github-desktop.png)

Suppose you only ran the timer for **Update the clock page**, but spent half an hour reviewing release notes during a build. Search for “release” and select **Review the release notes**.

![The search lists two matching tickets and shows their team and ticket numbers.](./pr-assets/983/search-github-desktop.png)

The first ticket in an empty log gets all the available time. Each additional ticket starts at zero. Enter **0:30** for the review. The other ticket drops to **1:30**. **Remove** takes a manually added ticket out of the split and redistributes its minutes. These edits leave your clock history, timers and Huddle posts unchanged.

![The two-hour total stays fixed. The review has 30 minutes and a Remove button, while the first ticket has 90 minutes.](./pr-assets/983/after-github-desktop.png)

If one ticket changed Redmine issues during the shift, **Split evenly** still counts it once. Here **Update the clock page** and the missed ticket **Prepare release checklist** each get one hour. The clock page’s hour splits into 45 and 15 minutes because you recorded three times as much time on the first issue. Adjust either amount if the estimate is off.

![The two rows for Update the clock page total one hour. Prepare release checklist gets the other hour.](./pr-assets/983/review/split-after-desktop.png)

## Save or send

**GitHub and other work without Redmine.** Choose **Save time log** on the **Log your session’s time** card. Look for **Saved at**. You can revise the split and save again. It stays in TimeHuddle.

![Saved at 11:05 AM confirms the corrected split was saved in TimeHuddle.](./pr-assets/983/saved-github-desktop.png)

If you move a timer to another ticket after saving locally, the saved minutes stay on the original ticket until you revise the split. Reopen the session, enter the time on the new ticket and choose **Save time log**. To keep some time on the original ticket, use **Add missed ticket** if it’s missing from the review.

Reconnecting to Redmine keeps the minutes you saved locally in your ticket total. For example, if you ran a timer for seven minutes and saved ten minutes for that ticket, the total stays at ten. With 15-minute rounding, a later seven-minute run that you haven’t reviewed adds 15 minutes, bringing the total to 25.

![The ticket shows 10m logged and Resume shows the same ten minutes after reconnecting.](./pr-assets/983/review/round-after-desktop.png)

To check a saved split, expand the shift in your timesheet. The ticket totals use the saved allocation. **Timer** still shows how long the timer ran. Here two timers ran for the full hour, but the person assigned 45 minutes to one ticket and 15 to the other.

![The expanded timesheet shows the 45 and 15 minutes allocated, with each one-hour timer underneath.](./pr-assets/983/review/sheet-after-desktop.png)

If you disconnect Redmine before saving, the local split can still include a Redmine timer. Here both timers ran for 30 minutes. The timesheet shows the 15 minutes saved on issue #4101 and 45 minutes saved on the TimeHuddle ticket. Reconnecting sends nothing. Review the proposed split before sending to Redmine, since your confirmed send will replace the local amounts.

![The timesheet shows 15 minutes on issue 4101 and 45 on Review the release notes, alongside the two 30-minute timers.](./pr-assets/983/review/direct-after-desktop.png)

If you review several sessions together, the timesheet keeps each ticket’s original share in each session where possible. If you reduce a ticket, its minutes shrink proportionally across those sessions. TimeHuddle distributes any added minutes, including work on a missed ticket, across the time left in each session. If a ticket changed Redmine issues, its shares appear together on the original TimeHuddle ticket.

Use **All sources** on your timesheet to check a ticket that was linked to Redmine for part of a shift. The ticket appears once and shows both source names. In this example, the person assigned 45 minutes to Redmine and kept 15 minutes in TimeHuddle.

![The expanded one-hour shift shows a single ticket marked RM0 and TH.](./pr-assets/983/review/source-all-after-desktop.png)

Choose the Redmine source to see only its share. Here the timer ran for 20 minutes while linked, and the person allocated 45 minutes after reviewing the hour. Select **All** to restore the full view. Filtering leaves your saved split unchanged.

![The RM0 filter shows 45 minutes allocated and the 20-minute timer for reference.](./pr-assets/983/review/source-rm-after-desktop.png)

After **Send time so far**, ticket totals include the minutes you sent even if the timer is still running. Once a send starts, you can’t move a work item that includes those minutes to another ticket. To switch tickets, stop that timer and start one on the new ticket. The timesheet counts overlapping time you haven’t reviewed yet only once in the source subtotal.

If you shorten a shift after sending two hours, those two hours still count toward the shift. For example, editing the shift to 90 minutes leaves nothing more to send. Check the original entries in Redmine and correct them there if necessary. An unfinished send keeps its original split for retry.

**Redmine.** If you added the session’s first Redmine issue on the Clock card, choose **Review for Redmine**. This opens a review of that session alone. You still need to confirm the send.

![Review for Redmine is available after adding the first issue to a session with no timers.](./pr-assets/983/untimed-added-redmine-desktop.png)

Check the day, issues, hours, activity, Billable status and comments before you choose **Send**. Only shares assigned to Redmine issues go to Redmine. Choose **Later** to close without sending. You can reopen a waiting day from **Send work entries to Redmine** on the Clock page.

A missed ticket uses the date of the day you’re reviewing. In a single session, it uses the earliest timer date in the period, or the local date the period began if no timer ran.

![The Redmine review shows two entries totaling two hours, with Later and Send actions.](./pr-assets/983/after-redmine-desktop.png)

If a ticket changed Redmine issues during a session, check both issue numbers. TimeHuddle first gives the ticket its usual share, then divides that share by the time recorded under each issue. You can adjust each amount.

![One ticket was linked first to issue 4101 and then to issue 4102. The review shows 90 and 30 minutes respectively.](./pr-assets/983/review/relink-after-desktop.png)

For overnight work, a timer from **11 PM to 1 AM** with a two-hour allocation sends one hour on each date. If you change the allocation to 90 minutes, each date gets 45 minutes. TimeHuddle uses the time zone recorded when the timer started. Older timers without a time zone keep the date on their work item.

![The review shows one hour on December 21 and one on December 22 for the same ticket.](./pr-assets/983/review/overnight-after-desktop.png)

If you assign all the time to TimeHuddle and leave every Redmine issue at zero, choose **Save split**. This locks the split and clears those timers from the queue without creating a Redmine entry. Choose **Later** if you still need to check the figures.

![Save split is available with two hours assigned to a TimeHuddle ticket and zero minutes assigned to Redmine.](./pr-assets/983/review/zero-after-desktop.png)

The first send locks the split, even if Redmine rejects an entry. Review any warnings before retrying. Make corrections to submitted entries in Redmine. See [Sending time to Redmine](./redmine-integration.md#6-send-your-time-to-redmine) for details.
