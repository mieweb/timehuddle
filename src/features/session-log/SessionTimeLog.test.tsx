import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { TimeLogPeriod } from '../../lib/api';
import { SessionTimeLog } from './SessionTimeLog';
import { sessionLogText as text } from './sessionLogStrings';

const api = vi.hoisted(() => ({ forPeriod: vi.fn(), save: vi.fn(), send: vi.fn() }));
vi.mock('../../lib/api', () => ({ timeLogApi: api }));
vi.mock('@mieweb/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mieweb/ui')>()),
  useToast: () => ({}),
}));
vi.mock('./MissedTicketPicker', () => ({ MissedTicketPicker: () => null }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('reopens the local session editor after a failed load without saving or sending', async () => {
  const ref = { clockEventId: 'session-1', cutAt: null };
  const period: TimeLogPeriod = {
    ...ref,
    final: true,
    interface: 'github',
    start: 0,
    end: 3600000,
    budget: 60,
    workedMinutes: 60,
    sessionWorkedMinutes: 60,
    sentMinutes: 0,
    step: null,
    earlierSends: [],
    tickets: [],
    entries: [],
    sendStartedAt: null,
    sentToRedmineAt: null,
    savedAt: null,
  };
  api.forPeriod.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(period);
  render(<SessionTimeLog clockEventId={ref.clockEventId} />);
  expect((await screen.findByRole('alert')).textContent).toContain(text.sessionLoadFailed);
  fireEvent.click(screen.getByRole('button', { name: text.retrySessionLabel }));
  expect(await screen.findByText(text.noTimers)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.forPeriod.mock.calls).toEqual([[ref], [ref]]);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});
