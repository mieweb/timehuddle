# Session time log (#981)

How a clock session's worked time is shared across the tickets worked in it,
one period at a time. For Redmine, clocked-out sessions go by **day**: every
unsent session of a day in one prompt, a ticket worked in several of them one
entry with their time added up (`timeLog.forDay` / `timeLog.sendDay`). The server works out each period (its bounds, budget,
tickets and even split) in `timeLog.forPeriod` and checks every save; see
[`meteor-backend/server/time-log.js`](../../../meteor-backend/server/time-log.js).
The plan is [`docs/parallel-timers-981-plan.md`](../../../docs/parallel-timers-981-plan.md).

| File                       | What it is                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `useSessionLog.ts`         | One log's split state, a period's or a day's: typed shares and GitHub times, rebalancing, save, send |
| `SessionLogParts.tsx`      | Shared pieces: progress, split bar, share row, Linked GitHub work dropdown, over-budget alert        |
| `useUnsentRedmineDays.tsx` | The unsent days and their prompt with its day picker; the Clock page's Redmine card opens it         |
| `SessionTimeLog.tsx`       | The card for the session just clocked out when it has no Redmine ticket                              |
| `GithubTimeLogCard.tsx`    | "Log your session's time" on the Clock page after clock-out, for users without Redmine               |
| `SendTimeSoFar.tsx`        | "Send time so far" while clocked in: cuts the period at now and opens the prompt for it              |
| `RedmineSendPrompt.tsx`    | "Send time to Redmine" for a day or a cut: one entry per Redmine ticket                              |
| `durations.ts`             | `H:MM` formatting, reading typed times, and the rebalance that keeps shares at the budget            |
| `sessionLogStrings.ts`     | All user-facing text (the translation seam)                                                          |

Both build on the same hook and parts. The prompt sends through `timeLog.send`
([`time-log-send.js`](../../../meteor-backend/server/time-log-send.js)); the
Clock page's push dialog (`../clock/RedminePushPanel.tsx`) stays for time
tracked before sessions were logged, and never offers time a session sent.
