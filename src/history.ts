// The jobs minitart ran (D24): one row each, kept a year, in SQLite that Node has built in.
// Asked for by what the page shows: the last hour and the newest few, today's figures, and
// whether a job is one minitart ran (which guards its log).

import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import type { DoneView, UnusedVm } from './manager.ts';
import {
  MINUTE_MS,
  QUEUE_FIELDS,
  SERIES,
  wholeMinutes,
  type MinuteQueue,
  type MinuteSample,
} from './samples.ts';

/** How long a finished job is kept. */
export const KEEP_MS = 365 * 24 * 60 * 60_000;

export interface Today {
  passed: number;
  /** Every job that ended, the lost ones too. */
  finished: number;
  /** The jobs lost with their VM, not failed by their own steps. */
  lost: number;
  /** Each repo that had a job end, by name: how many ended, failed and were lost. */
  repos: { repo: string; jobs: number; failed: number; lost: number }[];
  /** How long a job waited for its VM: from GitHub queueing it to its runner taking it. */
  medianWaitMs: number | null;
}

/** A page of the history: newest first, of one repo or one result if asked. */
export interface JobQuery {
  offset: number;
  limit: number;
  repo?: string;
  conclusion?: string;
  /** Only the jobs that ended at or after this time. */
  since?: number;
  /**
   * Only the jobs whose name, workflow, repo or who ran them holds this, whatever its case:
   * the Jobs view's search, and the dashboard's (⌘K).
   */
  text?: string;
  /** Only the jobs this login ran, whole and in any case: a login is one in any. */
  by?: string;
}

/**
 * What a job is searched by: its name, workflow, repo, and who ran it, in lower case. Folded
 * here, not by SQLite, whose lower() knows only ASCII: so Café is found as café, in the file
 * as in memory. The file keeps it in a column of its own.
 */
function searched(entry: DoneView): string {
  return `${entry.job.name} ${entry.job.workflow} ${entry.repo} ${entry.job.actor ?? ''}`.toLowerCase();
}

/** Whether a job ran for this login, in any case. */
function ranIt(entry: DoneView, login: string): boolean {
  return entry.job.actor?.toLowerCase() === login.toLowerCase();
}

/**
 * Something minitart did that a later look at the history needs to know of (D30): it started
 * (its version) or stopped (why, when known), a drain started or ended (and who asked), the
 * settings changed (which, old and new), or an image was built.
 */
export interface MinitartEvent {
  at: number;
  kind: 'started' | 'stopped' | 'drain' | 'settings' | 'image';
  detail: Record<string, unknown>;
}

/** A minute of why jobs waited: when it began, and the manager's counts over it (D30). */
export type QueueMinute = { at: number } & MinuteQueue;

/** What the jobs of one login add up to. */
export interface RanBy {
  /** As GitHub writes it, in their newest job. */
  login: string;
  jobs: number;
  /** From when a runner took each to its end, as the page says a job took. */
  ms: number;
  lastAt: number;
}

/** Which jobs are counted or listed, apart from how they ended. */
export type JobFilter = Pick<JobQuery, 'repo' | 'since' | 'text' | 'by'>;

export interface HistoryStats {
  entries: number;
  /** When the oldest job kept ended. */
  oldestAt: number | null;
  /** What the history takes on disk, with its write-ahead log; null when in memory. */
  bytes: number | null;
  /** The charts' minutes kept, and when the oldest began. */
  samples: number;
  samplesOldestAt: number | null;
  /** When the newest minute kept began. */
  samplesNewestAt: number | null;
}

/** One kind of VM's work on one day, by the Mac's calendar (D25). */
export interface UsageDay {
  /** `YYYY-MM-DD`, the Mac's local date the jobs ended on. */
  day: string;
  pool: 'linux' | 'macos';
  jobs: number;
  /** As GitHub bills: each job from when its runner took it, rounded up to a whole minute. */
  minutes: number;
  /** What the VMs were up, cloning and booting included, in minutes. */
  vmMinutes: number;
}

/** A job's billed minutes: whole minutes, rounded up. A job from before 0.1.8 counts its VM. */
export function billedMinutes(entry: DoneView): number {
  return Math.ceil(Math.max(0, entry.endedAt - (entry.jobAt ?? entry.startedAt)) / 60_000);
}

