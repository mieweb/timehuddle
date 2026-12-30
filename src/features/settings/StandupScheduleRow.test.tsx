import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { StandupSchedule } from '@timehuddle/standup-schedule';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, teamApi, type StandupScheduleState } from '../../lib/api';
import { StandupScheduleRow } from './StandupScheduleRow';
import { STANDUP_SCHEDULE_STRINGS as S } from './settingsCopy';
import {
  DAILY,
  WEEKDAYS,
  dayName,
  describeBounds,
  formatStart,
  previewStarts,
} from './standupSchedule';

vi.mock('../../lib/api', () => ({
  ApiError: class extends Error {
    constructor(
      message: string,
      public status: number,
      public code?: string,
    ) {
      super(message);
    }
  },
  teamApi: { getStandupSchedule: vi.fn(), updateStandupSchedule: vi.fn() },
}));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= (media: string) => ({
    media,
    matches: false,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  });
});
afterEach(cleanup);

const schedule: StandupSchedule = {
  rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO',
  startDate: '2027-01-04',
  time: '09:00',
  timeZone: 'America/New_York',
  revision: 'r1',
  activeFrom: '2026-12-30T12:00:00.000Z',
  skipped: [],
  paused: false,
};
const state: StandupScheduleState = {
  schedule,
  canManage: true,
  serverNow: '2027-01-04T12:00:00.000Z',
};
const get = vi.mocked(teamApi.getStandupSchedule);
const update = vi.mocked(teamApi.updateStandupSchedule);
const first = '2027-01-04T14:00:00.000Z';
const when = (date: string) => formatStart(new Date(date), schedule.timeZone);
const button = (name: string) => screen.findByRole('button', { name });

beforeEach(() => {
  get.mockReset().mockResolvedValue(state);
  update.mockReset().mockResolvedValue(state);
});

