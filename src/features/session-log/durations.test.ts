import { describe, expect, it } from 'vitest';

import { formatHmm, parseDuration, rebalance } from './durations';

describe('formatHmm', () => {
  it('writes minutes as H:MM', () => {
    expect(formatHmm(0)).toBe('0:00');
    expect(formatHmm(90)).toBe('1:30');
    expect(formatHmm(485)).toBe('8:05');
  });
});

describe('parseDuration', () => {
  it('reads the usual ways of writing a time', () => {
    expect(parseDuration('1:30')).toBe(90);
    expect(parseDuration('1.5')).toBe(90);
    expect(parseDuration('45m')).toBe(45);
    expect(parseDuration('2h')).toBe(120);
    expect(parseDuration('1h 15m')).toBe(75);
  });

  it('is null when empty and NaN when unreadable', () => {
    expect(parseDuration('  ')).toBeNull();
    expect(parseDuration('1:75')).toBeNaN();
    expect(parseDuration('soon')).toBeNaN();
  });
});

describe('rebalance', () => {
  it('keeps the total while one share moves', () => {
    expect(rebalance([60, 60, 60], 0, 120, 180)).toEqual([120, 30, 30]);
  });

  it('shares the rest in proportion to what the others had', () => {
    expect(rebalance([60, 90, 30], 0, 0, 180)).toEqual([0, 135, 45]);
  });

  it('shares evenly when the others had nothing, leftovers to the first', () => {
    expect(rebalance([100, 0, 0], 0, 99, 100)).toEqual([99, 1, 0]);
  });

  it('clamps to the total', () => {
    expect(rebalance([50, 50], 1, 500, 100)).toEqual([0, 100]);
  });
});
