/** The recurrence subset shared by Team Settings and the standup job (#998). */
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const DAY_MS = 86_400_000;

function repeatFields(rrule, frequency) {
  // Only accept the fields the editor can round-trip. In particular
  // don't silently discard a constraint and run more often than requested.
  if (typeof rrule !== 'string' || rrule.length > 100) throw new RangeError('Invalid recurrence');
  const [, freq, before, selector, after] =
    /^FREQ=([A-Z]+);(?:INTERVAL=([1-9]\d*);)?([^;]+)(?:;INTERVAL=([1-9]\d*))?$/.exec(rrule) ?? [];
  if (freq !== frequency || (before && after)) throw new RangeError('Invalid recurrence');
  const interval = Number(before ?? after ?? 1);
  if (!Number.isSafeInteger(interval)) throw new RangeError('Invalid recurrence interval');
  return { interval, selector };
}

export function parseRule(rrule) {
  if (rrule === 'FREQ=DAILY') return { days: [...DAYS], interval: 1 };
  const { interval, selector } = repeatFields(rrule, 'WEEKLY');
  if (!selector.startsWith('BYDAY=')) throw new RangeError('Expected weekdays');
  const selected = selector.slice('BYDAY='.length).split(',');
  const days = DAYS.filter((day) => selected.includes(day));
  if (days.length !== selected.length) throw new RangeError('Invalid or repeated weekday');
  return { days, interval };
}

export function parseMonthlyRule(rrule) {
  const { interval, selector } = repeatFields(rrule, 'MONTHLY');
  if (interval !== 1 && interval !== 3) throw new RangeError('Expected monthly or quarterly');
  const byDate = /^BYMONTHDAY=(-1|[1-9]|[12]\d|3[01])$/.exec(selector);
  if (byDate) return { interval, monthDay: Number(byDate[1]) };
  const byWeekday = /^BYDAY=(-1|[1-5])([A-Z]{2})$/.exec(selector);
  if (!byWeekday || !DAYS.includes(byWeekday[2])) throw new RangeError('Invalid monthly weekday');
  return { interval, ordinal: Number(byWeekday[1]), weekday: byWeekday[2] };
}

// UTC midnight here is just an integer coordinate for a calendar day. Week
// arithmetic must never assume that a local day lasts exactly 24 hours.
function dayNumber(date) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= '0001-01-01') {
    const ms = Date.parse(date + 'T00:00:00Z');
    if (Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date)) return ms / DAY_MS;
  }
  throw new RangeError('Invalid calendar date');
}

function formatter(timeZone) {
  // Some runtimes also accept numeric offsets, which are not IANA zone names.
  if (typeof timeZone !== 'string' || !/^[A-Za-z]/.test(timeZone)) {
    throw new RangeError('Invalid time zone');
  }
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function compile(rule) {
  const pattern =
    typeof rule.rrule === 'string' && rule.rrule.startsWith('FREQ=MONTHLY;')
      ? parseMonthlyRule(rule.rrule)
      : parseRule(rule.rrule);
  const start = dayNumber(rule.startDate);
  const end = dayNumber(rule.endDate === undefined ? '9999-12-31' : rule.endDate);
  if (end < start) throw new RangeError('End date must be on or after the start date');
  if (typeof rule.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) {
    throw new RangeError('Invalid standup time');
  }
  return { pattern, start, end, fmt: formatter(rule.timeZone) };
}

export function validateRule(rule) {
  compile(rule);
}

function wallTime(fmt, at) {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    fmt.formatToParts(at).map(({ type, value }) => [type, value]),
  );
  return `${year.padStart(4, '0')}-${month}-${day}T${hour}:${minute}:${second}`;
}

export function localDate(at, timeZone) {
  return wallTime(formatter(timeZone), at).slice(0, 10);
}

