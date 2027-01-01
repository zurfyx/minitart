// `minitart start --demo`: the dashboard with a made-up GitHub and made-up VMs, for looking
// at it without a GitHub App or a VM. Nothing here touches the network or Tart.

import type { AppCredentials } from './github/app.ts';
import type { ApiUsage } from './github/meter.ts';
import type { MinitartEvent, QueueMinute } from './history.ts';
import type { BuiltNow } from './api.ts';
import type { BuildHooks } from './image-builds.ts';
import type { DoneView, ImageIdentity, UnusedVm, VmUsage, VmView } from './manager.ts';
import type { Memory } from './memory.ts';
import { POINTS, STEP_MS, type ResourcePoint, type ResourcesView } from './resources.ts';
import { SERIES, type MinuteSample } from './samples.ts';
import { defaultSettings, type Machine, type Pool, type Settings } from './settings.ts';
import type { Job } from './github/types.ts';
import { FakeGitHub, FakeTart } from './testing/fakes.ts';

const REPOS = ['octo/app', 'octo/api', 'octo/site'];
/** Who the made-up jobs run for: people, and a bot that opens pull requests. */
const ACTORS = ['mona', 'mona', 'hubot', 'dependabot[bot]'];
const WORK: [repo: string, label: string, workflow: string, job: string, seconds: number][] = [
  ['octo/app', 'minitart-macos', 'CI', 'test (iOS 26)', 340],
  ['octo/api', 'minitart-linux', 'CI', 'test', 140],
  ['octo/api', 'minitart-linux', 'CI', 'e2e (postgres)', 260],
  ['octo/app', 'minitart-macos', 'TestFlight', 'archive and upload', 480],
  ['octo/site', 'minitart-linux', 'CI', 'static', 90],
  ['octo/app', 'minitart-linux', 'CI', 'lint', 80],
  ['octo/api', 'minitart-linux', 'Release', 'build image', 220],
];

/**
 * The hour before the demo started: three pushes, each a burst of jobs. Minutes ago that
 * the VM was cloned, took its job and ended.
 */
const PAST: [work: number, cloned: number, took: number, ended: number][] = [
  [0, 58, 57.4, 47],
  [1, 58, 57.75, 54.8],
  [2, 58, 57.7, 52.9],
  [5, 57.5, 57.25, 55.4],
  [3, 46.5, 45.9, 37],
  [1, 34, 33.75, 31],
  [2, 34, 33.7, 29.4],
  [6, 33.8, 33.5, 29.9],
  [0, 33.5, 32.9, 24.2],
  [4, 21, 20.75, 18.9],
  [5, 12, 11.75, 10.1],
];
/** From a VM's making to its job, in minutes, as measured on a Mac mini. */
const START = { macos: 0.6, linux: 0.25 };
/** From GitHub's queue to minitart making a VM: the next look at GitHub, when a slot is free. */
const SEEN = 0.07;
const STEPS = [
  'Set up job',
  'Run actions/checkout',
  'Run pnpm install --frozen-lockfile',
  'Run pnpm typecheck',
  'Run pnpm test',
  'Post Run actions/checkout',
  'Complete job',
];

