# Connect GitHub

Each member connects their own GitHub account in **Settings → Sources**, in one click. TimeHuddle then shows the GitHub issues and pull requests they can already access, in the Tickets search bar and on the ticket page. Nothing is registered per org. See [#873](https://github.com/mieweb/timehuddle/issues/873).

## Setting Up a Deployment

Connect GitHub uses the OAuth app GitHub sign-in uses, and stores tokens encrypted with `REDMINE_ENCRYPTION_KEY`. A deployment with sign-in working and that key set needs nothing more. Otherwise, once per deployment:

1. Register an OAuth app under the org that runs the deployment: **Settings → Developer settings → OAuth Apps**. Members see this app's name and owner on GitHub's approval page.
2. Set its redirect URI to `<ROOT_URL>/auth/github/callback`, and leave **Expire user access tokens** on. TimeHuddle refreshes expiring tokens; without expiry a token lasts until it's revoked.
3. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in the backend's environment, and `REDMINE_ENCRYPTION_KEY` if Redmine hasn't already set it, then restart it. Without the key, Connect fails when GitHub sends the member back.

Until both are set, the GitHub card in Settings says GitHub isn't set up, and everything else works.

## What Members Grant

GitHub's `repo` scope, its only one that covers private repos. It also covers code, which the GitHub card says up front. TimeHuddle calls only GitHub's issue, pull request, search, repo list and user APIs.

The token is encrypted with `REDMINE_ENCRYPTION_KEY`, the same as a Redmine key (see [redmine-integration.md](redmine-integration.md)), never reaches the browser, and is refreshed if GitHub gave it an expiry. Disconnecting revokes it at GitHub. A token GitHub stops accepting is marked rejected, stops being sent, and the card asks the member to connect again.

## Org Approval

GitHub restricts OAuth apps by default for an org, so its private repos appear once its owner approves the app, under the org's **Third-party access** settings. A member can request that from GitHub.

## Which Issues Show

A member picks the accounts and organizations to bring issues from (none picked means all of them). Before they type, the search bar lists open issues and pull requests assigned to them and updated in the last 8 days. Typing searches those accounts' repos by words in the title, by `repo-123`, or by a pasted address.

## How It's Stored

Nothing is converted. A ticket that shows a GitHub issue is a TimeHuddle ticket carrying the issue's address (`github`, `linkIsIssue`); `timehuddle-223` is read from that address and shown beside the ticket's own ID. Starting a timer or adding a search result to My Board creates the ticket carrying that address in the selected team, or opens the one that already does. No existing ticket is rewritten and nothing is migrated.

A member who can't read that address, or hasn't connected, sees the ticket as a plain link. Time on it stays in TimeHuddle: Redmine is the only source time is sent to.

The connection lives in `github_links`, one row per member, separate from sign-in's `services.github`, which keeps no token.

## Linking Repositories to Teams

An owner of a TimeHuddle organization can link a GitHub repository to one of its teams, in **Settings → Organization → GitHub repositories**. The repository's open issues become the team's tickets, and stay in step: new issues are added and changed titles follow. An issue closed on GitHub leaves its ticket as it is, and pull requests aren't brought in. Everyone on the team sees the tickets, whether or not they connected GitHub themselves. See [#939](https://github.com/mieweb/timehuddle/issues/939).

This reads through a GitHub App, not a member's connection. The repository's owner installs the app on it, which only makes it available; linking it to a team is the organization owner's step. To link, the owner needs their own GitHub connected (above) and able to read the repository, so installing the app on a repository doesn't let the owner of some other organization on the same server link it.

Sync runs right after linking, then every 10 minutes where the backend runs its job processor (`METEOR_AGENDA_ENABLED=true`), and from **Sync now**. When GitHub stops giving the app a repository (the app was removed from it or uninstalled, or the repository was deleted), sync pauses: nothing is deleted or changed, the link shows **GitHub access removed**, and the organization's owners get a notification. Reinstalling the app on the repository resumes it.

A repository linked while public that later becomes private pauses the same way, showing **Now private**, since the owner who linked it agreed to share a public one. Sync resumes once an organization owner who can read it on GitHub confirms the sharing warning again (**Review sharing**). An unlink that stops partway shows **Unlink not finished** and never syncs again; unlinking again finishes it.

### Setting Up the GitHub App

Once per deployment:

1. Register a GitHub App under the org that runs the deployment: **Settings → Developer settings → GitHub Apps → New GitHub App**. Turn webhooks off.
2. Give it **Issues: Read-only** under repository permissions. **Metadata: Read-only** is added with it.
3. Generate a private key on the app's page, and note the app's ID and its slug (the last part of its public page, `github.com/apps/<slug>`).
4. Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the `.pem` file's contents, as is or base64-encoded on one line) and `GITHUB_APP_SLUG` in the backend's environment, and restart it.

Until the ID and key are set, the card says GitHub repositories aren't set up, and everything else works. A developer can register an app under their own GitHub account and install it on their own repositories to try this locally.
