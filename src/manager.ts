// The manager: ask GitHub what is queued, start a VM for each job, delete the VM when its
// job ends. Everything it knows is in memory and rebuilt from GitHub and Tart on start; the
// only things it keeps on disk are the settings and the list of finished jobs.

import { GitHubError, type GitHub, type Job, type Repo } from './github/types.ts';
import { LABELS, plan, room, route, type Waiting } from './schedule.ts';
import type { History, Today } from './history.ts';
import type { Memory } from './memory.ts';
import { deadlineClause, deadlinePassed, SOON_MS, type Deadline } from './runner-deadline.ts';
import { POOLS, type Pool, type Settings } from './settings.ts';
import type { Network, Tart } from './tart.ts';

const KIND: Record<Pool, string> = { linux: 'Linux', macos: 'macOS' };

/** Job VMs are `minitart-<kind>-<6 hex>`. Anything on this Mac with such a name is ours to delete. */
const VM_NAME = /^minitart-(linux|macos)-[0-9a-f]{6}$/;

export function isJobVm(name: string): boolean {
  return VM_NAME.test(name);
}

/**
 * How the runner exits when GitHub refuses it as too old, when it is asked to say so
 * (`ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1`, runner 2.333.0 and later:
 * `ReturnCode.RunnerVersionDeprecated` in actions/runner, PR #4285). An older runner exits 0.
 */
export const RUNNER_TOO_OLD = 7;

/**
 * What runs in the guest. The runner's single-use config arrives on standard input and goes
 * to the runner through its environment, so it is never an argument a job could list.
 */
export const RUN_SCRIPT = [
  'IFS= read -r JIT',
  'cd "$HOME/actions-runner" 2>/dev/null || { echo "minitart: this image has no ~/actions-runner; build it with: minitart image build"; exit 78; }',
  'export ACTIONS_RUNNER_INPUT_JITCONFIG="$JIT"',
  'unset JIT',
  `export ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1`,
  'exec ./run.sh',
].join('\n');

/** A login shell, so the runner and its jobs get the image's PATH. */
export function guestShell(pool: Pool, script: string): string[] {
  return pool === 'macos' ? ['/bin/zsh', '-lc', script] : ['/bin/bash', '-lc', script];
}

export type VmStatus = 'cloning' | 'booting' | 'waiting' | 'running' | 'stopping';

export interface JobRef {
  id: number | null;
  name: string;
  workflow: string;
  url: string;
  /** Who the job ran for (Job.actor). Absent when not known, and before minitart 0.1.14. */
  actor?: string;
}

/** What the page and the history keep of a job. */
function refOf(job: Job): JobRef {
  return {
    id: job.id,
    name: job.name,
    workflow: job.workflow,
    url: job.url,
    ...(job.actor === null ? {} : { actor: job.actor }),
  };
}

export interface VmView {
  name: string;
  repo: string;
  pool: Pool;
  status: VmStatus;
  createdAt: number;
  /** When the status last changed. */
  since: number;
  /** When its runner took its job. */
  jobAt: number | null;
  job: JobRef | null;
}

export interface QueuedView {
  id: number;
  repo: string;
  name: string;
  workflow: string;
  url: string;
  actor: string | null;
  pool: Pool | null;
  createdAt: string;
  /** Why the job is still waiting, when minitart knows. */
  note: string | null;
}

export interface DoneView {
  vm: string;
  repo: string;
  pool: Pool;
  job: JobRef;
  /**
   * `success`, `failure`, `cancelled`, or `lost` when the VM ended before its job did: its
   * runner never said how the job ended, whatever GitHub then called it.
   */
  conclusion: string;
  /** When the VM was cloned. */
  startedAt: number;
  /** When its runner took the job. Absent from entries older than minitart 0.1.8. */
  jobAt?: number;
  /** When GitHub queued the job, when GitHub said. */
  queuedAt?: number;
  endedAt: number;
}

/**
 * A kind whose runner GitHub has stopped giving jobs, or stops within a week (D31). `why` is
 * the sentence that says so, without its full stop.
 */
export interface OutdatedView {
  pool: Pool;
  /** GitHub gives it no jobs now: its date is past, or it was refused. */
  past: boolean;
  why: string;
}

export interface RepoView {
  fullName: string;
  private: boolean;
  /** `watching`; `off` until the owner turns it on; `public` when public repos are skipped. */
  state: 'watching' | 'off' | 'public';
  error: string | null;
}

export interface LogLine {
  at: number;
  level: 'info' | 'warn';
  text: string;
}

export interface Snapshot {
  now: number;
  network: Network;
  queued: QueuedView[];
  vms: VmView[];
  /** Newest first: every job that ended in the last hour, and at least the last 20. */
  done: DoneView[];
  /** Jobs that ended today, by the Mac's clock. */
  today: Today;
  repos: RepoView[];
  settings: Settings;
  /** Which kinds have an image to clone. */
  images: Record<Pool, boolean>;
  log: LogLine[];
  /** GitHub's own reason for the last failed poll, if the last poll failed. */
  githubError: string | null;
  /**
   * The last time GitHub was read: when, how long the reading took, whether the repos could
   * be listed at all, and how many of those read failed.
   */
  poll: { at: number; ms: number; ok: boolean; repos: number; failed: number } | null;
  /** Until when minitart asks GitHub nothing, because GitHub said to wait (a rate limit). */
  githubWaitUntil: number | null;
  /** Whether minitart is letting its jobs finish and starting no more. */
  draining: boolean;
  /** Why no VM is being started, when the Mac is not set up to isolate one. */
  blocked: string | null;
  /** Why queued jobs are waiting, when it is for memory. */
  shortOfMemory: string | null;
  /** The kinds whose runner GitHub stops giving jobs within a week, or already has: past first. */
  outdated: OutdatedView[];
  /**
   * How many more VMs of each kind the Mac has the memory for now, as the start check counts
   * it (D22): what macOS has to spare, less what VMs that have no job yet have set aside,
   * over the kind's size. The kinds share it: room for 2 Linux or 1 macOS. Slots are not
   * counted. `null` when what macOS has to spare is not known.
   */
  room: Record<Pool, number> | null;
}

