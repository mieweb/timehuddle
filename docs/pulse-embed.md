# Pulse in the App

On a supported iPhone, use the **video camera** to record and edit in TimeHuddle with
PulseKit. Tap **Send** to upload in the background to the selected ticket, session or
conversation. The separate **Pulse** button still opens the Pulse app, where you can
continue a project you started there. Each app keeps its own drafts.

This page is for developers and for whoever runs a TimeHuddle deployment. It covers how a video
travels, what the server stores, how to turn the feature on team by team, how to ship it, and
what to do when someone says "my video never attached". How Pulse itself is embedded (the
plugin, the contract, PulseKit releases) is in Pulse's
[docs/embedding](https://github.com/mieweb/pulse/tree/main/docs/embedding); this page links there
instead of repeating it.

## Limits

- **iPhone only.** On Android the plugin is a stub that reports Pulse unavailable, so every
  button keeps today's Pulse link. An iPad also keeps the link.
- **Inside the app only.** In a browser nothing changes: a QR code or a file upload on a
  computer, the Pulse-app link on a phone. A phone browser prepares one signed link once
  the destination is known, so the tap can open Pulse directly. While waiting for that
  upload, another tap reuses the link.
- **500 MB per video**, the same cap as a video posted from the Huddle message box. Pulse shows
  "Too large to send to TimeHuddle" before Send, and the server refuses anything larger.
- **Off by default.** Every team starts with the feature off; see
  [Turn it on, team by team](#turn-it-on-team-by-team).
- **Native build required.** Use an iPhone with iOS 16.6 or later and a TimeHuddle build
  containing [PulseKit 0.1.0](https://github.com/mieweb/pulse/releases/tag/pulsekit-v0.1.0).
  A web update alone cannot install PulseKit. Both the client and the Capacitor plugin come
  from that release. Android uses the plugin's fallback build (`pulsekitAndroid=false`).

## How a Video Travels

```mermaid
flowchart TD
    Tap["Ticket, session, Huddle or Clock"] --> Link["Pulse app link, QR code<br/>or existing file upload"]
    Tap --> Decide{"startPulse allows<br/>in-app recording?"}
    Decide -->|yes| Camera["Also show the video camera"]
    Camera -->|tap| Pulse["PulseKit opens<br/>record → edit → Send"]
    Pulse --> Clock{"Clock in or out<br/>with a video?"}
    Clock -->|yes| ClockCall["clock.stopWithVideo /<br/>clock.startWithPlan<br/>(clocks at Send)"]
    Clock -->|no| Begin
    ClockCall --> Begin["pulseUploads.begin<br/>row + artifact + 2 h token"]
    Begin --> Tus["PulseKit uploads to<br/>/pulsevault (TUS)"]
    Tus --> Landed["onUploadComplete<br/>deliverPulseUpload"]
    Landed --> Attached["Attached to the ticket,<br/>session or post"]
    Landed --> Kept["Place gone:<br/>kept in the uploader's library"]
    Attached --> Push["One push to the uploader;<br/>Pulse reads the outcome<br/>and retires the draft"]
    Kept --> Push

    classDef huddle fill:#e0f2fe,stroke:#0284c7,color:#0c4a6e
    classDef pulse fill:#f3e8ff,stroke:#9333ea,color:#581c87
    classDef server fill:#dcfce7,stroke:#16a34a,color:#14532d
    classDef fallback fill:#f1f5f9,stroke:#64748b,color:#1e293b
    class Tap,Decide,Camera,Clock huddle
    class Pulse,Tus pulse
    class ClockCall,Begin,Landed,Attached,Kept,Push server
    class Link fallback
```

1. **Availability.** `startPulse` (`src/features/pulse-embed/startPulse.ts`) adds the camera
   when the iPhone app has a compatible plugin, the team has enabled recording, the server
   offers the requested video type and recording is not paused. The existing standalone
   Pulse button remains available independently.
2. **Recording.** Pulse keeps the take on the phone as a draft for that place. A second tap on
   the same place offers "1 unsent video here · Open".
3. **Send.** Pulse asks TimeHuddle for an upload target (`grants.ts` →
   `pulseUploads.begin`). For the two clock types, Pulse first waits for TimeHuddle's clock call
   (see [Clock in and out at Send](#clock-in-and-out-at-send)) and closes only when it succeeded.
4. **Upload.** PulseKit uploads the captions, thumbnail and video to this server's
   `/pulsevault` with the row's token, after Pulse has closed.
5. **Delivery.** When the video lands, `meteor-backend/server/pulse-upload-delivery.js` attaches
   it where it was sent, or keeps it in the uploader's library when that place is gone, and
   records the outcome. Pulse reads the outcome and marks the draft sent. That receipt
   triggers a REST refresh of Huddle even if the live connection dropped under the recorder.
   A plan or wrap-up video attaches to the clock post without changing its edit timestamp.

The app shows each video on its way where it was sent: an "On this phone" row on the ticket's
and the session's Videos, a note on a clock post ("Video on its way"), and the **Unsent videos**
section at the top of the Media page (`/app/media`).

### What each record button sends

| Button                                        | Upload type     | Place (target)                             | Key                                  | Lands as                                |
| --------------------------------------------- | --------------- | ------------------------------------------ | ------------------------------------ | --------------------------------------- |
| A ticket's row, the ticket page's Videos      | `ticket.video`  | `{kind:'ticket', id}`                      | `ticket:<id>`                        | An attachment on the ticket             |
| An open session's videos                      | `clock.session` | `{kind:'clock', id}`                       | `clock:<clockEventId>`               | An attachment on the session            |
| **Clock out with video**                      | `clock.wrapup`  | `{kind:'clock', id}`                       | `clock:<clockEventId>`               | On the wrap-up post made at Send        |
| **Clock in with video**                       | `clock.plan`    | `{kind:'clock-plan', teamId, …}`           | `clock-plan:<teamId>:<postDate>`     | On the plan post, made at Send          |
| The Huddle message box                        | `huddle.post`   | `{kind:'huddle', teamId, conversationId?}` | `huddle:<teamId>[:<conversationId>]` | A post in the selected conversation     |
| None (Move to… → My library, and kept videos) | `library.video` | `{kind:'library'}`                         | `library:<userId>`                   | A video in the uploader's media library |

The key groups a place's drafts on the phone and its rows on the server. The server builds it in
`meteor-backend/server/pulse-upload-types.js` and the app in `src/features/pulse-embed/place.ts`;
tests on both sides pin one table of keys.

## What Is Decided at Send

Where a video lands is fixed when the person taps Send, not when the upload finishes. A video
sent at 4:55 PM that uploads at 9:00 AM the next day still belongs to the 4:55 PM session.

- **Send time for ordinary uploads.** The phone sends `sentAt`. The server keeps it within the last 7 days, and reads
  a time in the future as its own now.
- **The session a post joins.** A stand-up video sent while clocked in joins that session
  as an update post, like a typed post. If `begin` comes within 5 minutes of Send, the server uses
  the session open now; later (the phone was offline), it uses the session whose interval holds
  `sentAt`, and never a later one. A video sent while clocked out joins no session.
- **The conversation.** The recorder retains the conversation selected in the composer.
  A group or direct message stays in that conversation and does not join a clock session.
  If the destination no longer accepts a post, the server keeps the video in the sender's
  library. It never substitutes another conversation.
- **Clock types** do their clock action at Send, as described next.

### Clock in and out at Send

**Clock in with video** and **Clock out with video** need a connection and both team settings,
**Record with Pulse in the iPhone app** and **Clock in and out with a Pulse video**. The
corresponding **with Pulse** button still opens the separate app.

- **Clock out & send** calls `clock.stopWithVideo`. The server creates the wrap-up post,
  marks it "Video on its way", records the upload intent and clocks out.
- **Clock in & send** calls `clock.startWithPlan` and creates a plan post with the same mark.
- Both clock actions use the server time of the new post. The app shows that time even if
  the phone clock is off or the upload takes longer.
- Both are idempotent per draft: a retry finishes only the steps that hadn't run and answers with
  what the first call recorded. A video over 500 MB is refused before anything changes.
- If the server refuses the clock call, nothing is clocked and the draft stays unsent in Pulse.
  Closing a wrap-up with **Keep draft** leaves the person clocked in, and the toast offers
  **Clock out now**. If the answer is lost or late instead, the toast says it is checking, then
  what the server recorded (or that it couldn't confirm), never "Still clocked in" by guess.
- The video later lands on that post. 24 hours after Send without it, the post says "Wrap-up video
  hasn't arrived yet" (or "Plan video…") and the uploader gets one push. A video deleted or
  cancelled after Send turns the note into "…didn't arrive". A late video still attaches.

## Rules for Failures and Retries

A video passes through the phone, the network and the server, and any of them can stop between
two steps. These rules decide every such case. A change, or a review comment, that breaks one is
a bug. One that only finds a new place they apply is covered by them.

1. **The server is the source of truth.** The phone never guesses what the server did. When an
   answer is lost (a dropped connection, a gateway error, a timeout), the app reads the state again
   from the server and says it couldn't confirm. Only the server's own refusal (a 4xx) means
   nothing happened. Server times only (#959).
2. **Every server action is idempotent per draft.** A retry of Send, `begin`, a clock call or a
   move finishes only the steps that hadn't run and answers as the first call did. The unique key is
   the draft (`userId` + `draftKey`), so two calls at once can't both act.
3. **Cleanup that must happen is recorded before it runs, and runs again until it succeeds.**
   The server queues a deleted account's videos in `pulseArtifactRemovals`; the phone keeps owed
   deletes in `pulse.purgeOwed`; an overdue notice stays due until its post mark and push both go.
   Nothing is dropped because one attempt failed.
4. **Background work waits for the server.** Resuming uploads, prewarming and every cleanup run
   only after the server has answered and Pulse isn't paused for everyone.
5. **The owner decides about their own videos.** A shared phone deletes a person's unsent videos
   when their session ends without them. If that delete fails and the same person signs back in,
   the owed delete is dropped and their videos are theirs to send or delete again. Sending them to
   their own account is an allowed outcome on a shared phone; it is never someone else's.
6. **A video never lands where its sender can no longer post.** If the place is gone, or the
   sender has left its team, the video is kept in the sender's library with the reason.

Windows these rules don't close (a crash between two writes that each succeed on retry, two
servers publishing at once) are follow-up work, not part of shipping the feature.

## What the Server Stores

| Collection     | What changes                                                                                                                                                                                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pulseUploads` | **New.** One row per draft (`draftKey` = `<installationId>:<draftId>`), each Send attempt a `clientKey`. Holds the type, target, `targetKey`, `sentAt`, `sessionId`, `conversationId`, `postId`, the artifact, `state`, `reason`, `overdueAt`, and what it became (`mediaId`, `attachmentId`, `captionsArtifactId`). |
| `attachments`  | A video lands on a target once: a unique partial index `attachments_video_target_unique` on `{url, attachedTo.kind, attachedTo.id}` for `type: 'video'`. Pulse deliveries also store `source: 'pulse'`, `videoid`, `pulseUploadId` and `uploadType`.                                                                 |
| `mediaitems`   | `captionsId` (the video's captions artifact, or `null`), and `keptReason` on a video kept in the library.                                                                                                                                                                                                            |
| `huddlePosts`  | `pendingVideos` and `missingVideos` on a clock post whose video is on its way or won't come.                                                                                                                                                                                                                         |
| `appFlags`     | `{_id: 'pulse', runtimePaused}`: the switch in [Pause Pulse for everyone](#pause-pulse-for-everyone).                                                                                                                                                                                                                |

`pulseUploads` indexes, created at startup: `{userId, clientKey}` unique where `clientKey` is a
string (an `intent` row has none yet), `{artifactId}` unique where set, `{replacedArtifactIds}`,
`{userId, draftKey, state}`, `{targetKey, state, updatedAt}` and `{userId, state, updatedAt}`.

A row's states:

```mermaid
stateDiagram-v2
    [*] --> intent: clock call at Send
    [*] --> reserved: begin
    intent --> reserved: begin adopts it
    reserved --> uploading: video upload starts
    uploading --> processing: bytes landed
    processing --> delivered: attached
    processing --> kept: place gone
    reserved --> canceled: Cancel sending / Edit
    uploading --> canceled: Cancel sending / Edit
    reserved --> abandoned: draft deleted / upload expired
    uploading --> abandoned: draft deleted / upload expired
    canceled --> reserved: Send again
    abandoned --> reserved: Send again
    failed --> reserved: Send again
    delivered --> [*]
    kept --> [*]
```

`failed` is a refusal recorded for support (too large, a place the person can't reach). A row is
never abandoned for being slow: a video that arrives late still attaches.

Deleting an account cancels that person's unfinished rows and removes their Pulse videos, their
video attachments and their `pulseUploads` rows.

## Methods and Routes

Every method is a Meteor method and is also exposed over REST at `POST /api/<name, . as _>`,
with its schema and rate limit, on `/api/docs`.

| Method                   | Who calls it                            | What it does                                                                                                   |
| ------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pulseUploadTypes.list`  | The app, on start and each return to it | The upload types offered to this person, `runtimePaused`, and each team's three Pulse settings                 |
| `pulseUploads.begin`     | Pulse, through the app, at Send         | Starts or resumes one video: the row, an artifact and a 2-hour PulseVault token. Idempotent per `clientKey`    |
| `pulseUploads.token`     | Pulse, every 2 hours of an upload       | A fresh token for the row's current artifact                                                                   |
| `pulseUploads.cancel`    | Pulse: Cancel sending, Edit, Delete     | Stops a row whose video hasn't landed                                                                          |
| `pulseUploads.list`      | The app                                 | The caller's rows, newest first                                                                                |
| `pulseUploads.retarget`  | The app: Move to… on a kept video       | Sends a kept video somewhere else                                                                              |
| `pulseUploads.adminList` | Settings → Team                         | Rows of the teams the caller administers, for support                                                          |
| `pulseUploads.metrics`   | Settings → Team                         | A team's last 30 days (at most 90): success rate, time to attach, kept, failed, abandoned, overdue, duplicates |
| `clock.stopWithVideo`    | The app, at a wrap-up's Send            | Wrap-up post, `intent` row and clock-out at the post time                                                      |
| `clock.startWithPlan`    | The app, at a plan's Send               | Plan post, `intent` row and clock-in at the post time                                                          |

Publications: `pulseUploads.mine` (the caller's rows on their way, and those that landed in the
last 7 days) and `pulseUploads.forTarget` (a place's pending rows for people who can see
the place, restricted to the sender for Huddle posts).

Raw HTTP routes, documented on `/pulsevault/docs`:

- **`/pulsevault/*`**: PulseVault's TUS upload and artifact routes. A token from
  `pulseUploads.begin` names its row, and the server refuses uploads under it once the row is
  cancelled or abandoned (403 "That upload is no longer open").
- **`GET /pulse/captions/:videoId`**: redirects (302) to a video's captions, 400 for a malformed
  id, 404 when the video has none. Public, like playback.

## Captions

Pulse uploads a captions file (WebVTT) with each video it captioned. The server stores its id
on the media item when the video lands, and fills it in for older videos in the background at
startup. `captionsUrl` comes back on attachments, posts, `media.list`, the PulseVault video
methods and a video's public page, and every TimeHuddle player adds a captions track when it is
set. A video without captions plays as before.

TimeHuddle asks Pulse to download its captions model automatically on Wi-Fi only.

## Turn It On, Team by Team

Three settings, each at enterprise, organization and team level, all off by default. A team
follows its organization's choice unless it has its own, and an organization or enterprise can
lock a choice.

| Setting (as Settings shows it)          | Key                 | Effect                                                                                       |
| --------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------- |
| **Record with Pulse in the iPhone app** | `pulseInApp`        | Adds the in-app camera. Switching it off leaves the Pulse shortcut and queued uploads intact |
| **Clock in and out with a Pulse video** | `pulseClockInOut`   | Adds the in-app video clock actions (needs `pulseInApp` too)                                 |
| **This team uses shared phones**        | `pulseSharedDevice` | Sign-out waits for delivery or explicit deletion. Session expiry clears unsent videos.       |

In **Settings → Team**, select the team you manage. Turn off **Record with Pulse in the iPhone app** to stop new embedded recordings or use **Reset to inherited** to restore the organization’s choice.

<img src="images/pulse-embed/settings.png" width="270" alt="Test Team Alpha has in-app recording and video clock actions enabled, with shared phones off and Reset to inherited available" />

Turning `pulseInApp` off never strands a video. The Media entry, the Unsent videos section and
the sign-out warning stay while the phone holds an unsent video, and queued videos keep sending.

### Sign out with an unsent video

On a personal phone, **Keep for next sign-in** preserves the draft. **Queue and sign out**
queues it for delivery when the same person signs back in. Signing out pauses uploads.
On a shared phone, **Send now** waits for delivery. **Delete and sign out** discards unsent
videos. **Cancel** returns to the app on either phone. A shared phone whose team settings or
unsent count can't be read yet asks as a shared phone; while Pulse is still starting it offers
**Check again** instead of signing out. Deleting an account deletes its videos on the phone too,
and finishes that on the next start if it fails.

<img src="images/pulse-embed/after-personal-phone.png" width="215" alt="Personal phone sign-out with separate Delete, Keep, Queue and Cancel buttons" />
<img src="images/pulse-embed/after-shared-phone.png" width="215" alt="Shared phone sign-out with Delete and sign out, Send now and Cancel" />

### Suggested rollout

1. One pilot team: **Record with Pulse in the iPhone app** on. Tickets, sessions and posts.
2. The same team: **Clock in and out with a Pulse video**, once videos land reliably (watch
   Settings → Team → **Pulse videos from the app**).
3. Teams that hand phones around: **This team uses shared phones** before their first recording.
4. More teams, or the organization default.

## Pause Pulse for Everyone

`runtimePaused` is a server switch for a PulseKit problem a setting can't stop, such as a crash
in its background work. While it is on, the app hides the embedded recorder,
keeps the standalone Pulse link and stops calling `resumeOutbox`, `prewarm` and the stale-account cleanup.
It still reads what is on the phone, so Unsent videos stay visible. Apps pick it up the next time
they start or return to the foreground.

Turn it on (Mongo shell, no deploy):

```js
db.appFlags.updateOne({ _id: 'pulse' }, { $set: { runtimePaused: true } }, { upsert: true });
```

Turn it off with `runtimePaused: false`. A missing document means off.

## Deploy

1. **Duplicate video attachments.** On startup the server removes duplicate video attachments
   (keeping the oldest of each `{url, attachedTo.kind, attachedTo.id}`) and then creates the
   unique index, once across all instances. Start once with `DRY_RUN=1` to see only the counts in
   the log (`[attachments] video dedupe (DRY_RUN, nothing changed)`), then without it.
2. **`ROOT_URL`** must be the address phones reach: `pulseUploads.begin` hands Pulse
   `<ROOT_URL>/pulsevault` as the upload endpoint.
3. **The Docker image** copies the vendored tarballs (`vendor/mieweb-pulse-embed.tgz`,
   `vendor/mieweb-capacitor-pulse.tgz`) before each `npm install`.
4. **Settings** are off everywhere, so a deploy changes nothing for users until a team turns
   Pulse on.

`PULSE_UPLOADS_SWEEP_MS` makes the overdue sweep run more often than hourly. It is for test
backends only.

### The Pulse pins

Both packages are pinned to the [PulseKit 0.1.0 release](https://github.com/mieweb/pulse/releases/tag/pulsekit-v0.1.0).
The Capacitor plugin downloads the native frameworks through SwiftPM and checks their SHA-256
digests. See [vendor/README.md](../vendor/README.md) for the two tarballs and how to update them.

`scripts/check-native-sync.sh --static` checks the pins without a sync: the plugin's entries in
the generated native files, the lockfile against each tarball, an exact pin, real checksums, and
downloads from the plugin's own release. The full check (no flag) also runs `cap sync` and the
SwiftPM patch; run it after `npm run build`. Wiring PulseKit into the iOS project is in Pulse's
[timehuddle-ios.md](https://github.com/mieweb/pulse/blob/main/docs/embedding/timehuddle-ios.md).

### OTA bundles and native floors

Pulse's code is inside PulseKit, in the native build, so a Pulse fix never rides an OTA bundle.
The web code that opens Pulse checks for the plugin and falls back to the link on a shell without
it, so this feature needs no native floor: an older shell keeps the link.

Raise a floor only when a web change can't run on older shells (it calls a plugin method they
lack, with no fallback):

```sh
node scripts/publish-ota.mjs --channel testflight --native-floor 1.2.0
```

Shells below the floor keep the newest bundle published at a floor they meet; the floor carries
over to later publishes. To fix a bad bundle an older floor still serves, publish the fix with
`--native-floor` set to that older floor, then pass the higher floor again on the next publish.

## Release Train

A Pulse fix reaches TimeHuddle users only through a TimeHuddle store build:

1. The fix merges in mieweb/pulse.
2. A PulseKit release (`pulsekit-v<version>`; see Pulse's
   [releasing.md](https://github.com/mieweb/pulse/blob/main/docs/embedding/releasing.md)).
3. A TimeHuddle PR bumps both pins to that version, with `check-native-sync.sh` passing.
4. Maintainer review and merge.
5. Maintainers dispatch the store builds (`testflight.yml`), then App Review.

App Store builds can't be rolled back. The remedies are halting a phased release, pausing Pulse
for everyone, and a roll-forward build.

**Pilot hotfix rule:** a fix for a lost video or a crash skips the weekly batch and goes out the
same day it is reviewed. [Pause Pulse for everyone](#pause-pulse-for-everyone) covers the gap
until the build is live.

## My Video Never Attached

Work from what the person's phone shows, then what the server has.

### 1. What the phone shows

Ask them to open **Media** and look under **Unsent videos**, or look at the "On this phone" row
on the ticket or session.

| The row says                                           | What it means                                                   | What to do                                                |
| ------------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------- |
| **Draft** or **Ready to send**                         | Never sent                                                      | Open it and tap Send                                      |
| **Waiting to send** or **Waiting for network**         | Queued on the phone                                             | Open TimeHuddle on a connection                           |
| **Paused · resumes automatically** / **Tap to resume** | The upload needs a fresh sign-in                                | Sign in again and open TimeHuddle                         |
| **Uploading 37%** or **Processing…**                   | On its way                                                      | Wait                                                      |
| **Didn't send**                                        | The server refused it                                           | Open it for the reason; tap Retry                         |
| **Too large to send · Trim**                           | Over 500 MB                                                     | Trim it in Pulse, then Send                               |
| **Saved to your library**                              | The place was gone when it landed; it is in their media library | **Move to…** another ticket, session or post              |
| **Attached ✓**                                         | It landed                                                       | Look on the place; check it's the right ticket or session |
| Nothing                                                | Not on this phone                                               | See below                                                 |

Nothing on the phone means one of:

- it was recorded in the standalone Pulse app, which keeps its own videos (it went through the
  link flow, which has no `pulseUploads` row; look on the place and in their media library);
- it was deleted, or a shared phone deleted it at sign-out;
- it was sent and attached, and the phone's receipt has expired (7 days).

### 2. What the server has

A team admin or organization owner opens **Settings → Team → Pulse videos from the app** and
finds the upload by **Person**, **Ticket** (paste its link) or **Clock session** (its id).
Delivered ticket rows use the title recorded at Send when available. Plans and wrap-ups
include the selected team's name.

<img src="images/pulse-embed/after-admin.png" width="740" alt="Sample admin rows with the ticket title and team names for plan and wrap-up uploads" />

| State                     | What it means                                                         | Next step                                                                                    |
| ------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Waiting to start**      | A clock action ran at Send; the phone hasn't started the upload       | The person opens TimeHuddle online. After 24 h it is flagged **Overdue** and they got a push |
| **Waiting for the phone** | Send reached the server; no bytes yet                                 | As above                                                                                     |
| **Uploading**             | Bytes are arriving                                                    | Wait. Stuck for hours: the phone is offline or TimeHuddle hasn't been opened                 |
| **Processing**            | All bytes are in; the video is being made playable                    | Stuck: check the server log for the artifact id (`[pulsevault]` lines)                       |
| **Attached**              | Delivered                                                             | It's on the place shown under **Sent to**                                                    |
| **Kept in library**       | The place was gone (reason shown)                                     | The person uses **Move to…** on the Media page                                               |
| **Cancelled**             | Cancel sending, an Edit or a Delete stopped it                        | The next Send of the draft restarts the same row                                             |
| **Failed**                | Refused (reason shown)                                                | Fix the reason (too large, not on the team), then Send again                                 |
| **Abandoned**             | The draft was deleted, or the unfinished upload expired on the server | Send again if the draft is still on the phone; a late video still attaches                   |
| No row                    | Send never reached the server                                         | Back to step 1. Also check whether Pulse is paused for everyone                              |

Not everything shows in Settings:

- A refusal for a place the person isn't a member of is filed without a team, so team admins
  don't see it. The person sees **Didn't send** on the phone.
- The metrics have no count for videos paused for a sign-in (**Paused** on the phone): on the
  server they still read **Waiting for the phone** or **Uploading**.

### 3. The Pulse log

On the phone, **Report an Issue → Share the Pulse log** produces a file of what Pulse did on that
phone. Attach it to the report. With the artifact id from Settings, search the server log for
`[pulsevault]` lines: the upload's create, its patches, `web-ready`, and `done <artifactId> …`
with where it was attached.

### 4. Many people at once

If videos stop landing for many people after a PulseKit release, turn on
[Pause Pulse for everyone](#pause-pulse-for-everyone) and follow the
[pilot hotfix rule](#release-train).

## Develop and Test

Pure rules live in `meteor-backend/server/pulse-*-core.js` and `src/features/pulse-embed/`, each
with unit tests next to it:

```sh
npm run test:unit                     # app (Vitest)
cd meteor-backend && npm run test:unit # server rules, no database
```

### Server integration suites

They need a test backend on `:3101` with its own database. Some tests run `deleteMany({})`, so
never point them at a shared database.

1. MongoDB 7.0 as a single-node replica set on `127.0.0.1:27017` (`mongod --replSet rs0`, then
   `rs.initiate()` once).
2. Meteor on `:3101` from `meteor-backend`, with `PORT=3101`, `ROOT_URL=http://localhost:3101`,
   `MONGO_URL=mongodb://127.0.0.1:27017/timehuddle_test?replicaSet=rs0`,
   `MONGO_OPLOG_URL=mongodb://127.0.0.1:27017/local?replicaSet=rs0`,
   `PULSE_UPLOADS_SWEEP_MS=2000`, `VIDEOS_DIR`, `UPLOADS_DIR` and `OTA_DIR` pointing at a scratch
   folder, any throwaway `REDMINE_ENCRYPTION_KEY`, `METEOR_PACKAGE_DIRS` pointing at the checked-out
   `vendor/meteor-wormhole/packages`, then `meteor run --port 3101`. FFmpeg must be on `PATH`.
3. Run the Pulse suites:

   ```sh
   cd meteor-backend
   PULSE_UPLOADS_SWEEP_MS=2000 npm run test:integration -- tests/attachments.test.ts \
     tests/pulse-uploads.test.ts tests/pulse-delivery.test.ts tests/pulse-clock.test.ts \
     tests/plan-gate.test.ts tests/clock.test.ts tests/huddle-post-rest.test.ts \
     tests/timer-updates.test.ts tests/users.test.ts
   ```

A PR labelled `backend-integration` runs every integration suite in CI (`checks.yml`). CI starts the backend without `PULSE_UPLOADS_SWEEP_MS`, so the overdue-sweep cases skip there.

Wormhole answers every refused method with HTTP 500 and the error code in the body's `error`
(`conflict`, `too-large`, `forbidden`, `not-found`), so the suites assert the code, not the
status.

### Playwright with the fake Pulse

`VITE_PULSE_FAKE=1` builds the app with the fake Pulse from `@mieweb/pulse-embed/testing`, so the
specs in `tests/e2e/pulse-embed/` run in a desktop browser. Its server mode does a real `begin` and
a real TUS upload to the test backend's `/pulsevault`.

```sh
API_TARGET=http://localhost:3101 VITE_TIMECORE_URL=http://localhost:3101 VITE_PULSE_FAKE=1 \
  npx vite --port 3003 --strictPort
VITE_PULSE_FAKE=1 npx playwright test -c tests/playwright.config.ts tests/e2e/pulse-embed
```

- The fake runs use Google Chrome (`channel: 'chrome'`), because Playwright's Chromium plays no
  H.264.
- Failure videos need Playwright's FFmpeg: `npx playwright install ffmpeg`.
- One case, "a browser keeps the link" in `fallback.spec.ts`, skips in a fake build. Run it
  against a Vite started without `VITE_PULSE_FAKE` (set `E2E_PORT` to its port).

### On a phone

Use a test team and a development account. Install a fresh **native iPhone build** of this
branch with PulseKit 0.1.0. A browser preview can exercise the fallback and team settings.
The existing store build cannot acquire PulseKit through a web update.

#### Build the app and server together

Start from this branch on a Mac with Node 24, Meteor, Docker, Xcode and local development
signing assets. See [Run branches side by side](../README.md#run-branches-side-by-side) for
prerequisites, signing and teardown. Put the iPhone and Mac on the same network. Clear any
app or server overrides that would select a different branch.

```sh
nvm use
git submodule update --init vendor/meteor-wormhole
npm ci
npm ci --prefix meteor-backend
npm run branch -- config
npm run branch -- server
npm run branch -- ios
```

Check that the API address in the configuration is reachable from the phone. If needed,
set `TIMEHUDDLE_DEV_HOST` to the Mac’s LAN address before starting both commands.
For a locally installed manual development profile, replace the last command with
`BRANCH_IOS_PROVISIONING_PROFILE="TH Branch Dev" npm run branch -- ios`, using your profile's
name. Leave that variable unset for Xcode-managed profiles.

Install the printed `App.app` using Xcode’s **Devices and Simulators** window. Sign in with
**Enterprise Owner** on a local development server, then select **Dev Team** in the
team picker. Quick login resets the selected account's roles at each sign-in. Using
**Enterprise Owner** keeps the test enterprise initialized across logins. The branch
app has a separate identifier and OTA is off.

#### Test the Huddle capture ribbon

1. In [Settings → Team](#turn-it-on-team-by-team), enable **Record with Pulse in the iPhone app**.
   Select the test team and open a conversation in **Huddle** that accepts posts. Check the
   destination beside **Ticket**. Type a few words without sending them.
2. Tap the ribbon's video camera (**Record video in TimeHuddle**). The first use explains
   camera and microphone access. Choose **Not now** to cancel or **Continue** to record.
   Tap **Export**, confirm the destination and tap **Send**. Verify one playable video post
   appears in that conversation and the words are still in the message box.
3. Tap **Undock capture ribbon** and open **+**. Check that both **Record video in TimeHuddle**
   and **Post a video with Pulse** appear. Choose the first, cancel the recorder, then
   use **+ → Dock capture ribbon** to restore the toolbar.
4. With Pulse installed, tap the red **Pulse** logo beside the camera on the ribbon. Check
   that the Pulse app opens for the same destination and that you can continue a project
   there. Switch off the team setting and check that only the in-app camera disappears.

The docked ribbon and the **+** menu below use the test adapter in Chromium at 390 × 844.

<img src="images/pulse-embed/huddle-ribbon.png" width="235" alt="The video camera and red Pulse logo together on the ribbon, with To and Ticket on one line below the message" />
<img src="images/pulse-embed/huddle-menu.png" width="235" alt="The plus menu offers Record video in TimeHuddle, Post a video with Pulse and Dock capture ribbon" />

This example uses the real PulseKit 0.1.0 plugin on an iPhone 15 Pro simulator running
iOS 17.5. The recorder names the new standup. Importing a ten-second MP4 from Photos
and choosing **Export → Send** produced one playable post in that standup.

<img src="images/pulse-embed/huddle-camera.png" width="210" alt="Native recorder for Dev Team and a new standup with the plus button to import from Photos" />
<img src="images/pulse-embed/huddle-post.png" width="210" alt="One video in the new standup above the ribbon and Pulse app shortcut" />
<img src="images/pulse-embed/huddle-playback.png" width="210" alt="Video playing three seconds into the ten-second post" />

The shared [capture ribbon API](https://github.com/mieweb/ui/blob/707db5259a1e87a8a326c502588e211c5c05fe0a/README.md#put-record-video-on-a-capture-ribbon)
supplies both actions. `useHuddlePulseCapture` passes them through
`composerProps.captureRibbon.extraCaptures`. TimeHuddle owns the selected conversation,
permission prompt, PulseKit session and delivery. Changing conversations or losing write
access dismisses a pending prompt. The app link and QR code stay with the conversation
when the writer docks or undocks the ribbon.
Tap the camera, then **Not now**. Undock and re-dock the ribbon. Check that a tooltip
never covers the prompt or stays over the composer after returning from the recorder.

On the iPhone 15 Pro simulator (iOS 17.5), a first tap on **Import video** opened Photos
after granting full access. PulseKit 0.1.0 logged 4.0 seconds for conversion of a local
ten-second 720 × 1280 test clip. The new post appeared without leaving the conversation.
The Photos prompt and picker are system controls. Timing can vary with device and media.

<img src="images/pulse-embed/ribbon-prompt.png" width="210" alt="First-use camera explanation with Not now and Continue unobstructed" />
<img src="images/pulse-embed/ribbon-picker.png" width="210" alt="Photos picker with a ten-second local video after granting access" />
<img src="images/pulse-embed/ribbon-delivered.png" width="210" alt="Delivered test video above the composer in the same open conversation" />

#### Test a ticket

1. With in-app recording enabled for the test team, open **Tickets** and tap the video camera on a ticket
   that belongs to the team. On first use, the prompt explains camera and microphone access. Choose
   **Continue** to proceed or **Not now** to return to the ticket.

   <img src="images/pulse-embed/embed-row.png" width="235" alt="Separate video camera and Pulse app buttons on a ticket in Test Team Alpha" />
   <img src="images/pulse-embed/team-confirm.png" width="235" alt="First-use permission explanation with Not now and Continue" />

2. Allow camera and microphone access in iOS. Record a short clip or tap **+** to import a
   test video from Photos. Check the ticket title, tap **Export**, then **Send to** that
   ticket. The simulator screenshots below use a sample clip because it has no camera feed.

   <img src="images/pulse-embed/camera.png" width="235" alt="Pulse recorder inside TimeHuddle with the ticket title, record button and import control" />
   <img src="images/pulse-embed/send.png" width="235" alt="Pulse export preview with a Send button naming the onboarding ticket" />

3. Open the ticket’s **Videos** section after upload. Confirm there is one new video, play
   it and reopen the ticket to check for duplicates. A team admin can check the delivery
   state in **Settings → Team → Pulse videos from the app**.

   <img src="images/pulse-embed/success.png" width="235" alt="One playable attachment on the ticket after sending the sample clip" />

4. For a second clip choose **Keep draft**. Find it under **More → Media → Unsent videos**.
   Disable in-app recording for the team. The draft should remain available and the
   standalone Pulse button should still work. The examples below use a simulated draft and a browser
   fallback with an inert example QR code.

   <img src="images/pulse-embed/team-unsent.png" width="235" alt="Kept draft under Unsent videos, grouped with its ticket" />
   <img src="images/pulse-embed/fallback-example.png" width="235" alt="Original QR link in a desktop browser with in-app recording disabled" />

#### Additional physical iPhone checks

- Re-enable recording. Send from a session, a standup and a private conversation.
  Stay in the open feed after Send. Confirm one post appears without navigating away.
  Check the audience and confirm a private video stays out of the shared standup.
- Record speech without screen mirroring. Wait for captions before Send and verify both
  audio and captions on playback.
- With Photos permission undecided, tap **Import video** once, allow full access and check
  whether the picker appears by itself. Time a local ten-second 720 × 1280 clip from
  selection to export availability. If progress stalls, use **Report an Issue → Share the
  Pulse log** to compare the import and conversion times. PulseKit owns the picker and conversion.
- Enable **Clock in and out with a Pulse video**. Send a plan and a wrap-up while online.
  Check the session times against the server posts. Verify that adding the video alone
  never marks a new post as edited. Keeping a draft must leave the clock alone.
- Send a ticket video offline, reconnect, then interrupt another upload and relaunch.
  Each should attach once. Check captions on a clip that has them.
- Sign out with an unsent test clip. Check [the actions on each phone](#sign-out-with-an-unsent-video).
  On a personal phone, confirm a queued clip resumes when the same person signs back in.
  On a shared phone wait for delivery or explicitly delete it. Use disposable clips only.
- Try both hands, larger text and VoiceOver. Check cancel, retry and back controls in
  recording, editing, media and sign-out, including with the keyboard open.
