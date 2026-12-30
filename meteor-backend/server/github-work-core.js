/**
 * The GitHub pull requests and issues a ticket's descriptions link to (#981):
 * found in its TimeHuddle description and its Redmine issue's, and narrowed to
 * the ones still open. Pure: no Meteor, no network, so it is unit-tested
 * directly (tests/github-work-core.test.ts).
 */
import { githubWorkKey } from '@timehuddle/ticket-sources';

const GITHUB_WORK = /https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/(\d+)/g;

/**
 * The GitHub pull requests and issues linked in a ticket's descriptions, each
 * once, in the order first linked: `{url, label: 'owner/repo#12', isPR}`.
 */
export function githubWork(texts) {
  const found = new Map();
  for (const match of texts.filter(Boolean).join('\n').matchAll(GITHUB_WORK)) {
    const url = `https://github.com/${match[1]}/${match[2]}/${match[3]}`;
    const key = githubWorkKey(url);
    if (key && !found.has(key))
      found.set(key, { url, label: `${match[1]}#${match[3]}`, isPR: match[2] === 'pull' });
  }
  return [...found.values()];
}

/**
 * Where GitHub's API answers for one item: a pull request is an issue there
 * too, so one path gives the state of either. Null for anything else.
 */
export function githubStatePath(url) {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(?:pull|issues)\/(\d+)$/.exec(url);
  return match ? `/repos/${match[1]}/${match[2]}/issues/${match[3]}` : null;
}

/**
 * The items still open. One whose state couldn't be read (`stateByUrl` has
 * nothing for it) stays: better listed than silently missing.
 * @param {{ url: string }[]} items
 * @param {Map<string, 'open' | 'closed'>} stateByUrl
 */
export function openOnly(items, stateByUrl) {
  return items.filter((item) => stateByUrl.get(item.url) !== 'closed');
}