interface Vm extends VmView {
  /** The memory it was given, in MB: what is set aside for it until it has its job. */
  memoryMb: number;
  runnerId: number | null;
  /** What the runner itself said about how the job ended. */
  result: string | null;
  /** Set once minitart has decided to stop the VM. */
  stopReason: string | null;
  log: string[];
  logBytes: number;
  logFull: boolean;
  retiring: boolean;
  /** Whether the runner has connected to GitHub and is waiting for its job. */
  listening: boolean;
  /** The runner version of the image it was cloned from, where known (D31). */
  runnerVersion: string | null;
  /** `tart delete` failed, so a sweep has to find this VM again. */
  removeFailed: boolean;
  /** When a running VM's job was first missing from GitHub's unfinished runs. */
  missingSince: number | null;
}

export interface ManagerDeps {
  /** `null` until the GitHub App exists. */
  github: () => GitHub | null;
  tart: Tart;
  network: Network;
  settings: Settings;
  saveSettings: (settings: Settings) => void;
  /** The jobs that ran (D24). */
  history: History;
  /** Receives every line a VM prints, for the log files. */
  vmLog?: (vm: string, line: string) => void;
  log?: (line: LogLine) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** What macOS says about its memory, or `null` when it is not known. */
  memory?: () => Memory | null;
  /**
   * Why no VM may be started, or `null` when one may: the network is not closed (D04, D21).
   * The jobs wait on GitHub until it is.
   */
  blocked?: () => string | null;
  /** When GitHub stops giving each image's runner jobs, where known (runner-deadline.ts). */
  runners?: () => Partial<Record<Pool, Deadline>>;
  /** Told when GitHub refused a runner as too old, so the dates are read again. */
  runnerRefused?: (pool: Pool) => void;
}

/** The finished jobs the page is sent: every one of the last hour, and at least this many. */
const RECENT_JOBS = 20;
const HOUR_MS = 60 * 60_000;
const LOG_LIMIT = 300;
const VM_LOG_LIMIT = 2000;
/** How many finished VMs keep their output for the dashboard: two rounds of a full Mac. */
const PAST_LOGS = 60;
const BOOT_TIMEOUT_MS: Record<Pool, number> = { linux: 120_000, macos: 300_000 };
/** Past GitHub's own six-hour job limit, a VM is stuck. */
const VM_LIFETIME_MS = 7 * 60 * 60_000;
/** A VM's output is kept up to this size, in memory and on disk. */
const VM_LOG_BYTES = 4 * 1024 * 1024;
/** The two lines the runner prints about its job, each a whole line after its timestamp. */
const STAMP = String.raw`(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ: )?`;
const RUNNER_STARTED = new RegExp(`^${STAMP}Running job: (.+)$`);
const RUNNER_LISTENING = new RegExp(`^${STAMP}Listening for Jobs$`);
/** A runner that has not reached GitHub by now will not. */
const CONNECT_TIMEOUT_MS = 3 * 60_000;
/** A VM still up this long after GitHub called its job done is stuck. */
const LINGER_MS = 5 * 60_000;
const RUNNER_ENDED = new RegExp(`^${STAMP}Job .+ completed with result: (\\w+)$`);
/**
 * The runner's words for how a job ended, as GitHub's. `Abandoned` is the runner losing its
 * job to GitHub, which is what lost means here.
 */
const RESULTS: Readonly<Record<string, string>> = {
  Succeeded: 'success',
  SucceededWithIssues: 'success',
  Failed: 'failure',
  Canceled: 'cancelled',
  Skipped: 'skipped',
  Abandoned: 'lost',
};
/** The reason a VM is stopped when its job has ended on GitHub and its runner hangs. */
const LINGERED = 'its job ended and its runner did not exit';

/** What a line the runner printed says about how its job ended, if it says so. */
function runnerResult(line: string): string | null | undefined {
  const word = RUNNER_ENDED.exec(line)?.[1];
  if (word === undefined) return undefined;
  // A word it never says is no result; never a property every object has.
  return Object.hasOwn(RESULTS, word) ? (RESULTS[word] ?? null) : null;
}

