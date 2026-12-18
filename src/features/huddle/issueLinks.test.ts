import { describe, expect, it } from 'vitest';

import { issueLinkOf, issueLinksIn, replaceIssueLinks } from './issueLinks';

const servers = [
  { host: 'redmine.example.com', prefix: 'PM', type: 'redmine' as const },
  { host: 'old.example.com', prefix: 'OLD' },
];
const GH = 'https://github.com/mieweb/timehuddle/issues/971';
const RM = 'https://redmine.example.com/issues/223';

const urls = (text: string) => issueLinksIn(text, servers).map((link) => link.url);

describe('issueLinkOf (#971)', () => {
  it('names GitHub issues and pull requests, with or without https://', () => {
    expect(issueLinkOf(GH)).toEqual({ kind: 'github', url: GH });
    expect(issueLinkOf('github.com/mieweb/pulse/pull/9')).toEqual({
      kind: 'github',
      url: 'https://github.com/mieweb/pulse/pull/9',
    });
  });

  it("names issues on the org's Redmine servers only", () => {
    expect(issueLinkOf(RM, servers)).toEqual({ kind: 'redmine', url: RM });
    // A server saved before types existed is Redmine.
    expect(issueLinkOf('https://old.example.com/redmine/issues/9/', servers)?.kind).toBe('redmine');
    expect(issueLinkOf('https://other.example.com/issues/223', servers)).toBeNull();
    expect(issueLinkOf(RM, [])).toBeNull();
    expect(issueLinkOf('https://redmine.example.com/projects/pm', servers)).toBeNull();
    expect(issueLinkOf('https://github.com/mieweb/timehuddle')).toBeNull();
  });
});

describe('issueLinksIn (#971)', () => {
  it('finds bare addresses, typed or pasted, among words', () => {
    expect(urls(`Working on ${GH} and ${RM}.`)).toEqual([GH, RM]);
    expect(urls(`(see ${GH})`)).toEqual([GH]);
    expect(urls(`see ${GH}, then lunch`)).toEqual([GH]);
    expect(urls('github.com/mieweb/timehuddle/issues/1')).toEqual([
      'https://github.com/mieweb/timehuddle/issues/1',
    ]);
  });

  it('finds each of several links run together, keeping what is between them', () => {
    const second = 'https://github.com/mieweb/timehuddle/issues/2';
    expect(urls(`${GH},${second}`)).toEqual([GH, second]);
    expect(urls(`${GH}${RM}`)).toEqual([GH, RM]);
    const text = `${GH},${second}`;
    const out = replaceIssueLinks(text, issueLinksIn(text, servers), (link) =>
      link.url === GH ? '[A](/app/tickets/1)' : '[B](/app/tickets/2)',
    );
    expect(out).toBe('[A](/app/tickets/1),[B](/app/tickets/2)');
  });

  it('leaves links, autolinks and code as they are', () => {
    expect(urls(`[the bug](${GH})`)).toEqual([]);
    expect(urls(`[${GH}](${GH})`)).toEqual([]);
    expect(urls(`<${GH}>`)).toEqual([]);
    expect(urls(`\`${GH}\``)).toEqual([]);
    expect(urls(`\`\`\`\n${RM}\n\`\`\``)).toEqual([]);
  });

  it('skips addresses that name no issue', () => {
    expect(urls('notgithub.com/mieweb/timehuddle/issues/1')).toEqual([]);
    expect(urls('https://example.com/page https://github.com/mieweb')).toEqual([]);
  });
});

describe('replaceIssueLinks', () => {
  it('replaces each address, keeping one with no replacement', () => {
    const text = `a ${GH} b ${RM} c`;
    const out = replaceIssueLinks(text, issueLinksIn(text, servers), (link) =>
      link.kind === 'github' ? '[X](/app/tickets/1)' : null,
    );
    expect(out).toBe(`a [X](/app/tickets/1) b ${RM} c`);
  });
});
