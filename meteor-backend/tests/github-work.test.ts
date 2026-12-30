import { beforeEach, describe, expect, it, vi } from 'vitest';

import { linkedGithubWork, redmineDescriptions } from '../server/github-work';

const { findAccount, listIssues, deploymentUrl } = vi.hoisted(() => ({
  deploymentUrl: vi.fn(),
  findAccount: vi.fn(),
  listIssues: vi.fn(),
}));
vi.mock('../server/redmine-account', () => ({ findRedmineAccount: findAccount }));
vi.mock(import('../server/redmine-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  optionalRedmineBaseUrl: deploymentUrl,
  listIssuesByIds: listIssues,
}));
vi.mock('../server/collections', () => ({ GithubLinks: { findOneAsync: async () => null } }));
vi.mock('../server/github-client', () => ({
  sendToGithub: async () => ({}),
  readGithubAnswer: async () => ({ state: 'open', pull_request: {} }),
}));

const custom = { baseUrl: 'https://custom.example.org/redmine' };
const url = 'https://github.com/o/r/pull/5';

beforeEach(() => {
  deploymentUrl.mockReset().mockReturnValue('https://deployment.example.org');
  findAccount.mockReset().mockResolvedValue(custom);
  listIssues.mockReset().mockResolvedValue([{ id: 42, description: url }]);
});

describe('Redmine hosts for linked GitHub work', () => {
  it('resolves an omitted host on a custom account even for a single timer post', async () => {
    const descriptions = await redmineDescriptions('member', [{ id: '42' }], { timeoutMs: 3000 });
    expect(descriptions.get('42')).toBe(url);
    expect(listIssues).toHaveBeenCalledExactlyOnceWith(custom, ['42'], { timeoutMs: 3000 });
  });

  it('reads direct issues from the account and keeps same-number issues on other hosts separate', async () => {
    const work = await linkedGithubWork('member', [
      { key: 'redmine:42', redmineIssue: { id: '42' } },
      { key: 'huddle:a', redmineIssue: { id: '42', host: null } },
      { key: 'huddle:b', redmineIssue: { id: '42', host: 'custom.example.org' } },
      { key: 'huddle:c', redmineIssue: { id: '42', host: 'other.example.org' } },
      { key: 'huddle:d', redmineIssue: { id: '43', host: null } },
    ]);
    expect(listIssues).toHaveBeenCalledExactlyOnceWith(custom, ['42'], { timeoutMs: undefined });
    const expected = [{ url, label: 'o/r#5', isPR: true }];
    expect(work.get('redmine:42')).toEqual(expected);
    expect(work.get('huddle:b')).toEqual(expected);
    for (const key of ['huddle:a', 'huddle:c', 'huddle:d']) expect(work.get(key)).toEqual([]);
  });

  it.each([
    ['https://example.org/redmine-a', 'https://example.org/redmine-b'],
    ['http://localhost:3001', 'http://localhost:3002'],
    ['https://example.org', 'http://example.org'],
  ])('keeps a team link on %s out of an account on %s', async (deployment, baseUrl) => {
    deploymentUrl.mockReturnValue(deployment);
    findAccount.mockResolvedValue({ baseUrl });
    const issue = { id: '42', host: null };
    expect(await redmineDescriptions('member', [issue])).toEqual(new Map());
    expect(listIssues).not.toHaveBeenCalled();

    const work = await linkedGithubWork('member', [
      { key: 'huddle:a', redmineIssue: issue },
      { key: 'redmine:42', redmineIssue: { id: '42' } },
      { key: 'huddle:b', redmineIssue: { id: '42', host: new URL(baseUrl).hostname } },
    ]);
    expect(work.get('huddle:a')).toEqual([]);
    expect(work.get('redmine:42')).toEqual([{ url, label: 'o/r#5', isPR: true }]);
    expect(work.get('huddle:b')).toEqual(work.get('redmine:42'));
    expect(listIssues).toHaveBeenCalledTimes(1);
  });

  it('matches equivalent deployment URLs including the base path', async () => {
    deploymentUrl.mockReturnValue('https://EXAMPLE.org:443/redmine/');
    findAccount.mockResolvedValue({ baseUrl: 'https://example.org/redmine' });
    expect((await redmineDescriptions('member', [{ id: '42', host: null }])).get('42')).toBe(url);
  });

  it('accepts a team link with no explicit server on the deployment account only', async () => {
    const issue = { id: '42', host: null };
    expect(await redmineDescriptions('member', [issue])).toEqual(new Map());
    expect(listIssues).not.toHaveBeenCalled();
    findAccount.mockResolvedValue({ baseUrl: 'https://deployment.example.org' });
    expect((await redmineDescriptions('member', [issue])).get('42')).toBe(url);
  });
});
