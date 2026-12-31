export type Weekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

export interface ScheduleRule {
  rrule: string;
  /** Local HH:mm in the schedule's IANA zone. */
  time: string;
  timeZone: string;
  /** Inclusive calendar dates (YYYY-MM-DD). */
  startDate: string;
  endDate?: string;
}

export interface StandupSchedule extends ScheduleRule {
  paused: boolean;
  /** ISO instants, so a skip cannot move to the next start after an edit. */
  skipped: string[];
  revision: string;
  /** Only starts strictly after this ISO instant can run. */
  activeFrom: string;
}

type Schedule = ScheduleRule & Partial<StandupSchedule>;

export declare function validateRule(rule: ScheduleRule): void;
export declare function parseRule(rrule: string): { days: Weekday[]; interval: number };
/** Monthly or quarterly. A month day or ordinal of -1 means last. */
export declare function parseMonthlyRule(
  rrule: string,
): { interval: 1 | 3; monthDay: number } | { interval: 1 | 3; ordinal: number; weekday: Weekday };
export declare function localDate(at: Date, timeZone: string): string;
/** The first `count` starts strictly after `after` (default 3). */
export declare function nextStarts(schedule: Schedule, after: Date, count?: number): Date[];
/** The eligible start on this local YYYY-MM-DD, if any, including a past-due one. */
export declare function occurrenceOn(schedule: Schedule, date: string): Date | null;

export interface StandupHistory {
  lastStartedAt?: string;
  scheduledDates?: string[];
}
export declare function upcomingStarts(
  schedule: Schedule,
  after: Date,
  history: StandupHistory,
  count?: number,
): Date[];
