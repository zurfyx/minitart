// The manager: ask GitHub what is queued, start a VM for each job, delete the VM when its
// job ends. Everything it knows is in memory and rebuilt from GitHub and Tart on start; the
// only things it keeps on disk are the settings and the list of finished jobs.

import { GitHubError, type GitHub, type Job, type Repo } from './github/types.ts';
import { LABELS, plan, room, route, strangeLabel, type Waiting } from './schedule.ts';
import type { History, MinitartEvent, Today } from './history.ts';
import type { Memory } from './memory.ts';
import { deadlineClause, deadlinePassed, SOON_MS, type Deadline } from './runner-deadline.ts';
import { QUEUE_FIELDS, type MinuteQueue } from './samples.ts';
import { MACOS_VM_LIMIT, POOLS, type Pool, type Settings } from './settings.ts';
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
  // A runner newer than the image's, when minitart sent one (D32); otherwise the image's.
  'cd "$HOME/actions-runner-fresh" 2>/dev/null || cd "$HOME/actions-runner" 2>/dev/null || { echo "minitart: this image has no ~/actions-runner; build it with: minitart image build"; exit 78; }',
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

/**
 * The steps of a VM's life, kept for finding what to improve (D30). Each is absent when not
 * known: a step the VM never reached, or a VM from before minitart kept them.
 */
export interface VmSteps {
  /** When `tart clone` and setting its CPU and memory were done. */
  clonedAt?: number;
  /** The CPUs and memory, in MB, it was given: its kind's size then (D22). */
  vmCpu?: number;
  vmMemoryMb?: number;
  /** When the guest first answered. */
  bootedAt?: number;
  /** When GitHub registered its runner. */
  registeredAt?: number;
  /** When its runner said it had reached GitHub and was listening for a job. */
  listeningAt?: number;
  /**
   * When its runner's command in the guest (`tart exec`) ended, and its exit code: the
   * runner's own, or Tart's when the VM was stopped under it.
   */
  runnerEndedAt?: number;
  runnerExit?: number;
  /** When `tart delete` was done. */
  deletedAt?: number;
  /**
   * The runner version of the image it was cloned from: images.json's when the VM was made,
   * else the one D31 knew. A refused runner (exit 7) says which version GitHub refused.
   */
  imageRunner?: string;
  /**
   * Why the VM stopped: `exited` (minitart did not stop it: its runner exited, or the VM ended
   * under it), `refused` (GitHub refused its runner as too old, exit RUNNER_TOO_OLD, D31),
   * `failed` (minitart could not start it or run its runner), or what minitart stopped it
   * for (STOPS).
   */
  stopReason?: string;
}

