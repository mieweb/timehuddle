/**
 * GitHub issues and pull requests. A member connects in one click, with their
 * own OAuth token (Connect GitHub in Settings → Sources), so nothing is
 * registered per org. Only GitHub's own server, so no address to configure.
 */
import { defineSource, hook, matchIssueUrl, showId } from '../core.js';

export const github = defineSource({
  kind: 'github',
  label: 'GitHub',
  connect: {
    auth: 'bearer',
    oauth: true,
  },
  id: {
    hosts: ['github.com', 'www.github.com'],
    // `/mieweb/timehuddle/issues/223`, or `/pull/554`, with anything after it.
    match: /^\/(?<container>[^/?#]+\/[^/?#]+)\/(?:issues|pull)\/(?<key>\d+)/,
    show: '{repo}-{key}',
  },
  api: {
    base: 'https://api.github.com',
    issue: '/repos/{container}/issues/{key}',
    paging: 'link-header',
  },
  fields: {
    title: { path: 'title', edit: true },
    body: { path: 'body', format: 'markdown', edit: true },
    // GitHub's state as a named status, with its two moves (`withStatus`).
    status: {
      path: 'status',
      name: 'name',
      allowed: 'allowed_statuses',
      edit: 'allowed',
      closedWhen: { equals: 'closed' },
    },
    type: { path: 'kind', name: 'name' },
    assignees: { path: 'assignees', name: 'login' },
    reporter: { path: 'user', name: 'login' },
    labels: { path: 'labels', name: 'name', color: 'color' },
    milestone: { path: 'milestone', name: 'title' },
    dates: { created: 'created_at', updated: 'updated_at', closed: 'closed_at' },
    conversation: { from: hook('githubConversation') },
  },
  can: {
    search: hook('githubSearch'),
    assigned: hook('githubAssigned'),
    write: hook('githubWrite'),
  },
});

// Scope aliases to the owner too. Another owner's timehuddle isn't TH.
const REPO_CODES = new Map([['mieweb/timehuddle', 'TH']]);

/** The same display details for a team's ticket and a direct GitHub link. */
export function githubTicketChip(url, destination) {
  const item = matchIssueUrl(github, url);
  if (!item?.container) return null;
  const parsed = new URL(url);
  const [, , , type, number] = parsed.pathname.split('/');
  // A ticket keeps the source's existing ID rules, even for a .patch URL.
  // Only hide a direct URL when it points to the issue or PR on the web.
  if (
    destination === 'direct' &&
    (!['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      number !== item.key)
  ) {
    return null;
  }
  const code = REPO_CODES.get(item.container.toLowerCase()) ?? item.container.split('/')[1];
  const kind = type === 'pull' ? 'pr' : 'issue';
  return { ref: showId(github, item), kind, code, key: item.key };
}

/** Issues and pull requests share a repository's numbering, regardless of link spelling. */
export function githubWorkKey(url) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return null;
  const ref = matchIssueUrl(github, url);
  if (!ref?.container) return null;
  return `${ref.container.toLowerCase()}#${ref.key.replace(/^0+(?=\d)/, '')}`;
}
