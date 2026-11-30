---
name: iphone-test
description: Build the current branch and install it on the user's own iPhone (via Xcode 27 Device Hub / CoreDevice), then look at it and drive it — screenshots, UI hierarchy, taps and typing — under a device lock so two agent sessions never share a phone, and always end the interaction session afterwards (leaving Device Hub open) so screen sharing doesn't block its camera and microphone. Use when the user asks to test, try, run, deploy or install the app on their phone/iPhone/device, to screenshot the phone, or to check a change on a real device. Not for TestFlight, App Store, Play Store or OTA releases (use mobile-release).
---

# Test on the user's iPhone

Everything that touches the phone goes through [`scripts/phone.sh`](scripts/phone.sh).
It finds the device, holds a per-device lock, builds, installs, screenshots and
releases. Run it from the repo root (or the worktree you are working in, so the
phone gets **that** tree's code).

```mermaid
flowchart LR
  Acquire[phone.sh acquire] --> Deploy[phone.sh deploy dev]
  Deploy --> Look[phone.sh shot]
  Look -->|need to tap or type| Drive[Xcode MCP DeviceInteraction session]
  Drive --> EndSession[DeviceInteractionEndSession]
  Look --> Release[phone.sh release]
  EndSession --> Release
  Release --> Report[Report to user]
  classDef must fill:#fde68a,stroke:#b45309
  class Acquire,Release must
```

## The three rules

1. **Lock first.** `phone.sh acquire` before any build, install, screenshot or
   interaction. It's one lock per device, shared by every session, worktree and macOS
   user on this Mac (`/Users/Shared/timehuddle/device-locks/`). Every other command
   refuses to run without it.
2. **Look without remote control.** `phone.sh shot` uses `devicectl capture
screenshot` (~1.3 s) and needs no screen sharing. Start a Device Hub or Xcode MCP
   interaction session only when you must tap or type, and end it the moment you're
   done.
3. **Always release, even after a failure, and leave Device Hub open.** The user
   keeps Device Hub running; never quit it. Releasing takes two steps:
   1. If you started a Xcode MCP interaction session, call
      `DeviceInteractionEndSession`. Ending the session ends the remote control and
      screen sharing, and frees the phone's camera and microphone. (Device Hub can't
      share a screen while they're in use, and the user can't freely use them while
      it does.)
   2. Run `phone.sh release` to drop the lock.

   Don't end a turn holding the phone unless the user asked you to keep testing. Never
   click **View Screen** or start screen sharing in Device Hub's own window; that
   window belongs to the user.

## Steps

```bash
S=.claude/skills/iphone-test/scripts/phone.sh
$S devices                 # what's connected
$S acquire                 # exit 3 = BUSY → see "Phone is busy"
$S deploy dev              # this tree → timecore-dev backend (default)
$S shot "$SCRATCH/home.png" # then Read the PNG to look at it
$S touch                   # renew the lock around Xcode MCP taps and typing
$S release
```

- **Which phone:** the only connected physical device. If several are connected, or
  the user names one, set `IPHONE_DEVICE` to its name or UDID from `phone.sh devices`.
  Don't hard-code a teammate's device.
- **Which backend:** `dev` (timecore-dev) by default. Use `prod` only when the user
  asks for it, because it reads and writes real production data. For live reload
  against a local backend, use the existing `npm run dev:ios` (Xcode, pm2, LAN IP)
  instead.
- **What you get:** a Debug build of this tree, signed automatically (team
  `X5873NL7XM`). OTA is **off**: `OTA_CHANNEL=local` stops the native updater, and
  the web build uses Vite mode `device-dev`/`device-prod` rather than
  `testflight`/`production` so the forced-update gate never runs. A newer published
  bundle can't replace what you are testing. One side effect: `prod` builds show the
  Settings sections hidden in a real production build. Say which branch and commit
  you installed.
- `deploy` takes about 1–3 min (vite build, then xcodebuild). On failure it prints
  the `error:` lines and the full log path. Still release the phone.
- `phone.sh launch` relaunches the app without rebuilding.

## Phone is busy

`acquire` exits **3** and prints the owner, worktree, branch and when it was last
used. **Never** delete another session's lock or use `--force` on it.

- Tell the user who holds the phone, and ask whether to wait. Then
  `phone.sh acquire --wait 600` polls every 10 s, for at most the number of seconds
  you give it.
- A lock is **stale** once its owner process has exited or it's gone
  `STALE_MINUTES` (30) without use. Every `phone.sh` command renews it, and so
  does `phone.sh touch` (see "Keep the lock fresh" below). `acquire` takes a stale
  lock over by itself.
- Each acquire starts a detached watchdog. It drops the lock within ~30 s of the
  owning Claude process exiting, so a crashed or closed session doesn't leave the
  phone held. That session's `mcpbridge` process exits with it, which should end any
  interaction session it left open. If Device Hub still shows the phone being shared
  afterwards, ask the user to click **Stop Screen Sharing**.
