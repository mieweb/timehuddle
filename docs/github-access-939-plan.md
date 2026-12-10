# Search GitHub Issues and Sync Repositories to a Team — Plan

Proposed solution for [#939](https://github.com/mieweb/timehuddle/issues/939). **Still being decided:** nothing here is built yet.

How Connect GitHub works today is in [github-connect.md](github-connect.md).

## Summary

Issue lookup and team synchronization are separate actions. Members can search with their own connection. To synchronize issues, link a specific repository to a specific TimeHuddle team. A GitHub App installation can make a repository available for linking. Installation alone never starts a team sync.

## 1. Find Issues by Repo and Number in Repos a Member Only Reads

Today `repo-123` looks only among the repos the member owns, collaborates on or reaches through an org they belong to, and `owner/repo-123` isn't read as an address at all.

- `owner/repo-123` and `owner/repo#123` are read as an address and asked for directly, the same way a pasted link is.
- `repo-123` looks among the member's repos first. When none has that name, it asks `{account}/{repo}` for each account picked under **Bring issues from**, or each account in the member's list when none is picked, up to the existing cap of 12.
- When more than one repo was tried, each result is labelled with its owner (`mieweb/ui-870`).
- An address GitHub answers 404 for shows no results instead of marking GitHub as failed. When several repos are tried, results from the ones that answered are shown; a rate limit or other error is reported only when every repo tried failed.
- Repo names made only of dots are refused, so a typed address can't climb out of the `/repos/` path.

Where: `readQuery` and `byRepoName` in `meteor-backend/server/sources/github-hooks.js`, with unit tests in `meteor-backend/tests/github-hooks.test.ts`.

## 2. Link a Repository to a Team

Store each link and its sync state against the TimeHuddle team ID and GitHub repository ID. Only an owner of the TimeHuddle organization that contains the destination team may link or unlink a repository. Enforce both actions on the server with `isOrgOwnerOfTeam(team, userId)`. Before linking, also verify that GitHub has granted the app access to the repository. Sync the issue title, number and GitHub link into that team's tickets. Apply the team's TimeHuddle access rules wherever those copies appear, including search and timer views. Each additional team requires its own link and confirmation.

## 3. Explain Private Repository Visibility Before Sharing

After the repository and destination team are selected, show their actual names and the fields to be shared. Require an explicit confirmation before saving the link or copying the first ticket. If repository visibility is unknown, show the same warning. Cancel leaves the repository unlinked.

> **Link {owner}/{repo} to {team}?**
>
> Everyone with access to this team's tickets in TimeHuddle can see the synced issue titles, numbers, and links, including people who cannot access this private repository on GitHub. Titles can reveal customer names or sensitive work. Future title changes will also appear in TimeHuddle. Opening the original issue still requires GitHub access.
>
> **Link repository and sync tickets** · **Cancel**

When GitHub stops giving the app the repository without anyone unlinking it in TimeHuddle (the app is removed from the repo or uninstalled, or the repo is deleted), sync pauses. Nothing is deleted or changed: the link is marked **GitHub access removed**, and the organization's owners are told once. An owner then unlinks with the choices below, or the app is reinstalled on the repository and sync carries on.

Show the team and visibility explanation on the saved link as well. When an organization owner unlinks a repository, show the team, repository and affected ticket count. Offer **Unlink and keep ticket details**, **Unlink and remove ticket details**, or **Cancel**. Either unlink choice stops future sync. Keeping details leaves existing tickets visible under the team's permissions.

Removing details preserves each TimeHuddle ticket's internal identity and its GitHub issue number. Keep every time record attached to the same ticket. Show only the number (for example, `#482`) wherever the ticket is referenced, including historical time entries. Clear synced titles, repository names, URLs and any other copied GitHub details from team-visible records, including stored display labels. The number has no link to GitHub. Use the internal ticket ID to preserve separate time histories when multiple repositories have an issue with the same number. Apply this only to tickets synced through the selected team's repository link. Cancel leaves the link and tickets intact.

## 4. Move the OAuth App to the mieweb Org

No code.

- The app's current owner transfers it: **Developer settings → OAuth Apps → TimeHuddle → Transfer ownership**. A mieweb owner completes it under **Pending transfer requests**.
- The client ID and secret stay the same, so no deployment changes and no member reconnects. GitHub sign-in uses the same app and is unaffected.
- After the transfer, check whether mieweb treats the app as approved under its third-party access settings, and add org admins as app managers.
- [github-connect.md](github-connect.md) says the app belongs to mieweb and who manages it.

## Open Questions

- [ ] Is trying each picked account for `repo-123` acceptable? It can mean up to 12 extra requests to GitHub for one search.
- [ ] Should a lone result found that way still be labelled with its owner?
- [x] What happens when GitHub revokes installation access independently of unlinking? Sync pauses and an owner decides (Part 3).
- [ ] Release note: add to 1.4.0, or bump to a new version?

## Checklist

- [x] Part 1: search by repo and number, with unit tests
- [ ] Part 2: team-scoped GitHub App repository links and sync, with tests for team isolation and organization-owner authorization on link and unlink, including denial for team-only admins and owners of other organizations
- [ ] Part 3: private repository warning, including confirmation, cancellation and unknown-visibility tests; verify that removing details retains ticket numbers and time entries, clears historical labels and keeps same-number tickets distinct
- [ ] Part 4: OAuth app transferred to mieweb, `github-connect.md` updated
- [ ] Release note
