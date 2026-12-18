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
  'diskRead',
  'diskWrite',
] as const;
export type Series = (typeof SERIES)[number];

export const MINUTE_MS = 60_000;

/**
 * A minute: when it began, and each series' average and peak over its points. Null for a
 * series not measured in it: the GPU (D29) or the disk's reads and writes (D33) before
 * minitart read them, or when it could not.
 */
export type MinuteSample = { at: number } & Record<Series, number | null> &
  Record<`${Series}Max`, number | null>;

/**
 * Why jobs waited in a minute, as the manager saw it on each round (D30): kept in the same
 * row as the minute's charts. Whole numbers, and null where not known.
 */
export const QUEUE_FIELDS = [
  /** The most of minitart's jobs queued on GitHub at once, of each kind. */
  'queuedLinux',
  'queuedMacos',
  /** The most VMs running a job at once, of each kind. */
  'runningLinux',
  'runningMacos',
  /** The most VMs on their way at once (cloning, booting, waiting for a job), of each kind. */
  'startingLinux',
  'startingMacos',
  /** The least memory macOS had to spare when the start check read it, in megabytes. */
  'availableMb',
  /** Rounds in which memory held back a VM the queue wanted (D22). */
  'memoryHeld',
  /** Rounds that read GitHub, and how many of those failed (a repo, or all of them). */
  'polls',
  'pollFailed',
  /** The slowest of those readings, in milliseconds. */
  'pollMs',
  /** Rounds that asked GitHub nothing, because GitHub said to wait (a rate limit). */
  'backoff',
  /** 1 when minitart was draining, or the Mac's network was not closed (D21), in the minute. */
  'draining',
  'blocked',
] as const;
export type QueueField = (typeof QUEUE_FIELDS)[number];
export type MinuteQueue = Record<QueueField, number | null>;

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
const MAYBE: ReadonlySet<Series> = new Set(['gpuVms', 'gpuOther', 'diskRead', 'diskWrite']);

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
