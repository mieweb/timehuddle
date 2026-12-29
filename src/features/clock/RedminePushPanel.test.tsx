import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { redmineApi, type RedmineTimeEntryRow } from '../../lib/api';

import { RedminePushPanel } from './RedminePushPanel';
import { pushPanelText } from './redminePushStrings';

vi.mock('../../lib/api', () => ({
  redmineApi: { timeEntries: { preview: vi.fn(), push: vi.fn(), discard: vi.fn() } },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('RedminePushPanel', () => {
  const billable = { id: 7, name: 'Billable status', value: 'Internal Meeting' };
  const billableField = {
    id: 7,
    name: 'Billable status',
    required: true,
    multiple: false,
    options: ['Billable', 'Non-billable', 'Internal Meeting'].map((value) => ({
      value,
      label: value,
    })),
  };
  const row: RedmineTimeEntryRow = {
    ticketId: '15',
    date: '2026-11-06',
    seconds: 600,
    alreadySentSeconds: 0,
    runSeconds: [600],
    hours: 0.17,
    subject: 'Fix the clock',
    trackerName: 'Bug',
    issueMissing: false,
    activityId: 9,
    activityName: 'Development',
    activityReason: 'tracker',
    activityOptions: [{ id: 9, name: 'Development' }],
    billable,
    billableField,
    blockedReason: null,
  };

  const openWith = async (rows: RedmineTimeEntryRow[]) => {
    vi.mocked(redmineApi.timeEntries.preview).mockResolvedValue({
      connected: true,
      idle: true,
      baseUrl: null,
      rows,
    });
    render(<RedminePushPanel isClockedIn={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send work entries to Redmine' }));
    return screen.findAllByRole('combobox', { name: /Billable status/ });
  };

  const pick = (select: HTMLElement, label: string) => {
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('option', { name: label }));
  };

  it('sends each row with the status picked for it, then shows what went', async () => {
    vi.mocked(redmineApi.timeEntries.push).mockResolvedValue({
      results: ['15', '16'].map((ticketId) => ({ ticketId, date: row.date, ok: true })),
    });
    const selects = await openWith([row, { ...row, ticketId: '16' }]);
    pick(selects[0], 'Billable');
    pick(selects[1], 'Non-billable');
    fireEvent.click(screen.getByRole('button', { name: /^Send 2 entries/ }));

    await waitFor(() =>
      expect(redmineApi.timeEntries.push).toHaveBeenCalledWith(
        ['Billable', 'Non-billable'].map((billableValue, index) => ({
          ticketId: String(15 + index),
          date: row.date,
          activityId: 9,
          comment: undefined,
          billable,
          billableValue,
          hours: row.hours,
        })),
      ),
    );
    expect(await screen.findByText('Non-billable')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /Billable status/ })).toBeNull();
  });

  it('holds Send, and says why, until a required status is picked', async () => {
    const [select] = await openWith([{ ...row, billable: null }]);
    const send = screen.getByRole('button', { name: /^Send 1 entry/ }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(screen.getByText(/Choose a Billable status for every entry/)).toBeTruthy();

    pick(select, 'Billable');
    expect(send.disabled).toBe(false);
  });

  const pending = { isClockedIn: false, unsentDays: [row.date], onSendDays: vi.fn() };
  const other = { ...row, ticketId: '16', subject: 'Other ticket' };
  const preview = (rows: RedmineTimeEntryRow[], idle = true) => ({
    connected: true,
    idle,
    baseUrl: null,
    rows,
  });
  const review = () => screen.findByRole('button', { name: pushPanelText.reviewOther });

  it('keeps the day queue accessible if the separate ticket-day preview fails', async () => {
    vi.mocked(redmineApi.timeEntries.preview).mockRejectedValue(new Error('Unavailable'));
    render(<RedminePushPanel {...pending} />);
    await waitFor(() => expect(redmineApi.timeEntries.preview).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: pushPanelText.send }));
    expect(pending.onSendDays).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: pushPanelText.reviewOther })).toBeNull();
  });

  it('keeps the session action and sends only independent ticket-days, even on the same date', async () => {
    const earlier = { ...row, date: '2026-11-05' };
    vi.mocked(redmineApi.timeEntries.preview).mockResolvedValue(preview([row, other, earlier]));
    vi.mocked(redmineApi.timeEntries.push).mockResolvedValue({ results: [] });
    render(<RedminePushPanel {...pending} reservedEntries={[row]} />);
    fireEvent.click(await screen.findByRole('button', { name: pushPanelText.send }));
    expect(pending.onSendDays).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await review());
    expect(screen.queryByLabelText(`Comment for issue 15 on ${row.date}`)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /^Send 2 entries/ }));
    await waitFor(() =>
      expect(redmineApi.timeEntries.push).toHaveBeenCalledWith([
        expect.objectContaining({ ticketId: other.ticketId, date: other.date }),
        expect.objectContaining({ ticketId: earlier.ticketId, date: earlier.date }),
      ]),
    );
  });

  it('reserves entire session dates when the server omits the exact ticket-days', async () => {
    vi.mocked(redmineApi.timeEntries.preview).mockResolvedValue(
      preview([row, other, { ...other, date: '2026-11-05' }]),
    );
    render(<RedminePushPanel {...pending} />);
    fireEvent.click(await review());
    expect(await screen.findByLabelText('Comment for issue 16 on 2026-11-05')).toBeTruthy();
    expect(screen.queryByLabelText(/Comment for issue .* on 2026-11-06/)).toBeNull();
  });

  it.each([
    { reason: 'busy', rows: [row, other], idle: false },
    { reason: 'only reserved', rows: [row], idle: true },
    {
      reason: 'too short',
      rows: [row, { ...other, blockedReason: 'too-short' as const }],
      idle: true,
    },
  ])('omits the extra action when $reason', async ({ rows, idle }) => {
    vi.mocked(redmineApi.timeEntries.preview).mockResolvedValue(preview(rows, idle));
    render(<RedminePushPanel {...pending} reservedEntries={[row]} />);
    expect(await screen.findByRole('button', { name: pushPanelText.send })).toBeTruthy();
    expect(screen.queryByRole('button', { name: pushPanelText.reviewOther })).toBeNull();
  });

  it('removes newly reserved rows from an open review without adding more rows or discarding time', async () => {
    vi.mocked(redmineApi.timeEntries.preview)
      .mockResolvedValueOnce(preview([row, other]))
      .mockResolvedValue(preview([row, other, { ...other, ticketId: '17' }]));
    const { rerender } = render(<RedminePushPanel {...pending} reservedEntries={[row]} />);
    fireEvent.click(await review());
    fireEvent.click(await screen.findByRole('button', { name: /Never send #16/ }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    expect(screen.queryByLabelText(/Comment for issue 17/)).toBeNull();
    rerender(<RedminePushPanel {...pending} reservedEntries={[other]} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText(pushPanelText.noneLeft)).toBeTruthy();
    const send = screen.getByRole<HTMLButtonElement>('button', { name: /^Send 0 entries/ });
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(redmineApi.timeEntries.push).not.toHaveBeenCalled();
    expect(redmineApi.timeEntries.discard).not.toHaveBeenCalled();
  });
});
