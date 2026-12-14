/**
 * Asking GitHub as TimeHuddle's GitHub App (#939), for repositories linked to a
 * team. A member's own connection (github-client.js) reads as that member; this
 * reads as the app, only what an installation was given.
 *
 * Set up with `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_APP_SLUG`
 * (see docs/github-connect.md). Installation tokens last an hour; each is kept
 * in memory, narrowed to one repository, until shortly before it runs out.
 */
import { appJwt, installUrlFor, installationShutOut, privateKeyFrom } from './github-app-core';
import { readGithubAnswer, sendToGithub } from './github-client';

const TOKEN_EARLY_MS = 5 * 60 * 1000;
const tokens = new Map();

/** Whether this deployment has a GitHub App to link repositories with. */
export const githubAppConfigured = () =>
  Boolean(process.env.GITHUB_APP_ID && privateKeyFrom(process.env.GITHUB_APP_PRIVATE_KEY));

/** Where a repo's owner installs the app, or null when its slug isn't set. */
export const githubAppInstallUrl = () => installUrlFor(process.env.GITHUB_APP_SLUG);

/** A request as the app itself, which can only see its installations. */
function asApp(path, options) {
  const jwt = appJwt({
    appId: process.env.GITHUB_APP_ID,
    key: privateKeyFrom(process.env.GITHUB_APP_PRIVATE_KEY),
  });
  return sendToGithub(path, jwt, options).then(readGithubAnswer);
}

/** The installation that has `fullName` (`owner/repo`), or null when the app isn't on it. */
export async function installationFor(fullName) {
  try {
    return await asApp(`/repos/${fullName}/installation`);
  } catch (err) {
    if (err?.status === 404 || err?.status === 301) return null;
    throw err;
  }
}

/**
 * An installation token, kept until shortly before it runs out. With `repoId`
 * it reads only that repository's issues; without, it only lists what the
 * installation was given. Throws an Error with `status` 404 when the
 * installation is gone, 422 when the repository was taken out of it.
 */
async function installationToken(installationId, repoId = null) {
  const key = `${installationId}:${repoId ?? '*'}`;
  const kept = tokens.get(key);
  if (kept && kept.expiresAt - Date.now() > TOKEN_EARLY_MS) return kept.token;
  const body = repoId
    ? { repository_ids: [repoId], permissions: { issues: 'read', metadata: 'read' } }
    : { permissions: { metadata: 'read' } };
  const answer = await asApp(`/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    body,
  });
  tokens.set(key, { token: answer.token, expiresAt: Date.parse(answer.expires_at) });
  return answer.token;
}

/**
 * GitHub's answer for `path`, read through installation `installationId` and
 * limited to repository `repoId`. A token GitHub stopped accepting is asked
 * for again once.
 */
export async function repoRequest({ installationId, repoId }, path) {
  let res = await sendToGithub(path, await installationToken(installationId, repoId));
  if (res.status === 401) {
    tokens.delete(`${installationId}:${repoId}`);
    res = await sendToGithub(path, await installationToken(installationId, repoId));
  }
  return readGithubAnswer(res);
}

/** The repositories one installation was given: `{ id, fullName, private }`. */
async function reposOf(installationId) {
  const repos = [];
  for (let page = 1; page <= 10; page += 1) {
    const token = await installationToken(installationId);
    const answer = await sendToGithub(
      `/installation/repositories?per_page=100&page=${page}`,
      token,
    ).then(readGithubAnswer);
    const batch = answer?.repositories ?? [];
    repos.push(
      ...batch.map((repo) => ({
        id: repo.id,
        fullName: repo.full_name,
        private: Boolean(repo.private),
      })),
    );
    if (batch.length < 100) break;
  }
  return repos;
}

/**
 * Every repository installed with the app: `{ id, fullName, private }`, across
 * installations. A suspended installation, or one GitHub shuts the app out of
 * while listing, offers nothing; it doesn't hide the others.
 */
export async function installedRepos({ maxInstallations = 100 } = {}) {
  const installations = (await asApp(`/app/installations?per_page=${maxInstallations}`)) ?? [];
  const lists = await Promise.all(
    installations
      .filter((installation) => !installation.suspended_at)
      .map((installation) =>
        reposOf(installation.id).catch((err) => {
          if (installationShutOut(err)) return [];
          throw err;
        }),
      ),
  );
  return lists.flat();
}
