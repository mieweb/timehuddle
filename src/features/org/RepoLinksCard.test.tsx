import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { repoLinksApi } from '../../lib/api';
import { RepoLinksCard } from './RepoLinksCard';

vi.mock('../../lib/api', () => ({
  ApiError: class ApiError extends Error {},
  repoLinksApi: { list: vi.fn(), available: vi.fn(), create: vi.fn(), syncNow: vi.fn() },
}));

const api = vi.mocked(repoLinksApi);

const link = {
  id: 'L1',
  teamId: 't1',
  teamName: 'Payroll',
  fullName: 'acme/payroll',
  ticketCount: 3,
  lastSyncedAt: '2026-12-10T12:00:00Z',
  accessRemovedAt: null,
};

beforeEach(() => {
  api.available.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('RepoLinksCard', () => {
  it('says when the server has no GitHub App, and asks for nothing else', async () => {
    api.list.mockResolvedValue({ configured: false, installUrl: null, teams: [], links: [] });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText(/aren't set up on this TimeHuddle/)).toBeTruthy();
    expect(api.available).not.toHaveBeenCalled();
  });

  it('lists each link with its team and ticket count', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: null,
      teams: [{ id: 't1', name: 'Payroll' }],
      links: [link],
    });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText('acme/payroll')).toBeTruthy();
    expect(screen.getByText('→ Payroll')).toBeTruthy();
    expect(screen.getByText(/3 tickets/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync now: acme/payroll' })).toBeTruthy();
  });

  it('shows a paused link as GitHub access removed', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: null,
      teams: [],
      links: [{ ...link, accessRemovedAt: '2026-12-10T13:00:00Z' }],
    });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText('GitHub access removed')).toBeTruthy();
    expect(screen.getByText(/sync is paused/)).toBeTruthy();
  });

  it('links to installing the app when the server knows where', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: 'https://github.com/apps/th-dev/installations/new',
      teams: [],
      links: [],
    });
    render(<RepoLinksCard orgId="org-a" />);
    const install = await screen.findByRole('link', { name: 'Install the GitHub App' });
    expect(install.getAttribute('href')).toBe('https://github.com/apps/th-dev/installations/new');
    await waitFor(() => expect(api.available).toHaveBeenCalledWith('org-a'));
  });
});