export interface DoneView extends VmSteps {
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
  /** When a poll of minitart's first saw the job queued (D30). */
  seenAt?: number;
  /** GitHub's run of the job, and which attempt of it: 2 and on for a run run again. */
  runId?: number;
  runAttempt?: number;
  /** The VM's most memory in use, in megabytes, and its CPU time, as measured every 10 s. */
  peakMemMb?: number;
  cpuSeconds?: number;
  /** When its image was built (images.json), for the runner version in VmSteps. */
  imageBuiltAt?: number;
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

/** A VM that ran no job: it failed to start, or no job came for it (D30). */
export interface UnusedVm extends VmSteps {
  vm: string;
  repo: string;
  pool: Pool;
  /** When it was being cloned, and when minitart was done with it. */
  startedAt: number;
  endedAt: number;
  stopReason: string;
  /** What went wrong, when it failed: Tart's or GitHub's words, at most 200 characters. */
  error?: string;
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
  /** Which kinds have an image to clone, or null until minitart has looked. */
  images: Record<Pool, boolean> | null;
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

/** Who asked for a drain, or for its end, when they say (D30). */
export const DRAIN_BY = ['dashboard', 'app', 'cli', 'upgrade'] as const;
export type DrainBy = (typeof DRAIN_BY)[number];
/** `replaced`: minitart itself, to restart as the version Homebrew put in its place (D36). */
type Drainer = DrainBy | 'replaced';

/** What an image was built with (images.json), as a job keeps it (D30). */
export interface ImageIdentity {
  runner: string;
  builtAt: number | null;
}

/** What a VM's process used, as measured every ten seconds (resources.ts). */
export interface VmUsage {
  peakMemMb: number;
  cpuSeconds: number;
}

interface Vm extends VmView, Omit<VmSteps, 'stopReason'> {
  /** The memory it was given, in MB: what is set aside for it until it has its job. */
  memoryMb: number;
  runnerId: number | null;
  /** What the runner itself said about how the job ended. */
  result: string | null;
  /** Set once minitart has decided to stop the VM: why, in words and as kept (STOPS). */
  stopReason: string | null;
  stopCode: StopCode | null;
  /** What went wrong, when minitart could not start the VM or run its runner. */
  error: string | null;
  /** The image it was cloned from, as images.json says it was built. */
  image: ImageIdentity | null;
  /** Its job's run and attempt, as a poll last saw them. */
  run: { id: number; attempt: number | null } | null;
  log: string[];
  logBytes: number;
  logFull: boolean;
  retiring: boolean;
  /** Whether the runner has connected to GitHub and is waiting for its job. */
  listening: boolean;
  /**
   * The runner version it runs, where known (D31): its image's, or the newer one sent in
   * (D32).
   */
  runnerVersion: string | null;
  /** Whether a runner newer than its image's was sent in (D32). */
  sentRunner?: boolean;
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
  /** When GitHub stops giving the runner each kind's VMs run jobs, where known (runner-deadline.ts). */
  runners?: () => Partial<Record<Pool, Deadline>>;
  /** Told when GitHub refused a runner as too old, so the dates are read again. */
  runnerRefused?: (pool: Pool) => void;
  /**
   * Sends the runner kept on the Mac into a booted VM when it is newer than its image's
   * (D32). Resolves with the version and whether the VM has it, or `null` when the image's
   * runner is the newest kept.
   */
  sendRunner?: (
    vm: string,
    pool: Pool,
    imageRunner: string | null,
  ) => Promise<{ version: string; ok: boolean } | null>;
  /**
   * Told whether a runner sent in reached its VM, for a VM that was not stopped meanwhile: a
   * send cut short by a stop says nothing of whether sending works (D32).
   */
  runnerDelivered?: (pool: Pool, ok: boolean) => void;
  /**
   * The VM an image is being built in, or waits to be: a macOS one has one of the two macOS
   * lets a Mac run, and while it `starts` it has taken none of its memory yet (D38).
   */
  building?: () => { pool: Pool; starts: boolean; waits: boolean } | null;
  /** The version of minitart running, for the events kept (D30). */
  version?: string;
  /**
   * What a VM's process used, once it is gone, or null when not measured. Asked once per
   * VM, as the VM ends.
   */
  vmUsage?: (vm: string) => VmUsage | null;
  /** What the image a kind's VMs are cloned from was built with, or null when not known. */
  image?: (pool: Pool, name: string) => ImageIdentity | null;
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
/** A VM that `tart stop` could not stop is tried again this often. */
const STOP_AGAIN_MS = 5000;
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
/**
 * Why minitart stops a VM, in the words the log says and as the history keeps it (D30). A VM
 * minitart did not stop is kept as `exited` (its runner exited) or `failed`.
 */
const STOPS = {
  shutdown: 'minitart is shutting down',
  lingered: 'its job ended and its runner did not exit',
  lifetime: 'it outlived the longest job GitHub allows',
  unwatched: 'its repo is no longer watched',
  unreached: 'its runner never reached GitHub',
  draining: 'minitart is draining',
  blocked: 'the network of this Mac is not closed',
  idle: 'no job came for it',
} as const;
type StopCode = keyof typeof STOPS;
/** How long minitart remembers when it first saw a job queued: past GitHub's own day in a queue and six hours of running. */
const SEEN_MS = 36 * 60 * 60_000;
/** How long jobs that only wait count as work to do, since one last ran or a new one came (D40). */
const WAITING_MS = 60 * 60_000;
/** An error kept with a VM is cut to this: it says what went wrong, not all of it. */
const ERROR_CHARS = 200;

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
  #imagesFound = false;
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
  /** Who asked for the drain, when they said. */
  #drainBy: Drainer | null = null;
  /** When a poll first saw each of minitart's jobs queued, by job id (D30). */
  readonly #seen = new Map<number, number>();
  /** When a job last ran here, or a new one was seen. */
  #newsAt = Number.NEGATIVE_INFINITY;
  /** Why jobs waited, per minute, until the minute is kept with the charts' (D30). */
  readonly #minutes = new Map<number, MinuteQueue>();
  /** Set once minitart has said it stopped, so that it is said once. */
  #saidStopped = false;
  /** When this manager was made: a minute kept since is this run's, not the last one's. */
  readonly #madeAt: number;

