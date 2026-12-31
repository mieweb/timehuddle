import { describe, expect, it } from 'vitest';

import {
  localDate,
  nextStarts,
  occurrenceOn,
  parseMonthlyRule,
  parseRule,
  upcomingStarts,
  validateRule,
  type ScheduleRule,
  type StandupSchedule,
} from './index.js';

const daily: ScheduleRule = {
  rrule: 'FREQ=DAILY',
  startDate: '2027-01-04',
  time: '09:00',
  timeZone: 'America/New_York',
};
const alternate = { ...daily, rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO' };
const jan1 = new Date('2027-01-01T00:00:00Z');

describe('team standup rules (#998)', () => {
  it('parses selected days in calendar order, starting with Monday', () => {
    expect(parseRule('FREQ=WEEKLY;BYDAY=SU,MO,SA;INTERVAL=3')).toEqual({
      days: ['MO', 'SA', 'SU'],
      interval: 3,
    });
    expect(parseRule(daily.rrule)).toEqual({
      days: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'],
      interval: 1,
    });
  });

  it.each([
    'FREQ=MONTHLY',
    'FREQ=MONTHLY;BYMONTHDAY=0',
    'FREQ=MONTHLY;BYMONTHDAY=32',
    'FREQ=MONTHLY;BYMONTHDAY=-2',
    'FREQ=MONTHLY;BYDAY=MO',
    'FREQ=MONTHLY;BYDAY=1XX',
    'FREQ=MONTHLY;BYDAY=6TU',
    'FREQ=MONTHLY;BYDAY=-2MO',
    'FREQ=MONTHLY;BYDAY=1FR;BYMONTHDAY=4',
    'FREQ=MONTHLY;BYDAY=1WE;INTERVAL=2',
    'FREQ=MONTHLY;INTERVAL=0;BYMONTHDAY=1',
    'FREQ=MONTHLY;INTERVAL=9007199254740991;BYMONTHDAY=1',
    'FREQ=DAILY;INTERVAL=2',
    'FREQ=WEEKLY',
    'FREQ=WEEKLY;BYDAY=',
    'FREQ=WEEKLY;BYDAY=MO,MO',
    'FREQ=WEEKLY;BYDAY=XX',
    'FREQ=WEEKLY;BYDAY=MO;COUNT=1',
    'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;INTERVAL=3',
    'FREQ=WEEKLY;INTERVAL=0;BYDAY=MO',
    'FREQ=WEEKLY;INTERVAL=-1;BYDAY=MO',
    'FREQ=WEEKLY;INTERVAL=1.5;BYDAY=MO',
    'FREQ=WEEKLY;INTERVAL=9007199254740992;BYDAY=MO',
  ])('rejects unsupported or ambiguous RRULE %s', (rrule) => {
    expect(() => validateRule({ ...daily, rrule })).toThrow();
  });

  it.each([
    { startDate: '2027-02-29' },
    { endDate: '2027-01-03' },
    { endDate: '2027-05-01T00:00:00Z' },
    { time: '24:00' },
    { time: '09:60' },
    { time: '9:00' },
    { timeZone: 'Region/Unknown' },
    { timeZone: '+05:00' },
    { timeZone: undefined },
  ])('rejects invalid schedule fields %j', (changes) => {
    expect(() => validateRule({ ...daily, ...changes } as ScheduleRule)).toThrow();
  });
});

describe('monthly and quarterly starts', () => {
  const monthly = (pattern: string) => ({ ...daily, rrule: 'FREQ=MONTHLY;' + pattern });

  it('decodes only the calendar patterns supported by the editor', () => {
    expect(parseMonthlyRule('FREQ=MONTHLY;BYMONTHDAY=-1')).toEqual({ interval: 1, monthDay: -1 });
    expect(parseMonthlyRule('FREQ=MONTHLY;BYDAY=-1FR;INTERVAL=3')).toEqual({
      interval: 3,
      ordinal: -1,
      weekday: 'FR',
    });
    expect(() => parseMonthlyRule('FREQ=WEEKLY;BYDAY=MO')).toThrow();
    expect(() => parseRule('FREQ=MONTHLY;BYDAY=1MO')).toThrow();
  });

  it.each([
    ['BYMONTHDAY=31', ['2027-01-31', '2027-03-31', '2027-05-31']],
    ['BYDAY=5MO', ['2027-03-29', '2027-05-31', '2027-08-30']],
    ['INTERVAL=3;BYMONTHDAY=31', ['2027-01-31', '2027-07-31', '2027-10-31']],
    ['INTERVAL=3;BYDAY=-1FR', ['2027-01-29', '2027-04-30', '2027-07-30']],
  ] as const)(
    'matches the preview and job for %s without rolling missing dates forward',
    (pattern, dates) => {
      const rule = monthly(pattern);
      const preview = upcomingStarts(rule, jan1, {});
      expect(preview.map((at) => localDate(at, rule.timeZone))).toEqual(dates);
      dates.forEach((date, i) => expect(occurrenceOn(rule, date)).toEqual(preview[i]));
      expect(occurrenceOn(rule, '2027-02-28')).toBeNull();
      expect(occurrenceOn(rule, '2027-03-01')).toBeNull();
    },
  );

  it('anchors quarters to the partial first month across years, skips and pauses', () => {
    const rule = {
      ...monthly('INTERVAL=3;BYDAY=1MO'),
      startDate: '2027-11-10',
      endDate: '2028-08-07',
    };
    const dates = [
      new Date('2028-02-07T14:00:00Z'),
      new Date('2028-05-01T13:00:00Z'),
      new Date('2028-08-07T13:00:00Z'),
    ];
    expect(nextStarts(rule, jan1, 4)).toEqual(dates);
    const skipped = { ...rule, skipped: [dates[0].toISOString()] };
    expect(occurrenceOn(skipped, '2028-02-07')).toBeNull();
    expect(nextStarts(skipped, jan1)).toEqual(dates.slice(1));
    expect(nextStarts({ ...rule, paused: true }, jan1)).toEqual([]);
    expect(nextStarts({ ...rule, activeFrom: dates[1].toISOString() }, jan1)).toEqual(
      dates.slice(2),
    );
    expect(occurrenceOn(rule, '2028-11-06')).toBeNull();
  });

  it('distinguishes the last day of leap February from the 31st', () => {
    const rule = monthly('BYMONTHDAY=-1');
    expect(occurrenceOn(rule, '2028-02-28')).toBeNull();
    expect(occurrenceOn(rule, '2028-02-29')).toEqual(new Date('2028-02-29T14:00:00Z'));
    expect(occurrenceOn(monthly('BYMONTHDAY=31'), '2028-02-29')).toBeNull();
  });

  it('skips the spring gap on the second Sunday without shifting the requested time', () => {
    const rule = { ...monthly('BYDAY=2SU'), time: '02:30' };
    expect(occurrenceOn(rule, '2027-03-14')).toBeNull();
    expect(nextStarts(rule, new Date('2027-03-01T00:00:00Z'), 1)).toEqual([
      new Date('2027-04-11T06:30:00Z'),
    ]);
  });
});

describe('eligible starts', () => {
  it('keeps the original fortnight when an occurrence is skipped or the time changes', () => {
    const dates = nextStarts(alternate, jan1);
    expect(dates.map((d) => d.toISOString())).toEqual([
      '2027-01-04T14:00:00.000Z',
      '2027-01-18T14:00:00.000Z',
      '2027-02-01T14:00:00.000Z',
    ]);
    const schedule = { ...alternate, skipped: [dates[0].toISOString()] };
    expect(occurrenceOn(schedule, '2027-01-04')).toBeNull();
    expect(nextStarts(schedule, jan1, 1)).toEqual([dates[1]]);
    expect(nextStarts(schedule, dates[0], 1)).toEqual([dates[1]]);
    expect(nextStarts({ ...schedule, time: '10:00' }, jan1, 1)).toEqual([
      new Date('2027-01-04T15:00:00Z'),
    ]);
  });

  it('counts the partial start week and both date boundaries in the schedule zone', () => {
    const rule = {
      ...alternate,
      startDate: '2027-01-06',
      endDate: '2027-01-18',
      rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,SU',
    };
    expect(nextStarts(rule, jan1, 4)).toEqual([
      new Date('2027-01-06T14:00:00Z'),
      new Date('2027-01-10T14:00:00Z'),
      new Date('2027-01-18T14:00:00Z'),
    ]);
    expect(occurrenceOn(rule, '2027-01-04')).toBeNull();
    expect(occurrenceOn(rule, '2027-01-11')).toBeNull();
    expect(occurrenceOn(rule, '2027-01-20')).toBeNull();
  });

  it('never schedules an elapsed or paused start, even with an old preview reference', () => {
    const paused: StandupSchedule = {
      ...alternate,
      paused: true,
      activeFrom: jan1.toISOString(),
      skipped: [],
      revision: '1',
    };
    expect(nextStarts(paused, jan1)).toEqual([]);
    expect(occurrenceOn(paused, '2027-01-04')).toBeNull();
    const resumed = { ...paused, paused: false, activeFrom: '2027-01-18T14:00:00.000Z' };
    expect(nextStarts(resumed, jan1, 1)).toEqual([new Date('2027-02-01T14:00:00Z')]);
    expect(occurrenceOn(resumed, '2027-01-18')).toBeNull();
    expect(occurrenceOn(resumed, '2027-02-01')).toEqual(new Date('2027-02-01T14:00:00Z'));
  });

  it('does not iterate over empty weeks or generate dates outside the calendar', () => {
    const rule = { ...daily, rrule: 'FREQ=WEEKLY;INTERVAL=9007199254740991;BYDAY=MO' };
    expect(nextStarts(rule, jan1)).toEqual([new Date('2027-01-04T14:00:00Z')]);
    expect(nextStarts(rule, new Date('2040-05-30T10:00:00Z'))).toEqual([]);
  });

  it('omits weekends and keeps the local time across a daylight saving change', () => {
    const weekdays = { ...daily, rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' };
    expect(nextStarts(weekdays, new Date('2027-03-11T14:00:00Z'))).toEqual([
      new Date('2027-03-12T14:00:00Z'),
      new Date('2027-03-15T13:00:00Z'),
      new Date('2027-03-16T13:00:00Z'),
    ]);
    expect(occurrenceOn(weekdays, '2027-03-14')).toBeNull();
  });

  it('skips nonexistent wall times and starts only once at the first repeated time', () => {
    const gap = { ...daily, time: '02:30' };
    expect(occurrenceOn(gap, '2027-03-14')).toBeNull();
    expect(nextStarts(gap, new Date('2027-03-14T00:00:00Z'), 1)).toEqual([
      new Date('2027-03-15T06:30:00Z'),
    ]);
    const fold = { ...daily, time: '01:30' };
    expect(occurrenceOn(fold, '2027-11-07')).toEqual(new Date('2027-11-07T05:30:00Z'));
    expect(nextStarts(fold, new Date('2027-11-07T05:30:00Z'), 1)).toEqual([
      new Date('2027-11-08T06:30:00Z'),
    ]);
  });

  it.each([
    ['Pacific/Kiritimati', '2027-01-03T10:00:00Z'],
    ['Asia/Kathmandu', '2027-01-03T18:15:00Z'],
    ['UTC', '2027-01-04T00:00:00Z'],
    ['Pacific/Honolulu', '2027-01-04T10:00:00Z'],
  ])('matches the preview and job on local midnight in %s', (timeZone, utc) => {
    const rule = { ...daily, timeZone, time: '00:00', endDate: daily.startDate };
    const at = new Date(utc);
    expect(localDate(at, timeZone)).toBe(daily.startDate);
    expect(nextStarts(rule, new Date(at.getTime() - 1))).toEqual([at]);
    expect(occurrenceOn(rule, daily.startDate)).toEqual(at);
    expect(nextStarts(rule, at)).toEqual([]);
  });
});

it('excludes a manual start and an already used date after a time zone change', () => {
  const after = new Date('2027-01-04T12:00:00Z');
  const history = { lastStartedAt: '2027-01-04T11:00:00Z', scheduledDates: ['2027-01-05'] };
  expect(
    upcomingStarts(daily, after, history).map((date) => localDate(date, daily.timeZone)),
  ).toEqual(['2027-01-06', '2027-01-07', '2027-01-08']);
  expect(upcomingStarts(daily, after, history, 1)).toEqual([new Date('2027-01-06T14:00:00Z')]);
});
