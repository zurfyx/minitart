// When GitHub stops giving the runner in an image jobs (D31). The runner is baked into the
// image and never updates itself, and GitHub enforces runner versions on self-hosted runners:
// "The runner must stay up to date by installing each new runner release within 30 days of
// its publication", and "when a critical security update is published, GitHub Actions will
// pause job queuing to the runner" until it has the update (changelog, 2026-06-12, "Minimum
// version enforcement timeline for self-hosted runners"; in force since 2026-09-29).
//
// GitHub says the exact date itself: `GET /repos/{repo}/actions/runners/deprecations/{version}`
// (changelog, 2026-09-03) answers `runtime_deprecates_at` and `registration_deprecates_at`,
// and the App's installation token may call it (Administration: read). That date is used
// when it can be read; it also covers a critical release, which no release note marks. When
// it cannot be read (no App yet, no repo, GitHub failing), the date is estimated from the
// releases: the first one newer than the image's, plus 30 days.

import type { Fetch } from './github/client.ts';
import type { GitHub } from './github/types.ts';
import type { Pool } from './settings.ts';

/** How long GitHub gives a runner to update once a newer one is published. */
export const GRACE_MS = 30 * 24 * 60 * 60_000;
/** From a week before its date, a runner going out of date is what the owner is told first. */
export const SOON_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/** Whether dotted version `have` is at least `want`. */
export function atLeast(have: string, want: string): boolean {
  const parse = (version: string) => (version.match(/\d+/g) ?? []).slice(0, 3).map(Number);
  const [a, b] = [parse(have), parse(want)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

export interface Release {
  version: string;
  publishedAt: number;
}

/** When GitHub stops giving a runner version jobs, as far as minitart knows. */
export interface Deadline {
  version: string;
  /** When it stops, or `null` when no date is set (or none could be worked out). */
  at: number | null;
  /** Said by GitHub's deprecation API; otherwise estimated from the release dates. */
  exact: boolean;
}

/** GitHub's runner releases, newest first, as the public API lists them: no prereleases. */
export async function runnerReleases(fetchImpl: Fetch = fetch): Promise<Release[]> {
  const response = await fetchImpl(
    'https://api.github.com/repos/actions/runner/releases?per_page=100',
    {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'minitart' },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!response.ok) throw new Error(`Could not read the runner releases (${response.status})`);
  return parseReleases(await response.json());
}

export function parseReleases(body: unknown): Release[] {
  if (!Array.isArray(body)) throw new Error('The runner releases are not a list');
  const releases: Release[] = [];
  for (const item of body as Record<string, unknown>[]) {
    // A prerelease is not "a new runner release": GitHub does not hold anyone to it.
    if (item['draft'] === true || item['prerelease'] === true) continue;
    const tag = item['tag_name'];
    const version = typeof tag === 'string' ? /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1] : undefined;
    const publishedAt = Date.parse(String(item['published_at']));
    if (version !== undefined && Number.isFinite(publishedAt)) {
      releases.push({ version, publishedAt });
    }
  }
  return releases;
}

/** The newest version released, or `null` for an empty list. */
export function newestRelease(releases: readonly Release[]): string | null {
  let newest: string | null = null;
  for (const { version } of releases)
    if (newest === null || !atLeast(newest, version)) newest = version;
  return newest;
}

/**
 * The estimate: 30 days after the first release newer than `have` was published, or `null`
 * when none is newer.
 */
export function estimatedDeadline(have: string, releases: readonly Release[]): number | null {
  let first: number | null = null;
  for (const release of releases) {
    if (atLeast(have, release.version)) continue;
    if (first === null || release.publishedAt < first) first = release.publishedAt;
  }
  return first === null ? null : first + GRACE_MS;
}

/** GitHub's answer for one version: the earlier of the two dates, since every VM registers. */
export function parseDeprecation(body: unknown): number | null {
  const { runtime_deprecates_at: runtime, registration_deprecates_at: registration } = (body ??
    {}) as Record<string, unknown>;
  const dates: number[] = [];
  for (const value of [runtime, registration]) {
    // Each is a date or null; anything else is an answer not understood, and not a "never".
    if (value === null) continue;
    const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (!Number.isFinite(at)) throw new Error('GitHub did not say when the runner stops');
    dates.push(at);
  }
  return dates.length ? Math.min(...dates) : null;
}

/**
 * The dates, read and kept: the releases once a day, GitHub's date for each version in an
 * image once a day, and a failed read tried again an hour later, keeping what was read
 * before. A handful of requests a day, whatever the poll.
 */
export class RunnerDeadlines {
  readonly #releases: () => Promise<Release[]>;
  readonly #now: () => number;
  #list: Release[] | null = null;
  #listAt = Number.NEGATIVE_INFINITY;
  readonly #exact = new Map<string, { at: number | null; readAt: number }>();
  readonly #triedAt = new Map<string, number>();
  #recheckAt = Number.NEGATIVE_INFINITY;

  constructor(options: { releases: () => Promise<Release[]>; now?: () => number }) {
    this.#releases = options.releases;
    this.#now = options.now ?? Date.now;
  }

  /** GitHub's newest runner, once the releases have been read. */
  get latest(): string | null {
    return this.#list === null ? null : newestRelease(this.#list);
  }

  /**
   * Reads what is due. `ask` is GitHub's deprecation API for one version, or `null` when it
   * cannot be asked (no App, no repo).
   */
  async refresh(
    versions: readonly string[],
    ask: ((version: string) => Promise<number | null>) | null,
  ): Promise<void> {
    const now = this.#now();
    if (now - this.#listAt > (this.#list === null ? HOUR_MS : DAY_MS)) {
      this.#listAt = now;
      try {
        this.#list = await this.#releases();
      } catch {
        // The list read last is kept; with none, the estimate waits for the next read.
      }
    }
    if (ask === null) return;
    for (const version of new Set(versions)) {
      const known = this.#exact.get(version);
      const tried = this.#triedAt.get(version) ?? Number.NEGATIVE_INFINITY;
      const stale = known === undefined || now - known.readAt > DAY_MS;
      // A failed read waits an hour; a runner just refused does not wait.
      if (!(this.#recheckAt > tried) && !(stale && now - tried >= HOUR_MS)) continue;
      this.#triedAt.set(version, now);
      try {
        this.#exact.set(version, { at: await ask(version), readAt: now });
      } catch {
        // GitHub's last answer stands, or the estimate does.
      }
    }
  }

  /**
   * Asks GitHub again on the next refresh, not a day later: a runner was just refused. At
   * most once in ten minutes, however often runners are refused.
   */
  recheck(): void {
    const now = this.#now();
    if (now - this.#recheckAt > 10 * 60_000) this.#recheckAt = now;
  }

  /** The date for `version`: GitHub's, or the estimate. */
  deadline(version: string): Deadline {
    const exact = this.#exact.get(version);
    if (exact !== undefined) return { version, at: exact.at, exact: true };
    const at = this.#list === null ? null : estimatedDeadline(version, this.#list);
    return { version, at, exact: false };
  }
}

/**
 * A date as the owner reads it: `9 Jan`, and the year when it is not this one. In UTC, as
 * GitHub gives its dates: a date at midnight is that day wherever the Mac is.
 */
export function day(at: number, now: number): string {
  const sameYear = new Date(at).getUTCFullYear() === new Date(now).getUTCFullYear();
  return new Date(at).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** When a runner's date is, as said: `on 25 Dec`, or `around 9 Jan` for an estimate. */
export function deadlineWhen(deadline: Deadline & { at: number }, now: number): string {
  return `${deadline.exact ? 'on' : 'around'} ${day(deadline.at, now)}`;
}

/**
 * Whether GitHub gives the runner no jobs now, as far as minitart can say: only GitHub's own
 * date, gone by, with no job taken since. An estimate gone by says only that it may have.
 */
export function deadlinePassed(
  deadline: Deadline & { at: number },
  now: number,
  tookJobSince = false,
): boolean {
  return deadline.exact && deadline.at <= now && !tookJobSince;
}

/**
 * A runner's date as a clause: "GitHub stops giving runner 2.337.0 jobs on 25 Dec". Gone by:
 * "stopped" for GitHub's own date, "may have stopped" for an estimate, and "was to stop" when
 * a runner of that version has taken a job since.
 */
export function deadlineClause(
  deadline: Deadline & { at: number },
  now: number,
  tookJobSince = false,
): string {
  const tense =
    deadline.at > now
      ? 'stops'
      : !deadline.exact
        ? 'may have stopped'
        : tookJobSince
          ? 'was to stop'
          : 'stopped';
  return `GitHub ${tense} giving runner ${deadline.version} jobs ${deadlineWhen(deadline, now)}`;
}

/**
 * The dates of the runner each kind's VMs run: GitHub's own, asked of `repo` with the App, or the
 * estimate from the releases when there is no App. `null` while there is an App and no repo
 * known to ask with (the manager has not read the repos yet): an estimate then would be said
 * where GitHub's date is a moment away.
 */
export async function readDeadlines(
  deadlines: RunnerDeadlines,
  have: Partial<Record<Pool, string>>,
  github: Pick<GitHub, 'runnerDeprecation'> | null,
  repo: string | null,
): Promise<Partial<Record<Pool, Deadline>> | null> {
  if (github !== null && repo === null) return null;
  await deadlines.refresh(
    Object.values(have),
    github === null || repo === null ? null : (version) => github.runnerDeprecation(repo, version),
  );
  const found: Partial<Record<Pool, Deadline>> = {};
  for (const pool of ['linux', 'macos'] as const) {
    const version = have[pool];
    if (version !== undefined) found[pool] = deadlines.deadline(version);
  }
  return found;
}
