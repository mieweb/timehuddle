---
name: ios-builds
description: The three TimeHuddle iOS apps — local branch builds (com.mieweb.timehuddle.dev.*), the TimeHuddle Dev TestFlight app (com.mieweb.timehuddledev) and production TimeHuddle (com.mieweb.timehuddle) — what each one talks to, how to build each, how each gets updated, and the traps found setting them up. Use when the user asks which iOS app or bundle ID to build, how to build or archive the local, test/dev or prod iOS app, why an app opens the wrong app after sign-in, why the badge or pushes don't arrive in one of them, or why a phone isn't picking up an update. Release mechanics (versions, OTA steps, store review) are in mobile-release; installing and driving a phone is iphone-test; servers are deploy.
---

# iOS builds: local, test, prod

One Xcode project, one web bundle, **three apps**. They install side by side because each
has its own bundle ID and its own URL scheme (the address iOS uses to open it).

|                        | **Local** (branch build)                           | **Test** (TimeHuddle Dev)          | **Prod** (TimeHuddle)       |
| ---------------------- | -------------------------------------------------- | ---------------------------------- | --------------------------- |
| Bundle ID              | `com.mieweb.timehuddle.dev.<branch>-<hash>`        | `com.mieweb.timehuddledev`         | `com.mieweb.timehuddle`     |
| Home Screen name       | branch label                                       | TimeHuddle Dev                     | TimeHuddle                  |
| URL scheme             | `timehuddle-dev-<branch>-<hash>`                   | `timehuddledev`                    | `timehuddle`                |
| Backend                | the branch's own Meteor on this Mac                | `timecore-dev`                     | `timecore-prod`             |
| Website with same data | the branch's local web                             | timehuddledev.os.mieweb.org        | huddle.os.mieweb.org        |
| Installed by           | Xcode/CoreDevice (`iphone-test`)                   | TestFlight                         | TestFlight, then App Store  |
| App Store Connect app  | none                                               | **Timehuddle Dev** (id 6844715764) | **Timehuddle**              |
| Signing                | wildcard dev profile `com.mieweb.timehuddle.dev.*` | App Store (Xcode automatic)        | App Store (Xcode automatic) |
| Web updates            | none: rebuild                                      | OTA `testflight` channel           | OTA `production` channel    |
| Social sign-in         | hidden: password or dev role                       | yes                                | yes                         |
| Push / badge           | none (no push entitlement)                         | yes                                | yes                         |

## How one backend serves the right app

`timecore-dev` serves both Test and any prod-ID build pointed at it, so nothing app-specific
may come from a server setting. The list of shipped apps is `NATIVE_APP_SCHEMES` in
[`packages/app-links`](../../../packages/app-links/index.js) (bundle ID → scheme), read by
both sides:

- **Sign-in:** the app asks iOS for its bundle ID, looks up its scheme and sends
  `?native=1&scheme=…` to `/auth/{google,github,apple}`. The server carries it through the
  OAuth state and answers `<scheme>://auth?…`, but only for a scheme in that list; anything
  else returns to `timehuddle`.
- **Push and badge:** the app sends its bundle ID with its push token. The server uses it as
  the APNs topic, tries the environment `APNS_PRODUCTION` names and falls back to the other on
  `BadDeviceToken`. So TestFlight builds (production tokens) and Xcode runs (sandbox) both work.
- **A new shipped app** needs its entry in `NATIVE_APP_SCHEMES`, nothing else.

Both apps take the `testflight` OTA channel, so a bundle must not trust the scheme it was
built with; it reads its identity on the device (`src/lib/nativeAppScheme.ts`).

## Local: a branch build on the phone

```bash
npm run branch -- server     # Meteor + Mongo for this branch
npm run branch -- web        # its frontend
npm run branch -- ios        # iPhone build (--simulator for Simulator); prints the .app path
```

Then install and drive it with the **`iphone-test`** skill. The full guide is in
[README.md](../../../README.md) ("branch"). Identities come from
[`scripts/branch-dev-config.mjs`](../../../scripts/branch-dev-config.mjs); the build passes
them to `xcodebuild` on the command line, which is why it gets its own bundle ID reliably.

- `npm run dev:ios` (live reload) is **not** a branch build: it opens Xcode on the project's
  own ID, `com.mieweb.timehuddle`, and **Run replaces the prod TimeHuddle app on the phone**.
  Reinstall TimeHuddle from TestFlight afterwards.

## Test: the TimeHuddle Dev TestFlight app

**Before you build:**

- `.env.testflight` must be in the checkout. It's gitignored, so a fresh worktree lacks it:
  copy it from the main checkout. Without it the build points at `localhost:3100` and the app
  shows `[DDP] Connection failed`. `scripts/testflight-dev-ios.sh` now stops in that case.
