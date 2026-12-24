import { describe, expect, it } from 'vitest';

import { coveredSeconds } from './index.js';

const s = (startSec: number, endSec: number) => ({ start: startSec * 1000, end: endSec * 1000 });

describe('coveredSeconds (#981)', () => {
  it('adds spans that do not touch', () => {
    expect(coveredSeconds([s(0, 60), s(120, 180)])).toBe(120);
  });

  it('counts overlapping time once, in any order', () => {
    expect(coveredSeconds([s(30, 90), s(0, 60)])).toBe(90);
    expect(coveredSeconds([s(0, 600), s(60, 120), s(300, 900)])).toBe(900);
  });

  it('covers nothing for no spans, or empty and reversed ones', () => {
    expect(coveredSeconds([])).toBe(0);
    expect(coveredSeconds([s(5, 5), s(9, 3)])).toBe(0);
  });
});
