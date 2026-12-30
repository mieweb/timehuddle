import {
  parseRule,
  upcomingStarts,
  type ScheduleRule,
  type Weekday,
} from '@timehuddle/standup-schedule';

import type { StandupScheduleState } from '../../lib/api';
import { STANDUP_SCHEDULE_STRINGS as S } from './settingsCopy';

export const DAILY = 'FREQ=DAILY';
export const WEEKDAYS = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
export const DAYS: Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

// The DateInput contract uses MM/DD/YYYY regardless of display locale. Keep
// these as calendar dates so the browser's UTC offset cannot move either bound.
export function pickerDate(iso?: string) {
  if (!iso) return '';
  const [year, month, day] = iso.split('-');
  return `${month}/${day}/${year}`;
}

export function isoDate(value: string) {
  if (!value) return '';
  const [month, day, year] = value.split('/');
  return `${year}-${month}-${day}`;
}

export function dayName(day: Weekday, weekday: 'short' | 'long' = 'short') {
  // 2024-01-01 was a Monday.
  return new Intl.DateTimeFormat(undefined, { weekday, timeZone: 'UTC' }).format(
    Date.UTC(2024, 0, 1 + DAYS.indexOf(day)),
  );
}

export function describeSchedule({ rrule, time, timeZone }: ScheduleRule) {
  const { days, interval } = parseRule(rrule);
  const pattern =
    rrule === DAILY
      ? S.daily
      : rrule === WEEKDAYS
        ? S.weekdays
        : days.map((day) => dayName(day)).join(', ');
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(`2000-01-01T${time}:00Z`));
  return [pattern, interval > 1 && S.everyWeeks(interval.toLocaleString()), clock, timeZone]
    .filter(Boolean)
    .join(' · ');
}

export function describeBounds({ startDate, endDate }: ScheduleRule) {
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
  return S.bounds(format.format(new Date(startDate)), endDate && format.format(new Date(endDate)));
}

export function formatStart(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

/** Never preview a start the server would suppress after a manual or scheduled start. */
export function previewStarts(rule: ScheduleRule, state: StandupScheduleState, now: Date) {
  // The editor previews the cadence a paused schedule will follow when resumed.
  return upcomingStarts(
    { ...rule, paused: false, skipped: state.schedule?.skipped ?? [] },
    now,
    state,
  );
}
