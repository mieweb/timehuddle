import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Ticket } from '../../../lib/api';
import { useOutsideIssue } from '../detail/useOutsideIssue';
import { LinkedIssueSection } from './LinkedIssueSection';

const api = vi.hoisted(() => ({
  githubWork: vi.fn(),
  outsideIssue: vi.fn(),
  writeOutside: vi.fn(),
}));
vi.mock('../../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/api')>()),
  ticketApi: api,
}));

const ticket = {
  id: 't1',
  github: '',
  description: null,
  linkedIssue: { source: 'redmine', id: '482' },
} as Ticket;
const link = (n: number) => ({
  url: 'https://github.com/acme/app/pull/' + n,
  label: 'acme/app#' + n,
  isPR: true,
});
const issue = (text: string) => ({
  kind: 'redmine',
  record: {
    ref: { server: 'redmine.example.org', key: '482' },
    title: 'Update the clock',
    body: { text },
    dates: { updated: '2026-12-29T10:00:00Z' },
    status: { native: 'Open' },
    assignees: [],
  },
  choices: { status: [] },
});

beforeEach(() => {
  vi.resetAllMocks();
  api.outsideIssue.mockResolvedValue(issue(link(1).url));
});
afterEach(cleanup);

describe('linked GitHub work', () => {
  it('replaces and clears links after editing the same Redmine issue without reloading', async () => {
    api.githubWork
      .mockResolvedValueOnce({ items: [link(1)] })
      .mockResolvedValueOnce({ items: [link(2)] })
      .mockResolvedValueOnce({ items: [] });
    const { result } = renderHook(() => useOutsideIssue(ticket.id, 'redmine:482', vi.fn()));
    await waitFor(() => expect(result.current.state.kind).toBe('loaded'));
    const section = () => (
      <LinkedIssueSection ticket={ticket} onChanged={vi.fn()} outside={result.current.state} />
    );
    const { rerender } = render(section());
    await screen.findByRole('link', { name: link(1).label });
    for (const text of [link(2).url, '']) {
      api.writeOutside.mockResolvedValueOnce({ ...issue(text), mismatches: [] });
      await act(async () => {
        await result.current.write({ body: text });
      });
      rerender(section());
      if (text) await screen.findByRole('link', { name: link(2).label });
      expect(screen.queryByRole('link', { name: link(1).label })).toBeNull();
    }
    await waitFor(() => expect(api.githubWork).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('link', { name: link(2).label })).toBeNull();
    expect(api.githubWork.mock.calls).toEqual([['t1'], ['t1'], ['t1']]);
  });

  it('ignores older answers and skips reloads for unrelated ticket edits', async () => {
    let finish!: (value: { items: ReturnType<typeof link>[] }) => void;
    api.githubWork
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ items: [link(2)] });
    const { result } = renderHook(() => useOutsideIssue(ticket.id, 'redmine:482', vi.fn()));
    await waitFor(() => expect(result.current.state.kind).toBe('loaded'));
    const section = (current: Ticket) => (
      <LinkedIssueSection ticket={current} onChanged={vi.fn()} outside={result.current.state} />
    );
    const { rerender } = render(section(ticket));
    const updated = { ...ticket, description: link(2).url };
    rerender(section(updated));
    await screen.findByRole('link', { name: link(2).label });
    rerender(section({ ...updated, title: 'Other title' }));
    await act(async () => finish({ items: [link(1)] }));
    expect(screen.queryByRole('link', { name: link(1).label })).toBeNull();
    expect(screen.getByRole('link', { name: link(2).label })).toBeTruthy();
    expect(api.githubWork).toHaveBeenCalledTimes(2);
  });
});