export function localDay(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export interface History {
  add(entry: DoneView): void;
  /** Each day's work since `since`, by kind, oldest first. Days with none are left out. */
  usage(since: number): UsageDay[];
  page(query: JobQuery): { total: number; jobs: DoneView[] };
  /** How many jobs kept ended each way, of one repo and since a time if asked. */
  results(filter?: JobFilter): Record<string, number>;
  /** Every repo with a job kept, by name. */
  repos(): string[];
  stats(): HistoryStats;
  /** Newest first: every job that ended at or after `since`, and at least the newest `atLeast`. */
  recent(since: number, atLeast: number): DoneView[];
  /** What ended at or after `since`. */
  today(since: number): Today;
  repoOfJob(jobId: number): string | null;
  /**
   * What one login's jobs since `since` were: how many, and how long they ran; and when their
   * newest kept ended. Null for a login with no job kept.
   */
  ranBy(login: string, since: number): RanBy | null;
  /** Oldest first: every job that ended at or after `from` and before `to`. */
  ended(from: number, to: number): DoneView[];
  /** Keeps a VM that ran no job (D30). */
  addUnusedVm(vm: UnusedVm): void;
  /** Oldest first: the VMs that ran no job and ended at or after `from` and before `to`. */
  unusedVms(from: number, to: number): UnusedVm[];
  addEvent(event: MinitartEvent): void;
  /** Oldest first: what happened at or after `from` and before `to`. */
  events(from: number, to: number): MinitartEvent[];
  /** The newest event of one of these kinds, or null. */
  lastEvent(kinds: readonly MinitartEvent['kind'][]): MinitartEvent | null;
  /** Deletes the jobs, VMs and events from before `before`. Resolves with how many. */
  prune(before: number): number;
  /**
   * Keeps a minute of the charts, and why jobs waited in it when the manager knows (D30). A
   * minute already kept is left as it was.
   */
  addSample(sample: MinuteSample, queue?: MinuteQueue | null): void;
  /** Oldest first: why jobs waited in each minute kept from `from` to before `to`. */
  queueMinutes(from: number, to: number): QueueMinute[];
  /**
   * The minutes from `from` to before `to`, oldest first, gathered `stepMs` at a time: each
   * step's average of their averages and peak of their peaks. A step with no minute is left out.
   */
  samples(from: number, to: number, stepMs?: number): MinuteSample[];
  /** Deletes the minutes before `before`. Resolves with how many. */
  pruneSamples(before: number): number;
  /** When each VM that was up between `from` and `to` was cloned and deleted, and its kind. */
  vmTimes(
    from: number,
    to: number,
  ): { pool: 'linux' | 'macos'; startedAt: number; endedAt: number }[];
}

/** Steps of minutes gathered into fewer: averages averaged, peaks kept. */
function gather(minutes: readonly MinuteSample[], from: number, stepMs: number): MinuteSample[] {
  const steps = new Map<number, MinuteSample[]>();
  for (const minute of minutes) {
    // Steps begin at `from`'s minute: the History view's begin at the Mac's midnight.
    const base = from - (from % MINUTE_MS);
    const at = base + Math.floor((minute.at - base) / stepMs) * stepMs;
    const step = steps.get(at);
    if (step) step.push(minute);
    else steps.set(at, [minute]);
  }
  return [...steps].map(([at, group]) => {
    const sample = { at } as MinuteSample;
    for (const series of SERIES) {
      // Of the minutes that measured it, as SQL's avg() and max() do; none is not measured.
      const values = group.flatMap((one) => one[series] ?? []);
      const peaks = group.flatMap((one) => one[`${series}Max`] ?? []);
      sample[series] = values.length
        ? round1(values.reduce((sum, value) => sum + value, 0) / values.length)
        : null;
      sample[`${series}Max`] = peaks.length ? Math.max(...peaks) : null;
    }
    return sample;
  });
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function summarise(entries: readonly DoneView[]): Today {
  return {
    passed: entries.filter((entry) => entry.conclusion === 'success').length,
    finished: entries.length,
    lost: entries.filter((entry) => entry.conclusion === 'lost').length,
    repos: [...new Set(entries.map((entry) => entry.repo))].sort().map((repo) => {
      const own = entries.filter((entry) => entry.repo === repo);
      return {
        repo,
        jobs: own.length,
        failed: own.filter((entry) => entry.conclusion === 'failure').length,
        lost: own.filter((entry) => entry.conclusion === 'lost').length,
      };
    }),
    medianWaitMs: median(
      entries.flatMap((entry) =>
        entry.jobAt !== undefined && entry.queuedAt !== undefined
          ? [Math.max(0, entry.jobAt - entry.queuedAt)]
          : [],
      ),
    ),
  };
}

/** In memory: the tests' history, and the demo's. */
export class MemoryHistory implements History {
  #entries: DoneView[];
  #samples: MinuteSample[] = [];
  #queues = new Map<number, MinuteQueue>();
  #unused: UnusedVm[];
  #events: MinitartEvent[];

  constructor(
    entries: DoneView[] = [],
    samples: MinuteSample[] = [],
    more: { unusedVms?: UnusedVm[]; events?: MinitartEvent[]; queues?: QueueMinute[] } = {},
  ) {
    this.#entries = [...entries].sort((a, b) => a.endedAt - b.endedAt);
    this.#samples = [...samples].sort((a, b) => a.at - b.at);
    this.#unused = [...(more.unusedVms ?? [])].sort((a, b) => a.endedAt - b.endedAt);
    this.#events = [...(more.events ?? [])].sort((a, b) => a.at - b.at);
    // Held as given, not copied: the demo's are many.
    for (const minute of more.queues ?? []) this.#queues.set(minute.at, minute);
  }

  ended(from: number, to: number): DoneView[] {
    return this.#entries.filter((entry) => entry.endedAt >= from && entry.endedAt < to);
  }

  addUnusedVm(vm: UnusedVm): void {
    if (this.#unused.some((one) => one.vm === vm.vm && one.endedAt === vm.endedAt)) return;
    this.#unused.push({ ...vm });
    this.#unused.sort((a, b) => a.endedAt - b.endedAt);
  }

  unusedVms(from: number, to: number): UnusedVm[] {
    return this.#unused.filter((vm) => vm.endedAt >= from && vm.endedAt < to);
  }

  addEvent(event: MinitartEvent): void {
    // As the file keeps it: what JSON keeps of the detail, not the object it was given.
    this.#events.push({ ...event, detail: JSON.parse(JSON.stringify(event.detail)) as never });
    this.#events.sort((a, b) => a.at - b.at);
  }

  events(from: number, to: number): MinitartEvent[] {
    return this.#events.filter((event) => event.at >= from && event.at < to);
  }

  lastEvent(kinds: readonly MinitartEvent['kind'][]): MinitartEvent | null {
    return this.#events.findLast((event) => kinds.includes(event.kind)) ?? null;
  }

  queueMinutes(from: number, to: number): QueueMinute[] {
    return this.#samples
      .filter((one) => one.at >= from && one.at < to)
      .map((one) => ({ ...(this.#queues.get(one.at) ?? unknownQueue()), at: one.at }));
  }

  add(entry: DoneView): void {
    // The same job twice (an import run again) is one; a VM name used again later is not.
    if (this.#entries.some((one) => one.vm === entry.vm && one.endedAt === entry.endedAt)) return;
    this.#entries.push(entry);
    this.#entries.sort((a, b) => a.endedAt - b.endedAt);
  }

  recent(since: number, atLeast: number): DoneView[] {
    const newest = [...this.#entries].reverse();
    const count = Math.max(atLeast, newest.filter((entry) => entry.endedAt >= since).length);
    return newest.slice(0, count);
  }

  today(since: number): Today {
    return summarise(this.#entries.filter((entry) => entry.endedAt >= since));
  }

  usage(since: number): UsageDay[] {
    const days = new Map<string, UsageDay>();
    for (const entry of this.#entries) {
      if (entry.endedAt < since) continue;
      const day = localDay(entry.endedAt);
      const key = `${day} ${entry.pool}`;
      const row = days.get(key) ?? { day, pool: entry.pool, jobs: 0, minutes: 0, vmMinutes: 0 };
      row.jobs++;
      row.minutes += billedMinutes(entry);
      row.vmMinutes += Math.max(0, entry.endedAt - entry.startedAt) / 60_000;
      days.set(key, row);
    }
    return [...days.values()]
      .map((row) => ({ ...row, vmMinutes: Math.round(row.vmMinutes) }))
      .sort((a, b) => a.day.localeCompare(b.day) || a.pool.localeCompare(b.pool));
  }

  page(query: JobQuery): { total: number; jobs: DoneView[] } {
    const matching = [...this.#entries]
      .reverse()
      .filter(
        (entry) =>
          (query.repo === undefined || entry.repo === query.repo) &&
          (query.conclusion === undefined || entry.conclusion === query.conclusion) &&
          (query.since === undefined || entry.endedAt >= query.since) &&
          (query.by === undefined || ranIt(entry, query.by)) &&
          (query.text === undefined || searched(entry).includes(query.text.toLowerCase())),
      );
    return {
      total: matching.length,
      jobs: matching.slice(query.offset, query.offset + query.limit),
    };
  }

  results(filter: JobFilter = {}): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const entry of this.#entries) {
      if (filter.repo !== undefined && entry.repo !== filter.repo) continue;
      if (filter.since !== undefined && entry.endedAt < filter.since) continue;
      if (filter.by !== undefined && !ranIt(entry, filter.by)) continue;
      if (filter.text !== undefined && !searched(entry).includes(filter.text.toLowerCase()))
        continue;
      counts[entry.conclusion] = (counts[entry.conclusion] ?? 0) + 1;
    }
    return counts;
  }

  repos(): string[] {
    return [...new Set(this.#entries.map((entry) => entry.repo))].sort();
  }

  stats(): HistoryStats {
    return {
      entries: this.#entries.length,
      oldestAt: this.#entries[0]?.endedAt ?? null,
      bytes: null,
      samples: this.#samples.length,
      samplesOldestAt: this.#samples[0]?.at ?? null,
      samplesNewestAt: this.#samples.at(-1)?.at ?? null,
    };
  }

  addSample(sample: MinuteSample, queue: MinuteQueue | null = null): void {
    // Minutes come in order: only one out of it needs a look through the rest.
    const last = this.#samples.at(-1);
    if (last && sample.at <= last.at) {
      if (this.#samples.some((one) => one.at === sample.at)) return;
      this.#samples.push({ ...sample });
      this.#samples.sort((a, b) => a.at - b.at);
    } else {
      this.#samples.push({ ...sample });
    }
    if (queue !== null) this.#queues.set(sample.at, { ...queue });
  }

  samples(from: number, to: number, stepMs = MINUTE_MS): MinuteSample[] {
    return gather(
      this.#samples.filter((one) => one.at >= from && one.at < to),
      from,
      wholeMinutes(stepMs),
    );
  }

  vmTimes(
    from: number,
    to: number,
  ): { pool: 'linux' | 'macos'; startedAt: number; endedAt: number }[] {
    return this.#entries
      .filter((entry) => entry.endedAt >= from && entry.startedAt < to)
      .map((entry) => ({ pool: entry.pool, startedAt: entry.startedAt, endedAt: entry.endedAt }));
  }

  pruneSamples(before: number): number {
    const kept = this.#samples.filter((one) => one.at >= before);
    const gone = this.#samples.length - kept.length;
    this.#samples = kept;
    for (const at of this.#queues.keys()) if (at < before) this.#queues.delete(at);
    return gone;
  }

  repoOfJob(jobId: number): string | null {
    return this.#entries.find((entry) => entry.job.id === jobId)?.repo ?? null;
  }

  ranBy(login: string, since: number): RanBy | null {
    const own = this.#entries.filter((entry) => ranIt(entry, login));
    const last = own.at(-1);
    if (last?.job.actor === undefined) return null;
    const recent = own.filter((entry) => entry.endedAt >= since);
    return {
      login: last.job.actor,
      jobs: recent.length,
      ms: recent.reduce(
        (sum, entry) => sum + Math.max(0, entry.endedAt - (entry.jobAt ?? entry.startedAt)),
        0,
      ),
      lastAt: last.endedAt,
    };
  }

  prune(before: number): number {
    const count = this.#entries.length + this.#unused.length + this.#events.length;
    this.#entries = this.#entries.filter((entry) => entry.endedAt >= before);
    this.#unused = this.#unused.filter((vm) => vm.endedAt >= before);
    this.#events = this.#events.filter((event) => event.at >= before);
    return count - this.#entries.length - this.#unused.length - this.#events.length;
  }
}

/** A minute whose reasons the manager did not give: every one not known. */
function unknownQueue(): MinuteQueue {
  return Object.fromEntries(QUEUE_FIELDS.map((field) => [field, null])) as MinuteQueue;
}

interface Row {
  id: number;
  vm: string;
  repo: string;
  pool: string;
  job_id: number | null;
  job_name: string;
  workflow: string;
  url: string;
  actor: string | null;
  conclusion: string;
  started_at: number;
  job_at: number | null;
  queued_at: number | null;
  ended_at: number;
}

type Column = readonly [column: string, key: string, type: 'INTEGER' | 'TEXT'];

/** The steps of a VM's life (VmSteps), as the jobs and the unused VMs both keep them (D30). */
const STEP_COLUMNS: readonly Column[] = [
  ['cloned_at', 'clonedAt', 'INTEGER'],
  ['vm_cpu', 'vmCpu', 'INTEGER'],
  ['vm_memory_mb', 'vmMemoryMb', 'INTEGER'],
  ['booted_at', 'bootedAt', 'INTEGER'],
  ['registered_at', 'registeredAt', 'INTEGER'],
  ['listening_at', 'listeningAt', 'INTEGER'],
  ['runner_ended_at', 'runnerEndedAt', 'INTEGER'],
  ['runner_exit', 'runnerExit', 'INTEGER'],
  ['deleted_at', 'deletedAt', 'INTEGER'],
  ['stop_reason', 'stopReason', 'TEXT'],
  ['image_runner', 'imageRunner', 'TEXT'],
];

/** What a job keeps since D30, besides the steps of its VM. Null where not known. */
const JOB_COLUMNS: readonly Column[] = [
  ...STEP_COLUMNS,
  ['seen_at', 'seenAt', 'INTEGER'],
  ['run_id', 'runId', 'INTEGER'],
  ['run_attempt', 'runAttempt', 'INTEGER'],
  ['peak_mem_mb', 'peakMemMb', 'INTEGER'],
  ['cpu_seconds', 'cpuSeconds', 'INTEGER'],
  ['image_built_at', 'imageBuiltAt', 'INTEGER'],
];

/** Why jobs waited in a minute (D30), a column each beside the minute's charts. */
const QUEUE_COLUMNS: readonly Column[] = QUEUE_FIELDS.map((field) => [
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
  field,
  'INTEGER',
]);

/** Column definitions, for a table made now and for one from before that gains them. */
function definitions(columns: readonly Column[]): string {
  return columns.map(([column, , type]) => `${column} ${type}`).join(', ');
}

/** An object's values for these columns: whole numbers or text, null where it has none. */
function columnValues(from: object, columns: readonly Column[]): (number | string | null)[] {
  const values = from as Record<string, unknown>;
  return columns.map(([, key, type]) => {
    const value = values[key];
    if (type === 'TEXT') return typeof value === 'string' ? value : null;
    return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
  });
}

/** A row's values for these columns, by key; a null is left out, never read as 0. */
function fromColumns(row: object, columns: readonly Column[]): Record<string, number | string> {
  const values = row as Record<string, unknown>;
  const found: Record<string, number | string> = {};
  for (const [column, key, type] of columns) {
    const value = values[column];
    if (value === null || value === undefined) continue;
    found[key] = type === 'TEXT' ? String(value) : Number(value);
  }
  return found;
}

function fromRow(row: Row): DoneView {
  return {
    ...fromColumns(row, JOB_COLUMNS),
    vm: row.vm,
    repo: row.repo,
    pool: row.pool === 'macos' ? 'macos' : 'linux',
    job: {
      id: row.job_id,
      name: row.job_name,
      workflow: row.workflow,
      url: row.url,
      ...(row.actor === null ? {} : { actor: row.actor }),
    },
    conclusion: row.conclusion,
    startedAt: row.started_at,
    ...(row.job_at === null ? {} : { jobAt: row.job_at }),
    ...(row.queued_at === null ? {} : { queuedAt: row.queued_at }),
    endedAt: row.ended_at,
  };
}

interface UnusedRow {
  vm: string;
  repo: string;
  pool: string;
  started_at: number;
  stop_reason: string | null;
  error: string | null;
  ended_at: number;
}

function fromUnusedRow(row: UnusedRow): UnusedVm {
  return {
    ...fromColumns(row, STEP_COLUMNS),
    vm: row.vm,
    repo: row.repo,
    pool: row.pool === 'macos' ? 'macos' : 'linux',
    startedAt: Number(row.started_at),
    endedAt: Number(row.ended_at),
    stopReason: row.stop_reason ?? 'unknown',
    ...(row.error === null ? {} : { error: row.error }),
  };
}

const EVENT_KINDS: readonly MinitartEvent['kind'][] = [
  'started',
  'stopped',
  'drain',
  'settings',
  'image',
];

function fromEventRow(row: { at: number; kind: string; detail: string }): MinitartEvent | null {
  const kind = EVENT_KINDS.find((one) => one === row.kind);
  if (kind === undefined) return null;
  let detail: unknown;
  try {
    detail = JSON.parse(row.detail);
  } catch {
    detail = {};
  }
  return {
    at: Number(row.at),
    kind,
    detail:
      typeof detail === 'object' && detail !== null ? (detail as Record<string, unknown>) : {},
  };
}

/** The conditions on a repo, a time and a text, as SQL with its values apart. */
function filtered(filter: JobFilter): {
  where: string[];
  values: (string | number)[];
} {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (filter.repo !== undefined) {
    where.push('repo = ?');
    values.push(filter.repo);
  }
  if (filter.since !== undefined) {
    where.push('ended_at >= ?');
    values.push(filter.since);
  }
  if (filter.by !== undefined) {
    where.push('actor = ? COLLATE NOCASE');
    values.push(filter.by);
  }
  if (filter.text !== undefined) {
    // instr, not LIKE: a % or _ typed is a character, never a pattern. Folded as searched().
    where.push('instr(search, ?) > 0');
    values.push(filter.text.toLowerCase());
  }
  return { where, values };
}

/** The longest a VM is up: VM_LIFETIME_MS (7 h, in manager.ts), and an hour more to be deleted. */
const VM_UP_MOST_MS = 8 * 60 * MINUTE_MS;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY,
    -- Six random hex digits: over a year a name comes round again, so it is not the key.
    vm TEXT NOT NULL,
    repo TEXT NOT NULL,
    pool TEXT NOT NULL,
    job_id INTEGER,
    job_name TEXT NOT NULL,
    workflow TEXT NOT NULL,
    url TEXT NOT NULL,
    actor TEXT,
    conclusion TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    job_at INTEGER,
    queued_at INTEGER,
    ended_at INTEGER NOT NULL,
    search TEXT,
    -- What D30 keeps of each job: the steps of its VM, and more. Null where not known.
    ${definitions(JOB_COLUMNS)},
    UNIQUE (vm, ended_at)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS jobs_by_end ON jobs (ended_at);
  CREATE INDEX IF NOT EXISTS jobs_by_job ON jobs (job_id);
  CREATE INDEX IF NOT EXISTS jobs_by_repo ON jobs (repo, ended_at);
  -- The charts, a minute a row: each series' average and peak (samples.ts), in tenths, as
  -- whole numbers: a third of the room of decimals.
  CREATE TABLE IF NOT EXISTS samples (
    at INTEGER PRIMARY KEY,
    cpu_vms INTEGER NOT NULL,
    cpu_vms_max INTEGER NOT NULL,
    cpu_other INTEGER NOT NULL,
    cpu_other_max INTEGER NOT NULL,
    mem_vms INTEGER NOT NULL,
    mem_vms_max INTEGER NOT NULL,
    mem_other INTEGER NOT NULL,
    mem_other_max INTEGER NOT NULL,
    net_vms_down INTEGER NOT NULL,
    net_vms_down_max INTEGER NOT NULL,
    net_vms_up INTEGER NOT NULL,
    net_vms_up_max INTEGER NOT NULL,
    net_other_down INTEGER NOT NULL,
    net_other_down_max INTEGER NOT NULL,
    net_other_up INTEGER NOT NULL,
    net_other_up_max INTEGER NOT NULL,
    disk_used INTEGER NOT NULL,
    disk_used_max INTEGER NOT NULL,
    -- Null where not measured: before minitart read the GPU, or when it could not (D29).
    gpu_vms INTEGER,
    gpu_vms_max INTEGER,
    gpu_other INTEGER,
    gpu_other_max INTEGER,
    -- Null where not measured: before minitart read the disk's bytes, or when it could not (D33).
    disk_read INTEGER,
    disk_read_max INTEGER,
    disk_write INTEGER,
    disk_write_max INTEGER,
    -- Why jobs waited in the minute, as counts (D30). Null where not known.
    ${definitions(QUEUE_COLUMNS)}
  ) STRICT;
  -- The VMs that ran no job: failed to start, or no job came for them (D30). Kept a year.
  CREATE TABLE IF NOT EXISTS unused_vms (
    id INTEGER PRIMARY KEY,
    vm TEXT NOT NULL,
    repo TEXT NOT NULL,
    pool TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ${definitions(STEP_COLUMNS)},
    error TEXT,
    ended_at INTEGER NOT NULL,
    UNIQUE (vm, ended_at)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS unused_vms_by_end ON unused_vms (ended_at);
  -- What minitart did: started, stopped, drained, settings changed, images built (D30).
  -- The detail is JSON. Kept a year.
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS events_by_at ON events (at);
`;

/** A value as the samples table keeps it: whole tenths, or null where not measured. */
function tenths(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10);
}

/** The samples table's columns, in SERIES's order: each series, then its peak. */
const SAMPLE_COLUMNS = SERIES.flatMap((series) => {
  const column = series.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  return [column, `${column}_max`];
});

/** In a file: `~/.minitart/history.db`. Times are milliseconds since 1970, as in the page. */
export class SqliteHistory implements History {
  readonly #path: string;
  readonly #db: DatabaseSync;
  readonly #insert;
  readonly #since;
  readonly #newest;
  readonly #byJob;
  readonly #byActor;
  readonly #prune;
  readonly #pruneUnused;
  readonly #pruneEvents;
  readonly #insertUnused;
  readonly #insertEvent;
  readonly #addSample;
  readonly #pruneSamples;

  constructor(path: string) {
    // Waits a moment for another reader or writer (`sqlite3` in a terminal) rather than
    // failing at once. With a write-ahead log, a reader never blocks minitart's writes.
    this.#path = path;
    this.#db = new DatabaseSync(path, { timeout: 2000 });
    if (path !== ':memory:') {
      chmodSync(path, 0o600);
      this.#db.exec('PRAGMA journal_mode = WAL');
    }
    this.#db.exec(SCHEMA);
    // Who a job ran for came in minitart 0.1.14: a history from before gains the column.
    const columns = this.#db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'actor')) {
      this.#db.exec('ALTER TABLE jobs ADD COLUMN actor TEXT');
    }
    // Not with the rest of the schema: a history from before has the column only now.
    this.#db.exec(
      'CREATE INDEX IF NOT EXISTS jobs_by_actor ON jobs (actor COLLATE NOCASE, ended_at)',
    );
    // What a job is searched by came in minitart 0.1.34: a history from before gains it.
    if (!columns.some((column) => column.name === 'search')) {
      this.#db.exec('ALTER TABLE jobs ADD COLUMN search TEXT');
    }
    // The GPU came in minitart 0.1.37 (D29), the disk's reads and writes later still (D33):
    // the minutes from before have none, a null, never a 0.
    const sampleColumns = this.#db.prepare('PRAGMA table_info(samples)').all() as {
      name: string;
    }[];
    for (const column of [
      'gpu_vms',
      'gpu_vms_max',
      'gpu_other',
      'gpu_other_max',
      'disk_read',
      'disk_read_max',
      'disk_write',
      'disk_write_max',
    ]) {
      if (!sampleColumns.some((one) => one.name === column)) {
        this.#db.exec(`ALTER TABLE samples ADD COLUMN ${column} INTEGER`);
      }
    }
    // What D30 keeps came later still: the jobs and minutes from before have none of it, a
    // null, never a 0.
    for (const [table, had, added] of [
      ['jobs', columns, JOB_COLUMNS],
      ['samples', sampleColumns, QUEUE_COLUMNS],
      // A table D30 made, which later gained columns of its own.
      [
        'unused_vms',
        this.#db.prepare('PRAGMA table_info(unused_vms)').all() as { name: string }[],
        STEP_COLUMNS,
      ],
    ] as const) {
      for (const [column, , type] of added) {
        if (!had.some((one) => one.name === column)) {
          this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        }
      }
    }
    const unsearched = this.#db
      .prepare('SELECT * FROM jobs WHERE search IS NULL')
      .all() as unknown as Row[];
    if (unsearched.length) {
      const set = this.#db.prepare('UPDATE jobs SET search = ? WHERE id = ?');
      this.#db.exec('BEGIN');
      for (const row of unsearched) set.run(searched(fromRow(row)), row.id);
      this.#db.exec('COMMIT');
    }
    this.#insert = this.#db.prepare(
      `INSERT OR IGNORE INTO jobs
        (vm, repo, pool, job_id, job_name, workflow, url, actor, conclusion, started_at, job_at, queued_at, ended_at, search,
         ${JOB_COLUMNS.map(([column]) => column).join(', ')})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${', ?'.repeat(JOB_COLUMNS.length)})`,
    );
    this.#insertUnused = this.#db.prepare(
      `INSERT OR IGNORE INTO unused_vms
        (vm, repo, pool, started_at, ended_at, error, ${STEP_COLUMNS.map(([column]) => column).join(', ')})
        VALUES (?, ?, ?, ?, ?, ?${', ?'.repeat(STEP_COLUMNS.length)})`,
    );
    this.#insertEvent = this.#db.prepare('INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)');
    this.#since = this.#db.prepare(
      'SELECT * FROM jobs WHERE ended_at >= ? ORDER BY ended_at DESC, id DESC',
    );
    this.#newest = this.#db.prepare('SELECT * FROM jobs ORDER BY ended_at DESC, id DESC LIMIT ?');
    this.#byJob = this.#db.prepare('SELECT repo FROM jobs WHERE job_id = ? LIMIT 1');
    // Their login from the row of the newest: SQLite takes a bare column from max()'s row.
    this.#byActor = this.#db.prepare(
      `SELECT actor, count(*) FILTER (WHERE ended_at >= ?1) AS jobs,
         coalesce(sum(max(0, ended_at - coalesce(job_at, started_at)))
           FILTER (WHERE ended_at >= ?1), 0) AS ms,
         max(ended_at) AS last_at
       FROM jobs WHERE actor = ?2 COLLATE NOCASE`,
    );
    this.#prune = this.#db.prepare('DELETE FROM jobs WHERE ended_at < ?');
    this.#pruneUnused = this.#db.prepare('DELETE FROM unused_vms WHERE ended_at < ?');
    this.#pruneEvents = this.#db.prepare('DELETE FROM events WHERE at < ?');
    this.#addSample = this.#db.prepare(
      `INSERT OR IGNORE INTO samples (at, ${SAMPLE_COLUMNS.join(', ')}, ${QUEUE_COLUMNS.map(([column]) => column).join(', ')})
        VALUES (?${', ?'.repeat(SAMPLE_COLUMNS.length + QUEUE_COLUMNS.length)})`,
    );
    this.#pruneSamples = this.#db.prepare('DELETE FROM samples WHERE at < ?');
  }

  addSample(sample: MinuteSample, queue: MinuteQueue | null = null): void {
    this.#addSample.run(
      sample.at,
      ...SERIES.flatMap((series) => [tenths(sample[series]), tenths(sample[`${series}Max`])]),
      ...columnValues(queue ?? {}, QUEUE_COLUMNS),
    );
  }

  queueMinutes(from: number, to: number): QueueMinute[] {
    const rows = this.#db
      .prepare(
        `SELECT at, ${QUEUE_COLUMNS.map(([column]) => column).join(', ')} FROM samples
          WHERE at >= ? AND at < ? ORDER BY at`,
      )
      .all(from, to) as Record<string, number | null>[];
    return rows.map((row) => {
      const minute = { at: Number(row['at']) } as QueueMinute;
      for (const [column, key] of QUEUE_COLUMNS) {
        const value = row[column];
        minute[key as keyof MinuteQueue] =
          value === null || value === undefined ? null : Number(value);
      }
      return minute;
    });
  }

  ended(from: number, to: number): DoneView[] {
    return (
      this.#db
        .prepare('SELECT * FROM jobs WHERE ended_at >= ? AND ended_at < ? ORDER BY ended_at, id')
        .all(from, to) as unknown as Row[]
    ).map(fromRow);
  }

  addUnusedVm(vm: UnusedVm): void {
    this.#insertUnused.run(
      vm.vm,
      vm.repo,
      vm.pool,
      vm.startedAt,
      vm.endedAt,
      vm.error ?? null,
      ...columnValues(vm, STEP_COLUMNS),
    );
  }

  unusedVms(from: number, to: number): UnusedVm[] {
    return (
      this.#db
        .prepare(
          'SELECT * FROM unused_vms WHERE ended_at >= ? AND ended_at < ? ORDER BY ended_at, id',
        )
        .all(from, to) as unknown as UnusedRow[]
    ).map(fromUnusedRow);
  }

  addEvent(event: MinitartEvent): void {
    this.#insertEvent.run(event.at, event.kind, JSON.stringify(event.detail));
  }

  events(from: number, to: number): MinitartEvent[] {
    const rows = this.#db
      .prepare('SELECT at, kind, detail FROM events WHERE at >= ? AND at < ? ORDER BY at, id')
      .all(from, to) as { at: number; kind: string; detail: string }[];
    return rows.flatMap((row) => fromEventRow(row) ?? []);
  }

  lastEvent(kinds: readonly MinitartEvent['kind'][]): MinitartEvent | null {
    if (kinds.length === 0) return null;
    // Only values reach SQL, as parameters: one placeholder a kind.
    const row = this.#db
      .prepare(
        `SELECT at, kind, detail FROM events WHERE kind IN (${kinds.map(() => '?').join(', ')})
          ORDER BY at DESC, id DESC LIMIT 1`,
      )
      .get(...kinds) as { at: number; kind: string; detail: string } | undefined;
    return row === undefined ? null : fromEventRow(row);
  }

  samples(from: number, to: number, stepMs = MINUTE_MS): MinuteSample[] {
    // Steps are whole minutes; SQL gathers them, with only numbers as parameters.
    const step = wholeMinutes(stepMs);
    const picks = SERIES.flatMap((series, index) => {
      const column = SAMPLE_COLUMNS[index * 2];
      return [
        `round(avg(${column})) / 10.0 AS ${series}`,
        `max(${column}_max) / 10.0 AS ${series}Max`,
      ];
    });
    const rows = this.#db
      .prepare(
        // `%` works on whole numbers in SQLite, whatever type a parameter comes as.
        // Steps begin at `from`'s minute: the History view's begin at the Mac's midnight.
        `SELECT at - (at - ?) % ? AS step_at, ${picks.join(', ')} FROM samples
          WHERE at >= ? AND at < ? GROUP BY step_at ORDER BY step_at`,
      )
      .all(from - (from % MINUTE_MS), step, from, to) as Record<string, number | null>[];
    return rows.map((row) => {
      const sample = { at: Number(row['step_at']) } as MinuteSample;
      for (const series of SERIES) {
        sample[series] = row[series] === null ? null : Number(row[series]);
        sample[`${series}Max`] = row[`${series}Max`] === null ? null : Number(row[`${series}Max`]);
      }
      return sample;
    });
  }

  pruneSamples(before: number): number {
    return Number(this.#pruneSamples.run(before).changes);
  }

  vmTimes(
    from: number,
    to: number,
  ): { pool: 'linux' | 'macos'; startedAt: number; endedAt: number }[] {
    const rows = this.#db
      // Bounded on both sides by when they ended, so the index on it does the work: a VM is
      // deleted within VM_UP_MOST_MS of being cloned.
      .prepare(
        `SELECT pool, started_at, ended_at FROM jobs
          WHERE ended_at >= ? AND ended_at < ? AND started_at < ?`,
      )
      .all(from, to + VM_UP_MOST_MS, to) as {
      pool: 'linux' | 'macos';
      started_at: number;
      ended_at: number;
    }[];
    return rows.map((row) => ({
      pool: row.pool,
      startedAt: Number(row.started_at),
      endedAt: Number(row.ended_at),
    }));
  }

  add(entry: DoneView): void {
    this.#insert.run(
      entry.vm,
      entry.repo,
      entry.pool,
      entry.job.id,
      entry.job.name,
      entry.job.workflow,
      entry.job.url,
      entry.job.actor ?? null,
      entry.conclusion,
      entry.startedAt,
      entry.jobAt ?? null,
      entry.queuedAt ?? null,
      entry.endedAt,
      searched(entry),
      ...columnValues(entry, JOB_COLUMNS),
    );
  }

  /** Many at once, in one transaction: importing the old JSON history. */
  addAll(entries: readonly DoneView[]): void {
    this.#db.exec('BEGIN');
    try {
      for (const entry of entries) this.add(entry);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  recent(since: number, atLeast: number): DoneView[] {
    const inWindow = this.#since.all(since) as unknown as Row[];
    const rows =
      inWindow.length >= atLeast ? inWindow : (this.#newest.all(atLeast) as unknown as Row[]);
    return rows.map(fromRow);
  }

  today(since: number): Today {
    return summarise((this.#since.all(since) as unknown as Row[]).map(fromRow));
  }

  usage(since: number): UsageDay[] {
    // The Mac's own calendar, as SQLite's 'localtime' reads it: the same zone as minitart's.
    const rows = this.#db
      .prepare(
        `SELECT date(ended_at / 1000, 'unixepoch', 'localtime') AS day, pool, count(*) AS jobs,
           sum((max(0, ended_at - coalesce(job_at, started_at)) + 59999) / 60000) AS minutes,
           sum(max(0, ended_at - started_at)) AS vm_ms
         FROM jobs WHERE ended_at >= ? GROUP BY day, pool ORDER BY day, pool`,
      )
      .all(since) as { day: string; pool: string; jobs: number; minutes: number; vm_ms: number }[];
    return rows.map((row) => ({
      day: row.day,
      pool: row.pool === 'macos' ? 'macos' : 'linux',
      jobs: Number(row.jobs),
      minutes: Number(row.minutes),
      vmMinutes: Math.round(Number(row.vm_ms) / 60_000),
    }));
  }

  page(query: JobQuery): { total: number; jobs: DoneView[] } {
    // Only values reach SQL, as parameters; the shape of the query is one of thirty-two.
    const { where, values } = filtered(query);
    if (query.conclusion !== undefined) {
      where.push('conclusion = ?');
      values.push(query.conclusion);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const count = this.#db.prepare(`SELECT count(*) AS n FROM jobs ${clause}`).get(...values) as {
      n: number;
    };
    const rows = this.#db
      .prepare(`SELECT * FROM jobs ${clause} ORDER BY ended_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...values, query.limit, query.offset) as unknown as Row[];
    return { total: Number(count.n), jobs: rows.map(fromRow) };
  }

  results(filter: JobFilter = {}): Record<string, number> {
    // Only values reach SQL, as parameters; the shape of the query is one of sixteen.
    const { where, values } = filtered(filter);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.#db
      .prepare(`SELECT conclusion, count(*) AS n FROM jobs ${clause} GROUP BY conclusion`)
      .all(...values) as { conclusion: string; n: number }[];
    return Object.fromEntries(rows.map((row) => [row.conclusion, Number(row.n)]));
  }

  repos(): string[] {
    const rows = this.#db.prepare('SELECT DISTINCT repo FROM jobs ORDER BY repo').all() as {
      repo: string;
    }[];
    return rows.map((row) => row.repo);
  }

  stats(): HistoryStats {
    const row = this.#db
      .prepare('SELECT count(*) AS n, min(ended_at) AS oldest FROM jobs')
      .get() as {
      n: number;
      oldest: number | null;
    };
    const size = (path: string) => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    };
    const samples = this.#db
      .prepare('SELECT count(*) AS n, min(at) AS oldest, max(at) AS newest FROM samples')
      .get() as { n: number; oldest: number | null; newest: number | null };
    return {
      entries: Number(row.n),
      oldestAt: row.oldest === null ? null : Number(row.oldest),
      bytes: this.#path === ':memory:' ? null : size(this.#path) + size(`${this.#path}-wal`),
      samples: Number(samples.n),
      samplesOldestAt: samples.oldest === null ? null : Number(samples.oldest),
      samplesNewestAt: samples.newest === null ? null : Number(samples.newest),
    };
  }

  repoOfJob(jobId: number): string | null {
    const row = this.#byJob.get(jobId) as { repo: string } | undefined;
    return row?.repo ?? null;
  }

  ranBy(login: string, since: number): RanBy | null {
    const row = this.#byActor.get(since, login) as {
      actor: string;
      jobs: number;
      ms: number;
      last_at: number | null;
    };
    if (row.last_at === null) return null;
    return {
      login: row.actor,
      jobs: Number(row.jobs),
      ms: Number(row.ms),
      lastAt: Number(row.last_at),
    };
  }

  prune(before: number): number {
    return (
      Number(this.#prune.run(before).changes) +
      Number(this.#pruneUnused.run(before).changes) +
      Number(this.#pruneEvents.run(before).changes)
    );
  }

  close(): void {
    this.#db.close();
  }
}

/**
 * The history at `dir/history.db`. The first time, the JSON history of minitart 0.1.9 and
 * before is moved in, and the file kept beside it as `history.json.imported`.
 */
export function openHistory(dir: string, warn: (text: string) => void): SqliteHistory {
  const history = new SqliteHistory(`${dir}/history.db`);
  const old = `${dir}/history.json`;
  if (existsSync(old)) {
    try {
      const entries = JSON.parse(readFileSync(old, 'utf8')) as DoneView[];
      history.addAll(Array.isArray(entries) ? entries : []);
      // Never over an earlier one: it is the owner's copy of what was moved in.
      const aside = existsSync(`${old}.imported`)
        ? `${old}.imported-${Date.now()}`
        : `${old}.imported`;
      renameSync(old, aside);
    } catch (error) {
      warn(`Could not move history.json into history.db: ${(error as Error).message}`);
    }
  }
  return history;
}
