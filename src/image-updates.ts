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
  /** What each registry said, and when it was asked. */
  readonly #latest = new Map<string, Published & { askedAt: number }>();
  /** What an image was built from, for a record that does not say, by `from` and `builtAt`. */
  readonly #guessed = new Map<string, string>();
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

  /** Asks the registry of each image whose day has passed, or that was built since. */
  async check(images: Iterable<ImageRecord>): Promise<void> {
    for (const image of images) {
      const { from, builtAt } = image;
      const ref = from === null ? null : parseRef(from);
      // The owner's own image is in no registry, and a digest is one version for good.
      if (from === null || ref === null || ref.digest !== null) continue;
      const now = this.#now();
      const known = this.#latest.get(from);
      const rebuilt = known !== undefined && this.#stale(image, known);
      if (now < (this.#askAt.get(from) ?? 0) && !rebuilt) continue;
      // Set first: this is called every minute, and an answer can take longer.
      this.#askAt.set(from, now + RETRY_MS);
      if (image.digest === null && builtAt !== null) {
        // The download it was built from, if it is still the one on the Mac.
        const here = await this.#tart.digest(from, builtAt);
        if (here !== null) this.#guessed.set(`${from} ${builtAt}`, here);
      }
      if (rebuilt) this.#latest.delete(from);
      const latest = await this.#published(from);
      if (latest === null || latest === 'unreachable') continue;
      this.#latest.set(from, { ...latest, askedAt: now });
      this.#askAt.set(from, now + DAY_MS);
    }
  }

  /** Whether the image was built, from another version, after the registry was asked. */
  #stale(image: ImageRecord, latest: Published & { askedAt: number }): boolean {
    return (
      image.digest !== null &&
      image.digest !== latest.digest &&
      image.builtAt !== null &&
      image.builtAt >= latest.askedAt &&
      // A clock set back since would have it asked for every minute.
      image.builtAt <= this.#now()
    );
  }

  /** What the registry had when last asked, or null when that is not known. */
  latest(image: ImageRecord): Latest | null {
    if (image.from === null) return null;
    const latest = this.#latest.get(image.from);
    const built = image.digest ?? this.#guessed.get(`${image.from} ${image.builtAt}`) ?? null;
    if (latest === undefined || built === null || this.#stale(image, latest)) return null;
    return { newer: latest.digest !== built, bytes: latest.bytes };
  }
}
