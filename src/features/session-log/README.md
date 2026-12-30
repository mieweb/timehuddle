# Session time log (#981)

See [How to split your time across tickets](../../../docs/time-allocation.md) for the Clock page workflow, examples of overlapping timers and instructions for adding a missed ticket.

A period covers the time from clock-in or a previous send through **Send time so far** or clock-out. The server calculates the available minutes for each period. A Redmine day combines the remaining periods of the day’s completed sessions and adds up each ticket’s default shares. Users can adjust those shares before sending.

| File                       | Responsibility                                                               |
| -------------------------- | ---------------------------------------------------------------------------- |
| `useSessionLog.ts`         | Loads a period or day, rebalances shares, validates edits, saves and sends   |
| `SessionLogParts.tsx`      | Renders progress, the split bar, share controls and linked GitHub work       |
| `MissedTicketPicker.tsx`   | Searches for accessible tickets and excludes tickets already in the log      |
| `useUnsentRedmineDays.tsx` | Lists pending days and unfinished sends, and opens the day picker            |
| `SessionTimeLog.tsx`       | Opens the log for the latest completed session, including one with no timers |
| `GithubTimeLogCard.tsx`    | Saves an editable split in TimeHuddle                                        |
| `SendTimeSoFar.tsx`        | Opens a review at the current time while the shift continues                 |
| `RedmineSendPrompt.tsx`    | Reviews entries for a day or a single period before sending to Redmine       |
| `durations.ts`             | Parses durations, formats minutes and rebalances shares                      |
| `sessionLogStrings.ts`     | Supplies user-facing text                                                    |

[`time-log.js`](../../../meteor-backend/server/time-log.js) serves `timeLog.forPeriod`, `timeLog.forDay` and `timeLog.previewTicket`. A manually added ticket carries its date and destination issue ID and contributes zero timer seconds. The server checks access again on save or send. No timer, clock event or Huddle post is created.

[`time-log-send.js`](../../../meteor-backend/server/time-log-send.js) handles `timeLog.send` and `timeLog.sendDay`. The first attempt freezes the allocation. Retries use the frozen shares and skip entries recorded as sent. The [Clock page’s older push dialog](../clock/RedminePushPanel.tsx) uses the same Redmine ledger to account for timer seconds already covered.
