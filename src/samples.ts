// The charts' points kept on disk: one a minute, its average and its peak, for the History
// view and for the Now view's hour after a restart. Kept forever unless the owner sets a
// limit (This Mac, Settings).

import type { ResourcePoint } from './resources.ts';

/** The series a point has, each kept a minute as its average and its peak. */
export const SERIES = [
  'cpuVms',
  'cpuOther',
  'memVms',
  'memOther',
  'netVmsDown',
  'netVmsUp',
  'netOtherDown',
  'netOtherUp',
  'diskUsed',
  'gpuVms',
  'gpuOther',
] as const;
export type Series = (typeof SERIES)[number];

export const MINUTE_MS = 60_000;

/**
 * A minute: when it began, and each series' average and peak over its points. Null for a
 * series not measured in it: the GPU before minitart read it, or when it could not (D29).
 */
export type MinuteSample = { at: number } & Record<Series, number | null> &
  Record<`${Series}Max`, number | null>;

/** Averages a minute's points, and keeps their peaks, of those that measured each series. */
export function summarise(at: number, points: readonly ResourcePoint[]): MinuteSample {
  const sample = { at } as MinuteSample;
  for (const series of SERIES) {
    const values = points
      .map((point) => point[series])
      .filter((value): value is number => value !== null && value !== undefined);
    sample[series] = values.length
      ? round(values.reduce((sum, value) => sum + value, 0) / values.length)
      : null;
    sample[`${series}Max`] = values.length ? round(Math.max(...values)) : null;
  }
  return sample;
}

/** The series that may not have been measured; the others are always there. */
const MAYBE: ReadonlySet<Series> = new Set(['gpuVms', 'gpuOther']);

/** A minute as a chart point: its averages. */
export function asPoint(sample: MinuteSample): ResourcePoint {
  const point: Record<string, number | null> = { at: sample.at };
  for (const series of SERIES) {
    point[series] = sample[series] ?? (MAYBE.has(series) ? null : 0);
  }
  return point as unknown as ResourcePoint;
}

/**
 * Gathers the points of each minute and hands the minute over once a point of a later one
 * comes. A point at or before one already taken is ignored.
 */
export class Minutes {
  #at: number | null = null;
  #points: ResourcePoint[] = [];
  #newest = -Infinity;

  add(point: ResourcePoint): MinuteSample | null {
    if (point.at <= this.#newest) return null;
    this.#newest = point.at;
    const minute = Math.floor(point.at / MINUTE_MS) * MINUTE_MS;
    let done: MinuteSample | null = null;
    if (this.#at !== null && minute !== this.#at && this.#points.length) {
      done = summarise(this.#at, this.#points);
      this.#points = [];
    }
    this.#at = minute;
    this.#points.push(point);
    return done;
  }

  /** The minute being gathered, as it is so far: for a stop, so that it is not lost. */
  flush(): MinuteSample | null {
    if (this.#at === null || !this.#points.length) return null;
    const done = summarise(this.#at, this.#points);
    this.#points = [];
    return done;
  }
}

/** A step of whole minutes, at least one: what both histories gather by. */
export function wholeMinutes(stepMs: number): number {
  return Math.max(MINUTE_MS, Math.round(stepMs / MINUTE_MS) * MINUTE_MS);
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