- **Subagents:** the lock owner is `$CLAUDE_CODE_SESSION_ID`. When you hand phone
  work to a subagent, pass `PHONE_LOCK_OWNER=<your token>` so it acts under your
  lock instead of fighting it. The lock keeps the PID of the session that acquired
  it, so a subagent's commands never tie it to their own short-lived process. Only one agent drives the phone at a time.
- Two sessions in the **same worktree** also share `dist/` and `ios/App/App/public`.
  The lock serializes phone builds, but it can't stop a plain `npm run build` in that
  tree. Use separate worktrees for parallel work.

## Tapping, typing and reading the UI

Xcode 27 ships an MCP server (`xcrun mcpbridge`, registered as `xcode` in
[`.mcp.json`](../../../.mcp.json)) with Device Interaction tools, plus its own
`device-interaction` skill. Export that skill with `xcrun mcpbridge run-agent skills
export --output-dir <dir>`; what follows is its guidance, applied here.

- **First use:** Xcode must be running, and it asks the user to allow the agent.
  Ask the user to click **Allow**; you can't approve it yourself. Until they do, the
  tools don't appear.
- **Session:** use `DeviceInteractionStartSession` (it drives an app that's already
  installed) with the device UDID from `phone.sh devices`. Don't use
  `DeviceInteractionInstallAndRun`, which builds the Xcode scheme alone and skips the
  vite step, so it would install stale web code. End every session with
  `DeviceInteractionEndSession` before `phone.sh release`, because open sessions are
  resource-heavy and hold the device's screen sharing.
- **Keep the lock fresh:** Xcode MCP calls never go through `phone.sh`, so they
  don't renew the lock, and after `STALE_MINUTES` (30) without renewal another
  session may take the phone over. Run `phone.sh touch` right after
  `DeviceInteractionStartSession` and before every observe/act step. If `touch`
  fails, you've lost the lock: end the session and stop driving the phone.
- **Observe, act, observe:** `DeviceEventSynthesize` with an empty
  `interactionCommand` captures a screenshot plus the UI hierarchy. **Tap the
  element's `hitPoint` from the hierarchy, never a position guessed from the
  screenshot.** Guess only after a hitPoint tap visibly did nothing. Capture again after
  every action. Retry a failed action once, then report it.
- **Commands:** `t x y` tap · `d x y` double tap · `t x1 y1 f x2 y2 0.3` swipe ·
  `drag x1 y1 x2 y2` · `b h` home · `w 0.5` wait ·
  `sender keyboard kbd text\u{000A}` types text and Return (it must be the last
  command in the chain).
- **This app is a WKWebView.** Its hierarchy shows web elements by their
  accessible names, so the `aria-label`s CLAUDE.md requires are what you navigate by.
  An unlabeled icon button shows up as a bare `Button`. Report that as an
  accessibility bug, don't just work around it.
- **Report everything:** functional bugs, layout bugs (overlap, truncation,
  off-screen elements, wrong colors), crashes and unexpected exits. Ignore transient
  spinners and animations, and expected empty states.

## The phone is personal

- Stay inside TimeHuddle. Don't open Settings, Messages, Photos or other apps,
  and don't sign out of or change the user's account without asking.
- Screenshots can catch notification banners. Keep them in the scratchpad and
  don't publish or attach them anywhere without asking.
- Never type real passwords the user hasn't given you for this purpose.

## Troubleshooting

| Symptom                                   | Fix                                                                                                                                                                                                                    |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no connected iPhone`                     | Unlock the phone, same Wi-Fi as the Mac or plug in USB; Developer Mode on; trust this Mac                                                                                                                              |
| xcodebuild signing / provisioning error   | Xcode → Settings → Accounts signed into the team; the device must be registered (Xcode does it on first run)                                                                                                           |
| App installs but won't open ("Untrusted") | On the phone: Settings → General → VPN & Device Management → trust the developer (ask the user)                                                                                                                        |
| Phone shows old code                      | Was it built from the tree you think? `deploy` prints branch@commit. OTA is off for these builds, and each gets its own build number (`13.<epoch>`) so the updater drops an OTA bundle a TestFlight install downloaded |
| Blank screen / can't reach server         | Backend up? `curl https://timecore-dev.os.mieweb.org/health`                                                                                                                                                           |
| Device Hub screen sharing unavailable     | Phone is on iOS < 27, or its camera/mic is in use; screenshots still work                                                                                                                                              |
| Xcode MCP tools missing                   | Xcode not running, or the agent wasn't allowed: `xcrun mcp-server status`                                                                                                                                              |

Store builds, TestFlight and OTA publishing are in the
[`mobile-release`](../mobile-release/SKILL.md) skill.
