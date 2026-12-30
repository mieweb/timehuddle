/**
 * Time covered by spans that may overlap (#981): with parallel ticket timers a
 * person's timers can run side by side, and a day's total counts the time
 * they overlap once. Shared by the server's Work week and the app's timesheet.
 */

/**
 * Whole seconds covered by at least one of `spans`, each `{ start, end }` in
 * epoch ms. Empty or reversed spans cover nothing.
 * @param {ReadonlyArray<{ start: number, end: number }>} spans
 * @returns {number}
 */
export function coveredSeconds(spans) {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  let coveredMs = 0;
  let reach = -Infinity;
  for (const { start, end } of sorted) {
    if (end <= reach) continue;
    coveredMs += end - Math.max(start, reach);
    reach = end;
  }
  return Math.floor(coveredMs / 1000);
}
