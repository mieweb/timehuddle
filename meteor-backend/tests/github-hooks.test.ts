/** What GitHub's definition can't say as config (#873). */
import { describe, expect, it, vi } from 'vitest';

import {
  cleanOwners,
  githubHooks,
  isPicked,
  readQuery,
  searchScopes,
  toSlimIssue,
  withStatus,
} from '../server/sources/github-hooks';

describe('reading the search text', () => {
  it('takes an address, an ID, or words', () => {
    expect(readQuery('https://github.com/acme/pulse/pull/12')).toEqual({
      container: 'acme/pulse',
      number: '12',
    });
    expect(readQuery('pulse-223')).toEqual({ repo: 'pulse', number: '223' });
    expect(readQuery('printer jams')).toEqual({ words: 'printer jams' });
  });

  it('asks nothing for a bare number, a name, or too little', () => {
    for (const query of ['223', '#223', '@ada', 'ab', 'https://example.com/x']) {
      expect(readQuery(query)).toBeNull();
    }
  });

  it('reads owner/repo-123 and owner/repo#123 as an address', () => {
    for (const query of ['mieweb/ui-870', 'mieweb/ui#870']) {
      expect(readQuery(query)).toEqual({ container: 'mieweb/ui', number: '870' });
    }
    expect(readQuery('acme/my-repo-12')).toEqual({ container: 'acme/my-repo', number: '12' });
  });

  it('refuses a repo made only of dots, which would climb out of the path', () => {
    for (const query of ['acme/..-1', 'acme/.#1', '..-1', '...-1']) {
      expect(readQuery(query)).toBeNull();
    }
  });
});

