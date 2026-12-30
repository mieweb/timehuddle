/** The recurrence subset shared by Team Settings and the standup job (#998). */
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const DAY_MS = 86_400_000;

export function parseRule(rrule) {
  if (rrule === 'FREQ=DAILY') return { days: [...DAYS], interval: 1 };
  // Only accept the weekly fields the editor can round-trip. In particular
  // don't silently discard a constraint and run more often than requested.
  if (typeof rrule !== 'string' || rrule.length > 100) throw new RangeError('Invalid recurrence');
  const match =
    /^FREQ=WEEKLY;(?:INTERVAL=([1-9]\d*);)?BYDAY=([A-Z,]+)(?:;INTERVAL=([1-9]\d*))?$/.exec(rrule);
  if (!match || (match[1] && match[3])) throw new RangeError('Invalid weekly recurrence');
  const interval = Number(match[1] ?? match[3] ?? 1);
  if (!Number.isSafeInteger(interval)) throw new RangeError('Invalid number of weeks');
  const selected = match[2].split(',');
  const days = DAYS.filter((day) => selected.includes(day));
  if (days.length !== selected.length) throw new RangeError('Invalid or repeated weekday');
  return { days, interval };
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
  const { days, interval } = parseRule(rule.rrule);
  const start = dayNumber(rule.startDate);
  const end = dayNumber(rule.endDate === undefined ? '9999-12-31' : rule.endDate);
  if (end < start) throw new RangeError('End date must be on or after the start date');
  if (typeof rule.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) {
    throw new RangeError('Invalid standup time');
  }
  return { days, interval, start, end, fmt: formatter(rule.timeZone) };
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

// Jump straight to the cycle containing the lower bound, then visit only
// selected weekdays. The start date anchors the cycle even after a pause.
function starts(schedule, after, count, onDate) {
  const { days, interval, start, end, fmt } = compile(schedule);
  if (schedule.paused || count === 0) return [];
  const lower = Math.max(after, schedule.activeFrom ? Date.parse(schedule.activeFrom) : -Infinity);
  const first = Math.max(start, onDate ?? dayNumber(wallTime(fmt, lower).slice(0, 10)));
  const last = Math.min(end, onDate ?? end);
  const monday = start - ((new Date(start * DAY_MS).getUTCDay() + 6) % 7);
  const period = 7 * interval;
  const fromWeek = monday + Math.floor((first - monday) / period) * period;
  const skipped = new Set((schedule.skipped ?? []).map((at) => Date.parse(at)));
  const results = [];
  for (let week = fromWeek; week <= last; week += period) {
    for (const day of days) {
      const n = week + DAYS.indexOf(day);
      if (n < first || n > last) continue;
      const date = new Date(n * DAY_MS).toISOString().slice(0, 10);
      const at = instant(fmt, date, schedule.time);
      if (at && at.getTime() > lower && !skipped.has(at.getTime())) results.push(at);
      if (results.length === count) return results;
    }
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
