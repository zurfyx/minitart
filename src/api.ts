// What the dashboard's API answers, apart from HTTP: the server (server.ts) asks it for each
// request it lets in, and the demo on the site (demo-page.ts, D28) asks it in the browser.
// So nothing here may need Node to run: only what a browser has too.

import type { Check } from './doctor.ts';
import type { AppCredentials } from './github/app.ts';
import type { ApiUsage } from './github/meter.ts';
import type { GitHub } from './github/types.ts';
import { DRAIN_BY, shown, type DrainBy, type Manager } from './manager.ts';
import { KEEP_MS, localDay, type History } from './history.ts';
import { PRICES_CHECKED, PROVIDERS } from './pricing.ts';
import type { ImageBuilds, UpdateView } from './image-builds.ts';
import type { Latest } from './image-updates.ts';
import type { ImageRecord } from './image.ts';
import { isLogin, within, type PeopleSource, type Photo } from './people.ts';
import type { ResourcesView } from './resources.ts';
import { historyView, rangeFor, stepFor } from './history-view.ts';
import { mergeSettings, SettingsError, type Machine, type Pool } from './settings.ts';
import type { TailnetName } from './tailnet.ts';
import { VERSION } from './version.ts';

export interface ApiDeps {
  manager: Manager;
  github: () => GitHub | null;
  app: () => AppCredentials | null;
  health: () => Check[];
  /** What minitart asked of GitHub in the last hour, and the rate limit left (meter.ts). */
  githubUsage?: () => ApiUsage | null;
  /** The Mac's CPU, memory and disk over the last hour, for the charts (D23). */
  resources?: () => ResourcesView | null;
  /** Every job that ran, for the Jobs view (D24). */
  history?: History;
  /** Who ran the jobs, by their GitHub profile, for the card over a name (D39). */
  people?: PeopleSource;
  /** A VM's log as written to disk, its last `maxBytes`, or null. The name is a job VM's. */
  vmLogFile?: (name: string, maxBytes: number) => string | null;
  /** The VM logs kept on disk: how many, what they take, and how many are kept at most. */
  logs?: () => { files: number; bytes: number; kept: number };
  /** minitart's own log files, where it writes what the Activity list shows, and their size. */
  ownLogs?: () => { path: string; bytes: number }[];
  /**
   * What each kind's image, by name, was built from and has, as its build recorded it (D11),
   * and what the registry has of that now. One reading of images.json for both kinds.
   */
  built?: (names: Record<Pool, string>) => Record<Pool, BuiltNow>;
  /** Updates an image from the page (D38). */
  builds?: Pick<ImageBuilds, 'start' | 'stop' | 'view'>;
  /** The version minitart is draining to restart as, when Homebrew replaced it (D36). */
  restartsAs?: () => string | null;
  machine: Machine;
  /** The Mac's name as the page shows it, read each time: the Mac can be renamed. */
  machineName: () => string;
  /** Whether the Mac and its jobs are made up: told to who asks, and nothing here depends on it. */
  madeUp?: boolean;
  /**
   * The tailnet names Tailscale forwards to the server (D20). One with something against it
   * (Funnel, plain HTTP) is never answered to.
   */
  tailnet?: () => readonly TailnetName[];
}

/** An image as the dashboard shows it. */
export type BuiltNow = ImageRecord & {
  /** What the registry has of the image it was built from, or null when that is not known. */
  latest: Latest | null;
};

/** The same as the page gets it. */
export type BuiltView = BuiltNow & {
  /** Its update from this page, while it runs or once it has failed. */
  update: UpdateView | null;
};

/** An answer: JSON, text, or a picture. */
export type Reply =
  | { status: number; json: unknown }
  | { status: number; text: string }
  | ({ status: number } & Photo);

/** Jobs on a page of the Jobs view. */
export const JOBS_PER_PAGE = 50;
/** The days of someone's jobs that the card over their name adds up. */
const CARD_DAYS = 7;
/** How long a card waits for GitHub: a browser opens few connections, and this holds one. */
const CARD_WAIT_MS = 3000;
/** The most days `/api/records` answers for at once: some ten thousand minutes. */
export const RECORDS_MOST_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;
export const MAX_LOG = 1024 * 1024;

export interface Api {
  /** What the page draws, and what /api/events sends each time it changes. */
  state(): unknown;
  /** The answer to a GET of `path`, or null when it is not the API's. */
  get(path: string, query: URLSearchParams): Promise<Reply | null>;
  /** The answer to a POST of `body` to `path`, or null when it is not the API's. */
  post(path: string, body: string): Reply | null;
}