describe('finding an issue by repo and number', () => {
  const issue = (owner: string, repo: string, number: number) => ({
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/${owner}/${repo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${owner}/${repo}`,
  });

  /** A GitHub that has `exists` and answers 404 (null, as the driver does) for any other issue. */
  const github = (repos: object[], exists: Record<string, object>) => {
    const asked: string[] = [];
    const request = vi.fn(async (path: string) => {
      asked.push(path);
      if (path === '/user') return { login: 'me' };
      if (path.startsWith('/user/repos')) return repos;
      return exists[path] ?? null;
    });
    return { request, asked };
  };

  it('asks a typed address directly, like a pasted link', async () => {
    const { request, asked } = github([], {
      '/repos/mieweb/ui/issues/870': issue('mieweb', 'ui', 870),
    });
    const found = await githubHooks.githubSearch('mieweb/ui-870', {
      request,
      userId: 'u-address',
      owners: null,
    });
    expect(found.map((each) => each.ref)).toEqual(['ui-870']);
    expect(asked).toEqual(['/repos/mieweb/ui/issues/870']);
  });

  it('looks among the member’s repos first', async () => {
    const { request, asked } = github(
      [{ name: 'ui', full_name: 'me/ui', owner: { login: 'me' } }],
      { '/repos/me/ui/issues/5': issue('me', 'ui', 5) },
    );
    const found = await githubHooks.githubSearch('ui-5', {
      request,
      userId: 'u-own',
      owners: ['me', 'mieweb'],
    });
    expect(found.map((each) => each.ref)).toEqual(['ui-5']);
    expect(asked.filter((path) => path.startsWith('/repos/'))).toEqual(['/repos/me/ui/issues/5']);
  });

  it('tries each picked account when no reachable repo has the name, labelling by owner', async () => {
    const { request, asked } = github(
      [{ name: 'other', full_name: 'mieweb/other', owner: { login: 'mieweb' } }],
      { '/repos/mieweb/ui/issues/870': issue('mieweb', 'ui', 870) },
    );
    const found = await githubHooks.githubSearch('ui-870', {
      request,
      userId: 'u-picked',
      owners: ['me', 'mieweb'],
    });
    expect(asked.filter((path) => path.startsWith('/repos/'))).toEqual([
      '/repos/me/ui/issues/870',
      '/repos/mieweb/ui/issues/870',
    ]);
    expect(found.map((each) => each.ref)).toEqual(['mieweb/ui-870']);
  });

  it('with none picked, tries each account in the member’s list, at most 12', async () => {
    const repos = Array.from({ length: 20 }, (_, n) => ({
      name: 'x',
      full_name: `org${n}/x`,
      owner: { login: `org${n}` },
    }));
    const { request, asked } = github(repos, {});
    const found = await githubHooks.githubSearch('ui-1', {
      request,
      userId: 'u-many',
      owners: null,
    });
    expect(found).toEqual([]);
    const tried = asked.filter((path) => path.startsWith('/repos/'));
    expect(tried).toHaveLength(12);
    expect(tried[0]).toBe('/repos/me/ui/issues/1');
  });

  it('finds nothing, without failing, where GitHub answers 404', async () => {
    const { request } = github([], {});
    await expect(
      githubHooks.githubSearch('acme/gone-3', { request, userId: 'u-404', owners: null }),
    ).resolves.toEqual([]);
  });

  it('reports a failure only when every repo tried failed', async () => {
    const limited = Object.assign(new Error('rate limited'), { rateLimited: true });
    const repos = [{ name: 'other', full_name: 'acme/other', owner: { login: 'acme' } }];
    const allFail = vi.fn(async (path: string) => {
      if (path === '/user') return { login: 'me' };
      if (path.startsWith('/user/repos')) return repos;
      throw limited;
    });
    await expect(
      githubHooks.githubSearch('ui-2', { request: allFail, userId: 'u-fail', owners: null }),
    ).rejects.toBe(limited);

    const oneFails = vi.fn(async (path: string) => {
      if (path === '/user') return { login: 'me' };
      if (path.startsWith('/user/repos')) return repos;
      if (path === '/repos/me/ui/issues/2') throw limited;
      return issue('acme', 'ui', 2);
    });
    const found = await githubHooks.githubSearch('ui-2', {
      request: oneFails,
      userId: 'u-partial',
      owners: null,
    });
    expect(found.map((each) => each.ref)).toEqual(['acme/ui-2']);
  });
});

describe('where a search looks', () => {
  it('is the member and who owns their repos, even an org they only collaborate in', () => {
    const repos = [
      { owner: { login: 'acme' } },
      { owner: { login: 'ada' } },
      { owner: { login: 'acme' } },
    ];
    expect(searchScopes('ada', repos)).toEqual(['user:ada', 'user:acme']);
  });
});

describe('a search result', () => {
  it('carries no body, and says when it is a pull request', () => {
    const slim = toSlimIssue({
      number: 7,
      title: 'Fix it',
      body: 'SECRET',
      html_url: 'https://github.com/acme/pulse/pull/7',
      repository_url: 'https://api.github.com/repos/acme/pulse',
      pull_request: {},
    });
    expect(slim).toMatchObject({ id: 7, ref: 'pulse-7', pull: true, subject: 'Fix it' });
    expect(JSON.stringify(slim)).not.toContain('SECRET');
  });
});

describe('an issue as the engine reads it', () => {
  it('has its state as a status, with both moves', () => {
    const issue = withStatus({ state: 'open', pull_request: {} });
    expect(issue.status).toEqual({ id: 'open', name: 'open' });
    expect(issue.allowed_statuses).toHaveLength(2);
    expect(issue.kind.name).toBe('Pull request');
  });
});

describe('writing back', () => {
  const raw = { url: 'https://api.github.com/repos/acme/pulse/issues/7' };

  it('sends only what changed, to the issue', async () => {
    const request = vi.fn(async () => ({ state: 'closed' }));
    const result = await githubHooks.githubWrite({ raw, edits: { status: 'closed' } }, { request });
    expect(request).toHaveBeenCalledWith('/repos/acme/pulse/issues/7', {
      method: 'PATCH',
      body: { state: 'closed' },
    });
    expect(result.mismatches).toEqual([]);
  });

  it('says what GitHub stored differently', async () => {
    const request = vi.fn(async () => ({ state: 'open', title: 'trimmed' }));
    const result = await githubHooks.githubWrite({ raw, edits: { title: 'sent' } }, { request });
    expect(result.mismatches).toEqual(['title']);
  });

  it('refuses a status GitHub has no such state for', async () => {
    await expect(
      githubHooks.githubWrite({ raw, edits: { status: 'done' } }, { request: vi.fn() }),
    ).rejects.toMatchObject({ code: 'bad-request' });
  });
});

describe('assigned to me, before anything is typed', () => {
  const NOW = Date.parse('2026-11-06T12:00:00Z');
  const issue = (number: number, owner: string) => ({
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/${owner}/repo/issues/${number}`,
    repository: { name: 'repo', owner: { login: owner } },
  });

  it('asks only for open ones touched in the last 8 days, newest first', async () => {
    const request = vi.fn().mockResolvedValue([]);
    await githubHooks.githubAssigned({ request, owners: null }, { now: NOW });
    const params = new URL(`https://api.github.com${request.mock.calls[0][0]}`).searchParams;
    expect(params.get('filter')).toBe('assigned');
    expect(params.get('state')).toBe('open');
    expect(params.get('sort')).toBe('updated');
    expect(Date.parse(params.get('since')!)).toBe(NOW - 8 * 24 * 60 * 60 * 1000);
  });

  it('keeps only the accounts the member picked, whatever their case', async () => {
    const request = vi
      .fn()
      .mockResolvedValue([issue(1, 'SarkarShubhdeep'), issue(2, 'mieweb'), issue(3, 'other')]);
    const all = await githubHooks.githubAssigned({ request, owners: null }, { now: NOW });
    expect(all.map((each) => each.id)).toEqual([1, 2, 3]);
    const mine = await githubHooks.githubAssigned(
      { request, owners: ['sarkarshubhdeep'] },
      { now: NOW },
    );
    expect(mine.map((each) => each.id)).toEqual([1]);
  });
});

describe('the accounts a member picks', () => {
  it('means every account when none is picked', () => {
    expect(isPicked(null, 'mieweb')).toBe(true);
    expect(isPicked([], 'mieweb')).toBe(true);
    expect(isPicked(['MIEWeb'], 'mieweb')).toBe(true);
    expect(isPicked(['mieweb'], 'other')).toBe(false);
  });

  it('narrows where a word search looks', () => {
    const repos = [{ owner: { login: 'mieweb' } }, { owner: { login: 'other' } }];
    expect(searchScopes('me', repos, ['me', 'mieweb'])).toEqual(['user:me', 'user:mieweb']);
  });

  it('searches nothing when no picked account is reachable any more', async () => {
    const asked: string[] = [];
    const request = async (path: string) => {
      asked.push(path);
      if (path === '/user') return { login: 'me' };
      return path.startsWith('/user/repos') ? [{ owner: { login: 'other' } }] : { items: [] };
    };
    const found = await githubHooks.githubSearch('login page', {
      request,
      userId: 'u-gone',
      owners: ['mieweb'],
    });
    expect(found).toEqual([]);
    expect(asked.some((path) => path.startsWith('/search/'))).toBe(false);
  });

  it('stores logins only, each once, and none as all', () => {
    expect(cleanOwners(['mieweb', 'mieweb', 'me'])).toEqual(['mieweb', 'me']);
    expect(cleanOwners([])).toBeNull();
    expect(cleanOwners(null)).toBeNull();
    expect(() => cleanOwners(['user:evil'])).toThrow();
    expect(() => cleanOwners('mieweb')).toThrow();
  });
});
