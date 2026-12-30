import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimeLogPeriod } from '../../lib/api';
import { BLOCKED_TEXT } from '../clock/redminePushStrings';
import { ticketTimerText } from '../timers/ticketTimerStrings';
import { RedmineSendPrompt } from './RedmineSendPrompt';
import { SendTimeSoFar } from './SendTimeSoFar';
import { sessionLogText as text } from './sessionLogStrings';
import { type LogRef, useSessionLog } from './useSessionLog';

const { api, toast, done } = vi.hoisted(() => ({
  api: {
    forPeriod: vi.fn(),
    cut: vi.fn(),
    cancelCut: vi.fn(),
    sends: vi.fn(),
    forDay: vi.fn(),
    send: vi.fn(),
    sendDay: vi.fn(),
    sendStatus: vi.fn(),
  },
  toast: { success: vi.fn(), warning: vi.fn() },
  done: vi.fn(),
}));
vi.mock('../../lib/api', () => ({ timeLogApi: api, ApiError: class extends Error {} }));
vi.mock('@mieweb/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mieweb/ui')>()),
  useToast: () => toast,
}));
vi.mock('../../lib/useRedmineStatus', () => ({ useRedmineStatus: () => ({ connected: true }) }));
vi.mock('./MissedTicketPicker', () => ({ MissedTicketPicker: () => null }));

const day = { date: '2026-12-21' };
const cut = { clockEventId: 'clock-1', cutAt: 1 };
function period(ref: LogRef): TimeLogPeriod {
  const tickets = ['1', '2'].map((id) => ({
    key: `redmine:${id}`,
    title: `Issue ${id}`,
    url: null,
    timerSeconds: 1800,
    evenMinutes: 30,
    sent: false,
    github: [],
    redmine: {
      ticketId: id,
      date: day.date,
      subject: `Issue ${id}`,
      seconds: 1800,
      alreadySentSeconds: 0,
      runSeconds: [1800],
      hours: 0.5,
      trackerName: null,
      issueMissing: false,
      activityId: 9,
      activityName: 'Development',
      activityReason: 'named',
      activityOptions: [],
      billable: null,
      blockedReason: null,
    },
  }));
  return {
    ...('date' in ref
      ? { ...ref, clockEventId: null, clockEventIds: ['a', 'b'], cutAt: null }
      : ref),
    final: 'date' in ref,
    interface: 'redmine',
    start: 0,
    end: 3600000,
    budget: 60,
    workedMinutes: 60,
    sessionWorkedMinutes: 60,
    sentMinutes: 0,
    step: 15,
    earlierSends: [],
    tickets,
    entries: tickets.map(({ key }) => ({ key, minutes: 30, github: [] })),
    sendStartedAt: null,
    sentToRedmineAt: null,
    savedAt: null,
  };
}

function Prompt({ target }: { target: LogRef }) {
  const log = useSessionLog(target);
  return log.period && <RedmineSendPrompt log={log} onDone={done} />;
}

const time = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Time for Issue 1' });
const comment = () =>
  screen.getByRole<HTMLInputElement>('textbox', { name: 'Comment for Issue 1' });
