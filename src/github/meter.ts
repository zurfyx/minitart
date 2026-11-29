// What minitart asks of GitHub, for the dashboard's GitHub view: each request of the last
// hour, how it was answered, and the rate limit GitHub reported with the latest answer.
// A request answered "not modified" (an ETag that still holds, client.ts) is free: GitHub
// does not count it against the limit.

import type { Fetch } from './client.ts';

export interface ApiUsage {
  /** Requests in the last hour. */
  requests: number;
  /** Of those, answered "not modified", which the rate limit does not count. */
  notModified: number;
  /** Of those, that failed: an error status, or no answer at all. */
  failed: number;
  /** As GitHub reported it with its latest answer, or null before any. */
  rateLimit: { limit: number; remaining: number; resetAt: number } | null;
}

const HOUR_MS = 60 * 60_000;

type Answer = 'ok' | 'notModified' | 'failed';

export class ApiMeter {
  readonly #now: () => number;
  /** Oldest first, an hour of them. */
  readonly #answers: { at: number; answer: Answer }[] = [];
  #rateLimit: ApiUsage['rateLimit'] = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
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
      this.#noteRateLimit(response.headers);
      return response;
    };
  }

  usage(): ApiUsage {
    this.#forget();
    const count = (answer: Answer) => this.#answers.filter((one) => one.answer === answer).length;
    return {
      requests: this.#answers.length,
      notModified: count('notModified'),
      failed: count('failed'),
      rateLimit: this.#rateLimit,
    };
  }

  #add(answer: Answer): void {
    this.#answers.push({ at: this.#now(), answer });
    this.#forget();
  }

  #forget(): void {
    const since = this.#now() - HOUR_MS;
    let old = 0;
    while (old < this.#answers.length && (this.#answers[old]?.at ?? 0) < since) old++;
    if (old) this.#answers.splice(0, old);
  }

  #noteRateLimit(headers: Headers): void {
    // The REST API's own limit; others (search, the GraphQL API) are not what minitart uses.
    const resource = headers.get('x-ratelimit-resource');
    if (resource !== null && resource !== 'core') return;
    const limit = Number(headers.get('x-ratelimit-limit'));
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (
      !(limit > 0) ||
      !Number.isFinite(remaining) ||
      headers.get('x-ratelimit-remaining') === null
    ) {
      return;
    }
    this.#rateLimit = { limit, remaining, resetAt: reset > 0 ? reset * 1000 : 0 };
  }
}
