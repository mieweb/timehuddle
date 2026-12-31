import {
  parseMonthlyRule,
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

type Monthly = ReturnType<typeof parseMonthlyRule>;

export function monthPattern(
  pattern: { monthDay: number } | { ordinal: number; weekday: Weekday },
) {
  if ('monthDay' in pattern) {
    const day = pattern.monthDay;
    return {
      value: `BYMONTHDAY=${day}`,
      label: day === -1 ? S.lastDay : S.monthDay(day.toLocaleString()),
      maySkip: day > 28,
    };
  }
  const { ordinal, weekday } = pattern;
  return {
    value: `BYDAY=${ordinal}${weekday}`,
    label: S.ordinalDay(ordinal, dayName(weekday, 'long')),
    maySkip: ordinal === 5,
  };
}

/** The entered start date is a calendar date in the selected zone. */
export function monthChoices(startDate: string, saved: Monthly | null) {
  const date = new Date(startDate);
  const day = date.getUTCDate();
  const weekday = DAYS[(date.getUTCDay() + 6) % 7];
  const options = [
    monthPattern({ monthDay: day }),
    monthPattern({ ordinal: Math.ceil(day / 7), weekday }),
    monthPattern({ ordinal: -1, weekday }),
    monthPattern({ monthDay: -1 }),
  ];
  // An existing rule may have a different start bound, e.g. the first
  // Monday on or after the 15th. Preserve it when editing its time or zone.
  const current = saved && monthPattern(saved);
  if (current && !options.some(({ value }) => value === current.value)) options.push(current);
  return { options, current };
}

function describeRepeat(rrule: string) {
  if (rrule === DAILY) return S.daily;
  if (rrule === WEEKDAYS) return S.weekdays;
  if (rrule.startsWith('FREQ=MONTHLY;')) {
    const rule = parseMonthlyRule(rrule);
    return [rule.interval === 3 ? S.quarterly : S.monthly, monthPattern(rule).label].join(' · ');
  }
  const { days, interval } = parseRule(rrule);
  const labels = days.map((day) => dayName(day)).join(', ');
  return interval > 1 ? [labels, S.everyWeeks(interval.toLocaleString())].join(' · ') : labels;
}

export function describeSchedule({ rrule, time, timeZone }: ScheduleRule) {
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(`2000-01-01T${time}:00Z`));
  return [describeRepeat(rrule), clock, timeZone].join(' · ');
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