// Treat the requested clock reading as UTC, then try the zone offsets on
// either side of a possible transition. During a fold the earlier offset
// wins. In a gap neither instant round-trips, so that occurrence is omitted.
function instant(fmt, date, time) {
  const wall = date + 'T' + time + ':00';
  const nominal = Date.parse(wall + 'Z');
  for (const probe of [nominal - DAY_MS, nominal + DAY_MS]) {
    const offset = Date.parse(wallTime(fmt, probe) + 'Z') - probe;
    const at = nominal - offset;
    if (wallTime(fmt, at) === wall) return new Date(at);
  }
  return null;
}

function weekday(day) {
  return (new Date(day * DAY_MS).getUTCDay() + 6) % 7;
}

function* weeklyDays({ days, interval }, start, first, last) {
  const monday = start - weekday(start);
  const period = 7 * interval;
  const fromWeek = monday + Math.floor((first - monday) / period) * period;
  for (let week = fromWeek; week <= last; week += period) {
    for (const day of days) yield week + DAYS.indexOf(day);
  }
}

function monthNumber(day) {
  const date = new Date(day * DAY_MS);
  return 12 * date.getUTCFullYear() + date.getUTCMonth();
}

function* monthlyDays(pattern, start, first, last) {
  const { interval, monthDay, ordinal } = pattern;
  const anchor = monthNumber(start);
  const from = anchor + Math.floor((monthNumber(first) - anchor) / interval) * interval;
  const through = monthNumber(last);
  const cursor = new Date(0);
  for (let month = from; month <= through; month += interval) {
    const begin = cursor.setUTCFullYear(0, month, 1) / DAY_MS;
    const end = cursor.setUTCFullYear(0, month + 1, 0) / DAY_MS;
    let day;
    if (monthDay !== undefined) {
      day = monthDay === -1 ? end : begin + monthDay - 1;
    } else {
      const target = DAYS.indexOf(pattern.weekday);
      day =
        ordinal === -1
          ? end - ((weekday(end) - target + 7) % 7)
          : begin + ((target - weekday(begin) + 7) % 7) + 7 * (ordinal - 1);
    }
    // A missing 31st or fifth weekday never rolls into the next month.
    if (day <= end) yield day;
  }
}

// Jump straight to the cycle containing the lower bound. The start date
// anchors the cycle even after a pause, skipped start or partial first month.
function starts(schedule, after, count, onDate) {
  const { pattern, start, end, fmt } = compile(schedule);
  if (schedule.paused || count === 0) return [];
  const lower = Math.max(after, schedule.activeFrom ? Date.parse(schedule.activeFrom) : -Infinity);
  const first = Math.max(start, onDate ?? dayNumber(wallTime(fmt, lower).slice(0, 10)));
  const last = Math.min(end, onDate ?? end);
  const candidates = pattern.days ? weeklyDays : monthlyDays;
  const skipped = new Set((schedule.skipped ?? []).map((at) => Date.parse(at)));
  const results = [];
  for (const n of candidates(pattern, start, first, last)) {
    if (n < first || n > last) continue;
    const date = new Date(n * DAY_MS).toISOString().slice(0, 10);
    const at = instant(fmt, date, schedule.time);
    if (at && at.getTime() > lower && !skipped.has(at.getTime())) results.push(at);
    if (results.length === count) return results;
  }
  return results;
}

export function nextStarts(schedule, after, count = 3) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Invalid preview size');
  return starts(schedule, after.getTime(), count);
}

export function occurrenceOn(schedule, date) {
  return starts(schedule, -Infinity, 1, dayNumber(date))[0] ?? null;
}

/**
 * The preview and "Skip next" must agree even after a manual start or zone edit.
 * Honor both the date on which a scheduled start was created and the date of
 * the latest start in the selected zone.
 */
export function upcomingStarts(schedule, after, { lastStartedAt, scheduledDates = [] }, count = 3) {
  const used = new Set(scheduledDates);
  if (lastStartedAt) used.add(localDate(new Date(lastStartedAt), schedule.timeZone));
  return nextStarts(schedule, after, count + used.size)
    .filter((at) => !used.has(localDate(at, schedule.timeZone)))
    .slice(0, count);
}
