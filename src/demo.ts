// `minitart start --demo`: the dashboard with a made-up GitHub and made-up VMs, for looking
// at it without a GitHub App or a VM. Nothing here touches the network or Tart.

import type { AppCredentials } from './github/app.ts';
import type { ApiUsage } from './github/meter.ts';
import type { DoneView, VmView } from './manager.ts';
import type { Memory } from './memory.ts';
import { POINTS, STEP_MS, type ResourcePoint, type ResourcesView } from './resources.ts';
import { SERIES, type MinuteSample } from './samples.ts';
import { defaultSettings, type Machine, type Settings } from './settings.ts';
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
  [0, 58, 56.6, 47],
  [1, 58, 57.4, 54.8],
  [2, 58, 57.3, 52.9],
  [5, 57.5, 56.9, 55.4],
  [3, 46.5, 45.1, 37],
  [1, 34, 33.4, 31],
  [2, 34, 33.3, 29.4],
  [6, 33.8, 33.2, 29.9],
  [0, 33.5, 32.1, 24.2],
  [4, 21, 20.4, 18.9],
  [5, 12, 11.4, 10.1],
];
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
        queuedAt: at(cloned + (n % 3) * 0.4 + 0.1),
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
      startedAt: at(took + 0.6),
      jobAt: at(took),
      queuedAt: at(took + 0.3 + (n % 5) * 0.4),
      endedAt: at(ended),
    });
  }
  // And the ninety days before those: work on weekdays, by day, little at weekends.
  const DAY = 24 * 60 * 60_000;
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
        startedAt: took - 36_000,
        jobAt: took,
        queuedAt: took - 20_000,
        endedAt: Math.round(ended),
      });
    }
  }
  // Oldest first, as the manager keeps it.
  history.sort((a, b) => a.endedAt - b.endedAt);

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
    for (const vm of vms) {
      if (vm.jobAt === null || time < vm.jobAt) {
        busyCores += 1.8;
        gb += 1.2;
        down += 40_000;
      } else {
        const minutes = (time - vm.jobAt) / 60_000;
        busyCores += 2.6 + Math.sin(time / 47_000 + vm.createdAt) * 0.8;
        gb += Math.min(7.6, 1.6 + minutes * 1.3);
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

  return {
    github,
    tart,
    history,
    samples,
    resources: (vms) => ({
      view: () => ({
        stepMs: STEP_MS,
        cores,
        memoryBytes: machine.memoryBytes,
        points: [...points],
        disk,
      }),
      sample: async () => {
        points.push(point(Date.now(), vms()));
        if (points.length > POINTS) points.splice(0, points.length - POINTS);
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
