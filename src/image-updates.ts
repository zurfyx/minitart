// Whether the image a kind's own was built from has a newer version, for the dashboard (D11).
// The registry is asked once a day and nothing is downloaded: rebuilding is the owner's call.

import type { ImageRecord } from './image.ts';
import { parseRef, type Answer, type Published } from './registry.ts';
import type { Tart } from './tart.ts';

const DAY_MS = 24 * 60 * 60_000;
/** After no answer, the registry is asked again sooner. */
const RETRY_MS = 60 * 60_000;

/** What the registry has now: a version other than the one an image was built from, and its size. */
export interface Latest {
  newer: boolean;
  bytes: number;
}

export class ImageUpdates {
  readonly #tart: Pick<Tart, 'digest'>;
  readonly #published: (ref: string) => Promise<Answer>;
  readonly #now: () => number;
  readonly #latest = new Map<string, Published>();
  /** The version of each download on the Mac, for images whose record does not say theirs. */
  readonly #here = new Map<string, string | null>();
  readonly #askAt = new Map<string, number>();

  constructor(
    tart: Pick<Tart, 'digest'>,
    published: (ref: string) => Promise<Answer>,
    now: () => number = Date.now,
  ) {
    this.#tart = tart;
    this.#published = published;
    this.#now = now;
  }

  /** Asks the registry of each image whose day has passed. */
  async check(images: Iterable<ImageRecord>): Promise<void> {
    for (const { from } of images) {
      const ref = from === null ? null : parseRef(from);
      // The owner's own image is in no registry, and a digest is one version for good.
      if (from === null || ref === null || ref.digest !== null) continue;
      if (this.#now() < (this.#askAt.get(from) ?? 0)) continue;
      // Set first: this is called every minute, and an answer can take longer.
      this.#askAt.set(from, this.#now() + RETRY_MS);
      const latest = await this.#published(from);
      if (latest === null || latest === 'unreachable') continue;
      this.#here.set(from, await this.#tart.digest(from));
      this.#latest.set(from, latest);
      this.#askAt.set(from, this.#now() + DAY_MS);
    }
  }

  /** What the registry had when last asked, or null when that is not known. */
  latest(image: ImageRecord): Latest | null {
    if (image.from === null) return null;
    const latest = this.#latest.get(image.from);
    const built = image.digest ?? this.#here.get(image.from) ?? null;
    if (latest === undefined || built === null) return null;
    return { newer: latest.digest !== built, bytes: latest.bytes };
  }
}
