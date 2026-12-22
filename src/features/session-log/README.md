# Session time log (#981)

How a clock session's worked time is shared across the tickets worked in it,
one period at a time. The server works out each period (its bounds, budget,
tickets and even split) in `timeLog.forPeriod` and checks every save; see
[`meteor-backend/server/time-log.js`](../../../meteor-backend/server/time-log.js).
The plan is [`docs/parallel-timers-981-plan.md`](../../../docs/parallel-timers-981-plan.md).

| File                    | What it is                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| `useSessionLog.ts`      | One period's split state: loads it, keeps typed shares, slides/rebalances, Split evenly, save |
| `SessionLogParts.tsx`   | The shared pieces: progress, neutral split bar, a ticket's share row, the over-budget alert   |
| `GithubTimeLogCard.tsx` | "Log your session's time" on the Clock page after clock-out, for users without Redmine        |
| `durations.ts`          | `H:MM` formatting, reading typed times, and the rebalance that keeps shares at the budget     |
| `sessionLogStrings.ts`  | All user-facing text (the translation seam)                                                   |

From Milestone 3, Redmine users split and send the same period in the Send time
to Redmine prompt (`../timers/RedmineSendPrompt.tsx`), built from the same hook
and parts.
