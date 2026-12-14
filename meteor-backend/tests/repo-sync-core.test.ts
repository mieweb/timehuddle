/** Syncing a linked GitHub repository into a team's tickets (#939). */
import { describe, expect, it } from 'vitest';

import { openIssuesOf, planSync } from '../server/repo-sync-core';

const url = (n: number) => `https://github.com/acme/payroll/issues/${n}`;

describe('the issues a sync reads', () => {
  it('are open issues, not pull requests', () => {
    const items = [
      { number: 1, title: 'Fix export', state: 'open', html_url: url(1) },
      { number: 2, title: 'A PR', state: 'open', html_url: url(2), pull_request: {} },
      { number: 3, title: 'Done', state: 'closed', html_url: url(3) },
    ];
    expect(openIssuesOf(items)).toEqual([{ url: url(1), number: 1, title: 'Fix export' }]);
  });

  it('get a title even when GitHub has none', () => {
    const [issue] = openIssuesOf([{ number: 9, title: '  ', state: 'open', html_url: url(9) }]);
    expect(issue.title).toBe('GitHub issue #9');
  });
});

describe('what a sync changes', () => {
  const issues = [
    { url: url(1), number: 1, title: 'Fix export' },
    { url: url(2), number: 2, title: 'New title' },
    { url: url(3), number: 3, title: 'Brand new' },
  ];

  it('creates a ticket only for issues the team has none for', () => {
    const tickets = [
      { _id: 't1', github: url(1), title: 'Fix export', repoLinkId: 'L' },
      { _id: 't2', github: url(2), title: 'Old title', repoLinkId: 'L' },
    ];
    expect(planSync(issues, tickets, 'L').create.map((issue) => issue.number)).toEqual([3]);
  });

  it('takes over a ticket a member already added, instead of making a second', () => {
    const tickets = [{ _id: 'mine', github: url(1), title: 'Fix export' }];
    const plan = planSync(issues.slice(0, 1), tickets, 'L');
    expect(plan.create).toEqual([]);
    expect(plan.adopt).toEqual([{ ticketId: 'mine', url: url(1) }]);
  });

  it('follows a title changed on GitHub, and leaves an unchanged one alone', () => {
    const tickets = [
      { _id: 't1', github: url(1), title: 'Fix export', repoLinkId: 'L' },
      { _id: 't2', github: url(2), title: 'Old title', repoLinkId: 'L' },
    ];
    expect(planSync(issues.slice(0, 2), tickets, 'L').retitle).toEqual([
      { ticketId: 't2', title: 'New title' },
    ]);
  });

  it("leaves another link's ticket to it, even pointed at this link's issue", () => {
    const tickets = [{ _id: 'theirs', github: url(1), title: 'Old A title', repoLinkId: 'A' }];
    const plan = planSync(issues.slice(0, 1), tickets, 'B');
    expect(plan.create.map((issue) => issue.number)).toEqual([1]);
    expect(plan.adopt).toEqual([]);
    expect(plan.retitle).toEqual([]);
  });

  it('acts on the oldest when the team has two tickets for one issue', () => {
    const tickets = [
      { _id: 'oldest', github: url(1), title: 'Stale' },
      { _id: 'newer', github: url(1), title: 'Stale' },
    ];
    const plan = planSync(issues.slice(0, 1), tickets, 'L');
    expect(plan.adopt).toEqual([{ ticketId: 'oldest', url: url(1) }]);
    expect(plan.retitle).toEqual([{ ticketId: 'oldest', title: 'Fix export' }]);
  });
});