export function createApi(deps: ApiDeps): Api {
  const built = () => {
    const { linux, macos } = deps.manager.settings;
    const images = deps.built?.({ linux: linux.image, macos: macos.image });
    if (images === undefined) return null;
    return {
      linux: { ...images.linux, update: deps.builds?.view('linux', images.linux.builtAt) ?? null },
      macos: { ...images.macos, update: deps.builds?.view('macos', images.macos.builtAt) ?? null },
    };
  };
  const state = () => ({
    ...deps.manager.snapshot(),
    // What each kind's image is, for Images in Settings.
    built: built(),
    health: deps.health(),
    app: appView(deps.app()),
    machine: { name: deps.machineName(), ...deps.machine },
    githubUsage: deps.githubUsage?.() ?? null,
    restartsAs: deps.restartsAs?.() ?? null,
    // For the menu bar app (D26): which minitart this is, and where else it is served.
    version: VERSION,
    madeUp: deps.madeUp ?? false,
    tailnet: (deps.tailnet?.() ?? [])
      .filter((name) => name.refused === null)
      .map((name) => name.origin),
  });
  const json = (status: number, value: unknown): Reply => ({ status, json: value });
  const text = (status: number, value: string): Reply => ({ status, text: value });

  async function get(path: string, query: URLSearchParams): Promise<Reply | null> {
    if (path === '/api/state') return json(200, state());
    // Apart from the state: an hour of points is more than every change needs to carry.
    if (path === '/api/resources') return json(200, deps.resources?.() ?? null);
    if (path === '/api/jobs') return jobsPage(query);
    const person = /^\/api\/people\/([^/]+)(\/photo)?$/.exec(path);
    if (person?.[1] !== undefined) return personPage(person[1], person[2] !== undefined, query);
    if (path === '/api/usage') {
      // The last `days` days by the Mac's calendar, today included (D25).
      const days = Number(query.get('days') ?? '30');
      if (!Number.isInteger(days) || days < 1 || days > 366) {
        return text(400, 'days must be a whole number from 1 to 366');
      }
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      since.setDate(since.getDate() - (days - 1));
      // The dates as the Mac counts them: a page in another time zone draws the same days.
      const dates = Array.from({ length: days }, (_, index) =>
        localDay(
          new Date(since.getFullYear(), since.getMonth(), since.getDate() + index).getTime(),
        ),
      );
      const oldestAt = deps.history?.stats().oldestAt ?? null;
      return json(200, {
        days,
        dates,
        since: since.getTime(),
        usage: deps.history?.usage(since.getTime()) ?? [],
        oldestDay: oldestAt === null ? null : localDay(oldestAt),
        prices: { checked: PRICES_CHECKED, providers: PROVIDERS },
      });
    }
    if (path === '/api/history') {
      // A range of whole days back from `end` (now when not given), in steps that line up
      // with the Mac's clock, as the History view steps through them (D27).
      const days = Number(query.get('days') ?? '1');
      if (![1, 7, 30, 90, 365].includes(days)) {
        return text(400, 'days must be 1, 7, 30, 90 or 365');
      }
      const now = Date.now();
      const endAsked = query.get('end') || null;
      const end = endAsked === null ? now : Number(endAsked);
      if (!Number.isInteger(end) || end < 0) {
        return text(400, 'end must be a time in milliseconds');
      }
      const { from, to } = rangeFor(days, Math.min(end, now));
      const resources = deps.resources?.() ?? null;
      return json(200, {
        ...(deps.history
          ? historyView(
              deps.history,
              from,
              to,
              deps.manager.snapshot().vms.filter((vm) => vm.jobAt !== null && vm.createdAt < to),
              now,
            )
          : { from, to, stepMs: stepFor(to - from), samples: [], vms: [], oldestAt: null }),
        days,
        cores: resources?.cores ?? null,
        memoryBytes: resources?.memoryBytes ?? null,
        diskBytes: resources?.disk?.totalBytes ?? null,
      });
    }
    if (path === '/api/records') return records(query);
    if (path === '/api/storage') {
      return json(200, {
        history: deps.history?.stats() ?? null,
        keepDays: Math.round(KEEP_MS / 86_400_000),
        logs: deps.logs?.() ?? null,
        own: deps.ownLogs?.() ?? [],
      });
    }

    const vmLog = /^\/api\/vms\/(minitart-(?:linux|macos)-[0-9a-f]{6})\/log$/.exec(path);
    if (vmLog?.[1] !== undefined) {
      const lines = deps.manager.vmLog(vmLog[1]);
      if (lines) return text(200, lines.join('\n'));
      // One that ended a while ago, or before a restart: as it was written to disk.
      const saved = deps.vmLogFile?.(vmLog[1], MAX_LOG) ?? null;
      return saved !== null
        ? text(200, saved)
        : text(
            404,
            'minitart no longer has this VM’s output: it keeps that of the newest VMs only',
          );
    }

    const jobLog = /^\/api\/jobs\/(\d{1,15})\/log$/.exec(path);
    if (jobLog?.[1] !== undefined) {
      // Only jobs minitart ran: the App's token must not become a way to read any log.
      const jobId = Number(jobLog[1]);
      const repo = deps.manager.repoOfJob(jobId);
      const github = deps.github();
      if (repo === null || github === null) return text(404, 'No such job');
      try {
        const log = await github.jobLog(repo, jobId);
        return text(200, log.length > MAX_LOG ? log.slice(-MAX_LOG) : log);
      } catch (error) {
        return text(502, error instanceof Error ? error.message : 'GitHub failed');
      }
    }
    return null;
  }

  function post(path: string, body: string): Reply | null {
    if (path === '/api/settings') {
      let patch: unknown;
      try {
        patch = JSON.parse(body);
      } catch {
        return text(400, 'Not JSON');
      }
      try {
        deps.manager.updateSettings(mergeSettings(deps.manager.settings, patch, deps.machine));
      } catch (error) {
        if (error instanceof SettingsError) return text(400, error.message);
        throw error;
      }
      return json(200, state());
    }
    if (path === '/api/image' && deps.builds) {
      // Which kind, and whether to begin or to stop: never what to build from, so who can
      // reach the page can bring an image up to date and cannot choose another (D38).
      let asked: { pool?: unknown; update?: unknown } | null;
      try {
        asked = JSON.parse(body) as { pool?: unknown; update?: unknown } | null;
      } catch {
        return text(400, 'Not JSON');
      }
      const pool = asked?.pool;
      if (pool !== 'linux' && pool !== 'macos') return text(400, 'pool must be linux or macos');
      if (typeof asked?.update !== 'boolean') return text(400, 'update must be true or false');
      if (asked.update) {
        const refused = deps.builds.start(pool);
        if (refused !== null) return text(409, refused);
      } else deps.builds.stop(pool);
      return json(200, state());
    }
    if (path === '/api/drain') {
      let asked: { draining?: unknown; by?: unknown };
      try {
        asked = JSON.parse(body) as { draining?: unknown; by?: unknown };
      } catch {
        return text(400, 'Not JSON');
      }
      const wanted = asked?.draining;
      if (typeof wanted !== 'boolean') return text(400, 'draining must be true or false');
      // Who asks, kept with the drain (D30). Saying so is optional; anything else is refused.
      const by = asked.by ?? null;
      if (by !== null && !DRAIN_BY.includes(by as DrainBy)) {
        return text(400, `by must be one of ${DRAIN_BY.join(', ')}`);
      }
      deps.manager.setDraining(wanted, by as DrainBy | null);
      return json(200, state());
    }
    return null;
  }

  /**
   * What is kept for finding what to improve (D30), from `from` to before `to`, times in
   * milliseconds, at most RECORDS_MOST_DAYS at once: the jobs that ended, the VMs that ran
   * none, what minitart did, and why jobs waited each minute. Not asked: `to` is now, or the
   * most after `from` short of it; `from` is a day before `to`.
   */
  function records(query: URLSearchParams): Reply {
    const now = Date.now();
    const asked = (name: string) => {
      const given = query.get(name);
      if (given === null || given === '') return null;
      // Whole milliseconds as digits, nothing Number() would also take (` 5`, `0x10`, `1e12`).
      return /^\d{1,15}$/.test(given) ? Number(given) : Number.NaN;
    };
    const fromAsked = asked('from');
    const to = asked('to') ?? Math.min(now, (fromAsked ?? now) + RECORDS_MOST_DAYS * DAY_MS);
    const from = fromAsked ?? to - DAY_MS;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
      return text(400, 'from and to must be times in milliseconds, from before to');
    }
    if (to - from > RECORDS_MOST_DAYS * DAY_MS) {
      return text(400, `from and to must be at most ${RECORDS_MOST_DAYS} days apart`);
    }
    const history = deps.history;
    return json(200, {
      from,
      to,
      jobs: history?.ended(from, to) ?? [],
      unusedVms: history?.unusedVms(from, to) ?? [],
      events: history?.events(from, to) ?? [],
      minutes: history?.queueMinutes(from, to) ?? [],
    });
  }

  /**
   * The card over a name (D39): who a login is, and what they ran here. It answers at once with
   * what is known, and says whether GitHub is being asked; with `wait=1`, once it has answered
   * or a few seconds have passed.
   * Only for who has a job in the history: the App's token is no way to look anyone up.
   */
  async function personPage(asked: string, photo: boolean, query: URLSearchParams): Promise<Reply> {
    let given: string;
    try {
      given = decodeURIComponent(asked);
    } catch {
      return text(404, 'No such login');
    }
    const ran = isLogin(given) ? (deps.history?.ranBy(given, startOf(CARD_DAYS)) ?? null) : null;
    if (ran === null) return text(404, 'They ran no job here');
    const { login } = ran;
    if (photo) {
      const kept = deps.people?.photo(login) ?? null;
      return kept === null ? text(404, 'No picture') : { status: 200, ...kept };
    }
    let found = deps.people?.look(login) ?? { person: null, asking: null };
    if (found.asking !== null && query.get('wait') === '1') {
      await within(found.asking, CARD_WAIT_MS).catch(() => {});
      found = { ...(deps.people?.look(login) ?? found), asking: null };
    }
    return json(200, {
      name: found.person?.name ?? null,
      photo: found.person?.photo ?? false,
      asking: found.asking !== null,
      days: CARD_DAYS,
      ...ran,
      now: Date.now(),
    });
  }

  /** A page of the history, newest first; the query is untrusted and checked. */
  function jobsPage(query: URLSearchParams): Reply {
    const page = Number(query.get('page') ?? '1');
    const repo = query.get('repo') || undefined;
    const result = query.get('result') || undefined;
    // What the jobs are searched for; spaces at either end mean nothing.
    const q = query.get('q')?.trim() ?? '';
    // A shorter page, for the dashboard's search: its newest few, and how many in all, without
    // the counts of each result the Jobs view's filter shows.
    const per = Number(query.get('per') ?? JOBS_PER_PAGE);
    if (!Number.isInteger(per) || per < 1 || per > JOBS_PER_PAGE) {
      return text(400, `per must be a whole number from 1 to ${JOBS_PER_PAGE}`);
    }
    const full = per === JOBS_PER_PAGE;
    if (q.length > 100) {
      return text(400, 'q must be at most 100 characters');
    }
    if (!Number.isInteger(page) || page < 1 || page > 1_000_000) {
      return text(400, 'page must be a whole number from 1');
    }
    if (repo !== undefined && !/^[A-Za-z0-9_-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) {
      return text(400, 'repo must be owner/name');
    }
    if (result !== undefined && !/^[a-z_]{1,32}$/.test(result)) {
      return text(400, 'result must be a word such as success or failure');
    }
    // The last `days` days by the Mac's calendar, today included, or every job kept.
    const daysAsked = query.get('days') || undefined;
    const days = daysAsked === undefined ? undefined : Number(daysAsked);
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 366)) {
      return text(400, 'days must be a whole number from 1 to 366');
    }
    let since: number | undefined;
    if (days !== undefined) since = startOf(days);
    const filter = {
      ...(repo === undefined ? {} : { repo }),
      ...(since === undefined ? {} : { since }),
      ...parseSearch(q),
    };
    const history = deps.history;
    const found = history
      ? history.page({
          offset: (page - 1) * per,
          limit: per,
          ...filter,
          ...(result === undefined ? {} : { conclusion: result }),
        })
      : { total: 0, jobs: [] };
    return json(200, {
      total: found.total,
      jobs: found.jobs.map(shown),
      page,
      pages: Math.max(1, Math.ceil(found.total / per)),
      per,
      repos: full ? (history?.repos() ?? []) : [],
      // How many ended each way, of the repo and range asked for: the result filter shows them.
      results: !full ? {} : (history?.results(filter) ?? {}),
    });
  }

  return { state, get, post };
}

/**
 * What a search asks for: the words, found as they are typed, and with `by:mona` the jobs of that
 * login alone. A `by:` with no login after it is words.
 */
function parseSearch(q: string): { text?: string; by?: string } {
  const by = /(?:^|\s)by:(\S+)(?=\s|$)/i.exec(q);
  const login = by?.[1];
  if (by === null || login === undefined || !isLogin(login)) return q === '' ? {} : { text: q };
  const words = `${q.slice(0, by.index).trim()} ${q.slice(by.index + by[0].length).trim()}`.trim();
  return { by: login, ...(words === '' ? {} : { text: words }) };
}

/** When the last `days` days began by the Mac's calendar, today included. */
function startOf(days: number): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start.getTime();
}

function appView(app: AppCredentials | null): { slug: string; htmlUrl: string } | null {
  // Never the key.
  return app ? { slug: app.slug, htmlUrl: app.htmlUrl } : null;
}
