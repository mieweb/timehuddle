# Bring In Every GitHub Issue a Member Can Access — Plan

Proposed solution for [#939](https://github.com/mieweb/timehuddle/issues/939). **Still being decided:** nothing here is built yet.

How Connect GitHub works today is in [github-connect.md](github-connect.md).

## Summary

| Part | What changes                                                              | Fixes                                               | Code               |
| ---- | ------------------------------------------------------------------------- | --------------------------------------------------- | ------------------ |
| 1    | Search finds `repo-123` and `owner/repo-123` in repos a member only reads | `ui-870` and `mieweb/ui-870` finding nothing        | Backend search     |
| 2    | Connect with a personal access token                                      | Private repos in orgs that haven't approved the app | Backend + Settings |
| 3    | Say why an org's private repos are missing                                | Orgs that disappear without explanation             | Settings           |
| 4    | Move the OAuth app to the mieweb org                                      | App owned by a personal account                     | None               |

```mermaid
flowchart TD
  Member[Member connects GitHub] --> Choice{How?}
  Choice -->|Connect GitHub| OAuth[OAuth app, owned by mieweb]
  Choice -->|Personal access token| Token[Classic token with repo scope]
  OAuth --> Restricted{Org restricts OAuth apps?}
  Restricted -->|Approved or not restricted| Reach[Private and public repos]
  Restricted -->|Not approved| PublicOnly[Public repos only, card explains why]
  Token --> Reach
  Reach --> Search[Search: words, repo-123, owner/repo-123, pasted link]
  PublicOnly --> Search

  classDef connect fill:#1f3a5f,stroke:#4a90d9,color:#fff
  classDef gap fill:#5f1f1f,stroke:#d94a4a,color:#fff
  classDef reach fill:#1f5f2e,stroke:#4ad96a,color:#fff
  class OAuth,Token connect
  class PublicOnly gap
  class Reach,Search reach
```

## 1. Find Issues by Repo and Number in Repos a Member Only Reads

Today `repo-123` looks only among the repos the member owns, collaborates on or reaches through an org they belong to, and `owner/repo-123` isn't read as an address at all.

- `owner/repo-123` and `owner/repo#123` are read as an address and asked for directly, the same way a pasted link is.
- `repo-123` looks among the member's repos first. When none has that name, it asks `{account}/{repo}` for each account picked under **Bring issues from**, or each account in the member's list when none is picked, up to the existing cap of 12.
- When more than one repo was tried, each result is labelled with its owner (`mieweb/ui-870`).
- An address GitHub answers 404 for shows no results instead of marking GitHub as failed. Rate limits and other errors are reported as before.
- Repo names made only of dots are refused, so a typed address can't climb out of the `/repos/` path.

Where: `readQuery` and `byRepoName` in `meteor-backend/server/sources/github-hooks.js`, with unit tests in `meteor-backend/tests/github-hooks.test.ts`.

## 2. Connect With a Personal Access Token

For repos in orgs that restrict OAuth apps and haven't approved TimeHuddle.

- Settings → Sources → GitHub offers **Use a personal access token** beside **Connect GitHub**, pasted like a Redmine API key.
- A classic token with the `repo` scope. It reaches private repos in orgs that haven't approved TimeHuddle's OAuth app, the same way the GitHub CLI does.
- On save, TimeHuddle asks GitHub's `/user` with the token and reads its scopes. A token GitHub refuses, or one without `repo`, is not saved, and the card says why.
- Stored encrypted in the member's `github_links` row with `REDMINE_ENCRYPTION_KEY`, marked as a token, and never sent to the browser. Requests send it the way GitHub expects, so search, ticket pages and write-back work unchanged.
- No refresh: a token GitHub stops accepting marks the connection rejected, and the card asks for a new one.
- Disconnecting deletes the token from TimeHuddle. TimeHuddle can't revoke a personal token, so the card links to GitHub's token settings to delete it there.
- The card says up front that the token can do whatever the member can on GitHub, that an org can block classic tokens, and that an org using SSO needs the token authorized for it.

## 3. Say Why an Org's Private Repos Are Missing

- The GitHub card explains that an org which restricts OAuth apps hides its private repos until an owner approves TimeHuddle.
- It links to TimeHuddle's page in the member's GitHub settings, where they can request approval from the org.
- It points to the personal access token as the other way in.

## 4. Move the OAuth App to the mieweb Org

No code.

- The app's current owner transfers it: **Developer settings → OAuth Apps → TimeHuddle → Transfer ownership**. A mieweb owner completes it under **Pending transfer requests**.
- The client ID and secret stay the same, so no deployment changes and no member reconnects. GitHub sign-in uses the same app and is unaffected.
- After the transfer, check whether mieweb treats the app as approved under its third-party access settings, and add org admins as app managers.
- [github-connect.md](github-connect.md) says the app belongs to mieweb and who manages it.

## Open Questions

- [ ] Is trying each picked account for `repo-123` acceptable? It can mean up to 12 extra requests to GitHub for one search.
- [ ] Should a lone result found that way still be labelled with its owner?
- [ ] Can a member have both an OAuth connection and a personal token, or one at a time? This plan assumes one at a time.
- [ ] Fine-grained tokens are left out because each is tied to one account or org and needs that org's own approval. Revisit?
- [ ] Release note: add to 1.4.0, or bump to a new version?

## Checklist

- [ ] Part 1: search by repo and number, with unit tests
- [ ] Part 2: personal access token connection, with unit tests
- [ ] Part 3: missing-org explanation on the GitHub card
- [ ] Part 4: OAuth app transferred to mieweb, `github-connect.md` updated
- [ ] Release note