export interface DemoResources {
  view(): ResourcesView;
  /** Adds a point for the VMs running now. */
  sample(): Promise<void>;
  /** Points kept from before a restart; the demo has its own hour, so none are taken. */
  seed?(points: readonly ResourcePoint[]): void;
  /** What the made-up Mac has to spare, by its newest point: what the rest and the VMs leave. */
  memory(): Memory;
  /** What a VM used, as minitart measures a real one's process, once it is gone. */
  vmUsage(name: string): VmUsage | null;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * The images the demo's VMs were cloned from, made up: the newest built six days ago, and the
 * two before it, for the jobs of the weeks before (D30).
 */
const IMAGES: { runner: string; daysAgo: number; from: string }[] = [
  { runner: '2.338.2', daysAgo: 6, from: 'ghcr.io/cirruslabs/ubuntu:latest' },
  { runner: '2.337.0', daysAgo: 38, from: 'ghcr.io/cirruslabs/ubuntu:latest' },
  { runner: '2.336.0', daysAgo: 71, from: 'ghcr.io/cirruslabs/ubuntu:latest' },
];

/** The image the demo's macOS images are built from: Cirrus Labs' image with Xcode. */
const MACOS_FROM = 'ghcr.io/cirruslabs/macos-tahoe-xcode:latest';

/**
 * What the demo's images are: what real builds recorded of the default Linux image and of
 * Cirrus Labs' Xcode image for macOS, which has a newer version.
 */
export const DEMO_BUILT: Record<Pool, BuiltNow> = {
  linux: {
    tools: ['git', 'curl', 'jq', 'make', 'gcc', 'python3', 'pip3', 'docker', 'gh'],
    from: 'ghcr.io/cirruslabs/ubuntu:latest',
    digest: `sha256:${'a'.repeat(64)}`,
    builtAt: Date.now() - 6 * DAY_MS,
    about: { system: 'Ubuntu 24.04' },
    latest: { newer: false, bytes: 2_960_000_000 },
  },
  macos: {
    // prettier-ignore
    tools: [
      'git', 'curl', 'jq', 'yq', 'make', 'gcc', 'cmake', 'python3', 'pip3', 'gh', 'node', 'npm',
      'pnpm', 'java', 'ruby', 'swift', 'xcodebuild', 'fastlane', 'brew', 'aws',
    ],
    from: MACOS_FROM,
    digest: `sha256:${'b'.repeat(64)}`,
    builtAt: Date.now() - 6 * DAY_MS,
    about: { system: 'macOS 26.6', xcode: 'Xcode 27.2', simulator: 'iOS 27.2' },
    latest: { newer: true, bytes: 70_800_000_000 },
  },
};

/** The demo's images, and an update of one: as long as it takes to see each step of it. */
function demoImages(stepMs = 100) {
  const images = structuredClone(DEMO_BUILT);
  const build = async (pool: Pool, { signal, phase, print, room }: BuildHooks): Promise<void> => {
    const wait = async (steps: number) => {
      for (let step = 0; step < steps; step++) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, stepMs));
      }
      signal.throwIfAborted();
    };
    const image = images[pool];
    phase('downloading');
    if (image.latest?.newer) {
      for (let percent = 0; percent <= 100; percent += 2) {
        print(`${percent}%`);
        await wait(3);
      }
    }
    phase('waiting');
    // The demo's jobs are long: a slot of theirs is not waited for until it is free.
    await Promise.race([room(), wait(30)]);
    phase('building');
    await wait(120);
    phase('checking');
    await wait(50);
    const latest = image.latest && { ...image.latest, newer: false };
    images[pool] = { ...image, builtAt: Date.now(), latest };
  };
  return { built: () => images, build };
}

/** The image the demo's VMs are cloned from now. */
export const DEMO_IMAGE: ImageIdentity = imageAt(Date.now());

/** The image a VM cloned at `at` was cloned from: the newest built by then. */
function imageAt(at: number): ImageIdentity {
  const now = Date.now();
  const image = IMAGES.find((one) => now - one.daysAgo * DAY_MS <= at) ?? IMAGES[IMAGES.length - 1];
  return {
    runner: image?.runner ?? '2.336.0',
    builtAt: now - (image?.daysAgo ?? 71) * DAY_MS,
  };
}

/** What one VM uses at `time`, cores busy and memory in GB: little until its job starts. */
function load(vm: { createdAt: number; jobAt: number | null }, time: number) {
  if (vm.jobAt === null || time < vm.jobAt) return { cores: 1.8, gb: 1.2 };
  const minutes = (time - vm.jobAt) / 60_000;
  return {
    cores: 2.6 + Math.sin(time / 47_000 + vm.createdAt) * 0.8,
    gb: Math.min(7.6, 1.6 + minutes * 1.3),
  };
}

