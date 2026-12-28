/**
 * GitHub and Redmine issue addresses in a post's text (#971). The composer
 * keeps an address as it was typed or pasted; when the post is sent, each one
 * becomes a link to the team's ticket carrying it — drawn as the ticket's chip
 * (`timehuddle-334: …`, `PM-223: …`). Nothing is converted: the ticket carries
 * the address. See `useIssueLinkTickets` for the sending side.
 */
import type { SourcePrefix } from '@lib/api';

import { isGithubIssueUrl } from '../tickets/githubIssue';

export type IssueLink = { kind: 'github' | 'redmine'; url: string };

/** An issue address found in text, with where it sits. */
export interface FoundIssueLink extends IssueLink {
  start: number;
  end: number;
}

const REDMINE_ISSUE_PATH = /\/issues\/[1-9]\d*\/?$/;

/**
 * Bare addresses: `https://…`, or `github.com/…` typed without a scheme. Not
 * one that is already a link's target or label (`](`, `[`) or an autolink
 * (`<`), and a bare `github.com/` only as a word of its own (not
 * `notgithub.com/`). One ends where another begins, so links run
 * together (`…/issues/1,https://…/issues/2`) are each found.
 */
const BARE_URL =
  /(?:(?<![/([<])https?:\/\/|(?<![\w./([<])(?:www\.)?github\.com\/)(?:(?!https?:\/\/)[^\s<>()[\]])+/gi;

/** Code spans and fenced blocks: their text is shown as typed, so it is left alone. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** Punctuation that ends a sentence rather than the address (`see …/issues/9.`). */
const TRAILING = /[.,;:!?'"]+$/;

/** The issue `url` names, by the org's Redmine `servers`, or null. */
export function issueLinkOf(url: string, servers: readonly SourcePrefix[] = []): IssueLink | null {
  if (isGithubIssueUrl(url)) {
    return { kind: 'github', url: /^https?:\/\//i.test(url) ? url : `https://${url}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const onRedmine = servers.some(
    (server) => server.host === host && (server.type ?? 'redmine') === 'redmine',
  );
  return onRedmine && REDMINE_ISSUE_PATH.test(parsed.pathname) ? { kind: 'redmine', url } : null;
}

/** The bare issue addresses in `text`, in order. */
export function issueLinksIn(
  text: string,
  servers: readonly SourcePrefix[] = [],
): FoundIssueLink[] {
  const code = [...text.matchAll(CODE)].map((m) => [m.index, m.index + m[0].length] as const);
  const inCode = (at: number) => code.some(([from, to]) => at >= from && at < to);
  const found: FoundIssueLink[] = [];
  for (const match of text.matchAll(BARE_URL)) {
    if (inCode(match.index)) continue;
    const raw = match[0].replace(TRAILING, '');
    const issue = issueLinkOf(raw, servers);
    if (issue) found.push({ ...issue, start: match.index, end: match.index + raw.length });
  }
  return found;
}

/**
 * `text` with each found address replaced by `replacement(link)`; a null
 * replacement keeps the address as it was.
 */
export function replaceIssueLinks(
  text: string,
  links: readonly FoundIssueLink[],
  replacement: (link: FoundIssueLink) => string | null,
): string {
  let out = '';
  let at = 0;
  for (const link of links) {
    out += text.slice(at, link.start) + (replacement(link) ?? text.slice(link.start, link.end));
    at = link.end;
  }
  return out + text.slice(at);
}
