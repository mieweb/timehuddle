import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LinkConfirmDialog, UnlinkDialog, shareWarning } from './RepoLinkDialogs';

afterEach(cleanup);

describe('the warning before linking', () => {
  const props = { repo: 'acme/payroll', team: 'Payroll', busy: false };

  it('names the repository and team, and links only on confirm', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<LinkConfirmDialog {...props} isPrivate onConfirm={onConfirm} onCancel={onCancel} />);
    expect(screen.getByText('Link acme/payroll to Payroll?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Link repository and sync tickets' }));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('warns as for a private repository unless it is known to be public', () => {
    expect(shareWarning(true)).toMatch(/cannot access this private repository/);
    expect(shareWarning(null)).toMatch(/cannot access this private repository/);
    expect(shareWarning(false)).not.toMatch(/private/);
  });
});

describe('unlinking', () => {
  it('offers keep, remove and cancel', () => {
    const onUnlink = vi.fn();
    const onCancel = vi.fn();
    render(
      <UnlinkDialog
        repo="acme/payroll"
        team="Payroll"
        tickets={1}
        busy={false}
        onUnlink={onUnlink}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText(/linked to Payroll, with 1 ticket\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink and keep ticket details' }));
    expect(onUnlink).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
  });
});
