# vendor/

Code TimeHuddle builds from source instead of installing from npm.

| Path              | What it is                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `meteor-wormhole` | Submodule: Meteor package that exposes methods over REST, loaded by `meteor-backend`.              |
| `ui`              | Submodule: [mieweb/ui](https://github.com/mieweb/ui) at the commit used by this branch.             |
| `mieweb-ui.tgz`   | `@mieweb/ui` packed from `ui`. The app installs it (`"@mieweb/ui": "file:vendor/mieweb-ui.tgz"`). |
| `.ui-tarball-commit` | The `ui` commit the tarball was built from, so `ui:build` can skip an unchanged rebuild.        |
| `mieweb-pulse-embed.tgz` | `@mieweb/pulse-embed` (Pulse's host client) packed from the Pulse repo. The app installs it (`"@mieweb/pulse-embed": "file:vendor/mieweb-pulse-embed.tgz"`). |
| `mieweb-capacitor-pulse.tgz` | `@mieweb/capacitor-pulse` (the native Pulse plugin) packed from the Pulse repo at a `pulsekit-v*` release tag. The app installs it (`"@mieweb/capacitor-pulse": "file:vendor/mieweb-capacitor-pulse.tgz"`). |

## Why `@mieweb/ui` is vendored

Changes TimeHuddle needs from `@mieweb/ui` (see [`docs/superchat-inbox-gaps.md`](../docs/superchat-inbox-gaps.md))
are built in the library itself, on a branch that is sent upstream as a PR, rather than worked
around in this app. Vendoring lets the app use that branch before it is released.

For the PulseKit capture ribbon, this branch pins [mieweb/ui #916](https://github.com/mieweb/ui/pull/916)
at [`d4f2e26c`](https://github.com/mieweb/ui/commit/d4f2e26c567a7f5c1ad97b4cbd4633eabab7d6ec).
It exposes the optional `@mieweb/ui/pulse` entry point and shares native camera actions
between chat and editor ribbons. The shared Tooltip ignores touch taps and still opens
for keyboard focus and mouse hover. Keep this revision until the change lands on UI's `main`.
To rebuild the same archive, run `git submodule update --init vendor/ui` followed by
`npm run ui:build -- --force`. Use `ui:sync` to return to `main` after the merge.

CI and Docker never check the submodule out: they install the committed tarball.

```mermaid
graph LR
  Upstream[mieweb/ui main] -->|npm run ui:sync| Branch[vendor/ui]
  Work -->|pin for testing| Branch
  Branch -->|npm run ui:build| Tarball[vendor/mieweb-ui.tgz]
  Tarball -->|npm install| App[TimeHuddle]
  Work[PR branch off main] -->|PR merged| Upstream

  classDef lib fill:#e6efff,stroke:#1f6feb,color:#16202e
  classDef app fill:#e3f5ea,stroke:#1a7f4b,color:#16202e
  class Upstream,Branch,Work lib
  class Tarball,App app
```

## PulseKit release packages

TimeHuddle uses the official `@mieweb/pulse-embed` and `@mieweb/capacitor-pulse` tarballs from
[PulseKit 0.1.0](https://github.com/mieweb/pulse/releases/tag/pulsekit-v0.1.0) until both are
available on npm. Use the same release for both. The plugin's Swift package downloads and checks
the corresponding binary frameworks. Android uses the plugin's stub for the existing link flow.

To update, set `version` to the desired release and run from the repository root.

```sh
set -e
version=0.1.0
dest=$(mktemp -d)
gh release download "pulsekit-v$version" -R mieweb/pulse -D "$dest" \
  -p SHA256SUMS -p "mieweb-pulse-embed-$version.tgz" -p "mieweb-capacitor-pulse-$version.tgz"
for name in pulse-embed capacitor-pulse; do
  file="mieweb-$name-$version.tgz"
  (cd "$dest" && grep -F "  $file" SHA256SUMS | shasum -a 256 -c -)
  cp "$dest/$file" "vendor/mieweb-$name.tgz"
done
npm install --package-lock-only --ignore-scripts
npm ci
npm run build
npx cap sync
python3 scripts/patch-ios-spm.py
scripts/check-native-sync.sh
```

Commit both tarballs, the updated lockfile and any regenerated native files. Keep the Docker
build's copies of both tarballs until switching to exact npm versions.

## Working on the library

1. Make the change in `vendor/ui` (it's a normal git checkout; use `pnpm`, never `npm`, there).
2. Make it on its own branch off `main`, push it to `mieweb/ui` and open a PR to `main`. While the
   PR is in review the app can point at the PR branch's head; move it back to `main` once it merges.
3. `npm run ui:build` rebuilds `vendor/mieweb-ui.tgz` and refreshes `package-lock.json`.
4. Commit the submodule pointer, the tarball, `.ui-tarball-commit` and `package-lock.json` together.

To pull in upstream changes: `npm run ui:sync`. It checks out `main`, merges `mieweb/ui` `main`
into it and rebuilds. Then commit as in step 4. Check `vendor/ui/patches/` against [`patches/`](../patches/README.md) afterwards: the
app applies the library's Kerebron fixes itself.

The build takes a few minutes; it is skipped when `vendor/ui` hasn't moved. `npm run ui:build -- --force`
rebuilds anyway.

## Going back to npm

Once `main` has a published release the app can use: set `"@mieweb/ui"` back to the released version, run
`npm install`, and remove the `ui` submodule, the tarball, `.ui-tarball-commit`, the `ui:*` scripts
and the `COPY vendor/mieweb-ui.tgz` lines in the `Dockerfile`. The previous round of this is
archived in [`.attic/mieweb-ui-tarball/`](../.attic/mieweb-ui-tarball/README.md).