/**
 * The rest of what minitart keeps of a job (D30), made up for one that took its job at
 * `jobAt` in a VM cloned at `startedAt`: the steps of its VM's life, its run, what its VM
 * used, and its image. `n` varies them.
 */
function recorded(
  entry: Pick<DoneView, 'pool' | 'conclusion' | 'startedAt' | 'queuedAt' | 'endedAt'> & {
    jobAt: number;
  },
  n: number,
  /** The size its kind's VMs are given. */
  size: { cpu: number; memoryMb: number },
): Omit<DoneView, 'vm' | 'repo' | 'pool' | 'job' | 'conclusion' | 'startedAt' | 'endedAt'> {
  const { startedAt, jobAt, endedAt } = entry;
  const clonedAt = startedAt + (entry.pool === 'macos' ? 900 : 400);
  // Booting is most of the wait for a job: a macOS guest's more than a Linux one's.
  const bootedAt = clonedAt + Math.round((jobAt - clonedAt) * 0.6);
  const registeredAt = bootedAt + 500 + (n % 3) * 200;
  const listeningAt = registeredAt + 2000 + (n % 4) * 400;
  const lost = entry.conclusion === 'lost';
  const jobSeconds = Math.max(0, endedAt - jobAt) / 1000;
  const image = imageAt(startedAt);
  return {
    clonedAt,
    vmCpu: size.cpu,
    vmMemoryMb: size.memoryMb,
    bootedAt,
    registeredAt,
    listeningAt,
    jobAt,
    runnerEndedAt: endedAt - 3000,
    runnerExit: lost ? 137 : 0,
    deletedAt: endedAt - 900,
    stopReason: lost ? 'shutdown' : 'exited',
    ...(entry.queuedAt === undefined
      ? {}
      : { queuedAt: entry.queuedAt, seenAt: entry.queuedAt + 1500 + (n % 3) * 1000 }),
    runId: 7_310_000 + n * 3,
    // Now and then a run is run again.
    runAttempt: n % 17 === 6 ? 2 : 1,
    // A VM uses no more than it was given.
    peakMemMb: Math.min(
      size.memoryMb,
      Math.round(load({ createdAt: startedAt, jobAt }, endedAt).gb * 1024),
    ),
    cpuSeconds: Math.round(((jobAt - startedAt) / 1000) * 1.8 + jobSeconds * 2.6),
    imageRunner: image.runner,
    ...(image.builtAt === null ? {} : { imageBuiltAt: image.builtAt }),
  };
}

/**
 * The demo's GitHub App, made up: no key, as its GitHub is made up too. Its page is where
 * minitart says how the real one is made.
 */
export const DEMO_APP: AppCredentials = {
  appId: 0,
  slug: 'minitart-mac-mini',
  pem: '',
  htmlUrl: 'https://github.com/zurfyx/minitart#set-it-up',
};

/**
 * What the demo's App asked of GitHub in the last hour, made up as minitart's would be: a
 * few requests a repo every poll, nearly all answered "not modified" and so not counted.
 */
export function demoGitHubUsage(now = Date.now()): ApiUsage {
  const minute = new Date(now).getMinutes();
  const notModified = 11_900 + ((minute * 37) % 400);
  const counted = 420 + ((minute * 13) % 180);
  const reset = new Date(now);
  reset.setMinutes(0, 0, 0);
  reset.setHours(reset.getHours() + 1);
  return {
    requests: notModified + counted,
    notModified,
    failed: 0,
    since: now - 60 * 60_000,
    rateLimit: { limit: 5000, remaining: 5000 - counted, resetAt: reset.getTime() },
  };
}

/** The demo's settings: its repos served, and a Mac with a price, for the Usage view. */
export function demoSettings(machine: Machine): Settings {
  const defaults = defaultSettings(machine);
  return {
    ...defaults,
    repos: ['octo/app', 'octo/api', 'octo/site'],
    cost: { ...defaults.cost, macUsd: 1999, lifeMonths: 36, watts: 25, kwhUsd: 0.3 },
  };
}

