# vendor/

Code TimeHuddle builds from source instead of installing from npm.

| Path              | What it is                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `meteor-wormhole` | Submodule: Meteor package that exposes methods over REST, loaded by `meteor-backend`.              |
| `ui`              | Submodule: [mieweb/ui](https://github.com/mieweb/ui) on `main`, ahead of its release.             |
| `mieweb-ui.tgz`   | `@mieweb/ui` packed from `ui`. The app installs it (`"@mieweb/ui": "file:vendor/mieweb-ui.tgz"`). |
| `.ui-tarball-commit` | The `ui` commit the tarball was built from, so `ui:build` can skip an unchanged rebuild.        |

## Why `@mieweb/ui` is vendored

Changes TimeHuddle needs from `@mieweb/ui` (see [`docs/superchat-inbox-gaps.md`](../docs/superchat-inbox-gaps.md))
are built in the library itself, on a branch that is sent upstream as a PR, rather than worked
around in this app. Vendoring lets the app use that branch before it is released.

`ui` points at `mieweb/ui` `main`. TimeHuddle used to run an integration branch,
`timehuddle/next` (`main` plus whatever was still in review); everything it carried has merged, so
the app now builds straight from `main` and no longer uses that branch.

**Until [mieweb/ui#871](https://github.com/mieweb/ui/pull/871) merges**, the pointer is that PR's
head (`7c5b252e`): `main` plus the fix that keeps the unread badges' screen-reader text inside the
SuperChat conversation list. Don't run `npm run ui:sync` before it merges: that checks out `main`
and would drop the fix. Once it has merged, `ui:sync` moves the pointer onto `main`.

CI and Docker never check the submodule out: they install the committed tarball.

```mermaid
graph LR
  Upstream[mieweb/ui main] -->|npm run ui:sync| Branch[vendor/ui<br/>main]
  Branch -->|npm run ui:build| Tarball[vendor/mieweb-ui.tgz]
  Tarball -->|npm install| App[TimeHuddle]
  Work[PR branch off main] -->|PR merged| Upstream

  classDef lib fill:#e6efff,stroke:#1f6feb,color:#16202e
  classDef app fill:#e3f5ea,stroke:#1a7f4b,color:#16202e
  class Upstream,Branch,Work lib
  class Tarball,App app
```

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