const clickSend = async () =>
  fireEvent.click(await screen.findByRole('button', { name: /^Send 2 entries/ }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  api.forDay.mockResolvedValue(period(day));
  api.forPeriod.mockResolvedValue(period(cut));
  api.sendDay.mockRejectedValue(new TypeError('Response lost'));
  api.send.mockRejectedValue(new TypeError('Response lost'));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Send time so far', () => {
  beforeEach(() => {
    api.sends.mockResolvedValue({ sends: [] });
    api.cut.mockResolvedValue({ cutAt: cut.cutAt });
    api.cancelCut.mockResolvedValue({ cancelled: true });
  });

  it('keeps the original cutoff while loading and across repeated preview failures', async () => {
    let fail!: (error: Error) => void;
    api.forPeriod
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      .mockRejectedValueOnce(new Error('still offline'));
    render(<SendTimeSoFar clockEventId={cut.clockEventId} onBreak={false} />);
    const start = screen.getByRole<HTMLButtonElement>('button', { name: text.sendSoFar });
    fireEvent.click(start);
    await waitFor(() => expect(api.forPeriod).toHaveBeenCalledWith(cut));
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    await act(async () => fail(new Error('offline')));

    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await screen.findByRole('alert')).textContent).toContain(
        text.cutLoadFailed(cut.cutAt),
      );
      expect(start.disabled).toBe(true);
      fireEvent.click(start);
      fireEvent.click(screen.getByRole('button', { name: text.retryCutLabel(cut.cutAt) }));
    }
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: text.retryCutLabel(cut.cutAt) })).toBeNull();
    expect(api.cut.mock.calls).toEqual([[cut.clockEventId]]);
    expect(api.forPeriod.mock.calls).toEqual([[cut], [cut], [cut]]);
    expect(api.cancelCut).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
  });

  it('offers Later to drop a failed draft before starting a new review', async () => {
    const later = { ...cut, cutAt: 2000 };
    api.sends.mockResolvedValue({
      sends: [{ ...cut, cutAt: 0, sentAt: 0, minutes: 15, unfinished: true }],
    });
    api.cut.mockResolvedValueOnce(cut).mockResolvedValueOnce(later);
    api.forPeriod.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(period(later));
    render(<SendTimeSoFar clockEventId={cut.clockEventId} onBreak={false} />);
    const start = screen.getByRole<HTMLButtonElement>('button', { name: text.sendSoFar });
    const previous = { name: text.retrySendLabel(0) };
    await screen.findByRole('button', previous);
    fireEvent.click(start);
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', previous)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: ticketTimerText.redmineSendLater }));
    expect(api.cancelCut.mock.calls).toEqual([[cut.clockEventId, cut.cutAt]]);
    expect(screen.getByRole('button', previous)).toBeTruthy();
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(api.forPeriod.mock.calls).toEqual([[cut], [later]]);
    expect(api.send).not.toHaveBeenCalled();
  });

  it('keeps an unfinished send available after Later on a failed preview', async () => {
    api.sends.mockResolvedValue({
      sends: [{ ...cut, sentAt: 2, minutes: 60, unfinished: true }],
    });
    api.forPeriod.mockRejectedValueOnce(new Error('offline'));
    render(<SendTimeSoFar clockEventId={cut.clockEventId} onBreak={false} />);
    const earlier = { name: text.retrySendLabel(2) };
    fireEvent.click(await screen.findByRole('button', earlier));
    fireEvent.click(await screen.findByRole('button', { name: ticketTimerText.redmineSendLater }));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', earlier));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(api.forPeriod.mock.calls).toEqual([[cut], [cut]]);
    expect(api.cancelCut).not.toHaveBeenCalled();
    expect(api.cut).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
  });

  it('retries a failed preview of the same cut, but leaves pending and open reviews alone', async () => {
    api.sends.mockResolvedValue({
      sends: [{ ...cut, sentAt: 2, minutes: 60, unfinished: true }],
    });
    let finish!: (value: TimeLogPeriod) => void;
    api.forPeriod
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise<TimeLogPeriod>((resolve) => (finish = resolve)));
    render(<SendTimeSoFar clockEventId={cut.clockEventId} onBreak={false} />);
    const retry = await screen.findByRole('button', { name: text.retrySendLabel(2) });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(api.forPeriod.mock.calls).toEqual([[cut]]);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(api.forPeriod.mock.calls).toEqual([[cut], [cut]]);
    await act(async () => finish({ ...period(cut), sendStartedAt: 2 }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.change(comment(), { target: { value: 'Finish the review' } });
    fireEvent.click(retry);
    expect(comment().value).toBe('Finish the review');
    expect(api.forPeriod).toHaveBeenCalledTimes(2);
    expect(api.send).not.toHaveBeenCalled();
  });
});

describe('moving time onto an initially empty Redmine issue', () => {
  it.each([
    { issueMissing: true, activityId: null, reason: 'issue-unavailable' },
    { issueMissing: false, activityId: null, reason: 'no-activity' },
    { issueMissing: false, activityId: 9, reason: null },
  ])(
    'checks issue and activity even when the preview said too-short ($reason)',
    async ({ issueMissing, activityId, reason }) => {
      const draft = period(day);
      draft.entries[0].minutes = 0;
      draft.entries[1].minutes = 60;
      Object.assign(draft.tickets[0].redmine!, {
        issueMissing,
        activityId,
        blockedReason: 'too-short',
        hours: 0,
      });
      api.forDay.mockResolvedValue(draft);
      render(<Prompt target={day} />);
      const send = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Send .*entr/ });
      await screen.findByRole('button', { name: /^Send 1 entry/ });
      expect(send().disabled).toBe(false);
      const edit = (value: string) => {
        fireEvent.change(time(), { target: { value } });
        fireEvent.blur(time());
      };
      edit('0:15');
      expect(send().disabled).toBe(Boolean(reason));
      if (reason) {
        expect(screen.getByText(BLOCKED_TEXT[reason])).toBeTruthy();
        fireEvent.click(send());
        fireEvent.keyDown(time(), { key: 'Enter', ctrlKey: true });
        expect(api.sendDay).not.toHaveBeenCalled();
        edit('0:00');
        expect(send().disabled).toBe(false);
      }
    },
  );
});

