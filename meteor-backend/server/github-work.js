/**
 * A ticket's linked GitHub work, still open (#981): the pull requests and
 * issues its TimeHuddle description and its Redmine issue's description link
 * to, less those GitHub says are closed.
 *
 * Only the links are read out of a Redmine description; its text goes nowhere.
 * Each state is asked with the member's own GitHub token when they connected
 * GitHub, else of GitHub's public API, and kept for a few minutes so a busy
 * feed doesn't spend GitHub's rate limit. Everything here is best-effort: an
 * unreachable Redmine reads as no description, an unreadable state as open.
 */
import { GithubLinks } from './collections';
import { githubRequest, readGithubAnswer, sendToGithub } from './github-client';
import { githubStatePath, githubWork, openOnly } from './github-work-core';
import { findRedmineAccount } from './redmine-account';
import { listIssuesByIds, optionalRedmineBaseUrl } from './redmine-client';
import { hostOf } from './ticket-ids';

const STATE_TTL_MS = 10 * 60 * 1000;
const states = new Map();

/**
 * What GitHub says of an item: `{ state: 'open' | 'closed', isPR }`, or null
 * when it couldn't say.
 */
async function lookUp(userId, url, connected, timeoutMs) {
  const kept = states.get(url);
  if (kept && kept.expiresAt > Date.now()) return kept.found;
  const path = githubStatePath(url);
  if (!path) return null;
  try {
    const answer = connected
      ? await githubRequest(path, userId, { timeoutMs })
      : await readGithubAnswer(await sendToGithub(path, null, { timeoutMs }));
    const found = {
      state: answer?.state === 'closed' ? 'closed' : 'open',
      // A link's /pull/ or /issues/ path is only what someone typed; GitHub knows.
      isPR: Boolean(answer?.pull_request),
    };
    states.set(url, { found, expiresAt: Date.now() + STATE_TTL_MS });
    return found;
  } catch {
    // Not kept: a private repo, a rate limit or an outage may clear by the next look.
    return null;
  }
}

/** `items` less those GitHub says are closed, each marked a pull request as GitHub says. */
export async function openGithubWork(userId, items, { timeoutMs } = {}) {
  if (!items.length) return [];
  const connected = Boolean(await GithubLinks.findOneAsync({ userId }, { fields: { _id: 1 } }));
  const found = new Map(
    await Promise.all(
      items.map(async (item) => [item.url, await lookUp(userId, item.url, connected, timeoutMs)]),
    ),
  );
  const states = new Map(
    [...found].filter(([, each]) => each).map(([url, each]) => [url, each.state]),
  );
  return openOnly(items, states).map((item) => ({
    ...item,
    isPR: found.get(item.url)?.isPR ?? item.isPR,
  }));
}

/**
 * The descriptions of Redmine issues `issueIds`, by id, read with the member's
 * key. Issues on another server than the member's are skipped: `host` is the
 * issue's server, null for the deployment's own.
 * @param {{ id: string, host?: string | null }[]} issues
 */
export async function redmineDescriptions(userId, issues, { timeoutMs } = {}) {
  if (!issues.length) return new Map();
  const account = await findRedmineAccount(userId);
  if (!account) return new Map();
  const ownHost = hostOf(account.baseUrl);
  const defaultHost = hostOf(optionalRedmineBaseUrl());
  const ids = issues
    .filter((issue) => (issue.host ?? defaultHost) === ownHost)
    .map((issue) => String(issue.id));
  if (!ids.length) return new Map();
  try {
    const found = await listIssuesByIds(account, [...new Set(ids)], { timeoutMs });
    return new Map(found.map((issue) => [String(issue.id), issue.description ?? '']));
  } catch {
    return new Map();
  }
}

/**
 * Each ticket's open linked GitHub work, by key.
 * @param {string} userId
 * @param {{ key: string, description?: string | null, redmineIssue?: { id: string, host?: string | null } | null }[]} tickets
 * @param {{ timeoutMs?: number }} [options] a limit for each Redmine and GitHub request
 * @returns {Promise<Map<string, { url: string, label: string, isPR: boolean }[]>>}
 */
export async function linkedGithubWork(userId, tickets, { timeoutMs } = {}) {
  const descriptions = await redmineDescriptions(
    userId,
    tickets.map((ticket) => ticket.redmineIssue).filter(Boolean),
    { timeoutMs },
  );
  const linked = tickets.map((ticket) => [
    ticket.key,
    githubWork([
      ticket.description,
      ticket.redmineIssue ? descriptions.get(String(ticket.redmineIssue.id)) : null,
    ]),
  ]);
  // Each item is asked once, however many tickets link it.
  const all = [
    ...new Map(linked.flatMap(([, items]) => items.map((item) => [item.url, item]))).values(),
  ];
  const open = new Map(
    (await openGithubWork(userId, all, { timeoutMs })).map((item) => [item.url, item]),
  );
  return new Map(
    linked.map(([key, items]) => [
      key,
      items.filter((item) => open.has(item.url)).map((item) => open.get(item.url)),
    ]),
  );
}
