import { coveredSeconds } from '@timehuddle/time-spans';

const DAY_MS = 86_400_000;

/**
 * Resolve each calendar boundary in the viewer's zone. UTC dates here are
 * labels only. Local days can be shorter or longer than 24 hours, and a
 * clock change can even skip midnight. Find the first instant on or after
 * the label, bracketed by the previous and following UTC midnights.
 */
export function workWeekBounds(date, tz) {
  const first = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(first) || new Date(first).toISOString().slice(0, 10) !== date) return [];
  let format;
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format;
  } catch {
    // Match the other timer reads for an invalid client zone.
    format = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' }).format;
  }
  const boundaries = Array.from({ length: 8 }, (_, i) => {
    const utc = first + i * DAY_MS;
    const label = new Date(utc).toISOString().slice(0, 10);
    let low = utc - DAY_MS;
    let high = utc + DAY_MS;
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      if (format(mid) < label) low = mid;
      else high = mid;
    }
    return { date: label, start: high };
  });
  return boundaries.slice(0, 7).map((day, i) => ({ ...day, end: boundaries[i + 1].start }));
}

/** An edited run spans its saved duration. Clip before merging parallel runs. */
export function workWeekTotals(days, timers, now) {
  const spans = timers.map((timer) => ({
    start: timer.startTime,
    end: timer.endTime == null ? now : timer.startTime + (timer.durationSeconds ?? 0) * 1000,
  }));
  return days.map(({ date, start, end }) => ({
    date,
    totalSeconds: coveredSeconds(
      spans.map((span) => ({ start: Math.max(start, span.start), end: Math.min(end, span.end) })),
    ),
  }));
}
