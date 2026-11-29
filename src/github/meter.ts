// What minitart asks of GitHub, for the dashboard's GitHub view: the requests of the last
// hour, how they were answered, and the rate limit GitHub reported. A request answered "not
// modified" (an ETag that still holds, client.ts) is free: GitHub does not count it against
// the limit.

import type { Fetch } from './client.ts';

export interface ApiUsage {
  /** Requests since `since`: the last hour, or since minitart started if that is later. */
  requests: number;
  /** Of those, answered "not modified", which the rate limit does not count. */
  notModified: number;
  /** Of those, that failed: an error status (some expected, such as a busy runner), or none. */
  failed: number;
  since: number;
  /**
   * The rate limit of the installation with the least left, as GitHub last reported it, or
   * null when none has been reported since the last reset.
   */
  rateLimit: { limit: number; remaining: number; resetAt: number } | null;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Counts = { ok: number; notModified: number; failed: number };

export class ApiMeter {
  readonly #now: () => number;
  readonly #started: number;
  /** A minute each, oldest first, an hour of them: the same size however busy GitHub is. */
  readonly #minutes: ({ at: number } & Counts)[] = [];
  /**
   * Each installation's limit, by a hash of the token it answered: an App installed on two
   * accounts has two limits, and one running out must not hide behind the other.
   */
  readonly #limits = new Map<string, NonNullable<ApiUsage['rateLimit']>>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#started = now();
  }

  /** `fetchImpl`, with each request it makes counted. */
  wrap(fetchImpl: Fetch): Fetch {
    return async (url, init) => {
      let response: Response;
      try {
        response = await fetchImpl(url, init);
      } catch (error) {
        this.#add('failed');
        throw error;
      }
      this.#add(response.status === 304 ? 'notModified' : response.ok ? 'ok' : 'failed');
      this.#noteRateLimit(url, init, response.headers);
      return response;
    };
  }

  usage(): ApiUsage {
    const now = this.#now();
    const since = Math.max(this.#started, now - HOUR_MS);
    const counts: Counts = { ok: 0, notModified: 0, failed: 0 };
    for (const minute of this.#minutes) {
      if (minute.at < now - HOUR_MS) continue;
      counts.ok += minute.ok;
      counts.notModified += minute.notModified;
      counts.failed += minute.failed;
    }
    // A limit whose reset has passed says nothing about now.
    let least: ApiUsage['rateLimit'] = null;
    for (const [key, limit] of this.#limits) {
      if (limit.resetAt <= now) {
        this.#limits.delete(key);
        continue;
      }
      if (!least || limit.remaining / limit.limit < least.remaining / least.limit) least = limit;
    }
    return {
      requests: counts.ok + counts.notModified + counts.failed,
      notModified: counts.notModified,
      failed: counts.failed,
      since,
      rateLimit: least,
    };
  }

  #add(answer: keyof Counts): void {
    const at = this.#now() - (this.#now() % MINUTE_MS);
    let minute = this.#minutes.at(-1);
    if (minute?.at !== at) {
      minute = { at, ok: 0, notModified: 0, failed: 0 };
      this.#minutes.push(minute);
      while ((this.#minutes[0]?.at ?? at) < at - HOUR_MS) this.#minutes.shift();
    }
    minute[answer]++;
  }

  #noteRateLimit(url: string, init: RequestInit | undefined, headers: Headers): void {
    // The App's own requests, signed as the App, have a limit of their own: not the one jobs
    // are read under.
    const path = new URL(url).pathname;
    if (path.startsWith('/app/') || path.startsWith('/app-manifests/')) return;
    // The REST API's own limit; others (search, the GraphQL API) are not what minitart uses.
    const resource = headers.get('x-ratelimit-resource');
    if (resource !== null && resource !== 'core') return;
    const whole = (name: string) => {
      const value = headers.get(name) ?? '';
      return /^\d+$/.test(value) ? Number(value) : null;
    };
    const limit = whole('x-ratelimit-limit');
    const remaining = whole('x-ratelimit-remaining');
    const reset = whole('x-ratelimit-reset');
    if (!limit || remaining === null || !reset) return;
    const key = hash(new Headers(init?.headers).get('authorization') ?? '');
    const known = this.#limits.get(key);
    const resetAt = reset * 1000;
    // GitHub's answers can arrive out of order, and its regions disagree: within one window
    // the least left is the one to believe.
    if (known && known.resetAt === resetAt && known.remaining < remaining) return;
    this.#limits.set(key, { limit, remaining, resetAt });
  }
}

/** A short hash of a token, so that the token itself is never kept (FNV-1a). */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16);
}
