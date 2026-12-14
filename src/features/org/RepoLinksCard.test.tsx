import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { repoLinksApi } from '../../lib/api';
import { RepoLinksCard } from './RepoLinksCard';

vi.mock('../../lib/api', () => ({
  ApiError: class ApiError extends Error {},
  repoLinksApi: {
    list: vi.fn(),
    available: vi.fn(),
    create: vi.fn(),
    syncNow: vi.fn(),
    confirmPrivate: vi.fn(),
    remove: vi.fn(),
  },
}));

const api = vi.mocked(repoLinksApi);

const link = {
  id: 'L1',
  teamId: 't1',
  teamName: 'Payroll',
  fullName: 'acme/payroll',
  isPrivate: true,
  ticketCount: 3,
  lastSyncedAt: '2026-12-10T12:00:00Z',
  accessRemovedAt: null,
  madePrivateAt: null,
  unlinkingSince: null,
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

  it('links to the guide, in a new tab', async () => {
    api.list.mockResolvedValue({ configured: false, installUrl: null, teams: [], links: [] });
    render(<RepoLinksCard orgId="org-a" />);
    const guide = await screen.findByRole('link', { name: /How linking works/ });
    expect(guide.getAttribute('href')).toBe(
      'https://mieweb.github.io/timehuddle/github-connect.html#linking-repositories-to-teams',
    );
    expect(guide.getAttribute('target')).toBe('_blank');
  });

  it('still lists saved links to unlink when the server has no GitHub App', async () => {
    api.list.mockResolvedValue({
      configured: false,
      installUrl: null,
      teams: [{ id: 't1', name: 'Payroll' }],
      links: [link],
    });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText('acme/payroll')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlink: acme/payroll' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sync now: acme/payroll' })).toBeNull();
    expect(screen.queryByRole('form')).toBeNull();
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

  it('resumes a link that became private only after the owner confirms the warning again', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: null,
      teams: [],
      links: [{ ...link, isPrivate: false, madePrivateAt: '2026-12-14T10:00:00Z' }],
    });
    api.confirmPrivate.mockResolvedValue({ created: 0, updated: 0 });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText('Now private')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review sharing: acme/payroll' }));
    expect(screen.getByText('Link acme/payroll to Payroll?')).toBeTruthy();
    expect(api.confirmPrivate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Link repository and sync tickets' }));
    await waitFor(() => expect(api.confirmPrivate).toHaveBeenCalledWith('org-a', 'L1'));
  });

  it('offers only Unlink on a link whose unlink stopped partway', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: null,
      teams: [],
      links: [{ ...link, unlinkingSince: '2026-12-14T10:00:00Z' }],
    });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText('Unlink not finished')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlink: acme/payroll' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sync now: acme/payroll' })).toBeNull();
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

  it('unlinks only after the owner picks keep or remove in the dialog', async () => {
    api.list.mockResolvedValue({
      configured: true,
      installUrl: null,
      teams: [{ id: 't1', name: 'Payroll' }],
      links: [link],
    });
    api.remove.mockResolvedValue({ tickets: 3 });
    render(<RepoLinksCard orgId="org-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink: acme/payroll' }));
    expect(screen.getByText(/linked to Payroll, with 3 tickets/)).toBeTruthy();
    expect(api.remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Unlink and remove ticket details' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('org-a', 'L1', true));
    expect(await screen.findByText('acme/payroll unlinked.')).toBeTruthy();
  });

  it('tells the team who sees a saved link’s issues', async () => {
    api.list.mockResolvedValue({ configured: true, installUrl: null, teams: [], links: [link] });
    render(<RepoLinksCard orgId="org-a" />);
    expect(await screen.findByText(/cannot access this private repository/)).toBeTruthy();
  });
});