export class Manager {
  readonly #deps: ManagerDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #vms = new Map<string, Vm>();
  readonly #lifecycles = new Set<Promise<void>>();
  readonly #listeners = new Set<() => void>();
  /** Logs of VMs that are gone, newest last. */
  readonly #pastLogs = new Map<string, string[]>();
  readonly #jobs = new Map<string, Job[]>();
  /** Runs seen lately per repo, to find the job of a VM that ended between two polls. */
  readonly #recentRuns = new Map<string, Map<number, number>>();
  readonly #repoErrors = new Map<string, string>();
  readonly #log: LogLine[] = [];
  #settings: Settings;
  /** What the page is sent of the history, read again after a job ends or a few seconds on. */
  #recent: { at: number; done: DoneView[]; today: Today } | null = null;
  #repos: Repo[] = [];
  #reposAt = 0;
  #images: Record<Pool, boolean> = { linux: false, macos: false };
  #imagesAt = 0;
  #githubError: string | null = null;
  #backoffUntil = 0;
  #tickFailed = false;
  #poll: Snapshot['poll'] = null;
  /** Set when a VM could not be deleted, so the next round looks for it again. */
  #sweepAt = Number.POSITIVE_INFINITY;
  /**
   * The VMs that could not be deleted. Each may still hold a network interface, and the
   * firewall rule covers only so many (D21), so each holds its kind's slot until a sweep
   * finds it gone.
   */
  readonly #leftBehind = new Set<string>();
  /** Set while the VMs on this Mac could not be listed: how many there are is not known. */
  #unlisted = false;
  /** Starts that failed in a row, per kind, and when the kind may try again. */
  readonly #startFailures: Record<Pool, number> = { linux: 0, macos: 0 };
  readonly #startAfter: Record<Pool, number> = { linux: 0, macos: 0 };
  #timer: NodeJS.Timeout | null = null;
  #stopping = false;
  /** Why the last round started fewer VMs than the queue wanted, when memory was why. */
  #short: string | null = null;
  /** The kind of the VM memory was short for, when it was its size and not macOS's pressure. */
  #shortFor: Pool | null = null;
  /** While set, no VM is started: the ones running finish, and then there are none (D16). */
  #draining = false;
  /** When GitHub last refused a kind's runner as too old, and which version it was. */
  readonly #refused: Record<Pool, { at: number; version: string | null } | null> = {
    linux: null,
    macos: null,
  };
  /** When a VM of each kind last took a job. */
  readonly #tookJobAt: Record<Pool, number> = { linux: 0, macos: 0 };

  constructor(deps: ManagerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#settings = deps.settings;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Deletes the job VMs a previous run left behind, then polls until `stop()`. */
  async start(): Promise<void> {
    await this.removeOrphans();
    const loop = async () => {
      await this.tick();
      if (!this.#stopping) {
        this.#timer = setTimeout(() => void loop(), this.#settings.pollSeconds * 1000);
      }
    };
    await loop();
  }

  /** Stops every VM. A job that was running fails on GitHub as "runner lost". */
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const vm of this.#vms.values()) this.#stopVm(vm, 'minitart is shutting down');
    await Promise.allSettled([...this.#lifecycles]);
  }

  /** Deletes job VMs the manager does not know. Resolves with whether every one went. */
  async removeOrphans(): Promise<boolean> {
    // Only these may be forgotten for not being listed: one added while the list is being
    // read may be newer than the list.
    const known = [...this.#leftBehind];
    // A VM the manager has now is its own to delete, even if it lets go of it meanwhile.
    const mine = new Set(this.#vms.keys());
    // A sweep that leaves something behind is tried again in a minute, whoever asked for it.
    const again = () => {
      this.#sweepAt = Math.min(this.#sweepAt, this.#now() + 60_000);
      this.#changed();
      return false;
    };
    let vms;
    try {
      vms = await this.#deps.tart.list();
    } catch (error) {
      this.#unlisted = true;
      this.#say('warn', `Could not list VMs: ${message(error)}`);
      return again();
    }
    this.#unlisted = false;
    const listed = new Set(vms.map((vm) => vm.name));
    for (const name of known) if (!listed.has(name)) this.#leftBehind.delete(name);
    let clean = true;
    for (const vm of vms) {
      if (vm.source !== 'local' || !isJobVm(vm.name)) continue;
      if (mine.has(vm.name) || this.#vms.has(vm.name)) continue;
      this.#say('info', `Removing ${vm.name}, left over from an earlier run`);
      if (vm.running) await this.#deps.tart.stop(vm.name).catch(() => {});
      try {
        await this.#deps.tart.remove(vm.name);
        this.#leftBehind.delete(vm.name);
      } catch (error) {
        // Gone by another hand is gone all the same. Not knowing counts as still there.
        if (!(await this.#deps.tart.has(vm.name).catch(() => true))) {
          this.#leftBehind.delete(vm.name);
          continue;
        }
        clean = false;
        this.#leftBehind.add(vm.name);
        this.#say('warn', `Could not remove ${vm.name}: ${message(error)}`);
      }
    }
    if (!clean) return again();
    this.#changed();
    return true;
  }

  /** One round: read the queue, start VMs for it, stop the VMs nothing needs. */
  async tick(): Promise<void> {
    const github = this.#deps.github();
    if (!github || this.#stopping) return;
    const now = this.#now();
    if (now < this.#backoffUntil) {
      // Nothing is being decided, so nothing is being held back for memory either.
      this.#short = null;
      return;
    }

    this.#tickFailed = false;
    if (now >= this.#sweepAt) {
      // Only after a VM could not be deleted: listing VMs is not free (tart.ts).
      this.#sweepAt = Number.POSITIVE_INFINITY;
      await this.removeOrphans();
    }
    await this.#refreshImages(now);
    // How long reading GitHub takes, apart from Tart's work before and the VMs started after.
    const reading = this.#now();
    const read = (repos: readonly string[], ok: boolean) => {
      const failed = repos.filter((repo) => this.#repoErrors.has(repo)).length;
      this.#poll = { at: reading, ms: this.#now() - reading, ok, repos: repos.length, failed };
    };
    try {
      if (now - this.#reposAt >= 60_000 || this.#repos.length === 0) {
        this.#repos = await github.repos();
        this.#reposAt = now;
      }
    } catch (error) {
      this.#githubFailed(error);
      read([], false);
      this.#short = null;
      this.#changed();
      return;
    }

    const watched = this.#repos.filter((repo) => this.#repoState(repo) === 'watching');
    const names = new Set(watched.map((repo) => repo.fullName));
    for (const repo of [...this.#jobs.keys()]) if (!names.has(repo)) this.#jobs.delete(repo);
    for (const repo of [...this.#repoErrors.keys()]) {
      if (!names.has(repo)) this.#repoErrors.delete(repo);
    }
    await Promise.all(watched.map((repo) => this.#readRepo(github, repo.fullName, now)));
    read([...names], true);

    const jobs = [...this.#jobs.values()].flat();
    for (const job of jobs) {
      const vm = job.runnerName ? this.#vms.get(job.runnerName) : undefined;
      if (!vm || vm.repo !== job.repo) continue;
      vm.job = refOf(job);
      if (job.status === 'in_progress' && vm.status === 'waiting') this.#setStatus(vm, 'running');
      if (
        job.status === 'completed' &&
        job.completedAt !== null &&
        now - Date.parse(job.completedAt) > LINGER_MS
      ) {
        this.#stopVm(vm, LINGERED);
      }
    }
    // A job whose whole run has finished is no longer in the list at all: a VM still
    // running one that GitHub has not shown for a while is stuck the same way.
    // Only where the repo is still read: a repo that was turned off keeps its running job.
    const serving = new Set(jobs.map((job) => job.runnerName));
    for (const vm of this.#vms.values()) {
      if (
        vm.status !== 'running' ||
        serving.has(vm.name) ||
        !names.has(vm.repo) ||
        this.#repoErrors.has(vm.repo)
      ) {
        vm.missingSince = null;
      } else if (vm.missingSince === null) {
        vm.missingSince = now;
      } else if (now - vm.missingSince > LINGER_MS) {
        this.#stopVm(vm, LINGERED);
      }
    }

    // Not while the VMs could not be listed either: one more might be one too many.
    if (!this.#stopping && !this.#draining && !this.#unlisted && this.#blocked() === null) {
      const limits = this.#limits();
      // A VM is started only when the Mac has the memory for it now (D22): each one started
      // this round counts against what is available, since none has taken its share yet.
      const memory = this.#deps.memory?.() ?? null;
      let leftMb =
        memory === null ? Number.POSITIVE_INFINITY : memory.availableMb - this.#setAsideMb();
      this.#short = null;
      this.#shortFor = null;
      // Oldest first, also across kinds: a smaller VM does not start ahead of an older job
      // waiting for a bigger one, or Linux jobs that keep coming could keep a macOS job
      // waiting for good. But not behind a kind whose runner GitHub gives no jobs (D31): that
      // job waits for a rebuild, not for memory, and would hold the others back for good.
      const stopped = new Set(
        this.#outdated()
          .filter((kind) => kind.past)
          .map((kind) => kind.pool),
      );
      for (const launch of plan(this.#waiting(jobs), this.#slots(), limits)) {
        const needMb = this.#settings[launch.pool].memoryMb;
        if (memory !== null && !memory.pressure && leftMb < needMb && stopped.has(launch.pool)) {
          continue;
        }
        if (memory !== null && (memory.pressure || leftMb < needMb)) {
          this.#short = memory.pressure
            ? 'macOS says this Mac is short of memory'
            : `This Mac has ${gb(Math.max(0, leftMb))} GB of memory to spare and a ${KIND[launch.pool]} VM needs ${gb(needMb)} GB`;
          this.#shortFor = memory.pressure ? null : launch.pool;
          break;
        }
        leftMb -= needMb;
        this.#launch(github, launch.repo, launch.pool);
      }
    } else {
      this.#short = null;
    }
    this.#reap(github, jobs, now);
    if (!this.#tickFailed) this.#githubError = null;
    this.#changed();
  }

  snapshot(): Snapshot {
    const jobs = [...this.#jobs.values()].flat();
    const limits = this.#limits();
    const outdated = this.#outdated();
    const queued: QueuedView[] = [];
    for (const job of jobs) {
      if (job.status !== 'queued') continue;
      const pool = route(job.labels);
      if (pool === null) continue;
      let note: string | null = null;
      if (pool === 'unsatisfiable') {
        note = `No minitart runner has all of: ${job.labels.join(', ')}`;
      } else if (this.#blocked() !== null) {
        note = `No VM is started until this is put right. ${this.#blocked()}`;
      } else if (this.#draining) {
        note = 'minitart is draining: it starts no job until it is resumed or restarted';
      } else if (this.#unlisted) {
        note = 'The VMs on this Mac could not be listed; trying again within a minute';
      } else if (!this.#images[pool]) {
        note = `No ${pool} image yet: minitart image build ${pool}`;
      } else if (outdated.some((kind) => kind.pool === pool && kind.past)) {
        const why = outdated.find((kind) => kind.pool === pool)?.why ?? '';
        note = `${why}: minitart image build ${pool}`;
      } else if (this.#now() < this.#startAfter[pool]) {
        const seconds = Math.ceil((this.#startAfter[pool] - this.#now()) / 1000);
        note = `The last ${pool} VM failed to start; trying again in ${seconds}s`;
      } else if (limits[pool] === 0) {
        note = `${pool} VMs are turned off`;
      }
      queued.push({
        id: job.id,
        repo: job.repo,
        name: job.name,
        workflow: job.workflow,
        url: job.url,
        actor: job.actor,
        pool: pool === 'unsatisfiable' ? null : pool,
        createdAt: job.createdAt,
        note,
      });
    }
    queued.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    {
      // Why a job no VM is on its way for waits: memory, or every slot of its kind in use.
      // Only those say so: not one whose VM is on its way.
      const slots = this.#slots();
      const spare = new Map<string, number>();
      const count: Record<Pool, number> = { linux: 0, macos: 0 };
      for (const slot of slots) {
        count[slot.pool]++;
        const key = `${slot.pool} ${slot.repo}`;
        if (!slot.busy) spare.set(key, (spare.get(key) ?? 0) + 1);
      }
      for (const job of queued) {
        if (job.note !== null || job.pool === null) continue;
        const key = `${job.pool} ${job.repo}`;
        const covered = spare.get(key) ?? 0;
        if (covered > 0) spare.set(key, covered - 1);
        else if (count[job.pool] < limits[job.pool]) {
          count[job.pool]++;
          if (this.#short !== null) {
            // A job of the other kind waits behind the older one that does not fit yet.
            job.note =
              this.#shortFor !== null && this.#shortFor !== job.pool
                ? `${this.#short}: an older ${KIND[this.#shortFor]} job starts first`
                : `${this.#short}: the job waits until there is room`;
          }
        } else if (limits[job.pool] > 0) {
          const kind = job.pool === 'macos' ? 'macOS' : 'Linux';
          job.note = `Every ${kind} slot is in use (${count[job.pool]} of ${limits[job.pool]})`;
        }
      }
    }
    return {
      now: this.#now(),
      network: this.#deps.network,
      queued,
      vms: [...this.#vms.values()].map(view).sort((a, b) => a.createdAt - b.createdAt),
      ...this.#done(),
      repos: this.#repos.map((repo) => ({
        fullName: repo.fullName,
        private: repo.private,
        state: this.#repoState(repo),
        error: this.#repoErrors.get(repo.fullName) ?? null,
      })),
      settings: this.#settings,
      images: { ...this.#images },
      log: [...this.#log],
      githubError: this.#githubError,
      poll: this.#poll,
      githubWaitUntil: this.#backoffUntil > this.#now() ? this.#backoffUntil : null,
      draining: this.#draining,
      blocked: this.#blocked(),
      shortOfMemory: this.#short,
      outdated,
      room: room(this.#deps.memory?.() ?? null, this.#setAsideMb(), {
        linux: this.#settings.linux.memoryMb,
        macos: this.#settings.macos.memoryMb,
      }),
    };
  }

  /**
   * The kinds whose runner GitHub stops giving jobs within a week, or has stopped: past its
   * date, or refused when it connected (D31). Not a kind that is turned off.
   */
  #outdated(): OutdatedView[] {
    const now = this.#now();
    const deadlines = this.#deps.runners?.() ?? {};
    const found: OutdatedView[] = [];
    for (const pool of POOLS) {
      // Not a kind that is turned off or has no image: neither is one to rebuild.
      if (this.#settings[pool].max === 0 || !this.#images[pool]) continue;
      const deadline = deadlines[pool];
      const refused = this.#refused[pool];
      // A refusal of a runner the image no longer has (it was rebuilt since) is forgotten.
      if (refused !== null && (deadline === undefined || refused.version === deadline.version)) {
        found.push({
          pool,
          past: true,
          why: `GitHub refuses ${refused.version === null ? 'the runner in this image' : `runner ${refused.version}`} as too old`,
        });
        continue;
      }
      if (deadline === undefined || deadline.at === null || deadline.at - now > SOON_MS) continue;
      const dated = { ...deadline, at: deadline.at };
      // Past its date, a runner that has taken a job since is not said to get none: one seen
      // since minitart started, or one of the jobs kept that ended lately.
      const tookSince =
        this.#tookJobAt[pool] > dated.at ||
        this.#done().done.some(
          (job) => job.pool === pool && (job.jobAt ?? job.startedAt) > dated.at,
        );
      found.push({
        pool,
        past: deadlinePassed(dated, now, tookSince),
        why: deadlineClause(dated, now, tookSince),
      });
    }
    return found.sort((a, b) => Number(b.past) - Number(a.past));
  }

  /**
   * The memory set aside for the VMs that have no job yet (D22): a VM takes its memory only
   * as its job uses it, so one that has no job yet has taken almost none of it.
   */
  #setAsideMb(): number {
    let mb = 0;
    for (const vm of this.#vms.values()) {
      if (vm.status === 'cloning' || vm.status === 'booting' || vm.status === 'waiting') {
        mb += vm.memoryMb;
      }
    }
    return mb;
  }

  /** What a VM printed: a live one, or one of the last few that ended. */
  vmLog(name: string): string[] | null {
    return this.#vms.get(name)?.log ?? this.#pastLogs.get(name) ?? null;
  }

  /** The finished jobs the page shows, and today's figures, by the Mac's clock. */
  #done(): { done: DoneView[]; today: Today } {
    const now = this.#now();
    if (this.#recent === null || now - this.#recent.at > 5000) {
      const midnight = new Date(now);
      midnight.setHours(0, 0, 0, 0);
      try {
        this.#recent = {
          at: now,
          done: this.#deps.history.recent(now - HOUR_MS, RECENT_JOBS),
          today: this.#deps.history.today(midnight.getTime()),
        };
      } catch (error) {
        // The page keeps what it had; nothing that draws it may take the manager down.
        this.#say('warn', `Could not read the history: ${message(error)}`);
        this.#recent = {
          at: now,
          done: this.#recent?.done ?? [],
          today: this.#recent?.today ?? {
            passed: 0,
            finished: 0,
            lost: 0,
            repos: [],
            medianWaitMs: null,
          },
        };
      }
    }
    return { done: this.#recent.done, today: this.#recent.today };
  }

  /**
   * A repo the App is on, a served one first: what GitHub is asked about runner versions
   * with (D31). `null` until the repos have been read.
   */
  appRepo(): string | null {
    const served = this.#repos.find((repo) => this.#repoState(repo) === 'watching');
    return (served ?? this.#repos[0])?.fullName ?? null;
  }

  /** The repo of a job minitart ran, if `jobId` is one. Guards the job log endpoint. */
  repoOfJob(jobId: number): string | null {
    for (const vm of this.#vms.values()) if (vm.job?.id === jobId) return vm.repo;
    return this.#deps.history.repoOfJob(jobId);
  }

  /** Says something in the activity list that the manager itself did not find out. */
  warn(text: string): void {
    this.#say('warn', text);
    this.#changed();
  }

  /**
   * Draining: start no more VMs, and let the jobs that are running finish. What an upgrade
   * does before it restarts minitart, so that it costs no job. A restart ends it.
   */
  setDraining(draining: boolean): void {
    if (draining === this.#draining) return;
    this.#draining = draining;
    this.#say('info', draining ? 'Draining: no new job is started' : 'Resumed');
    this.#changed();
  }

  /** How many VMs there are: zero, while draining, means it is safe to restart. */
  get vmCount(): number {
    return this.#vms.size;
  }

  updateSettings(next: Settings): void {
    this.#settings = next;
    this.#deps.saveSettings(next);
    this.#imagesAt = 0;
    this.#say('info', 'Settings changed');
    this.#changed();
  }

  get settings(): Settings {
    return this.#settings;
  }

  #blocked(): string | null {
    return this.#deps.blocked?.() ?? null;
  }

  /**
   * Why a VM that has no job yet is not kept: minitart is draining, or the Mac is no longer
   * set up to isolate one. A VM that is running its job is left to finish either way.
   */
  #holding(): string | null {
    if (this.#draining) return 'minitart is draining';
    return this.#blocked() === null ? null : 'the network of this Mac is not closed';
  }

  #repoState(repo: Repo): RepoView['state'] {
    if (!repo.private && !this.#settings.allowPublicRepos) return 'public';
    // GitHub's names ignore case, and a repo can be renamed in case only.
    const name = repo.fullName.toLowerCase();
    return this.#settings.repos.some((listed) => listed.toLowerCase() === name)
      ? 'watching'
      : 'off';
  }

  #limits(): Record<Pool, number> {
    const now = this.#now();
    const limit = (pool: Pool) =>
      this.#images[pool] && now >= this.#startAfter[pool] ? this.#settings[pool].max : 0;
    return { linux: limit('linux'), macos: limit('macos') };
  }

  #waiting(jobs: readonly Job[]): Waiting[] {
    const waiting: Waiting[] = [];
    for (const job of jobs) {
      if (job.status !== 'queued') continue;
      const pool = route(job.labels);
      if (pool === 'linux' || pool === 'macos') {
        waiting.push({ id: job.id, repo: job.repo, pool, createdAt: job.createdAt });
      }
    }
    return waiting;
  }

  #slots(): { repo: string; pool: Pool; busy: boolean }[] {
    const slots = [...this.#vms.values()].map((vm) => ({
      repo: vm.repo,
      pool: vm.pool,
      // A VM on its way out covers no job, but still holds its slot. A VM whose runner says
      // it took a job that GitHub has not yet named still covers one: GitHub lists that job
      // as queued for a moment longer, and it must not get a second VM.
      busy:
        vm.status === 'stopping' ||
        vm.stopReason !== null ||
        (vm.status === 'running' && vm.job?.id != null),
    }));
    for (const name of this.#leftBehind) {
      const pool = VM_NAME.exec(name)?.[1];
      if (pool === 'linux' || pool === 'macos') slots.push({ repo: '', pool, busy: true });
    }
    return slots;
  }

  async #refreshImages(now: number): Promise<void> {
    if (now - this.#imagesAt < 60_000 && this.#imagesAt !== 0) return;
    try {
      for (const pool of POOLS) {
        this.#images[pool] = await this.#deps.tart.has(this.#settings[pool].image);
      }
      this.#imagesAt = now;
    } catch (error) {
      this.#say('warn', `Could not look for the images: ${message(error)}`);
    }
  }

  async #readRepo(github: GitHub, repo: string, now: number): Promise<void> {
    try {
      const runs = await github.activeRuns(repo);
      const recent = this.#recentRuns.get(repo) ?? new Map<number, number>();
      this.#recentRuns.set(repo, recent);
      for (const run of runs) recent.set(run, now);
      for (const [run, seen] of recent) if (now - seen > 15 * 60_000) recent.delete(run);
      const jobs = await Promise.all(runs.map((run) => github.jobs(repo, run)));
      this.#jobs.set(repo, jobs.flat());
      this.#repoErrors.delete(repo);
    } catch (error) {
      // The repo keeps the jobs it had: one failed request must not look like an empty queue.
      this.#repoErrors.set(repo, message(error));
      this.#githubFailed(error);
    }
  }

  #githubFailed(error: unknown): void {
    const text = message(error);
    this.#tickFailed = true;
    if (text !== this.#githubError) this.#say('warn', `GitHub: ${text}`);
    this.#githubError = text;
    if (error instanceof GitHubError && error.retryAt !== null) {
      this.#backoffUntil = Math.max(this.#backoffUntil, error.retryAt);
    }
  }

  #launch(github: GitHub, repo: string, pool: Pool): void {
    const now = this.#now();
    const vm: Vm = {
      name: `minitart-${pool}-${randomHex(3)}`,
      repo,
      pool,
      status: 'cloning',
      createdAt: now,
      since: now,
      jobAt: null,
      job: null,
      memoryMb: this.#settings[pool].memoryMb,
      runnerId: null,
      result: null,
      stopReason: null,
      log: [],
      logBytes: 0,
      logFull: false,
      retiring: false,
      listening: false,
      // The runner in the image it is cloned from: the image can be rebuilt while it boots.
      runnerVersion: this.#deps.runners?.()[pool]?.version ?? null,
      removeFailed: false,
      missingSince: null,
    };
    this.#vms.set(vm.name, vm);
    this.#say('info', `${vm.name}: starting for ${repo}`);
    const lifecycle = this.#lifecycle(github, vm)
      .catch((error: unknown) => {
        // A lifecycle that throws must not take the manager, and every other job, with it.
        this.#vms.delete(vm.name);
        // Whether it is still there is not known: it holds its slot until a sweep has looked.
        this.#leftBehind.add(vm.name);
        this.#sweepAt = 0;
        this.#say('warn', `${vm.name}: ${message(error)}`);
      })
      .finally(() => {
        this.#lifecycles.delete(lifecycle);
      });
    this.#lifecycles.add(lifecycle);
  }

  async #lifecycle(github: GitHub, vm: Vm): Promise<void> {
    const { tart } = this.#deps;
    const print = (line: string) => this.#vmPrinted(vm, line);
    let cloned = false;
    try {
      await tart.clone(this.#settings[vm.pool].image, vm.name);
      cloned = true;
      const { cpu, memoryMb } = this.#settings[vm.pool];
      vm.memoryMb = memoryMb;
      await tart.configure(vm.name, { cpu, memoryMb });
      if (vm.stopReason !== null) return;

      this.#setStatus(vm, 'booting');
      let exited = false;
      // What `tart run` said last is the reason, when a VM stops instead of booting: no
      // Softnet, or a third macOS VM, which Apple's hypervisor refuses.
      let said = '';
      const bootPrint = (line: string) => {
        if (line.trim() !== '') said = line.trim();
        print(line);
      };
      void tart.boot(vm.name, this.#deps.network, bootPrint).then(() => {
        exited = true;
      });
      await this.#untilReady(vm, () => (exited ? said || 'no reason given' : null));
      if (vm.stopReason !== null) return;

      const runner = await github.registerRunner(vm.repo, vm.name, [...LABELS[vm.pool]]);
      vm.runnerId = runner.runnerId;
      this.#setStatus(vm, 'waiting');
      const code = await tart.exec(vm.name, guestShell(vm.pool, RUN_SCRIPT), {
        stdin: `${runner.jitConfig}\n`,
        onLine: print,
      });
      const noJob = vm.stopReason === null && vm.job === null && vm.result === null;
      if (noJob && code === RUNNER_TOO_OLD) {
        // Not a VM that failed: the image's runner is one GitHub no longer gives jobs (D31).
        // The kind still waits before its next VM, as for any runner that took no job.
        const version = vm.runnerVersion;
        this.#refused[vm.pool] = { at: this.#now(), version };
        const fix = `rebuild the image: minitart image build ${vm.pool}`;
        print(`minitart: GitHub refuses this runner as too old; ${fix}`);
        const runner = version === null ? 'its runner' : `runner ${version}`;
        this.#say('warn', `${vm.name}: GitHub refuses ${runner} as too old; ${fix}`);
        this.#startFailed(vm.pool);
        this.#deps.runnerRefused?.(vm.pool);
      } else if (noJob) {
        // A runner that exits without ever taking a job (no runner in the image, a version
        // GitHub refuses) would otherwise get a new VM on every round.
        print(`minitart: the runner exited with code ${code} before finishing a job`);
        this.#say('warn', `${vm.name}: its runner exited with code ${code} without taking a job`);
        this.#startFailed(vm.pool);
      } else {
        if (vm.stopReason === null && vm.result === null) {
          print(`minitart: the runner exited with code ${code} before finishing a job`);
        }
        if (vm.job !== null || vm.result !== null) this.#startFailures[vm.pool] = 0;
      }
    } catch (error) {
      if (vm.stopReason === null) {
        print(`minitart: ${message(error)}`);
        this.#say('warn', `${vm.name}: ${message(error)}`);
        if (vm.runnerId === null) this.#startFailed(vm.pool);
      }
    } finally {
      this.#setStatus(vm, 'stopping');
      if (cloned) {
        await tart.stop(vm.name).catch(() => {});
        await tart.remove(vm.name).catch((error: unknown) => {
          this.#say('warn', `Could not remove ${vm.name}: ${message(error)}; trying again`);
          vm.removeFailed = true;
        });
      }
      await this.#finish(github, vm);
    }
  }

  /** A kind whose VMs do not start waits longer after each failure, up to five minutes. */
  #startFailed(pool: Pool): void {
    const failures = ++this.#startFailures[pool];
    const wait = Math.min(5 * 60_000, 5000 * 2 ** (failures - 1));
    this.#startAfter[pool] = this.#now() + wait;
  }

  async #untilReady(vm: Vm, exited: () => string | null): Promise<void> {
    const deadline = this.#now() + BOOT_TIMEOUT_MS[vm.pool];
    while (vm.stopReason === null) {
      if ((await this.#deps.tart.exec(vm.name, ['true'], { timeoutMs: 10_000 })) === 0) return;
      const reason = exited();
      if (reason !== null) throw new Error(`the VM stopped while booting: ${reason}`);
      if (this.#now() > deadline) throw new Error('the VM did not come up in time');
      await this.#sleep(1000);
    }
  }

  #vmPrinted(vm: Vm, line: string): void {
    // A job is root in its VM and can make the runner print anything, at any rate: what is
    // kept is bounded, and what it says is a hint that GitHub's own answer overrides.
    vm.logBytes += line.length + 1;
    if (vm.logBytes > VM_LOG_BYTES) {
      if (!vm.logFull) {
        vm.logFull = true;
        const note = 'minitart: this VM printed too much; the rest is not kept';
        vm.log.push(note);
        this.#deps.vmLog?.(vm.name, note);
      }
      // Still read how the job ended: without it, a job that failed would count as lost.
      const said = runnerResult(line);
      if (said !== undefined) vm.result = said;
      return;
    }
    vm.log.push(line);
    if (vm.log.length > VM_LOG_LIMIT) vm.log.splice(0, vm.log.length - VM_LOG_LIMIT);
    this.#deps.vmLog?.(vm.name, line);
    // The runner says when it takes its job and how the job ended, sooner than a poll would.
    const started = RUNNER_STARTED.exec(line);
    if (started?.[1] !== undefined) {
      vm.job ??= { id: null, name: started[1], workflow: '', url: '' };
      // Booted, registered, connected and given a job: this kind of VM starts.
      this.#startFailures[vm.pool] = 0;
      if (vm.status === 'waiting') this.#setStatus(vm, 'running');
    }
    if (RUNNER_LISTENING.test(line)) vm.listening = true;
    const said = runnerResult(line);
    if (said !== undefined) vm.result = said;
    this.#changed();
  }

  async #finish(github: GitHub, vm: Vm): Promise<void> {
    const ranJob = vm.job !== null || vm.result !== null;
    if (vm.runnerId !== null && !ranJob) {
      // A runner that never got a job is still registered. One that ran removed itself.
      await github.removeRunner(vm.repo, vm.runnerId).catch((error: unknown) => {
        this.#say('warn', `Could not remove the runner of ${vm.name}: ${message(error)}`);
      });
    }
    if (ranJob) {
      const job = await this.#findJob(github, vm);
      const ref = job
        ? refOf(job)
        : (vm.job ?? { id: null, name: 'unknown job', workflow: '', url: '' });
      // GitHub's word for how the job ended; the runner's own only until GitHub has one. A
      // job GitHub failed whose runner never said it ended, or said it lost it, was lost with
      // its VM (the VM died, minitart stopped, the Mac slept). Not when GitHub had ended the
      // job first and its runner hung: that job ended as GitHub says.
      const lostWithVm =
        job?.conclusion === 'failure' &&
        (vm.result === 'lost' || (vm.result === null && vm.stopReason !== LINGERED));
      const conclusion = lostWithVm ? 'lost' : (job?.conclusion ?? vm.result ?? 'lost');
      const queuedAt = job ? Date.parse(job.createdAt) : Number.NaN;
      const entry: DoneView = {
        vm: vm.name,
        repo: vm.repo,
        pool: vm.pool,
        job: ref,
        conclusion,
        startedAt: vm.createdAt,
        ...(vm.jobAt === null ? {} : { jobAt: vm.jobAt }),
        ...(Number.isFinite(queuedAt) ? { queuedAt } : {}),
        endedAt: this.#now(),
      };
      try {
        this.#deps.history.add(entry);
        this.#recent = null;
      } catch (error) {
        this.#say('warn', `Could not save the history: ${message(error)}`);
      }
      this.#say('info', `${vm.name}: ${ref.name} ended: ${conclusion}`);
    } else {
      this.#say('info', `${vm.name}: removed (${vm.stopReason ?? 'it never got a job'})`);
    }
    this.#vms.delete(vm.name);
    // Only now: a sweep skips the VMs the manager still knows.
    if (vm.removeFailed) {
      this.#leftBehind.add(vm.name);
      this.#sweepAt = 0;
    }
    this.#pastLogs.set(vm.name, vm.log);
    for (const name of [...this.#pastLogs.keys()].slice(0, -PAST_LOGS)) {
      this.#pastLogs.delete(name);
    }
    this.#changed();
  }

  /** The job this VM's runner took, by asking the runs seen lately for it. */
  async #findJob(github: GitHub, vm: Vm): Promise<Job | null> {
    for (const run of this.#recentRuns.get(vm.repo)?.keys() ?? []) {
      try {
        const job = (await github.jobs(vm.repo, run)).find((j) => j.runnerName === vm.name);
        if (job) return job;
      } catch {
        // The VM's own account of the job is kept instead.
      }
    }
    return null;
  }

  #reap(github: GitHub, jobs: readonly Job[], now: number): void {
    const holding = this.#holding();
    const wanted = new Set(this.#waiting(jobs).map((job) => `${job.pool} ${job.repo}`));
    const watching = new Set(
      this.#repos.filter((r) => this.#repoState(r) === 'watching').map((r) => r.fullName),
    );
    for (const vm of this.#vms.values()) {
      if (vm.stopReason !== null) continue;
      if (now - vm.createdAt > VM_LIFETIME_MS) {
        this.#stopVm(vm, 'it outlived the longest job GitHub allows');
      } else if (vm.status !== 'running' && !watching.has(vm.repo)) {
        this.#stopVm(vm, `${vm.repo} is no longer watched`);
      } else if (vm.status === 'waiting' && !vm.listening && now - vm.since > CONNECT_TIMEOUT_MS) {
        // Usually the network: no DNS in the guest, or a VPN on the Mac with a small MTU.
        this.#say('warn', `${vm.name}: its runner never reached GitHub`);
        this.#startFailed(vm.pool);
        this.#stopVm(vm, 'its runner never reached GitHub');
      } else if (
        vm.status === 'waiting' &&
        // While draining, a VM that has no job yet is not kept waiting for one.
        (holding !== null ||
          (now - vm.since > this.#settings.idleSeconds * 1000 &&
            !wanted.has(`${vm.pool} ${vm.repo}`)))
      ) {
        void this.#retire(github, vm);
      } else if (holding !== null && (vm.status === 'cloning' || vm.status === 'booting')) {
        this.#stopVm(vm, holding);
      }
    }
  }

  /**
   * Stops a VM no job came for. Its runner is removed from GitHub first, and the VM is
   * stopped only once that worked: GitHub refuses to remove a runner that is running a
   * job, and then the VM is left to run it.
   */
  async #retire(github: GitHub, vm: Vm): Promise<void> {
    if (vm.retiring) return;
    vm.retiring = true;
    try {
      if (vm.runnerId !== null) await github.removeRunner(vm.repo, vm.runnerId);
      vm.runnerId = null;
      if (vm.status === 'waiting') {
        // Past its runner's date, that is why (D31).
        const outdated = this.#outdated().find((kind) => kind.pool === vm.pool && kind.past);
        this.#stopVm(
          vm,
          this.#holding() ??
            (outdated ? `no job came for it: ${outdated.why}` : 'no job came for it'),
        );
      }
    } catch {
      // Still wanted, or GitHub is unreachable: the next round decides again.
    } finally {
      vm.retiring = false;
    }
  }

  #stopVm(vm: Vm, reason: string): void {
    if (vm.stopReason !== null) return;
    vm.stopReason = reason;
    // Stopping the VM ends the command running in it, and the lifecycle cleans up.
    if (vm.status !== 'cloning') void this.#deps.tart.stop(vm.name).catch(() => {});
  }

  #setStatus(vm: Vm, status: VmStatus): void {
    vm.status = status;
    vm.since = this.#now();
    if (status === 'running') {
      vm.jobAt ??= vm.since;
      // GitHub gives this kind's runner jobs, whatever was said of it before.
      this.#tookJobAt[vm.pool] = vm.since;
      this.#refused[vm.pool] = null;
    }
    this.#changed();
  }

  #say(level: LogLine['level'], text: string): void {
    const line = { at: this.#now(), level, text };
    this.#log.push(line);
    if (this.#log.length > LOG_LIMIT) this.#log.splice(0, this.#log.length - LOG_LIMIT);
    this.#deps.log?.(line);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

function view(vm: Vm): VmView {
  return {
    name: vm.name,
    repo: vm.repo,
    pool: vm.pool,
    status: vm.status,
    createdAt: vm.createdAt,
    since: vm.since,
    jobAt: vm.jobAt,
    job: vm.job,
  };
}

/** Megabytes as gigabytes, to one decimal where it matters. */
function gb(mb: number): string {
  const value = mb / 1024;
  return value >= 10 || Number.isInteger(value) ? String(Math.round(value)) : value.toFixed(1);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `bytes` random bytes in hex, from the Web Crypto Node and browsers share (the demo, D28). */
function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