- `node_modules` and `meteor-backend/node_modules` must be real folders, not links to another
  worktree (`ls -ld node_modules`). A borrowed one builds that worktree's dependencies.

**Build and upload (the way that worked, 2026-12-08):**

1. Build the web bundle and sync iOS for the dev backend. Close Xcode, then run
   `npm run testflight:ios:dev`, which also opens Xcode.
2. **The Xcode window ignores `XCODE_XCCONFIG_FILE`** (Xcode 27): it still shows
   `com.mieweb.timehuddle`, and archiving would upload to the prod app. Put the Dev identity
   into the project for this archive only:
   ```bash
   sed -i '' -e 's/PRODUCT_BUNDLE_IDENTIFIER = com.mieweb.timehuddle;/PRODUCT_BUNDLE_IDENTIFIER = com.mieweb.timehuddledev;/' \
     -e 's/TIMEHUDDLE_DISPLAY_NAME = TimeHuddle;/TIMEHUDDLE_DISPLAY_NAME = "TimeHuddle Dev";/' \
     -e 's/TIMEHUDDLE_URL_SCHEME = timehuddle;/TIMEHUDDLE_URL_SCHEME = timehuddledev;/' \
     ios/App/App.xcodeproj/project.pbxproj
   ```
   Check **App target → Signing & Capabilities → Bundle Identifier** shows
   `com.mieweb.timehuddledev` before going on.
3. Raise **Build** (`CURRENT_PROJECT_VERSION`) above the last upload of _this_ app
   (TestFlight tab of Timehuddle Dev). Destination **Any iOS Device (arm64)**, then
   **Product → Archive → Distribute App → TestFlight & App Store**.
4. **Undo step 2:** `git checkout -- ios/App/App.xcodeproj/project.pbxproj`. Never commit it.
5. In App Store Connect → Timehuddle Dev → TestFlight: answer export compliance if asked;
   the build goes to the internal group automatically once processed.

`xcodebuild -showBuildSettings` with `XCODE_XCCONFIG_FILE=ios/testflight-dev.xcconfig` does
resolve the Dev identity on the command line; an `xcodebuild archive` built that way has not
been tried yet. CI's DEV job in `testflight.yml` can't sign: the repo lacks the
`APPLE_API_KEY_*` and `MATCH_*` secrets.

**Testers:** internal group "timehuddle dev testers" (App Store Connect team members only,
no review; you add them under **Testers (n) → +**, not the **+** beside "Internal Testing",
which makes a group). Anyone else goes in the external group "timehuddle dev external testers"
by email; the first build there needs Beta App Review (test notes, contact, a reviewer login).

## Prod: TimeHuddle

`npm run prod:ios`, then archive and upload to **Timehuddle** as in **`mobile-release`** →
"iOS: TestFlight / App Store". No identity edits: the project's own settings are prod.

## Updating each one

| App   | Web change                                                                                     | Native change                  |
| ----- | ---------------------------------------------------------------------------------------------- | ------------------------------ |
| Local | `npm run branch -- ios` again                                                                  | same                           |
| Test  | `npm run ota:testflight` from a clean worktree of the commit (the `deploy` skill's D-OTA step) | new archive (above)            |
| Prod  | OTA `production` channel (`mobile-release`, `deploy` P5)                                       | new archive + App Store review |

- **Phones take only a strictly newer version.** Check
  `curl -s "https://timecore-dev.os.mieweb.org/ota/latest?channel=testflight"` first. Test
  bundles for a branch can be published with a higher version set only in the build worktree
  (`npm pkg set version=…`), which pushes the next real release past it.
- **Anyone publishing to `testflight` replaces your test bundle on every phone.** On
  2026-12-08 a 1.4.2 from `main` landed between two branch bundles and brought old behaviour
  back. Say what you are testing before publishing.
- The app installs a new bundle when it goes to the background. Quit, open, background and
  reopen, twice. The login page doesn't show the version; a Google sign-in that reaches the
  server with `"s": "timehuddledev"` in its state comes from the fixed code.

## When something is off

| Symptom                                            | Look at                                                                                                  |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Google/GitHub/Apple opens the **other** app        | The app is running a bundle without per-app sign-in (an OTA from before it); see "Updating"              |
| `No email found` page (a 14-byte "callback" file)  | Google refused the one-time code, usually reused or expired: close the page, try once without going back |
| `[DDP] Connection failed` on a fresh build         | Build points at localhost: `.env.testflight` missing                                                     |
| `DDP method login timed out` right after an update | The app swapped bundles mid-login; try again                                                             |
| No badge in one app                                | dev server log: `[push] APNs sent ok to <bundle ID> (production/sandbox)` or `APNs failed reason=…`      |
| Archive shows `com.mieweb.timehuddle`              | Step 2 of the Test build wasn't applied                                                                  |
