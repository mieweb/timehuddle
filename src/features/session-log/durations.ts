/** Minutes as the time log shows and reads them (#981). */

/** Whole minutes as `H:MM`, e.g. 90 → `1:30`. */
export function formatHmm(minutes: number): string {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * A typed time in whole minutes: `1:30`, `1.5`, `90m`, `1h`, `1h 30m`. Null
 * when empty, NaN when it can't be read.
 */
export function parseDuration(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d+):([0-5]\d)$/))) return +m[1] * 60 + +m[2];
  if ((m = s.match(/^(\d+(?:\.\d+)?)$/))) return Math.round(+m[1] * 60);
  if ((m = s.match(/^(\d+)\s*m$/))) return +m[1];
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+)\s*m)?$/)))
    return Math.round(+m[1] * 60) + (m[2] ? +m[2] : 0);
  return NaN;
}

/**
 * Sets one ticket's minutes and shares the rest of `total` across the others
 * in proportion to what they had (evenly if they had nothing), so the shares
 * always add up to `total`. Leftover minutes go to the largest remainders.
 */
export function rebalance(current: number[], index: number, value: number, total: number) {
  if (current.length < 2) return [total];
  const own = Math.max(0, Math.min(total, Math.round(value)));
  const rest = total - own;
  const others = current.map((m, i) => (i === index ? 0 : Math.max(0, m)));
  const weights = others.some(Boolean) ? others : others.map((_, i) => (i === index ? 0 : 1));
  const out = distribute(rest, weights);
  out[index] = own;
  return out;
}

/** Mirror the server's splitByDays, including whole-minute ties in date order. */
export function distribute(total: number, weights: number[]) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum) return weights.map((_, i) => (i === 0 ? total : 0));
  const exact = weights.map((weight) => (total * weight) / sum);
  const out = exact.map(Math.floor);
  const left = total - out.reduce((a, b) => a + b, 0);
  exact
    .map((value, i) => ({ i, fraction: value - out[i] }))
    .sort((a, b) => b.fraction - a.fraction || a.i - b.i)
    .slice(0, left)
    .forEach(({ i }) => out[i]++);
  return out;
}
