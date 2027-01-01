// A GitHub and a Tart that live in memory. The tests drive them by hand; the demo
// (demo.ts) drives them on a timer so the dashboard has something to show.

import type { GitHub, Job, Profile, Repo } from '../github/types.ts';
import type { ExecOptions, Network, Tart, TartVm } from '../tart.ts';

/** The repos the tests' owner has turned on. */
export const SERVED = ['octo/app', 'octo/api', 'octo/site', 'octo/public', 'acme/api'];

export class FakeGitHub implements GitHub {
  repoList: Repo[] = [];
  /** Thrown by every call while set. */
  failure: Error | null = null;
  /** How long reading a repo takes, as GitHub would: the demo's, a few hundred ms. */
  latencyMs: () => number = () => 0;
  readonly runners = new Map<number, { repo: string; name: string; labels: string[] }>();
  readonly removed: number[] = [];
  readonly logs = new Map<number, string>();
  /** GitHub's date for each runner version, as its deprecation API answers it. */
  readonly deprecations = new Map<string, number | null>();
  /** The versions asked about, in order. */
  readonly deprecationsAsked: string[] = [];
  /** Who each login is. */
  readonly profiles = new Map<string, Profile>();
  /** The logins asked about, in order. */
  readonly profilesAsked: string[] = [];
  readonly #runs = new Map<string, Map<number, Job[]>>();
  #nextId = 1000;
  #clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.#clock = clock;
  }

  /** A new workflow run with one queued job. */
  queue(
    repo: string,
    labels: string[],
    name = 'build',
    workflow = 'CI',
    actor: string | null = 'octocat',
  ): Job {
    const runId = this.#nextId++;
    const id = this.#nextId++;
    const job: Job = {
      id,
      runId,
      runAttempt: 1,
      repo,
      name,
      workflow,
      labels,
      status: 'queued',
      conclusion: null,
      runnerName: null,
      actor,
      url: `https://github.com/${repo}/actions/runs/${runId}/job/${id}`,
      createdAt: new Date(this.#clock()).toISOString(),
      startedAt: null,
      completedAt: null,
    };
    const runs = this.#runs.get(repo) ?? new Map<number, Job[]>();
    this.#runs.set(repo, runs);
    runs.set(runId, [job]);
    return job;
  }

  /** What a runner does on connecting: takes the oldest queued job its labels satisfy. */
  take(runnerName: string): Job | null {
    const runner = [...this.runners.values()].find((r) => r.name === runnerName);
    if (!runner) return null;
    const labels = runner.labels.map((label) => label.toLowerCase());
    for (const jobs of this.#runs.get(runner.repo)?.values() ?? []) {
      for (const job of jobs) {
        if (job.status !== 'queued') continue;
        if (!job.labels.every((label) => labels.includes(label.toLowerCase()))) continue;
        job.status = 'in_progress';
        job.runnerName = runnerName;
        job.startedAt = new Date(this.#clock()).toISOString();
        return job;
      }
    }
    return null;
  }

  /** Files a job under its `runId`, next to that run's other jobs. */
  adopt(job: Job): void {
    for (const jobs of this.#runs.get(job.repo)?.values() ?? []) {
      const index = jobs.indexOf(job);
      if (index !== -1) jobs.splice(index, 1);
    }
    this.#runs.get(job.repo)?.get(job.runId)?.push(job);
  }

  complete(job: Job, conclusion = 'success'): void {
    job.status = 'completed';
    job.conclusion = conclusion;
    job.completedAt = new Date(this.#clock()).toISOString();
    // A runner that ran its job removes itself.
    for (const [id, runner] of this.runners)
      if (runner.name === job.runnerName) this.runners.delete(id);
  }

  async repos(): Promise<Repo[]> {
    this.#check();
    return this.repoList;
  }

  async activeRuns(repo: string): Promise<number[]> {
    const latency = this.latencyMs();
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
    this.#check();
    const active: number[] = [];
    for (const [runId, jobs] of this.#runs.get(repo) ?? []) {
      if (jobs.some((job) => job.status !== 'completed')) active.push(runId);
    }
    return active;
  }

  async jobs(repo: string, runId: number): Promise<Job[]> {
    this.#check();
    return (this.#runs.get(repo)?.get(runId) ?? []).map((job) => ({ ...job }));
  }

  async registerRunner(repo: string, name: string, labels: string[]) {
    this.#check();
    const runnerId = this.#nextId++;
    this.runners.set(runnerId, { repo, name, labels });
    return { runnerId, jitConfig: `jit-${runnerId}` };
  }

  async removeRunner(_repo: string, runnerId: number): Promise<void> {
    this.#check();
    this.runners.delete(runnerId);
    this.removed.push(runnerId);
  }

  async jobLog(_repo: string, jobId: number): Promise<string> {
    this.#check();
    return this.logs.get(jobId) ?? '';
  }

  async runnerDeprecation(_repo: string, version: string): Promise<number | null> {
    this.deprecationsAsked.push(version);
    this.#check();
    return this.deprecations.get(version) ?? null;
  }

  async profile(_repo: string, login: string): Promise<Profile> {
    this.profilesAsked.push(login);
    this.#check();
    return this.profiles.get(login) ?? { name: null, avatar: null };
  }

  #check(): void {
    if (this.failure) throw this.failure;
  }
}

interface FakeVm {
  running: boolean;
  source: string;
  halt: ((signal: NodeJS.Signals | null) => void) | null;
  /** The runner command, while it runs. */
  run: { print: (line: string) => void; exit: (code: number) => void; stdin: string } | null;
}

export class FakeTart implements Tart {
  readonly vms = new Map<string, FakeVm>();
  /** Every `boot` call's network. */
  readonly networks: Network[] = [];
  /** Every command run in a guest, as `[vm, ...argv]`. */
  readonly commands: string[][] = [];
  /** Called when the runner command starts in a VM. */
  onRun: ((name: string) => void) | null = null;
  readonly resized: [name: string, diskGb: number][] = [];
  /** The size each VM was set to, by name. */
  readonly sizes = new Map<string, { cpu: number; memoryMb: number }>();
  /** How many times `list` was called. */
  lists = 0;
  /** Whether a started runner reaches GitHub and says so. */
  runnerConnects = true;
  /** What `tart run` prints before a VM that fails to start exits. */
  bootFailure: string | null = null;
  /** While set, the guest agent of a booted VM does not answer. */
  agentDown = false;
  /** Every piece of bytes sent into a guest, as `[vm, length]`. */
  readonly sent: [name: string, bytes: number][] = [];
  /** While set, a piece of bytes sent into a guest fails. */
  sendFails = false;
  /** Called during a download, which ends once it settles. */
  onPull: ((onLine: (line: string) => void) => void | Promise<void>) | null = null;
  /** Every image asked of the registry. */
  readonly pulled: string[] = [];
  /** The version of each registry image on the Mac, by name. */
  readonly digests = new Map<string, string>();
  /** When each of them came to the Mac, for those that say. */
  readonly pulledAt = new Map<string, number>();
  /** Errors the next calls of a command throw, one per call. */
  readonly #failures = new Map<string, Error[]>();

  /** Makes the next `times` calls of `command` throw `error`, then behave again. */
  failNext(
    command: 'list' | 'pull' | 'clone' | 'configure' | 'stop' | 'remove',
    error: Error,
    times = 1,
  ): void {
    const queue = this.#failures.get(command) ?? [];
    for (let i = 0; i < times; i++) queue.push(error);
    this.#failures.set(command, queue);
  }

  addImage(name: string): void {
    this.vms.set(name, { running: false, source: 'local', halt: null, run: null });
  }

  /** Names of the VMs whose runner command is running. */
  runners(): string[] {
    return [...this.vms].filter(([, vm]) => vm.run !== null).map(([name]) => name);
  }

  stdin(name: string): string | undefined {
    return this.vms.get(name)?.run?.stdin;
  }

  print(name: string, line: string): void {
    this.vms.get(name)?.run?.print(line);
  }

  exit(name: string, code = 0): void {
    const vm = this.vms.get(name);
    const run = vm?.run;
    if (!vm || !run) return;
    vm.run = null;
    run.exit(code);
  }

  /** `tart run` ended by a signal; `tart exec` may be seen to end before it. */
  kill(name: string, signal: NodeJS.Signals = 'SIGTERM', execFirst = false): void {
    const vm = this.#vm(name);
    const { halt } = vm;
    vm.running = false;
    vm.halt = null;
    if (execFirst) setImmediate(() => halt?.(signal));
    else halt?.(signal);
    this.exit(name, 1);
  }

  async list(): Promise<TartVm[]> {
    this.lists++;
    this.#failIfAsked('list');
    return [...this.vms].map(([name, vm]) => ({ name, running: vm.running, source: vm.source }));
  }

  async has(name: string): Promise<boolean> {
    return this.vms.has(name);
  }

  async digest(source: string, before = Number.POSITIVE_INFINITY): Promise<string | null> {
    if ((this.pulledAt.get(source) ?? 0) >= before) return null;
    return this.digests.get(source) ?? null;
  }

  async resize(name: string, diskGb: number): Promise<void> {
    this.#vm(name);
    this.resized.push([name, diskGb]);
  }

  async pull(
    source: string,
    onLine: (line: string) => void = () => {},
    signal?: AbortSignal,
  ): Promise<void> {
    this.pulled.push(source);
    await this.onPull?.(onLine);
    signal?.throwIfAborted();
    this.#failIfAsked('pull');
    this.addImage(source);
  }

  async rename(from: string, to: string): Promise<void> {
    const vm = this.#vm(from);
    this.vms.delete(from);
    this.vms.set(to, vm);
  }

  async clone(source: string, name: string): Promise<void> {
    this.#failIfAsked('clone');
    if (!this.vms.has(source)) throw new Error(`tart clone: no such image ${source}`);
    this.vms.set(name, { running: false, source: 'local', halt: null, run: null });
  }

  async configure(name: string, size: { cpu: number; memoryMb: number }): Promise<void> {
    this.#failIfAsked('configure');
    this.sizes.set(name, { cpu: size.cpu, memoryMb: size.memoryMb });
  }

  boot(
    name: string,
    network: Network,
    onLine: (line: string) => void,
  ): Promise<NodeJS.Signals | null> {
    const vm = this.#vm(name);
    this.networks.push(network);
    if (this.bootFailure !== null) {
      onLine(this.bootFailure);
      return Promise.resolve(null);
    }
    vm.running = true;
    return new Promise((resolve) => {
      vm.halt = resolve;
    });
  }

  exec(name: string, command: readonly string[], options: ExecOptions = {}): Promise<number> {
    const vm = this.vms.get(name);
    if (!vm?.running || this.agentDown) return Promise.resolve(1);
    this.commands.push([name, ...command]);
    if (options.stdin === undefined) return Promise.resolve(0);
    // Bytes, not a runner's config: a piece of a runner sent in (D32), kept, and done.
    if (typeof options.stdin !== 'string') {
      this.sent.push([name, options.stdin.length]);
      return Promise.resolve(this.sendFails ? 1 : 0);
    }
    const stdin = options.stdin;
    return new Promise((resolve) => {
      vm.run = { print: options.onLine ?? (() => {}), exit: resolve, stdin };
      if (this.runnerConnects) vm.run.print('2026-11-18 10:00:00Z: Listening for Jobs');
      this.onRun?.(name);
    });
  }

  async stop(name: string): Promise<void> {
    this.#failIfAsked('stop');
    const vm = this.vms.get(name);
    if (!vm) throw new Error(`tart stop: no such VM ${name}`);
    vm.running = false;
    vm.halt?.(null);
    vm.halt = null;
    this.exit(name, 137);
  }

  async remove(name: string): Promise<void> {
    this.#failIfAsked('remove');
    if (!this.vms.delete(name)) throw new Error(`tart delete: no such VM ${name}`);
  }

  #failIfAsked(command: string): void {
    const error = this.#failures.get(command)?.shift();
    if (error) throw error;
  }

  #vm(name: string): FakeVm {
    const vm = this.vms.get(name);
    if (!vm) throw new Error(`no such VM ${name}`);
    return vm;
  }
}
