// Who a login is on GitHub, for the card over a name on the dashboard (D39): the name on their
// profile, and their picture. Asked only for who ran a job here, about once a day, and kept in
// memory. The picture is served by minitart, so the page still loads nothing from elsewhere.
//
// Both are what someone else wrote and uploaded: a name is text or nothing, and a picture is
// what its bytes say it is, from GitHub's own host for them, or nothing.

import type { Fetch } from './github/client.ts';
import { GitHubError, type GitHub, type Profile } from './github/types.ts';

export interface Photo {
  type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  bytes: Uint8Array;
}

export interface Person {
  /** The name on their profile, or null when they gave none. */
  name: string | null;
  photo: boolean;
}

export interface PeopleSource {
  /**
   * What is known of a login now, and the question to GitHub on its way, if there is one. It
   * never fails: look again once it has settled.
   */
  look(login: string): { person: Person | null; asking: Promise<void> | null };
  photo(login: string): Photo | null;
}

const PHOTO_HOST = 'avatars.githubusercontent.com';
/** Twice the 40 pixels it is drawn at, for a sharp screen. */
const PHOTO_PIXELS = '80';
/** Several times what GitHub sends at that size: with MOST_PEOPLE, 8 MB at most are kept. */
const PHOTO_MOST_BYTES = 40 * 1024;
const KNOWN_MS = 24 * 60 * 60_000;
/** After a failure: soon enough to recover by itself, and not on every look. */
const FAILED_MS = 60 * 60_000;
const MOST_PEOPLE = 200;
const MOST_AT_ONCE = 4;
const TIMEOUT_MS = 10_000;

/**
 * A login as GitHub gives one: a person's, one a company manages (`mona_octo`), or an App's
 * (`dependabot[bot]`). The page has the same (dashboard/people.js), and a test holds them to it.
 */
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(?:\[bot\])?$/;

export function isLogin(text: string): boolean {
  return LOGIN.test(text);
}

/** What a promise comes to, or an error once `ms` have passed without it. */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No answer in time')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** A user as GitHub's API describes one: the two things the card shows, each checked. */
export function parseProfile(body: unknown): Profile {
  if (typeof body !== 'object' || body === null) return { name: null, avatar: null };
  const { name, avatar_url: avatar } = body as { name?: unknown; avatar_url?: unknown };
  return { name: parseName(name), avatar: parseAvatar(avatar) };
}

function parseName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name === '' || name.length > 255) return null;
  // No control characters, nor those that turn the direction of the text after them.
  return /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(name) ? null : name;
}

function parseAvatar(value: unknown): string | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  const own = url.protocol === 'https:' && url.host === PHOTO_HOST;
  if (!own || url.username !== '' || url.password !== '') return null;
  url.searchParams.set('s', PHOTO_PIXELS);
  return url.href;
}

/** What kind of picture these bytes begin as; null for anything else, an SVG included. */
export function photoType(bytes: Uint8Array): Photo['type'] | null {
  const begins = (at: number, ...wanted: number[]) =>
    wanted.every((byte, index) => bytes[at + index] === byte);
  if (begins(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (begins(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (begins(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  // RIFF, its length, WEBP.
  if (begins(0, 0x52, 0x49, 0x46, 0x46) && begins(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

interface Known {
  name: string | null;
  photo: Photo | null;
}

export class People implements PeopleSource {
  readonly #github: () => GitHub | null;
  readonly #repo: () => string | null;
  readonly #fetch: Fetch;
  readonly #now: () => number;
  /** Who was asked about, the longest ago first. `known` is null for one GitHub did not say. */
  readonly #people = new Map<string, { known: Known | null; until: number }>();
  readonly #asking = new Map<string, Promise<void>>();

  /** `repo`: one the App is on, whose token GitHub is asked with. */
  constructor(deps: {
    github: () => GitHub | null;
    repo: () => string | null;
    fetch?: Fetch;
    now?: () => number;
  }) {
    this.#github = deps.github;
    this.#repo = deps.repo;
    this.#fetch = deps.fetch ?? fetch;
    this.#now = deps.now ?? Date.now;
  }

  look(login: string): { person: Person | null; asking: Promise<void> | null } {
    const entry = this.#people.get(login);
    const person = entry?.known
      ? { name: entry.known.name, photo: entry.known.photo !== null }
      : null;
    const due = entry === undefined || entry.until <= this.#now();
    return { person, asking: due ? this.#ask(login) : null };
  }

  photo(login: string): Photo | null {
    return this.#people.get(login)?.known?.photo ?? null;
  }

  #ask(login: string): Promise<void> | null {
    const already = this.#asking.get(login);
    if (already) return already;
    const github = this.#github();
    const repo = this.#repo();
    if (github === null || repo === null || this.#asking.size >= MOST_AT_ONCE) return null;
    const asking = this.#read(github, repo, login).finally(() => this.#asking.delete(login));
    this.#asking.set(login, asking);
    return asking;
  }

  async #read(github: GitHub, repo: string, login: string): Promise<void> {
    const before = this.#people.get(login)?.known ?? null;
    let profile: Profile;
    try {
      // The token it is asked with may have to be asked for first: the two together.
      profile = await within(github.profile(repo, login), TIMEOUT_MS);
    } catch (error) {
      // Gone from GitHub is an answer; anything else is tried again, with what was known kept.
      const gone = error instanceof GitHubError && error.status === 404;
      this.#keep(login, gone ? null : before, gone ? KNOWN_MS : FAILED_MS);
      return;
    }
    const photo = profile.avatar === null ? null : await this.#picture(profile.avatar);
    const failed = profile.avatar !== null && photo === null;
    this.#keep(
      login,
      { name: profile.name, photo: failed ? (before?.photo ?? null) : photo },
      failed ? FAILED_MS : KNOWN_MS,
    );
  }

  /** The picture at an address `parseProfile` let through, or null. The App's token is not sent. */
  async #picture(url: string): Promise<Photo | null> {
    try {
      const response = await this.#fetch(url, {
        headers: { 'user-agent': 'minitart' },
        // A redirect could lead off GitHub's host, or to an address on this network.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const bytes = response.ok ? await atMost(response, PHOTO_MOST_BYTES) : null;
      const type = bytes === null ? null : photoType(bytes);
      return bytes === null || type === null ? null : { type, bytes };
    } catch {
      return null;
    }
  }

  #keep(login: string, known: Known | null, forMs: number): void {
    // Set again, so that it is the newest.
    this.#people.delete(login);
    this.#people.set(login, { known, until: this.#now() + forMs });
    for (const oldest of this.#people.keys()) {
      if (this.#people.size <= MOST_PEOPLE) break;
      this.#people.delete(oldest);
    }
  }
}

/** A response's body, or null once it is larger than `most`: counted as it comes. */
async function atMost(response: Response, most: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (response.body === null) return new Uint8Array();
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    // Leaving the loop ends the download.
    if (size > most) return null;
    parts.push(part);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}
