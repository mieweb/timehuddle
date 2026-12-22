/** A stretch of time, epoch ms. */
export interface TimeSpan {
  start: number;
  end: number;
}

/** Whole seconds covered by at least one of `spans`; overlapping time counts once. */
export declare function coveredSeconds(spans: readonly TimeSpan[]): number;