describe('reconciling Redmine sends', () => {
  it('checks a lost day response without re-sending or reading another log for the same day', async () => {
    let finish!: (value: unknown) => void;
    api.sendStatus.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<Prompt target={day} />);
    await clickSend();
    await screen.findByText(text.checkingSend);
    expect(api.sendStatus).toHaveBeenCalledWith({ ...day, clockEventIds: ['a', 'b'] });
    expect(time().disabled).toBe(true);
    expect(comment().disabled).toBe(true);
    fireEvent.keyDown(time(), { key: 'Enter', ctrlKey: true });
    expect(api.sendDay).toHaveBeenCalledTimes(1);
    await act(async () => finish({ state: 'complete' }));
    expect(api.forDay).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith(true);
    expect(toast.warning).toHaveBeenCalledWith(text.sendCompleted);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('allows repeated status checks offline and preserves the draft when the send never began', async () => {
    api.sendStatus
      .mockRejectedValueOnce(new Error('Offline'))
      .mockRejectedValueOnce(new Error('Still offline'))
      .mockResolvedValue({ state: 'not-started' });
    render(<Prompt target={cut} />);
    await screen.findByRole('button', { name: /^Send 2 entries/ });
    fireEvent.change(time(), { target: { value: '0:40' } });
    fireEvent.blur(time());
    fireEvent.change(comment(), { target: { value: 'My review' } });
    await clickSend();
    await screen.findByText(text.unknownSend);
    expect(api.sendStatus).toHaveBeenCalledWith(cut);
    expect(time().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /^Send 2 entries/ })).toBeNull();
    const retry = () => screen.getByRole('button', { name: text.checkSendStatus });
    fireEvent.click(retry());
    await waitFor(() => expect(api.sendStatus).toHaveBeenCalledTimes(2));
    await screen.findByText(text.unknownSend);
    fireEvent.click(retry());
    await screen.findByText(text.sendNotStarted);
    expect(time().value).toBe('0:40');
    expect(time().disabled).toBe(false);
    expect(comment().value).toBe('My review');
    expect(api.forPeriod).toHaveBeenCalledTimes(1);
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
  });

  it('requires a frozen read before offering to send the remaining entry', async () => {
    const frozen = period(day);
    frozen.sendStartedAt = 1;
    frozen.entries[0].minutes = 42;
    frozen.entries[1].minutes = 18;
    frozen.tickets[0].sent = true;
    api.sendStatus.mockResolvedValue({ state: 'partial' });
    api.forDay
      .mockResolvedValueOnce(period(day))
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue(frozen);
    render(<Prompt target={day} />);
    await clickSend();
    await screen.findByText(text.unknownSend);
    expect(time().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: text.checkSendStatus }));
    await screen.findByText(text.sendIncomplete);
    expect(time().value).toBe('0:42');
    expect(time().disabled).toBe(true);
    expect(api.sendDay).toHaveBeenCalledTimes(1);
    api.sendDay.mockResolvedValue({
      results: [{ ok: true, key: 'redmine:2' }],
      sentToRedmineAt: 2,
    });
    fireEvent.click(screen.getByRole('button', { name: /^Send 1 entry.*0:18/ }));
    await waitFor(() => expect(done).toHaveBeenCalledWith(true));
    expect(api.sendDay).toHaveBeenLastCalledWith(
      day.date,
      frozen.entries,
      [expect.objectContaining({ key: 'redmine:2' })],
      expect.anything(),
    );
    expect(toast.success).toHaveBeenCalledWith(text.sent(18, 1));
  });

  it.each([undefined, 'Reviewed together', 'o/r#7 0:30', ''])(
    'only requests per-date GitHub comments when the overnight field was untouched (edit %s)',
    async (edit) => {
      const overnight = period(day);
      overnight.tickets[0].redmineDays = [
        { date: day.date, seconds: 900, minutes: 15, sent: false },
        { date: '2026-12-22', seconds: 900, minutes: 15, sent: false },
      ];
      for (const entry of overnight.entries) {
        entry.github = [{ url: 'https://github.com/o/r/pull/7', minutes: 30 }];
      }
      api.forDay.mockResolvedValue(overnight);
      api.sendDay.mockResolvedValue({ results: [], sentToRedmineAt: 1 });
      render(<Prompt target={day} />);
      const send = await screen.findByRole('button', { name: /^Send 3 entries/ });
      expect(comment().value).toBe('o/r#7 0:30');
      if (edit !== undefined) {
        fireEvent.change(comment(), { target: { value: 'Draft' } });
        fireEvent.change(comment(), { target: { value: edit } });
      }
      fireEvent.click(send);
      await waitFor(() => expect(done).toHaveBeenCalledWith(true));
      const [multi, single] = api.sendDay.mock.calls[0][2];
      expect(multi.generatedGithubComment).toBe(edit === undefined ? true : undefined);
      expect(multi.comment).toBe(edit || undefined);
      expect(single.generatedGithubComment).toBeUndefined();
      expect(single.comment).toBe('o/r#7 0:30');
    },
  );

  it('previews each local date and counts only the dates still to send', async () => {
    const overnight = period(day);
    overnight.tickets[0].redmineDays = [
      { date: day.date, seconds: 900, minutes: 15, sent: true },
      { date: '2026-12-22', seconds: 900, minutes: 15, sent: false },
    ];
    overnight.tickets[1].sent = true;
    overnight.sendStartedAt = 1;
    api.forDay.mockResolvedValue(overnight);
    render(<Prompt target={day} />);
    await screen.findByText(text.datedMinutes(day.date, 15, true));
    expect(screen.getByText(text.datedMinutes('2026-12-22', 15, false))).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Send 1 entry.*0:15/ })).toBeTruthy();
  });

  it('updates both overnight dates when the user changes the ticket allocation', async () => {
    const overnight = period(day);
    overnight.tickets[0].redmineDays = [
      { date: day.date, seconds: 900, minutes: 15, sent: false },
      { date: '2026-12-22', seconds: 900, minutes: 15, sent: false },
    ];
    api.forDay.mockResolvedValue(overnight);
    render(<Prompt target={day} />);
    await screen.findByRole('button', { name: /^Send 3 entries.*1:00/ });
    fireEvent.change(time(), { target: { value: '0:41' } });
    fireEvent.blur(time());
    expect(screen.getByText(text.datedMinutes(day.date, 21, false))).toBeTruthy();
    expect(screen.getByText(text.datedMinutes('2026-12-22', 20, false))).toBeTruthy();
  });

  it('saves a split with zero Redmine time without requesting an outgoing entry', async () => {
    const local = period(day);
    local.tickets[1] = { ...local.tickets[1], key: 'huddle:abc', redmine: null };
    local.entries = [
      { key: 'redmine:1', minutes: 0, github: [] },
      { key: 'huddle:abc', minutes: 60, github: [] },
    ];
    api.forDay.mockResolvedValue(local);
    api.sendDay.mockResolvedValue({ results: [], sentToRedmineAt: 2 });
    render(<Prompt target={day} />);
    await screen.findByText(text.localSplitHint);
    expect(screen.queryByText(/Send 0 entries/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: text.saveSplit }));
    await waitFor(() => expect(done).toHaveBeenCalledWith(true));
    expect(api.sendDay).toHaveBeenCalledWith(day.date, local.entries, [], {
      clockEventIds: ['a', 'b'],
      budget: 60,
      localOnly: true,
    });
    expect(toast.success).toHaveBeenCalledWith(text.savedLocalSplit);
  });

  it('can finish an interrupted log with all positive entries already sent', async () => {
    const frozen = period(cut);
    frozen.sendStartedAt = 1;
    frozen.tickets[0].sent = true;
    frozen.entries[0].minutes = 60;
    frozen.entries[1].minutes = 0;
    api.forPeriod.mockResolvedValue(frozen);
    api.send.mockResolvedValue({ results: [], sentToRedmineAt: 2 });
    render(<Prompt target={cut} />);
    await screen.findByText(text.finishSendHint);
    expect(api.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: text.finishSend }));
    await waitFor(() => expect(done).toHaveBeenCalledWith(true));
    expect(api.send).toHaveBeenCalledWith(cut, frozen.entries, []);
    expect(toast.warning).toHaveBeenCalledWith(text.sendCompleted);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
