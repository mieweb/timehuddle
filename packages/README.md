# packages/

This directory contains shared npm packages consumed by both the frontend and the backend.

Each package lives in its own subdirectory and is scoped as `@timehuddle/<name>` (e.g. `@timehuddle/youtube`).

## Structure

```
packages/
  <name>/
    package.json   # { "name": "@timehuddle/<name>", "version": "0.0.1", ... }
    src/
    index.ts
```

## Adding a New Package

1. Create a new directory under `packages/` (e.g. `packages/my-util/`).
2. Add a `package.json` with `"name": "@timehuddle/my-util"`.
3. Run `npm install` from the repo root to register the new workspace.
4. Import it in the frontend or backend with `import { ... } from '@timehuddle/my-util'`.

## Packages

| Package            | What                                               | Used by                |
| ------------------ | -------------------------------------------------- | ---------------------- |
| `app-links`        | App Store / Google Play listings and phone → store | Front end and backend  |
| `build-info`       | The commit and commits since release a build has   | Vite build and backend |
| `ota-version`      | OTA bundle version comparison                      | Front end and backend  |
| `plan-items`       | Today's plan read out of its text (#886)           | Front end and backend  |
| `standup-schedule` | Standup recurrence and local dates (#998)          | Front end and backend  |
| `ticket-sources`   | The ticket record and the per-source config (#734) | Front end and backend  |
| `time-spans`       | Time covered by overlapping timers, once (#981)    | Front end and backend  |
| `youtube`          | YouTube link detection and titles                  | Front end              |

A package the backend imports is plain JS with an `index.d.ts`, like
`ota-version`: Meteor loads it without a build step.

## Purpose

Shared utilities, services, and types that belong to neither the frontend nor the backend exclusively should live here to avoid duplication and cross-boundary violations.