  constructor(deps: ManagerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#settings = deps.settings;
    this.#madeAt = this.#now();
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Deletes the job VMs a previous run left behind, then polls until `stop()`. */
  async start(): Promise<void> {
    this.#started();
    await this.removeOrphans();
    const loop = async () => {
      await this.tick();
      if (!this.#stopping) {
        this.#timer = setTimeout(() => void loop(), this.#settings.pollSeconds * 1000);
      }
    };
    await loop();
  }

  /**
   * Stops every VM. A job that was running fails on GitHub as "runner lost". `signal` is the
   * one that asked, if one did: while an upgrade drains minitart, it is the upgrade's.
   * `replacedBy` is the version it stops for, when Homebrew put another in its place (D36).
   */
  async stop(signal?: string, replacedBy?: string): Promise<void> {
    if (!this.#stopping) {
      const upgrade = this.#draining && this.#drainBy === 'upgrade';
      this.#saidStop(
        replacedBy !== undefined
          ? { reason: 'replaced', version: replacedBy }
          : upgrade
            ? { reason: 'upgrade', ...(signal === undefined ? {} : { signal }) }
            : signal === undefined
              ? { reason: 'asked' }
              : { reason: 'signal', signal },
      );
    }
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const vm of this.#vms.values()) this.#stopVm(vm, 'shutdown');
    await Promise.allSettled([...this.#lifecycles]);
  }

  /** Keeps that minitart is ending on an error nothing caught (D30). Says nothing else. */
  crashed(error: unknown): void {
    this.#saidStop({ reason: 'crash', error: cut(message(error)) });
  }

  /** What a minute's rounds saw of why jobs waited, once: for keeping it with its charts. */
  queueMinute(at: number): MinuteQueue | null {
    const minute = this.#minutes.get(at) ?? null;
    for (const key of this.#minutes.keys()) if (key <= at) this.#minutes.delete(key);
    return minute;
  }

  /**
   * Says minitart started, and first that the run before it ended without saying so: a crash,
   * a kill, or the Mac losing its power. When, as near as is known: its last minute kept.
   */
  #started(): void {
    try {
      const last = this.#deps.history.lastEvent(['started', 'stopped']);
      if (last?.kind === 'started') {
        const newest = this.#deps.history.stats().samplesNewestAt ?? last.at;
        this.#deps.history.addEvent({
          at: Math.max(last.at, Math.min(newest, this.#madeAt)),
          kind: 'stopped',
          detail: { reason: 'unknown' },
        });
      }
    } catch (error) {
      this.#say('warn', `Could not read the history: ${message(error)}`);
    }
    this.#record('started', { version: this.#deps.version ?? null });
  }

  #saidStop(detail: Record<string, unknown>): void {
    if (this.#saidStopped) return;
    this.#saidStopped = true;
    this.#record('stopped', detail);
  }

  /** Keeps an event (D30). The history failing never stops what it records. */
  #record(kind: MinitartEvent['kind'], detail: Record<string, unknown>): void {
    try {
      this.#deps.history.addEvent({ at: this.#now(), kind, detail });
    } catch (error) {
      this.#say('warn', `Could not save the history: ${message(error)}`);
    }
  }

  /** The current minute's counts of why jobs wait, made when first asked for. */
  #minute(): MinuteQueue {
    const at = Math.floor(this.#now() / 60_000) * 60_000;
    let minute = this.#minutes.get(at);
    if (!minute) {
      minute = Object.fromEntries(QUEUE_FIELDS.map((field) => [field, 0])) as MinuteQueue;
      // Not known until a round reads them: memory held nothing back only if it was asked.
      minute.availableMb = null;
      minute.memoryHeld = null;
      minute.pollMs = null;
      this.#minutes.set(at, minute);
      // Minutes nobody kept (the charts could not be read) are not kept here either.
      for (const key of this.#minutes.keys()) if (key < at - 10 * 60_000) this.#minutes.delete(key);
    }
    return minute;
  }

  /** What a round saw: the queue and the VMs of each kind, and what held them back. */
  #noteRound(round: {
    jobs: readonly Job[];
    poll?: { ms: number; failed: boolean };
    backoff?: boolean;
    memory?: Memory | null;
    /** Whether the start check ran this round, and whether memory held a VM back in it. */
    checked?: boolean;
    held?: boolean;
  }): void {
    const minute = this.#minute();
    const most = (field: keyof MinuteQueue, value: number) => {
      minute[field] = Math.max(minute[field] ?? 0, value);
    };
    for (const pool of POOLS) {
      const kind = pool === 'linux' ? 'Linux' : 'Macos';
      most(
        `queued${kind}`,
        round.jobs.filter((job) => job.status === 'queued' && route(job.labels) === pool).length,
      );
      const vms = [...this.#vms.values()].filter((vm) => vm.pool === pool);
      most(`running${kind}`, vms.filter((vm) => vm.status === 'running').length);
      most(
        `starting${kind}`,
        vms.filter(
          (vm) => vm.status === 'cloning' || vm.status === 'booting' || vm.status === 'waiting',
        ).length,
      );
    }
    if (round.poll) {
      minute.polls = (minute.polls ?? 0) + 1;
      if (round.poll.failed) minute.pollFailed = (minute.pollFailed ?? 0) + 1;
      minute.pollMs = Math.max(minute.pollMs ?? 0, Math.round(round.poll.ms));
    }
    if (round.backoff) minute.backoff = (minute.backoff ?? 0) + 1;
    if (round.memory) {
      const available = Math.round(round.memory.availableMb);
      minute.availableMb = Math.min(minute.availableMb ?? available, available);
    }
    if (round.checked) minute.memoryHeld = (minute.memoryHeld ?? 0) + (round.held ? 1 : 0);
    if (this.#draining) minute.draining = 1;
    if (this.#blocked() !== null) minute.blocked = 1;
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
    if (this.#stopping) return;
    const now = this.#now();
    if (!github) {
      // The page shows the images before there is an App.
      const before = this.#imagesAt;
      await this.#refreshImages(now);
      if (this.#imagesAt !== before) this.#changed();
      return;
    }
    if (now < this.#backoffUntil) {
      // Nothing is being decided, so nothing is being held back for memory either.
      this.#short = null;
      this.#noteRound({ jobs: [...this.#jobs.values()].flat(), backoff: true });
      this.#changed();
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
      this.#noteRound({
        jobs: [...this.#jobs.values()].flat(),
        poll: { ms: this.#poll?.ms ?? 0, failed: true },
      });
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
    for (const [id, at] of this.#seen) if (now - at > SEEN_MS) this.#seen.delete(id);

    const jobs = [...this.#jobs.values()].flat();
    for (const job of jobs) {
      const vm = job.runnerName ? this.#vms.get(job.runnerName) : undefined;
      if (!vm || vm.repo !== job.repo) continue;
      vm.job = refOf(job);
      vm.run = { id: job.runId, attempt: job.runAttempt };
      if (job.status === 'in_progress' && vm.status === 'waiting') this.#setStatus(vm, 'running');
      if (
        job.status === 'completed' &&
        job.completedAt !== null &&
        now - Date.parse(job.completedAt) > LINGER_MS
      ) {
        this.#stopVm(vm, 'lingered');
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
        this.#stopVm(vm, 'lingered');
      }
    }

    // What the start check read of the memory, and whether it held a VM back for it.
    let memory: Memory | null = null;
    let checked = false;
    let held = false;
    // Not while the VMs could not be listed either: one more might be one too many.
    if (!this.#stopping && !this.#draining && !this.#unlisted && this.#blocked() === null) {
      const limits = this.#limits();
      // A VM is started only when the Mac has the memory for it now (D22): each one started
      // this round counts against what is available, since none has taken its share yet.
      memory = this.#deps.memory?.() ?? null;
      checked = true;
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
          held = true;
          this.#short = memory.pressure
            ? 'macOS says this Mac is short of memory'
            : `This Mac has ${gb(Math.max(0, leftMb))} GB of memory to spare and a ${KIND[launch.pool]} VM needs ${gb(needMb)} GB`;
          const update = this.#deps.building?.()?.pool;
          if (!memory.pressure && update && leftMb + this.#updateAsideMb() >= needMb) {
            this.#short = `The memory to spare is for the update of the ${KIND[update]} image`;
          }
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
    this.#noteRound({
      jobs,
      poll: { ms: this.#poll?.ms ?? 0, failed: (this.#poll?.failed ?? 0) > 0 },
      memory,
      checked,
      held,
    });
    this.#changed();
  }

  /** The kinds that jobs wait for a VM of. */
  queuedPools(): Set<Pool> {
    return new Set(this.#waiting([...this.#jobs.values()].flat()).map((job) => job.pool));
  }

  /**
   * Whether there is a job's work to do, which a sleeping Mac would not (D40): a VM that runs its job,
   * until it is gone, and for an hour what only waits. That is a VM whose job has not come, and a job
   * that waits for a slot, for memory or for another try: GitHub may not be there to say that the job
   * is gone, and the VM may never boot. Not a job that waits for its owner: nothing here would start
   * it, however long the Mac stayed awake.
   */
  get working(): boolean {
    const vms = [...this.#vms.values()];
    if (vms.some((vm) => vm.jobAt !== null)) return true;
    if (this.#now() - this.#newsAt > WAITING_MS) return false;
    if (vms.length > 0) return true;
    if (this.#holding() !== null) return false;
    const stopped = new Set(
      this.#outdated()
        .filter((kind) => kind.past)
        .map((kind) => kind.pool),
    );
    return [...this.queuedPools()].some(
      (pool) => this.#images[pool] && this.#settings[pool].max > 0 && !stopped.has(pool),
    );
  }

  /** The jobs that wait for a label no minitart runner has, and nobody runs (schedule.ts). */
  strangers(): { label: string; name: string; repo: string }[] {
    return [...this.#jobs.values()].flat().flatMap((job) => {
      const label = job.status === 'queued' ? strangeLabel(job.labels) : null;
      return label === null ? [] : [{ label, name: job.name, repo: job.repo }];
    });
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
          // Held back for memory, a job takes no slot: every job of its kind waits for that,
          // and none of them for a slot.
          if (this.#short === null) count[job.pool]++;
          // A job of the other kind waits behind the older one that does not fit yet.
          else if (this.#shortFor !== null && this.#shortFor !== job.pool)
            job.note = `${this.#short}: an older ${KIND[this.#shortFor]} job starts first`;
          else job.note = this.#short;
        } else if (limits[job.pool] > 0) {
          const kind = job.pool === 'macos' ? 'macOS' : 'Linux';
          // One of them is the image's, while it is updated.
          const taken = limits[job.pool] < this.#settings[job.pool].max;
          job.note = taken
            ? `The other ${kind} slot is updating the image`
            : `Every ${kind} slot is in use (${count[job.pool]} of ${limits[job.pool]})`;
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
      images: this.#imagesFound ? { ...this.#images } : null,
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
    return this.#jobsAsideMb() + this.#updateAsideMb();
  }

  /** The memory of an image's update that is about to start its VM: not while that waits for a slot. */
  #updateAsideMb(): number {
    const building = this.#deps.building?.() ?? null;
    if (!building?.starts) return 0;
    if (building.waits && building.pool === 'macos' && this.#macosFull()) return 0;
    return this.#settings[building.pool].memoryMb;
  }

  #jobsAsideMb(): number {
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
          done: this.#deps.history.recent(now - HOUR_MS, RECENT_JOBS).map(shown),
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
    this.say('warn', text);
  }

  /** Adds a line to the activity. */
  say(level: LogLine['level'], text: string): void {
    this.#say(level, text);
    this.#changed();
  }

  /**
   * Draining: start no more VMs, and let the jobs that are running finish. What an upgrade
   * does before it restarts minitart, so that it costs no job. A restart ends it.
   */
  setDraining(draining: boolean, by: Drainer | null = null): void {
    // An upgrade that finds minitart drained already makes the drain its own: the restart
    // that follows is the upgrade's. So does anybody who asks for a drain while minitart
    // drains to restart by itself, which would end theirs (D36).
    const takesOver = by === 'upgrade' || this.#drainBy === 'replaced';
    if (draining && this.#draining && takesOver && by !== this.#drainBy) {
      this.#drainBy = by;
      this.#record('drain', { draining, by });
      return;
    }
    if (draining === this.#draining) return;
    this.#draining = draining;
    this.#drainBy = draining ? by : null;
    this.#record('drain', { draining, by });
    this.#say('info', draining ? 'Draining: no new job is started' : 'Resumed');
    this.#changed();
  }

  /** The drain that is on, and who asked for it when they said; null when none is. */
  get drain(): { by: Drainer | null } | null {
    return this.#draining ? { by: this.#drainBy } : null;
  }

  /** How many VMs there are: zero, while draining, means it is safe to restart. */
  get vmCount(): number {
    return this.#vms.size;
  }

  updateSettings(next: Settings): void {
    const changed = changes(this.#settings, next);
    if (Object.keys(changed).length > 0) this.#record('settings', { changed });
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
  #holding(): 'draining' | 'blocked' | null {
    if (this.#draining) return 'draining';
    return this.#blocked() === null ? null : 'blocked';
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
    const macos = limit('macos');
    return {
      linux: limit('linux'),
      macos:
        this.#deps.building?.()?.pool === 'macos' ? Math.min(macos, MACOS_VM_LIMIT - 1) : macos,
    };
  }

  /** Whether every macOS VM that macOS lets one Mac run is there. */
  #macosFull(): boolean {
    return this.#slots().filter((slot) => slot.pool === 'macos').length >= MACOS_VM_LIMIT;
  }

  /** Whether the VM an image is built in fits beside the jobs' now, as a job's would (D22). */
  fits(pool: Pool): boolean {
    if (this.#stopping || this.#unlisted || this.#blocked() !== null) return false;
    if (pool === 'macos' && this.#macosFull()) return false;
    const memory = this.#deps.memory?.() ?? null;
    if (memory === null) return true;
    return (
      !memory.pressure && memory.availableMb - this.#jobsAsideMb() >= this.#settings[pool].memoryMb
    );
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
      this.#imagesFound = true;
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
      // When minitart first saw each of its jobs queued: GitHub's delay, told from its own.
      const seen = this.#now();
      for (const job of jobs.flat()) {
        if (job.status !== 'queued' || this.#seen.has(job.id)) continue;
        const pool = route(job.labels);
        if (pool !== 'linux' && pool !== 'macos') continue;
        this.#seen.set(job.id, seen);
        this.#newsAt = seen;
      }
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
    const image = this.#imageOf(pool);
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
      stopCode: null,
      error: null,
      image,
      run: null,
      log: [],
      logBytes: 0,
      logFull: false,
      retiring: false,
      listening: false,
      // The runner in the image it is cloned from: the image can be rebuilt while it boots.
      // A newer one sent in replaces it once it is there (D32).
      runnerVersion: image?.runner ?? this.#deps.runners?.()[pool]?.version ?? null,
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
    let stoppingAt: number | null = null;
    try {
      await tart.clone(this.#settings[vm.pool].image, vm.name);
      cloned = true;
      const { cpu, memoryMb } = this.#settings[vm.pool];
      vm.memoryMb = memoryMb;
      await tart.configure(vm.name, { cpu, memoryMb });
      vm.clonedAt = this.#now();
      // The size it was given, as kept with it (D30): each kind has its own (D22).
      vm.vmCpu = cpu;
      vm.vmMemoryMb = memoryMb;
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
      void tart.boot(vm.name, this.#deps.network, bootPrint).then((signal) => {
        exited = true;
        if (signal === null || vm.stopReason !== null) return;
        // `tart stop` ends `tart run` without a signal, or with SIGKILL when it has hung for
        // ten seconds. Any other signal, or a SIGKILL sooner than that, came from outside.
        const hung = stoppingAt !== null && this.#now() - stoppingAt >= 5000;
        if (signal === 'SIGKILL' && hung) return;
        said = `stopped by something else on this Mac (${signal})`;
        print(`minitart: this VM was ${said}`);
        // While booting, the failure to boot says it.
        if (vm.bootedAt !== undefined) this.#say('warn', `${vm.name} was ${said}`);
      });
      await this.#untilReady(vm, () => (exited ? said || 'no reason given' : null));
      if (vm.stopReason !== null) return;
      vm.bootedAt = this.#now();

      // A runner newer than the image's, when the Mac keeps one (D32). One that cannot be
      // sent costs nothing but the time: the image's runner runs.
      let sent: { version: string; ok: boolean } | null = null;
      let sendError: string | null = null;
      try {
        sent = (await this.#deps.sendRunner?.(vm.name, vm.pool, vm.image?.runner ?? null)) ?? null;
      } catch (error) {
        sendError = message(error);
      }
      // A VM stopped while it was being sent to is not a send that failed.
      if (vm.stopReason !== null) return;
      if (sent !== null) this.#deps.runnerDelivered?.(vm.pool, sent.ok);
      else if (sendError !== null) this.#deps.runnerDelivered?.(vm.pool, false);
      if (sent?.ok === true) {
        vm.runnerVersion = sent.version;
        vm.sentRunner = true;
        print(`minitart: sent runner ${sent.version}, newer than the image's`);
      } else if (sent !== null || sendError !== null) {
        const what = sent === null ? 'the newest runner' : `runner ${sent.version}`;
        const why = sendError === null ? '' : ` (${sendError})`;
        print(`minitart: could not send ${what}${why}; the image's runner runs`);
        this.#say('warn', `${vm.name}: could not send ${what}${why}; the image's runs`);
      }

      const runner = await github.registerRunner(vm.repo, vm.name, [...LABELS[vm.pool]]);
      vm.runnerId = runner.runnerId;
      vm.registeredAt = this.#now();
      // Stopped while GitHub answered: it takes no job.
      if (vm.stopReason !== null) return;
      this.#setStatus(vm, 'waiting');
      const code = await tart.exec(vm.name, guestShell(vm.pool, RUN_SCRIPT), {
        stdin: `${runner.jitConfig}\n`,
        onLine: print,
      });
      vm.runnerEndedAt = this.#now();
      vm.runnerExit = code;
      const noJob = vm.stopReason === null && vm.job === null && vm.result === null;
      if (noJob && code === RUNNER_TOO_OLD) {
        // Not a VM that failed: the runner it ran is one GitHub no longer gives jobs (D31).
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
        vm.error = cut(message(error));
        if (vm.runnerId === null) this.#startFailed(vm.pool);
      }
    } finally {
      this.#setStatus(vm, 'stopping');
      if (cloned) {
        stoppingAt = this.#now();
        await tart.stop(vm.name).catch(() => {});
        await tart.remove(vm.name).then(
          () => {
            vm.deletedAt = this.#now();
          },
          (error: unknown) => {
            this.#say('warn', `Could not remove ${vm.name}: ${message(error)}; trying again`);
            vm.removeFailed = true;
          },
        );
      }
      await this.#finish(github, vm);
    }
  }

  /** What the image a VM of `pool` is cloned from was built with, when known. */
  #imageOf(pool: Pool): ImageIdentity | null {
    try {
      return this.#deps.image?.(pool, this.#settings[pool].image) ?? null;
    } catch {
      return null;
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
    if (RUNNER_LISTENING.test(line)) {
      vm.listening = true;
      vm.listeningAt ??= this.#now();
    }
    const said = runnerResult(line);
    if (said !== undefined) vm.result = said;
    this.#changed();
  }

  async #finish(github: GitHub, vm: Vm): Promise<void> {
    const ranJob = vm.job !== null || vm.result !== null;
    // Asked once, whether or not it is kept: what measured it forgets it then.
    let usage: VmUsage | null = null;
    try {
      usage = this.#deps.vmUsage?.(vm.name) ?? null;
    } catch {
      // Not measured, then.
    }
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
        (vm.result === 'lost' || (vm.result === null && vm.stopCode !== 'lingered'));
      const conclusion = lostWithVm ? 'lost' : (job?.conclusion ?? vm.result ?? 'lost');
      const queuedAt = job ? Date.parse(job.createdAt) : Number.NaN;
      const jobId = job?.id ?? vm.job?.id ?? null;
      // GitHub's answer now, or what a poll saw, when GitHub cannot be asked at the end.
      const run = job ? { id: job.runId, attempt: job.runAttempt } : vm.run;
      const seenAt = jobId === null ? undefined : this.#seen.get(jobId);
      if (jobId !== null) this.#seen.delete(jobId);
      const entry: DoneView = {
        ...steps(vm),
        vm: vm.name,
        repo: vm.repo,
        pool: vm.pool,
        job: ref,
        conclusion,
        startedAt: vm.createdAt,
        ...(vm.jobAt === null ? {} : { jobAt: vm.jobAt }),
        ...(Number.isFinite(queuedAt) ? { queuedAt } : {}),
        ...(seenAt === undefined ? {} : { seenAt }),
        ...(run === null ? {} : { runId: run.id }),
        ...(run?.attempt == null ? {} : { runAttempt: run.attempt }),
        ...(usage ?? {}),
        // The build date only with the runner version it goes with: images.json's, read when
        // the VM was made (steps()), never paired with a version from elsewhere.
        ...(vm.image?.builtAt == null ? {} : { imageBuiltAt: vm.image.builtAt }),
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
      const reached = steps(vm);
      try {
        this.#deps.history.addUnusedVm({
          ...reached,
          vm: vm.name,
          repo: vm.repo,
          pool: vm.pool,
          startedAt: vm.createdAt,
          stopReason: reached.stopReason ?? 'exited',
          ...(vm.error === null ? {} : { error: vm.error }),
          endedAt: this.#now(),
        });
      } catch (error) {
        this.#say('warn', `Could not save the history: ${message(error)}`);
      }
    }
    this.#vms.delete(vm.name);
    if (vm.jobAt !== null) this.#newsAt = this.#now();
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
        this.#stopVm(vm, 'lifetime');
      } else if (vm.status !== 'running' && !watching.has(vm.repo)) {
        this.#stopVm(vm, 'unwatched', `${vm.repo} is no longer watched`);
      } else if (vm.status === 'waiting' && !vm.listening && now - vm.since > CONNECT_TIMEOUT_MS) {
        // Usually the network: no DNS in the guest, or a VPN on the Mac with a small MTU.
        this.#say('warn', `${vm.name}: its runner never reached GitHub`);
        this.#startFailed(vm.pool);
        this.#stopVm(vm, 'unreached');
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
        const holding = this.#holding();
        if (holding !== null) this.#stopVm(vm, holding);
        else if (outdated) this.#stopVm(vm, 'idle', `no job came for it: ${outdated.why}`);
        else this.#stopVm(vm, 'idle');
      }
    } catch {
      // Still wanted, or GitHub is unreachable: the next round decides again.
    } finally {
      vm.retiring = false;
    }
  }

  #stopVm(vm: Vm, code: StopCode, words: string = STOPS[code]): void {
    if (vm.stopReason !== null) return;
    vm.stopReason = words;
    vm.stopCode = code;
    // Stopping the VM ends the command running in it, and the lifecycle cleans up.
    if (vm.status !== 'cloning') void this.#halt(vm);
  }

  /**
   * Stops a VM, again every few seconds until its lifecycle has moved on: `tart` is missing for
   * a moment while Homebrew replaces it (D36), and nothing else would stop this VM later. One
   * that took a job meanwhile keeps it, unless minitart itself is ending.
   */
  async #halt(vm: Vm): Promise<void> {
    const hadJob = vm.status === 'running';
    let failed = 0;
    while (vm.status !== 'stopping') {
      if (vm.status === 'running' && !hadJob && !this.#stopping) {
        vm.stopReason = null;
        vm.stopCode = null;
        return;
      }
      try {
        await this.#deps.tart.stop(vm.name);
        return;
      } catch (error) {
        // Not the first time: a VM that has just ended by itself cannot be stopped either.
        if (++failed === 2) {
          this.#say('warn', `Could not stop ${vm.name}: ${message(error)}; trying again`);
        }
        await this.#sleep(STOP_AGAIN_MS);
      }
    }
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

  /** Tells the pages that something they show, and this does not know, has changed. */
  touch(): void {
    this.#changed();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

/**
 * What the pages show of a finished job. Anything else is kept only for analysis (D30) and
 * left out of what they are sent, whatever is added to a job later.
 */
const SHOWN = [
  'vm',
  'repo',
  'pool',
  'job',
  'conclusion',
  'startedAt',
  'jobAt',
  'queuedAt',
  'endedAt',
] as const satisfies readonly (keyof DoneView)[];

/** A finished job as the pages show it: without what is kept only for analysis (D30). */
export function shown(entry: DoneView): DoneView {
  const view: Record<string, unknown> = {};
  for (const key of SHOWN) if (entry[key] !== undefined) view[key] = entry[key];
  return view as unknown as DoneView;
}

/** The steps a VM reached, for the history (D30): each it did not reach is left out. */
function steps(vm: Vm): VmSteps {
  const refused = vm.job === null && vm.result === null && vm.runnerExit === RUNNER_TOO_OLD;
  const found: VmSteps = {
    stopReason: vm.stopCode ?? (vm.error !== null ? 'failed' : refused ? 'refused' : 'exited'),
  };
  // One source for the version: images.json read when the VM was made, which goes with its
  // build date; else the one D31 knew of the image then, unless a newer one was sent in.
  const runner = vm.image?.runner ?? (vm.sentRunner === true ? null : vm.runnerVersion);
  if (runner !== null && runner !== undefined) found.imageRunner = runner;
  for (const key of [
    'clonedAt',
    'vmCpu',
    'vmMemoryMb',
    'bootedAt',
    'registeredAt',
    'listeningAt',
    'runnerEndedAt',
    'runnerExit',
    'deletedAt',
  ] as const) {
    const value = vm[key];
    if (value !== undefined) found[key] = value;
  }
  return found;
}

/** Settings that changed, by path (`linux.memoryMb`), each `[before, after]` (D30). */
export function changes(
  before: unknown,
  after: unknown,
  path = '',
): Record<string, [unknown, unknown]> {
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (plain(before) && plain(after)) {
    const found: Record<string, [unknown, unknown]> = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      Object.assign(found, changes(before[key], after[key], path ? `${path}.${key}` : key));
    }
    return found;
  }
  // A list, a number, a word: changed as a whole, or not at all.
  return JSON.stringify(before) === JSON.stringify(after) ? {} : { [path]: [before, after] };
}

/** An error's words, cut to what the history keeps of them. */
function cut(text: string): string {
  return text.length > ERROR_CHARS ? `${text.slice(0, ERROR_CHARS - 1)}…` : text;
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