export function demoWorld(machine: Machine): {
  github: FakeGitHub;
  tart: FakeTart;
  history: DoneView[];
  /** Ninety days of the charts' minutes, for the History view. */
  samples: MinuteSample[];
  /** The rest of what minitart keeps (D30): VMs that ran no job, its events, why jobs waited. */
  more: { unusedVms: UnusedVm[]; events: MinitartEvent[]; queues: QueueMinute[] };
  images: ReturnType<typeof demoImages>;
  resources: (vms: () => VmView[]) => DemoResources;
  stop: () => void;
} {
  const github = new FakeGitHub();
  // A poll takes GitHub a moment: the GitHub view says how long.
  github.latencyMs = () => 180 + Math.round(Math.random() * 220);
  github.repoList = [
    ...REPOS.map((fullName) => ({ fullName, private: true })),
    { fullName: 'octo/dotfiles', private: false },
    // Installed on, and not turned on: what a repo looks like before the owner serves it.
    { fullName: 'octo/notes', private: true },
  ];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
  };

  // A made-up runner: takes its job, prints for a while, ends.
  tart.onRun = (name) => {
    tart.print(name, '√ Connected to GitHub');
    tart.print(name, 'Current runner version: 2.338.2');
    later(1500, () => {
      const job = github.take(name);
      if (!job) return;
      const seconds = WORK.find((work) => work[3] === job.name)?.[4] ?? 15;
      const failed = job.name === 'e2e (postgres)' && Math.random() < 0.4;
      tart.print(name, `Running job: ${job.name}`);
      STEPS.forEach((step, index) => {
        later(((index + 1) * seconds * 1000) / (STEPS.length + 1), () => tart.print(name, step));
      });
      later(seconds * 1000, () => {
        const result = failed ? 'Failed' : 'Succeeded';
        tart.print(name, `Job ${job.name} completed with result: ${result}`);
        github.logs.set(job.id, STEPS.map((step) => `##[group]${step}\n##[endgroup]`).join('\n'));
        github.complete(job, failed ? 'failure' : 'success');
        tart.exit(name, 0);
      });
    });
  };

  let next = 0;
  let queued: Job[] = [];
  const queueOne = () => {
    const work = WORK[next++ % WORK.length];
    const actor = ACTORS[next % ACTORS.length] ?? null;
    if (work) queued.push(github.queue(work[0], [work[1]], work[3], work[2], actor));
  };
  for (let i = 0; i < 7; i++) queueOne();
  // Pushes keep coming, but never more than a few jobs wait: a demo left open stays legible.
  const loop = () => {
    queued = queued.filter((job) => job.status === 'queued');
    if (queued.length < 3) {
      queueOne();
      if (Math.random() < 0.5) queueOne();
    }
    later(15_000 + Math.random() * 20_000, loop);
  };
  later(6000, loop);

  const now = Date.now();
  const at = (minutes: number) => Math.round(now - minutes * 60_000);
  const history: DoneView[] = PAST.flatMap(([index, cloned, took, ended], n) => {
    const work = WORK[index];
    if (!work) return [];
    const pool = work[1] === 'minitart-macos' ? ('macos' as const) : ('linux' as const);
    return [
      {
        vm: `minitart-${pool}-${(0xa1b2c0 + n * 4099).toString(16)}`,
        repo: work[0],
        pool,
        job: {
          id: null,
          name: work[3],
          workflow: work[2],
          url: '',
          actor: ACTORS[n % ACTORS.length] ?? 'mona',
        },
        conclusion: n === 2 ? 'failure' : n === 7 ? 'cancelled' : 'success',
        startedAt: at(cloned),
        jobAt: at(took),
        // Now and then every slot was in use, and it waited for one.
        queuedAt: at(cloned + SEEN + (n % 5 === 4 ? 0.9 : 0)),
        endedAt: at(ended),
      },
    ];
  });
  // And the days before: a job every thirteen minutes or so, for the Jobs view's pages.
  for (let n = 0; n < 320; n++) {
    const work = WORK[n % WORK.length];
    if (!work) continue;
    const pool = work[1] === 'minitart-macos' ? ('macos' as const) : ('linux' as const);
    const ended = 75 + n * 13;
    const took = ended + work[4] / 60;
    history.push({
      vm: `minitart-${pool}-${(0xb10000 + n * 257).toString(16)}`,
      repo: work[0],
      pool,
      job: {
        id: null,
        name: work[3],
        workflow: work[2],
        url: '',
        actor: ACTORS[n % ACTORS.length] ?? 'mona',
      },
      conclusion:
        n % 11 === 3 ? 'failure' : n % 29 === 7 ? 'cancelled' : n % 47 === 5 ? 'lost' : 'success',
      startedAt: at(took + START[pool]),
      jobAt: at(took),
      queuedAt: at(took + START[pool] + SEEN + (n % 5 === 4 ? 1.3 : 0)),
      endedAt: at(ended),
    });
  }
  // And the ninety days before those: work on weekdays, by day, little at weekends.
  const DAY = DAY_MS;
  for (let day = 4; day < 90; day++) {
    const date = new Date(now - day * DAY);
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    const jobs = weekend ? 4 : 28 + ((day * 7) % 17);
    for (let n = 0; n < jobs; n++) {
      const work = WORK[(day + n) % WORK.length];
      if (!work) continue;
      const pool = work[1] === 'minitart-macos' ? ('macos' as const) : ('linux' as const);
      const start = new Date(date);
      start.setHours(9, 0, 0, 0);
      const took = start.getTime() + ((n * 37 + day * 11) % 600) * 60_000;
      const ended = took + work[4] * 1000 * (0.8 + ((n + day) % 5) * 0.1);
      history.push({
        vm: `minitart-${pool}-${(0xc00000 + day * 4096 + n).toString(16)}`,
        repo: work[0],
        pool,
        job: {
          id: null,
          name: work[3],
          workflow: work[2],
          url: '',
          actor: ACTORS[n % ACTORS.length] ?? 'mona',
        },
        conclusion: n % 13 === 4 ? 'failure' : n % 31 === 9 ? 'cancelled' : 'success',
        startedAt: took - START[pool] * 60_000,
        jobAt: took,
        queuedAt: took - (START[pool] + SEEN + (n % 6 === 2 ? 1.5 : 0)) * 60_000,
        endedAt: Math.round(ended),
      });
    }
  }
  // Oldest first, as the manager keeps it.
  history.sort((a, b) => a.endedAt - b.endedAt);
  // And the rest a job keeps (D30): the steps of its VM, its run, what it used, its image.
  const sizes = demoSettings(machine);
  history.forEach((entry, n) => {
    if (entry.jobAt !== undefined) {
      Object.assign(entry, recorded({ ...entry, jobAt: entry.jobAt }, n, sizes[entry.pool]));
    }
  });

  // VMs that ran no job: a run cancelled before its VM was up, now and then one that never
  // reached GitHub, and once a VM that did not boot (D30).
  const unusedVms: UnusedVm[] = [];
  for (let day = 1; day < 90; day += 3) {
    const startedAt = now - day * DAY_MS + 10.5 * 60 * 60_000;
    const pool = day % 2 ? ('linux' as const) : ('macos' as const);
    const kind = day % 27 === 1 ? 'failed' : day % 9 === 4 ? 'unreached' : 'idle';
    const clonedAt = startedAt + 500;
    const bootedAt = clonedAt + (pool === 'macos' ? 38_000 : 14_000);
    const registeredAt = bootedAt + 600;
    const endedAt =
      kind === 'failed'
        ? clonedAt + 120_000
        : kind === 'unreached'
          ? registeredAt + 180_000
          : registeredAt + 180_000 + 4000;
    unusedVms.push({
      vm: `minitart-${pool}-${(0xd00000 + day * 97).toString(16)}`,
      repo: REPOS[day % REPOS.length] ?? 'octo/app',
      pool,
      startedAt,
      clonedAt,
      ...(kind === 'failed'
        ? { stopReason: 'failed', error: 'the VM did not come up in time' }
        : {
            bootedAt,
            registeredAt,
            ...(kind === 'idle' ? { listeningAt: registeredAt + 2400 } : {}),
            runnerEndedAt: endedAt - 2000,
            runnerExit: 137,
            stopReason: kind,
          }),
      deletedAt: endedAt - 800,
      endedAt,
    });
  }

  // What minitart did: started, images built, an upgrade (drained, stopped, started again),
  // and the settings changed once (D30).
  const events: MinitartEvent[] = [];
  const dayAt = (days: number, hour: number) => now - days * DAY_MS + hour * 60 * 60_000;
  events.push({ at: dayAt(90, 8), kind: 'started', detail: { version: '0.1.30' } });
  for (const image of IMAGES) {
    for (const pool of ['linux', 'macos'] as const) {
      events.push({
        at: dayAt(image.daysAgo, pool === 'linux' ? 7 : 7.5),
        kind: 'image',
        detail: {
          pool,
          runner: image.runner,
          from: pool === 'linux' ? image.from : MACOS_FROM,
          ok: true,
        },
      });
    }
  }
  for (const [days, version] of [
    [52, '0.1.33'],
    [20, '0.1.36'],
  ] as const) {
    events.push(
      { at: dayAt(days, 19), kind: 'drain', detail: { draining: true, by: 'upgrade' } },
      { at: dayAt(days, 19.1), kind: 'stopped', detail: { reason: 'upgrade', signal: 'SIGTERM' } },
      { at: dayAt(days, 19.11), kind: 'started', detail: { version } },
    );
  }
  // And a moment ago, the upgrade to the version the demo runs: its manager says it started.
  events.push(
    { at: now - 2 * 60_000, kind: 'drain', detail: { draining: true, by: 'upgrade' } },
    { at: now - 60_000, kind: 'stopped', detail: { reason: 'upgrade', signal: 'SIGTERM' } },
  );
  events.push({
    at: dayAt(45, 11),
    kind: 'settings',
    detail: { changed: { 'linux.max': [4, 6], idleSeconds: [120, 180] } },
  });
  events.sort((a, b) => a.at - b.at);

  // Made-up CPU and memory: what each VM of the past hour, and each one running now, would
  // have used. The rest of the Mac idles around 8% and 16 GB, or a quarter of a smaller Mac's
  // memory, so that one has room for VMs too.
  const cores = machine.cpus;
  const totalGb = machine.memoryBytes / 1024 ** 3;
  const restGb = Math.min(16, totalGb / 4);
  const points: ResourcePoint[] = [];
  let wobble = 0;
  const point = (
    time: number,
    vms: { createdAt: number; jobAt: number | null; pool: 'linux' | 'macos' }[],
  ) => {
    let busyCores = 0;
    let gb = 0;
    // Percent of the GPU: a macOS job draws its screen and its simulators on it; a Linux
    // guest cannot use it at all.
    let gpu = 0;
    // Bytes a second: a job downloads most in its first minutes (its tools, its packages).
    let down = 0;
    let up = 0;
    // Bytes a second to and from the disk: a VM reads its image as it boots, and a job writes
    // most as it unpacks its tools and builds, in bursts (D33).
    let read = 0;
    let written = 0;
    for (const vm of vms) {
      const used = load(vm, time);
      busyCores += used.cores;
      gb += used.gb;
      if (vm.jobAt === null || time < vm.jobAt) {
        down += 40_000;
        read += 90_000_000;
        written += 12_000_000;
      } else {
        const minutes = (time - vm.jobAt) / 60_000;
        read += Math.max(2, 30 - minutes * 6) * 1_000_000;
        written +=
          (Math.max(4, 45 - minutes * 9) +
            Math.max(0, Math.sin(time / 17_000 + vm.createdAt)) * 25) *
          (vm.pool === 'macos' ? 1.6 : 1) *
          1_000_000;
        down +=
          Math.max(0.2, 9 - minutes * 3) *
          1_000_000 *
          (1 + Math.sin(time / 9_000 + vm.createdAt) * 0.4);
        up += 120_000 + Math.max(0, Math.sin(time / 31_000 + vm.createdAt)) * 600_000;
        if (vm.pool === 'macos') {
          gpu += 14 + Math.max(0, Math.sin(time / 23_000 + vm.createdAt)) * 26;
        }
      }
    }
    wobble = Math.max(-1, Math.min(1, wobble + (Math.random() - 0.5) * 0.4));
    const other = 8 + wobble * 3;
    return {
      at: time,
      // The whole Mac is 100%: the VMs get what the rest leaves.
      cpuVms: Math.round(Math.min(100 - other, (busyCores / cores) * 100) * 10) / 10,
      cpuOther: Math.round(other * 10) / 10,
      memVms: Math.round(gb * 1024),
      memOther: Math.round(Math.min(totalGb - gb, restGb + wobble) * 1024),
      netVmsDown: Math.round(down),
      netVmsUp: Math.round(up),
      netOtherDown: Math.round(250_000 + wobble * 150_000),
      netOtherUp: Math.round(80_000 + wobble * 40_000),
      gpuVms: Math.round(Math.min(95, gpu) * 10) / 10,
      gpuOther: Math.round((2.5 + wobble * 1.5) * 10) / 10,
      // Not split by who (D33): the whole Mac's, the rest of it a megabyte or two a second.
      diskRead: Math.round(read + 3_000_000 + wobble * 1_500_000),
      diskWrite: Math.round(written + 1_500_000 + wobble * 1_000_000),
      // The Mac holds some 292 GB; each VM writes as its job goes, and gives it back when it is deleted.
      diskUsed: Math.round(
        292 * 1024 +
          vms.reduce(
            (sum, vm) =>
              sum +
              (vm.jobAt === null || time < vm.jobAt
                ? 0.4
                : Math.min(9, 0.4 + ((time - vm.jobAt) / 60_000) * 2)),
            0,
          ) *
            1024,
      ),
    };
  };
  // The charts' minutes for those ninety days: what the VMs up in each minute would have used.
  const samples: MinuteSample[] = [];
  const byStart = [...history].sort((a, b) => a.startedAt - b.startedAt);
  let started = 0;
  let up: {
    createdAt: number;
    jobAt: number | null;
    endedAt: number;
    pool: 'linux' | 'macos';
  }[] = [];
  // And why jobs waited in each (D30), for the last week only, as if minitart had kept them
  // since then: the jobs queued, the VMs on their way and running. A phone need not hold more.
  const queues: QueueMinute[] = [];
  const queuesFrom = now - 7 * DAY_MS;
  const byQueued = history
    .filter((entry) => entry.queuedAt !== undefined && entry.jobAt !== undefined)
    .sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
  let queuedNext = 0;
  let waiting: DoneView[] = [];
  const drains = events
    .filter((event) => event.kind === 'drain')
    .map((event) => [event.at, event.at + 7 * 60_000] as const);
  const firstMinute = Math.floor((now - 90 * DAY) / 60_000) * 60_000;
  // Up to now: the last hour too, so the History view has no gap before the live minutes.
  for (let minute = firstMinute; minute < now; minute += 60_000) {
    while (started < byStart.length && (byStart[started]?.startedAt ?? Infinity) <= minute) {
      const entry = byStart[started++];
      if (entry)
        up.push({
          createdAt: entry.startedAt,
          jobAt: entry.jobAt ?? null,
          endedAt: entry.endedAt,
          pool: entry.pool,
        });
    }
    up = up.filter((vm) => vm.endedAt > minute);
    const one = point(minute, up);
    const sample = { at: minute } as MinuteSample;
    for (const series of SERIES) {
      const value = one[series] ?? 0;
      sample[series] = value;
      // A percent's peak is no more than all of it.
      const peak = Math.round(value * 1.25 * 10) / 10;
      sample[`${series}Max`] = /^(cpu|gpu)/.test(series) ? Math.min(100, peak) : peak;
    }
    samples.push(sample);
    while (
      queuedNext < byQueued.length &&
      (byQueued[queuedNext]?.queuedAt ?? Infinity) < minute + 60_000
    ) {
      const entry = byQueued[queuedNext++];
      if (entry) waiting.push(entry);
    }
    waiting = waiting.filter((entry) => (entry.jobAt ?? 0) > minute);
    if (minute < queuesFrom) continue;
    const count = (list: readonly { pool: string }[], pool: string) =>
      list.filter((one) => one.pool === pool).length;
    const running = up.filter((vm) => vm.jobAt !== null && vm.jobAt <= minute);
    const starting = up.filter((vm) => vm.jobAt === null || vm.jobAt > minute);
    const n = (minute - firstMinute) / 60_000;
    const draining = drains.some(([from, to]) => minute >= from - 60_000 && minute < to);
    queues.push({
      at: minute,
      queuedLinux: count(waiting, 'linux'),
      queuedMacos: count(waiting, 'macos'),
      runningLinux: count(running, 'linux'),
      runningMacos: count(running, 'macos'),
      startingLinux: count(starting, 'linux'),
      startingMacos: count(starting, 'macos'),
      availableMb: Math.max(0, Math.round(totalGb * 1024 - one.memOther - one.memVms)),
      // While draining no VM is started, so memory is not asked about.
      memoryHeld: draining ? null : 0,
      polls: 12,
      pollFailed: n % 4801 === 77 ? 1 : 0,
      pollMs: 180 + ((n * 37) % 220),
      backoff: 0,
      draining: draining ? 1 : 0,
      blocked: 0,
    });
  }
  for (let time = now - (POINTS - 1) * STEP_MS; time <= now; time += STEP_MS) {
    const vms = history
      .filter((entry) => entry.startedAt <= time && entry.endedAt > time)
      .map((entry) => ({
        createdAt: entry.startedAt,
        jobAt: entry.jobAt ?? null,
        pool: entry.pool,
      }));
    points.push(point(time, vms));
  }
  const disk = {
    totalBytes: 994 * 1024 ** 3,
    freeBytes: 702 * 1024 ** 3,
    tart: [
      { name: 'minitart-base-linux', bytes: 4.8 * 1024 ** 3 },
      { name: 'minitart-base-macos', bytes: 77 * 1024 ** 3 },
      { name: 'Downloaded images', bytes: 81 * 1024 ** 3 },
    ],
    at: now,
  };

  // What each VM of the demo's manager used, as minitart measures a real one's process.
  const usage = new Map<string, VmUsage>();
  return {
    /** What each kind's image is, and an update of one. */
    images: demoImages(),
    github,
    tart,
    history,
    samples,
    more: { unusedVms, events, queues },
    resources: (vms) => ({
      view: () => ({
        stepMs: STEP_MS,
        cores,
        memoryBytes: machine.memoryBytes,
        points: [...points],
        disk,
      }),
      sample: async () => {
        const time = Date.now();
        const live = vms();
        points.push(point(time, live));
        if (points.length > POINTS) points.splice(0, points.length - POINTS);
        for (const vm of live) {
          const used = load(vm, time);
          const before = usage.get(vm.name);
          usage.set(vm.name, {
            peakMemMb: Math.max(before?.peakMemMb ?? 0, Math.round(used.gb * 1024)),
            cpuSeconds: (before?.cpuSeconds ?? 0) + Math.round((used.cores * STEP_MS) / 1000),
          });
        }
      },
      vmUsage: (name) => {
        const used = usage.get(name) ?? null;
        usage.delete(name);
        return used;
      },
      memory: () => {
        const newest = points.at(-1);
        const usedMb = newest ? newest.memVms + newest.memOther : 0;
        return { availableMb: Math.max(0, totalGb * 1024 - usedMb), pressure: false };
      },
    }),
    stop: () => {
      for (const timer of timers) clearTimeout(timer);
    },
  };
}
