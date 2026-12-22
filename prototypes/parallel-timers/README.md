# Parallel ticket timers prototype

A clickable, in-memory prototype of parallel ticket timers and the
end-of-session time log (Redmine and GitHub interfaces), including
**Send time so far** mid-session. Plan: [`docs/parallel-timers-981-plan.md`](../../docs/parallel-timers-981-plan.md). It is built from the
real `@mieweb/ui` components and the app's own `src/ui` pieces (`TimePill`,
`TimerToggleButton`, `RowList`), with fake data and no backend.

```bash
npx vite --config prototypes/parallel-timers/vite.config.ts          # dev, port 3300
npx vite build --config prototypes/parallel-timers/vite.config.ts    # → prototypes/parallel-timers/dist
```

Run both from the repo root so Tailwind scans `src/` and `@mieweb/ui`.

| File                                                                  | What it holds                                                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `model.ts`                                                            | Demo teams and tickets, the state shape and every timer/session rule as pure functions                      |
| `strings.ts`                                                          | All user-facing text                                                                                        |
| `App.tsx`                                                             | Shell: team switch, guide bar, Clock / Tickets / Huddle tabs                                                |
| `ClockView.tsx`, `TimeLogCard.tsx`, `BoardView.tsx`, `HuddleView.tsx` | The three pages and the time-log card                                                                       |
| `RedmineSendDialog.tsx`                                               | The app's "Send work entries to Redmine" dialog, built from the real `RedmineEntryCard`, fed prototype data |