describe('Standup schedule', () => {
  it('starts off, preselects weekdays in the local zone, and saves a daily rule without an end date', async () => {
    get.mockResolvedValue({ ...state, schedule: null });
    render(<StandupScheduleRow teamId="team" />);
    fireEvent.click(await button(S.set));
    expect((screen.getByRole('radio', { name: S.weekdays }) as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('radio', { name: S.daily }));
    fireEvent.click(await button(S.save));
    expect(update).toHaveBeenCalledWith('team', {
      action: 'save',
      revision: null,
      rule: {
        rrule: DAILY,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        startDate: expect.any(String),
        time: '09:00',
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows a member the next three starts, with no editing controls', async () => {
    get.mockResolvedValue({ ...state, canManage: false });
    render(<StandupScheduleRow teamId="team" />);
    expect(await screen.findByText(when(first))).toBeTruthy();
    expect(screen.getByText(when('2027-01-18T14:00:00Z'))).toBeTruthy();
    expect(screen.getByText(when('2027-02-01T14:00:00Z'))).toBeTruthy();
    expect(screen.getByText(describeBounds(schedule))).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('previews selected weekends and rejects an empty week, invalid interval and reversed bounds', async () => {
    render(<StandupScheduleRow teamId="team" />);
    fireEvent.click(await button(S.edit));
    const editor = within(await screen.findByRole('dialog'));
    const save = editor.getByRole('button', { name: S.save }) as HTMLButtonElement;
    const weeks = editor.getByRole('spinbutton');
    expect((weeks as HTMLInputElement).value).toBe('2');
    fireEvent.click(editor.getByRole('checkbox', { name: dayName('MO', 'long') }));
    expect(editor.getByText(S.emptyDays)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.click(editor.getByRole('checkbox', { name: dayName('SA', 'long') }));
    expect(editor.getByText(when('2027-01-09T14:00:00Z'))).toBeTruthy();
    fireEvent.change(weeks, { target: { value: '1.5' } });
    expect(editor.getByText(S.invalidInterval)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(weeks, { target: { value: '3' } });
    const end = editor.getByLabelText(S.endDate);
    fireEvent.change(end, { target: { value: '01/01/2027' } });
    expect(editor.getByText(S.invalidDates)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(end, { target: { value: '01/09/2027' } });
    expect(editor.queryByText(when('2027-01-30T14:00:00Z'))).toBeNull();
    fireEvent.click(save);
    expect(update).toHaveBeenCalledWith('team', {
      action: 'save',
      revision: 'r1',
      rule: {
        rrule: 'FREQ=WEEKLY;INTERVAL=3;BYDAY=SA',
        startDate: '2027-01-04',
        endDate: '2027-01-09',
        time: '09:00',
        timeZone: schedule.timeZone,
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('confirms and skips only the displayed instant, then refreshes the preview', async () => {
    update.mockResolvedValue({
      ...state,
      schedule: { ...schedule, revision: 'r2', skipped: [first] },
    });
    render(<StandupScheduleRow teamId="team" />);
    fireEvent.click(await button(S.skip));
    const confirm = within(await screen.findByRole('alertdialog'));
    expect(confirm.getByText(S.skipDescription(when(first)))).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(confirm.getByRole('button', { name: S.skip }));
    expect(update).toHaveBeenCalledWith('team', {
      action: 'skip',
      revision: 'r1',
      occurrence: first,
    });
    await waitFor(() => expect(screen.queryByText(when(first))).toBeNull());
    expect(screen.getByText(when('2027-01-18T14:00:00Z'))).toBeTruthy();
  });

  it('pauses, resumes and removes a schedule using each returned revision', async () => {
    update
      .mockResolvedValueOnce({ ...state, schedule: { ...schedule, paused: true, revision: 'r2' } })
      .mockResolvedValueOnce({ ...state, schedule: { ...schedule, revision: 'r3' } })
      .mockResolvedValueOnce({ ...state, schedule: null });
    render(<StandupScheduleRow teamId="team" />);
    fireEvent.click(await button(S.pause));
    await button(S.resume);
    expect(screen.queryByText(S.next)).toBeNull();
    expect(screen.queryByRole('button', { name: S.skip })).toBeNull();
    fireEvent.click(await button(S.resume));
    await button(S.pause);
    fireEvent.click(await button(S.turnOff));
    const confirm = within(await screen.findByRole('alertdialog'));
    fireEvent.click(confirm.getByRole('button', { name: S.turnOff }));
    await button(S.set);
    expect(update.mock.calls).toEqual([
      ['team', { action: 'pause', revision: 'r1' }],
      ['team', { action: 'resume', revision: 'r2' }],
      ['team', { action: 'disable', revision: 'r3' }],
    ]);
  });

  it('reloads after a conflict rather than retrying on another occurrence', async () => {
    get.mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, schedule: null });
    update.mockRejectedValueOnce(new ApiError('Stale schedule', 409, 'conflict'));
    render(<StandupScheduleRow teamId="team" />);
    fireEvent.click(await button(S.pause));
    expect(await screen.findByText(S.conflict)).toBeTruthy();
    expect(await button(S.set)).toBeTruthy();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('filters an earlier manual start in the schedule zone, including during first setup', () => {
    const rule = { ...schedule, rrule: WEEKDAYS };
    const now = new Date(state.serverNow);
    for (const current of [
      { ...state, lastStartedAt: '2027-01-04T10:00:00.000Z' },
      { ...state, schedule: null, lastStartedAt: '2027-01-04T10:00:00.000Z' },
    ]) {
      expect(previewStarts(rule, current, now).map((d) => d.toISOString())).toEqual([
        '2027-01-05T14:00:00.000Z',
        '2027-01-06T14:00:00.000Z',
        '2027-01-07T14:00:00.000Z',
      ]);
    }
  });

  it('omits dates already used by a scheduled start before a time zone edit', () => {
    const rule = { ...schedule, rrule: WEEKDAYS, timeZone: 'Pacific/Honolulu' };
    const current = { ...state, scheduledDates: ['2027-01-04', '2027-01-05'] };
    expect(
      previewStarts(rule, current, new Date(state.serverNow)).map((d) => d.toISOString()),
    ).toEqual(['2027-01-06T19:00:00.000Z', '2027-01-07T19:00:00.000Z', '2027-01-08T19:00:00.000Z']);
  });
});
