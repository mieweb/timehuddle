/**
 * Unit tests for github-work-core (server/github-work-core.js): finding a
 * ticket's linked GitHub work and keeping what is still open (#981).
 */
import { describe, it, expect } from 'vitest';

import { githubStatePath, githubWork, openOnly } from '../server/github-work-core';

const PR = 'https://github.com/mieweb/timehuddle/pull/981';
const ISSUE = 'https://github.com/mieweb/ui/issues/612';

describe('githubWork', () => {
  it('finds each pull request and issue once, across descriptions', () => {
    expect(githubWork([`PR: ${PR}.`, `${PR} and ${ISSUE}`, '', null])).toEqual([
      { url: PR, label: 'mieweb/timehuddle#981', isPR: true },
      { url: ISSUE, label: 'mieweb/ui#612', isPR: false },
    ]);
  });

  it('shows one control for the same number linked as both an issue and a pull request', () => {
    expect(githubWork([PR, 'https://github.com/MIEweb/TimeHuddle/issues/981', ISSUE])).toEqual([
      { url: PR, label: 'mieweb/timehuddle#981', isPR: true },
      { url: ISSUE, label: 'mieweb/ui#612', isPR: false },
    ]);
  });
});

describe('githubStatePath', () => {
  it('asks the issues endpoint for both pull requests and issues', () => {
    expect(githubStatePath(PR)).toBe('/repos/mieweb/timehuddle/issues/981');
    expect(githubStatePath(ISSUE)).toBe('/repos/mieweb/ui/issues/612');
  });

  it('refuses anything that is not one item', () => {
    expect(githubStatePath('https://github.com/mieweb/ui')).toBeNull();
    expect(githubStatePath(`${PR}/files`)).toBeNull();
  });
});

describe('openOnly', () => {
  it('drops closed items and keeps open and unknown ones', () => {
    const items = [{ url: PR }, { url: ISSUE }, { url: 'https://github.com/o/r/issues/1' }];
    const states = new Map([
      [PR, 'closed'],
      [ISSUE, 'open'],
    ]);
    expect(openOnly(items, states)).toEqual([
      { url: ISSUE },
      { url: 'https://github.com/o/r/issues/1' },
    ]);
  });
});
