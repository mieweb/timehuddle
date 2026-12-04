# Stand-up Review: The Proposal as Doug Laid It Out (#867)

This records the workday stand-up review as Doug first proposed it, in his prototype video and in
[#867](https://github.com/mieweb/timehuddle/issues/867). It is the starting point for the discussion, not
a settled design. The discussion itself happens in replies on #867.

- **Video:** "Checkin dashboard for huddle", Doug Horner, 2:54 —
  <https://www.youtube.com/shorts/pUVunUfEueY>. A throwaway mock-up with a fictional team, made by
  describing the check-in to an AI, turning that into a ticket, then asking for a mock-up in the app's
  style.
- **Issue:** [#867](https://github.com/mieweb/timehuddle/issues/867) "Add a workday review and close flow,
  starting with an ideal stand-up mockup". [#882](https://github.com/mieweb/timehuddle/issues/882) asks for
  the same screen, matching the video.
- **Clickable prototype of this proposal:**
  <https://claude.ai/artifact/8rHPtGWN6p5yFQWAfdjUNT> (TimeHuddle styling, sample data).

## What It Is

A team's **workday** gets a **Review workday** button. The review walks the team through each person's
update: video, plan, wrap-up and tickets. People ask questions, give kudos, see who didn't check in, and
collect action items. **Finish review** saves a recap and marks the review complete.

It builds on the workday conversations from [#866](https://github.com/mieweb/timehuddle/issues/866),
shipped in [PR #871](https://github.com/mieweb/timehuddle/pull/871). A workday opens at the first
clock-in or **Start huddle** and closes to new posts when the next one opens. Posts, Pulse videos, clock
lines, plans and wrap-ups already land in it.

```mermaid
flowchart TD
    Workday["Workday conversation<br/>(closed to posts)"] --> Start["Review workday"]
    Start --> Summary["Day summary<br/>totals + editable text"]
    Summary --> Person["Next person's update<br/>video · plan · wrap-up · tickets"]
    Person --> Engage["Questions · time-coded comments<br/>kudos · action items"]
    Engage --> Mark["Mark reviewed"]
    Mark -->|more people| Person
    Mark -->|everyone done| Finish["Finish review"]
    Start -.-> Roll["Roll call + nudges"]
    Finish --> Recap["Recap saved<br/>open action items → next workday"]
    Start -.->|resume later| Workday

    classDef entry fill:#e6f7fc,stroke:#1786b3,color:#0b3b52
    classDef done fill:#dcfce7,stroke:#15803d,color:#14532d
    class Workday,Start entry
    class Finish,Recap done
```

## Features

**Source** says where each feature appears: **Both** means the video and #867, **#867** means only the
issue.

| # | Feature | Source | What it does |
| - | ------- | ------ | ------------ |
| 1 | Review workday button | Both | A button on a workday conversation opens its review. The screen names the team, the conversation and the workday. |
| 2 | Day totals and team summary | Both | The video shows totals at the top ("18 orders cleared, two renewals, one copier") and the tickets cleared. #867 asks for an editable summary of progress, blockers and open questions, drawn from the posts and video transcripts and linking back to them. |
| 3 | Step through each person | Both | One person at a time: **Play** their video, **Mark reviewed**, **Next update**. A person with no video still gets a card and can be marked reviewed. |
| 4 | Update video, "Show me, don't tell me" | Both | Each person's Pulse video plays in a review queue. #867 adds a reminder, shown when recording and in the review, to show the work (screen, demo, workspace) after a short face intro. Guidance only: no timing rules, scoring or gate. |
| 5 | Who watched | Both | The video shows a count of teammates who watched. #867 lists who watched, who partly watched and who hasn't, with a defined threshold. Opening the player or seeking doesn't count. |
| 6 | Kudos | Both | Teammates give kudos to an update or contribution, and it shows in the review. |
| 7 | Peer questions | Both | Teammates ask and answer questions on a post or video during the review. Unanswered questions stay visible for follow-up. |
| 8 | Time-coded video comments | #867 | A comment captures the playhead when you start typing, pauses the video, and keeps that time fixed while you type. A timestamp button on the comment brings the right video into view and seeks there, paused. Ordinary untimed comments also work. Mobile: the composer sits right under the video and stays usable with the keyboard open. |
| 9 | Roll call | Both | Everyone's clock-in and clock-out, flagging people who clocked out with no video (the video calls them "people who failed"). #867 adds: missing a clock-in, missing a clock-out, and telling missing apart from pending or excused. |
| 10 | Nudge ("auto-scold") | Both | The host can nudge people who didn't do what they should have. #867 asks for team-visible reminders based only on recorded activity. |
| 11 | Action items | Both | Collected while watching updates and during the discussion. #867 gives each an owner, an optional due date and a link to its post or question. Unfinished items carry to the next workday. |
| 12 | Workday discussion | Both | A thread on the day where people ask questions. |
| 13 | Finish review / close workday | Both | The video has **Review and close** on the work day. #867 saves the reviewed summary, questions, kudos and action items, marks the review complete, and closes the workday to new posts if it's still open. An unfinished review can be resumed. |

## Rules #867 Sets

- **Review complete is separate from closed to posts.** Starting the next huddle closes the previous
  workday to posts. It must still be reviewable, and review questions must still work, without
  reopening it to ordinary posts.
- **Expected participants** come from the team or workday roster. The review accounts for leave,
  people joining or leaving, different shifts, pending uploads and delayed sync. An ongoing shift is not
  a missing clock-out, and the review never clocks anyone out.
- **Access stays as it is.** Videos, viewing status, questions, kudos and action items follow the
  conversation's existing access rules. Original posts and the existing plan and wrap-up flow are kept.
- **Time-coded comments:** the offset is stored in milliseconds with the video's identity, separately
  from `postedAt`, and `0:00` is a valid anchor. Comments and anchors survive a reload. Switching clips
  while typing never attaches one clip's time to another. If the video was removed or replaced, the
  comment shows a notice instead of jumping to the wrong clip.

## Doug's Plan

1. **Mock-up and a short Pulse walkthrough first.** Show the ideal review screen with realistic sample
   people, posts, videos, clock events, viewing states and action items. Show the full path from
   **Review workday** to the saved recap, including someone who didn't post, an unanswered question, a
   time-coded comment with the keyboard open on a phone, and an untimed comment on a post with no video.
2. **Build** the review button, summary and video queue, peer questions with time-coded comments,
   kudos, participation flags and action items on #866's conversation model.
3. **Save** review state, the recap and comment anchors. Verify reloads, seeking to the right clip,
   interrupted reviews, overnight shifts, partial viewing and access.

## Open Questions

- **Is the update video required?** The roll call treats "no video" as a failure. If it's required,
  does that ship as a team setting that's off by default, with the nudge as the only enforcement?
- **Who is expected each day?** There's no team timezone or shift schedule yet (#871 dates workdays by
  the clocker's local date).
- **Who can start and finish a review?** Any member, or only admins? #871 lets any member start a
  huddle.
- **Where do the day totals come from?** The video's "18 orders cleared" isn't in #867. Tickets closed,
  time logged, or numbers people type in?
- **What counts as watched?** A share of the video's length? How is watching it together during the
  meeting recorded?
- **Private-post access.** #871 left comments, likes, edits and deletes on private posts checking only
  team membership. The review adds questions, kudos and comments on posts, so this gap matters here.
