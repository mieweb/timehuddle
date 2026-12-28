# Connect GitHub

Connect your GitHub account to search issues and pull requests you can already access. To copy a repository's open issues into a team's tickets, follow [Linking Repositories to Teams](#linking-repositories-to-teams). The TimeHuddle screenshots below use example accounts, a repository, and a team.

## Connect Your Account

1. Open **Settings → Sources**. On the **GitHub** card, read the access notice and choose **Connect GitHub**. GitHub will ask you to authorize TimeHuddle with the `repo` scope, which also covers code in private repositories.

   ![GitHub card in Settings showing the access notice and Connect GitHub button](images/github-connect/member-connect.png)

2. After approving on GitHub, return to **Settings → Sources**. Check the account shown under **Connected**. Under **Bring issues from**, select the accounts or organizations you want to search, or leave the field empty to include all available accounts. This personal connection also lets an organization owner prove they can read a repository before linking it to a team.

   ![Connected as river-demo with example-studio selected under Bring issues from](images/github-connect/member-accounts.png)

## Setting Up a Deployment

Connect GitHub uses the OAuth app GitHub sign-in uses, and stores tokens encrypted with `REDMINE_ENCRYPTION_KEY`. A deployment with sign-in working and that key set needs nothing more. Otherwise, once per deployment:

1. Register an OAuth app under the org that runs the deployment: **Settings → Developer settings → OAuth Apps**. Members see this app's name and owner on GitHub's approval page.
2. Enter `<ROOT_URL>/auth/github/callback` in **Authorization callback URL**, using your backend's root URL. If GitHub offers **Expire user access tokens**, leave it on. TimeHuddle refreshes expiring tokens. [GitHub's OAuth registration steps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

   ![GitHub OAuth application registration field labeled Authorization callback URL](images/github-connect/github-oauth-callback.png)

   Earlier GitHub OAuth registration screen from [GitHub Docs](https://github.com/github/docs/blob/d4a5b4f4e99ccd93c0bca420ae22680cfbaf7a81/assets/images/oauth-apps/oauth_apps_authorization_callback_url.png), © GitHub and contributors, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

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

The server operator first [configures the GitHub App](#setting-up-the-github-app) once for the deployment. Two people may handle the following steps.

1. **GitHub repository owner.** Open the TimeHuddle GitHub App installation page. An owner of the TimeHuddle organization can find **Install the GitHub App** in **Settings → Organization → GitHub repositories**. On GitHub, choose **Only select repositories**, pick the repository you want to share, review the permissions, and install the app. This makes the repository available in TimeHuddle.

   ![GitHub installation screen with All repositories selected and Only select repositories directly below it](images/github-connect/github-repository-access.png)

   GitHub installation screenshot cropped from [GitHub Docs](https://github.com/github/docs/blob/b3a858be45737e5719e0425c442b18f502f77297/assets/images/github-apps/install-app.png), © GitHub and contributors, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

2. **Owner of the TimeHuddle organization that contains the team.** [Connect your account](#connect-your-account) and verify that your connection can read the repository. In **Settings → Organization → GitHub repositories**, choose the **Repository** and **Team**, then select **Link**. If the repository is missing, check both the app installation and your organization's [OAuth approval](#org-approval).

   ![GitHub repositories settings with example-studio/website and the Design team selected](images/github-connect/team-repository-picker.png)

3. **Review who will see the issues.** The confirmation names the repository and team. People with access to the team's TimeHuddle tickets can read the copied titles, issue numbers, and links, including people who cannot open the private repository on GitHub. Titles can reveal customer names or sensitive work. Choose **Link repository and sync tickets** to start sharing, or **Cancel** to leave it unlinked.

   ![Private repository confirmation for example-studio/website showing what the Design team will see](images/github-connect/team-confirm-link.png)

4. **Check the saved link.** The card shows the destination team, ticket count, and last sync. Open issues become team tickets, and subsequent syncs pick up new issues and title changes. Closing an issue on GitHub leaves its TimeHuddle ticket in place. Pull requests are excluded. Sync runs immediately, then every 10 minutes on deployments with `METEOR_AGENDA_ENABLED=true`. Choose **Sync now** for a manual refresh.

   ![Saved repository link showing its team, ticket count, last sync, and Sync now and Unlink actions](images/github-connect/team-linked-repository.png)

### Stop Syncing or Remove Details

In **Settings → Organization → GitHub repositories**, select **Unlink** on the saved link. Check the repository, destination team, and ticket count in the dialog.

- **Unlink and keep ticket details** stops sync. Existing tickets keep their titles, GitHub links, and time records.
- **Unlink and remove ticket details** stops sync, clears the synced title and GitHub link from the linked ticket, and preserves its issue number and logged time. Some historical copies can remain, including Huddle post-preview and approval-decision notifications.
- **Cancel** keeps the link and continues syncing.

![Unlink dialog showing the affected team and ticket count and the choices to keep or remove details](images/github-connect/team-unlink-options.png)

Removing the app on GitHub, removing its access to the repository, or deleting the repository pauses sync. TimeHuddle shows **GitHub access removed** and notifies the organization's owners. Existing tickets and time remain. Restoring app access lets sync resume.

A repository linked while public that later becomes private pauses the same way, showing **Now private**, since the owner who linked it agreed to share a public one. Sync resumes once an organization owner who can read it on GitHub confirms the sharing warning again (**Review sharing**). An unlink that stops partway shows **Unlink not finished** and never syncs again; unlinking again finishes it.

### Setting Up the GitHub App

Once per deployment:

1. Register a GitHub App under the org that runs the deployment: **Settings → Developer settings → GitHub Apps → New GitHub App**. Turn webhooks off.
2. Give it **Issues: Read-only** under repository permissions. **Metadata: Read-only** is added with it.
3. Open the registered app, then **Credentials → Key pairs → New key**. GitHub downloads a PEM file for the backend. Note the app's ID and its slug (the last part of its public page, `github.com/apps/<slug>`). [GitHub's key-generation instructions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps#generating-private-keys)

   ![GitHub App credentials with Key pairs selected and the New key button visible](images/github-connect/github-new-key.png)

   GitHub credentials screenshot cropped and resized from [GitHub Docs](https://github.com/github/docs/blob/b3a858be45737e5719e0425c442b18f502f77297/assets/images/github-apps/github-apps-private-key-fingerprint-new.png), © GitHub and contributors, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

4. Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the `.pem` file's contents, as is or base64-encoded on one line) and `GITHUB_APP_SLUG` in the backend's environment, and restart it.

Until the ID and key are set, the card says GitHub repositories aren't set up, and everything else works. A developer can register an app under their own GitHub account and install it on their own repositories to try this locally.
