# Bringing GitHub Issues to TimeHuddle

TimeHuddle works with GitHub in two ways. A member connects their own GitHub account to search issues and pull requests they can already open. An organization owner links a repository to a team, and its open issues become that team's tickets.

## Who Does What

| Who                                                      | Does                                                                             | Where                      | Section                                                                                        |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------- |
| Every member                                             | Connects their own GitHub account                                                | In TimeHuddle, then GitHub | [Connect Your Account](#connect-your-account)                                                  |
| An owner of the GitHub organization (for example mieweb) | Installs the GitHub App on the repositories to share, and approves the OAuth app | On GitHub                  | [Linking Repositories to Teams](#linking-repositories-to-teams), [Org Approval](#org-approval) |
| An owner of the TimeHuddle organization                  | Links each repository to a team                                                  | In TimeHuddle              | [Linking Repositories to Teams](#linking-repositories-to-teams)                                |
| Whoever runs the TimeHuddle server                       | Registers the OAuth app and the GitHub App, once                                 | On GitHub, then the server | [Setting Up a Deployment](#setting-up-a-deployment)                                            |

Only an owner of the TimeHuddle organization sees **Settings → Organization → GitHub repositories**. Organization admins and team admins don't.

Each step below starts with **On GitHub** or **In TimeHuddle**, and every animation carries the same label at the top. A numbered pink ring marks what to choose in each step. The TimeHuddle animations use example accounts, a repository and a team.

## Connect Your Account

![In TimeHuddle: Settings → Sources, Connect GitHub, then example-studio picked under Bring issues from](images/github-connect/connect-account.gif)

1. **In TimeHuddle**, open **Settings → Sources**.
2. **In TimeHuddle**, on the **GitHub** card, read the access notice and choose **Connect GitHub**.
   - **On GitHub**, authorize TimeHuddle. It asks for the `repo` scope, which also covers code in private repositories ([what members grant](#what-members-grant)).
3. **In TimeHuddle**, back in **Settings → Sources**, check the account shown as **Connected**. Under **Bring issues from**, pick the accounts or organizations to search, or leave it empty for all of them.

An organization's private repositories show up once its owner [approves the OAuth app](#org-approval). Your connection also lets you, as an organization owner, show you can read a repository before linking it to a team.

## Linking Repositories to Teams

Before you start:

- The server has a GitHub App. See [Setting Up the GitHub App](#setting-up-the-github-app).
- You are an owner of the TimeHuddle organization that contains the team.
- You have [connected your account](#connect-your-account), and it can read the repository on GitHub.

### Install the App on the Repository

An owner of the repository does this. In TimeHuddle, the **Install the GitHub App** link under **Settings → Organization → GitHub repositories** opens the app's page on GitHub. Send it to the repository's owner if that isn't you.

![On GitHub: Configure on the app's page, Only select repositories, the repository picked, and Save](images/github-connect/install-app.gif)

1. **On GitHub**, on the app's page, choose **Install**, then the organization that owns the repository. If the app is already installed there, the button says **Configure** and opens its settings.
2. Under **Repository access**, choose **Only select repositories**.
3. Open **Select repositories** and pick the repository.
4. Choose **Install**, or **Save** if the app was already installed. GitHub confirms it was updated.

### Link It to a Team

![In TimeHuddle: Settings, Organization, choose the repository and the team, Link, confirm, and the saved link](images/github-connect/link-repository.gif)

1. **In TimeHuddle**, open **Settings**.
2. Choose **Organization**, and scroll to **GitHub repositories**.
3. Under **Repository**, pick the repository. If it's missing, check the app is installed on it and that your organization [approved the OAuth app](#org-approval).
4. Under **Team**, pick the team whose tickets the issues become.
5. Choose **Link**.
6. Read who will see the issues, then choose **Link repository and sync tickets**. People with access to the team's tickets can read the copied titles, issue numbers and links, including people who can't open a private repository on GitHub. Titles can reveal customer names or sensitive work. **Cancel** leaves it unlinked.

The saved link shows its team, ticket count and last sync. Open issues become the team's tickets, and later syncs pick up new issues and title changes. Closing an issue on GitHub leaves its ticket in place. Pull requests are left out. Sync runs right away, then every 10 minutes where `METEOR_AGENDA_ENABLED=true`. **Sync now** syncs on demand.

### Stop Syncing or Remove Details

1. **In TimeHuddle**, in **Settings → Organization → GitHub repositories**, choose **Unlink** on the link.
2. Check the repository, team and ticket count in the dialog, then choose:
   - **Unlink and keep ticket details** stops sync. Tickets keep their titles, GitHub links and time.
   - **Unlink and remove ticket details** stops sync, clears each ticket's synced title and GitHub link, and keeps its issue number and logged time. Some earlier copies can remain, such as Huddle post previews and approval-decision notifications.
   - **Cancel** keeps the link syncing.

### When Sync Pauses

Removing the app on GitHub, removing its access to the repository, or deleting the repository pauses sync. TimeHuddle shows **GitHub access removed** and notifies the organization's owners. Tickets and time stay. Restoring the app's access lets sync carry on.

A repository linked while public that later turns private pauses the same way and shows **Now private**, since the owner who linked it agreed to share a public one. Sync resumes once an organization owner who can read it on GitHub confirms the sharing warning again with **Review sharing**. An unlink that stops partway shows **Unlink not finished** and never syncs again. Unlinking again finishes it.

## Org Approval

**On GitHub**, an organization restricts OAuth apps by default, so its private repositories appear in TimeHuddle once an owner of the organization approves the app under its **Third-party access** settings. A member can request approval from GitHub.

## Setting Up a Deployment

Whoever runs the server does this once.

### Setting Up the OAuth App

Connect GitHub uses the same OAuth app as GitHub sign-in, and stores tokens encrypted with `REDMINE_ENCRYPTION_KEY`. A server where GitHub sign-in works and that key is set needs nothing more. Otherwise:

1. **On GitHub**, register an OAuth app under the organization that runs the server: **Settings → Developer settings → OAuth Apps**. Members see this app's name and owner when they authorize it.
2. **On GitHub**, enter `<ROOT_URL>/auth/github/callback` as the **Authorization callback URL**, using the backend's root URL. If GitHub offers **Expire user access tokens**, leave it on: TimeHuddle refreshes them. See [GitHub's OAuth registration steps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app).

   ![On GitHub: the OAuth app registration field labeled Authorization callback URL](images/github-connect/github-oauth-callback.png)

   _On GitHub._ Earlier registration screen from [GitHub Docs](https://github.com/github/docs/blob/d4a5b4f4e99ccd93c0bca420ae22680cfbaf7a81/assets/images/oauth-apps/oauth_apps_authorization_callback_url.png), © GitHub and contributors, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

3. **On the server**, set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, and `REDMINE_ENCRYPTION_KEY` if Redmine hasn't already set it, then restart the backend. Without the key, Connect fails when GitHub sends the member back.

Until both are set, the GitHub card in Settings says GitHub isn't set up, and everything else works.

### Setting Up the GitHub App

![On GitHub: New GitHub App, its name, webhook Active unticked, Issues set to Read-only, Create GitHub App, the App ID, and New key](images/github-connect/github-app-setup.gif)

1. **On GitHub**, in the settings of the organization that runs the server, open **Developer settings → GitHub Apps** and choose **New GitHub App**.
2. Give it a name no other GitHub App uses, for example **TimeHuddle Example Studio**, and enter the TimeHuddle address as **Homepage URL**.
3. Under **Webhook**, untick **Active**.
4. Open **Repository permissions** and set **Issues** to **Read-only**. **Metadata: Read-only** comes with it.
5. Choose **Create GitHub App**.
6. On the app's **General** page, note its **App ID**, and its slug: the last part of its public page, `github.com/apps/<slug>`.
7. Open **Credentials → Key pairs** and choose **New key**. GitHub downloads a `.pem` file. See [GitHub's key instructions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps#generating-private-keys).
8. **On the server**, set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the `.pem` file's contents, as is or base64-encoded on one line) and `GITHUB_APP_SLUG`, then restart the backend.

Until the ID and key are set, the GitHub repositories card says they aren't set up, and everything else works. To try it locally, a developer can register an app under their own GitHub account and install it on their own repositories.

## Reference

### What Members Grant

GitHub's `repo` scope, its only one that covers private repositories. It also covers code, which the GitHub card says up front. TimeHuddle calls only GitHub's issue, pull request, search, repository list and user APIs.

The token is encrypted with `REDMINE_ENCRYPTION_KEY`, the same as a Redmine key (see [redmine-integration.md](redmine-integration.md)), never reaches the browser, and is refreshed if GitHub gave it an expiry. Disconnecting revokes it at GitHub. A token GitHub stops accepting is marked rejected, stops being sent, and the card asks the member to connect again.

### Which Issues Show

A member picks the accounts and organizations to bring issues from (none picked means all of them). Before they type, the search bar lists open issues and pull requests assigned to them and updated in the last 8 days. Typing searches those accounts' repositories by words in the title, by `repo-123`, or by a pasted address.

### How It's Stored

Nothing is converted. A ticket that shows a GitHub issue is a TimeHuddle ticket carrying the issue's address (`github`, `linkIsIssue`); `timehuddle-223` is read from that address and shown beside the ticket's own ID. Starting a timer or adding a search result to My Board creates the ticket carrying that address in the selected team, or opens the one that already does. No existing ticket is rewritten and nothing is migrated.

A member who can't read that address, or hasn't connected, sees the ticket as a plain link. Time on it stays in TimeHuddle: Redmine is the only source time is sent to.

The connection lives in `github_links`, one row per member, separate from sign-in's `services.github`, which keeps no token.
