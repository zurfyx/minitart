#!/usr/bin/env node
// The command line. `minitart start` is the manager and its dashboard; the other commands
// set this Mac up and check it.

import { availableParallelism, hostname, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { Awake, awakeWhile, hasBattery } from './awake.ts';
import { oneAtATime } from './one-at-a-time.ts';
import { DEMO_APP, DEMO_IMAGE, demoGitHubUsage, demoSettings, demoWorld } from './demo.ts';
import { DEMO_PEOPLE } from './demo-people.ts';
import {
  allPass,
  applyFixes,
  blockedBy,
  firewallMissing,
  fixable,
  labelChecks,
  runChecks,
  START,
  withQueue,
  type Check,
} from './doctor.ts';
import {
  buildRuns,
  askYesNo,
  claim,
  findRunning,
  firstStart,
  Progress,
  typedInTerminal,
  managerThere,
  whatAnswers,
  type FirstStartDeps,
} from './first-start.ts';
import { AppAuth, appIdentity, parseAppCredentials, type AppCredentials } from './github/app.ts';
import { GitHubClient } from './github/client.ts';
import { ApiMeter, type ApiUsage } from './github/meter.ts';
import type { GitHub } from './github/types.ts';
import { Home } from './home.ts';
import { SITE } from './site.ts';
import { flag, parseOptions, usage } from './cli.ts';
import {
  buildImage,
  removeLeftBuild,
  latestRunner,
  neverBuilt,
  recordedImage,
  startingImage,
  type BuildOptions,
  type BuiltImage,
  type ImageRecord,
} from './image.ts';
import { ImageUpdates } from './image-updates.ts';
import { People, type PeopleSource } from './people.ts';
import { published } from './registry.ts';
import { brewInstalled, Replaced, underBrewService, type Installed } from './replaced.ts';
import { RunnerStore, runnersRun, sendRunner } from './runner-store.ts';
import {
  readDeadlines,
  RunnerDeadlines,
  runnerReleases,
  type Deadline,
} from './runner-deadline.ts';
import { macName } from './mac-name.ts';
import { Manager, type ImageIdentity, type LogLine, type VmView } from './manager.ts';
import {
  KEEP_MS,
  MemoryHistory,
  openHistory,
  type History,
  type MinitartEvent,
} from './history.ts';
import { readMemory, type Memory } from './memory.ts';
import { GPU_EVERY_MS, liveResources, STEP_MS, type Resources } from './resources.ts';
import { asPoint, Minutes } from './samples.ts';
import {
  defaultGateway,
  hostAddresses,
  listening,
  otherVmNetworks,
  reached,
  selftest,
} from './selftest.ts';
import type { BuiltNow } from './api.ts';
import { ImageBuilds, type BuildHooks } from './image-builds.ts';
import { createDashboardServer } from './server.ts';
import {
  foldersElsewhere,
  installService,
  keepFolders,
  LABEL,
  ownPlist,
  uninstallService,
} from './service.ts';
import {
  defaultSettings,
  IMAGES,
  mergeSettings,
  POOLS,
  type Pool,
  type Settings,
} from './settings.ts';
import { readTailnet, type TailnetName } from './tailnet.ts';
import { TartCli, type Network, type Tart } from './tart.ts';
import {
  BREW_SERVICE_LABELS,
  installKind,
  lasting,
  Running,
  serviceArgs,
  upgradeSteps,
  type Install,
  type Service,
} from './upgrade.ts';
import { VERSION } from './version.ts';

/** What `--help` prints: made from src/cli.ts, as docs/commands.md is. */
const USAGE = usage(SITE);

/** The output of this many VMs is kept on disk; older files are deleted. */
const KEPT_VM_LOGS = 50;

const machine = { cpus: availableParallelism(), memoryBytes: totalmem() };

/** Whether this Mac has a battery, asked of macOS once: no, when it does not answer. */
let batteryIs: boolean | null = null;
function battery(): boolean {
  batteryIs ??= hasBattery(
    spawnSync('pmset', ['-g', 'batt'], { encoding: 'utf8', timeout: 3000 }).stdout,
  );
  return batteryIs;
}

/**
 * The saved settings. A file that no longer holds (a rule that came with an update, a file
 * edited by hand) must not keep minitart from starting, and must not be lost to the next
 * save either: it is moved aside, and minitart starts on the defaults, which serve no repo.
 */
function loadSettings(home: Home, warn: (text: string) => void = console.warn): Settings {
  const defaults = defaultSettings({ ...machine, battery: battery() });
  try {
    const saved = home.readJson('settings.json');
    return saved === undefined
      ? defaults
      : mergeSettings(defaults, saved, machine, { saved: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    let kept = home.path('settings.json');
    try {
      kept = home.setAside('settings.json', 'settings.invalid.json');
    } catch {
      // It stays where it is, and the next save replaces it.
    }
    warn(
      `The saved settings are not valid (${reason}). Using the defaults; the old file is ${kept}`,
    );
    return defaults;
  }
}

function loadApp(home: Home): AppCredentials | null {
  return parseAppCredentials(home.readJson('app.json'));
}

/** Which of the kinds' images exist. Asked without `tart list` (tart.ts). */
async function images(tart: Tart, settings: Settings): Promise<Set<string> | null> {
  try {
    const present = new Set<string>();
    for (const pool of ['linux', 'macos'] as const) {
      if (await tart.has(settings[pool].image)) present.add(settings[pool].image);
    }
    return present;
  } catch {
    return null;
  }
}

/** The kinds no image was ever built for (image.ts). None when the record cannot be read. */
function unbuilt(home: Home): Set<Pool> {
  try {
    return neverBuilt(home.readJson('images.json'));
  } catch {
    return new Set();
  }
}

/** The runner version each image was built with (`minitart image build` writes it). */
function builtRunners(home: Home): Partial<Record<Pool, string>> {
  const have: Partial<Record<Pool, string>> = {};
  let built: Partial<Record<Pool, BuiltImage>>;
  try {
    built = (home.readJson('images.json') ?? {}) as Partial<Record<Pool, BuiltImage>>;
  } catch {
    // An unreadable record means an advisory check is skipped, nothing more.
    return have;
  }
  for (const pool of ['linux', 'macos'] as const) {
    const runner = built[pool]?.runner;
    if (typeof runner === 'string') have[pool] = runner;
  }
  return have;
}

/**
 * What the image a kind's VMs are cloned from was built with, as `image build` wrote it, or
 * null when not known. A record of another image (the settings name a new one) is not it.
 */
function builtImage(home: Home, pool: Pool, name: string): ImageIdentity | null {
  let built: BuiltImage | undefined;
  try {
    built = ((home.readJson('images.json') ?? {}) as Partial<Record<Pool, BuiltImage>>)[pool];
  } catch {
    return null;
  }
  if (typeof built?.runner !== 'string') return null;
  if (built.name !== undefined && built.name !== name) return null;
  const builtAt = Date.parse(built.builtAt);
  return { runner: built.runner, builtAt: Number.isFinite(builtAt) ? builtAt : null };
}

/** What the images the kinds' VMs are cloned from are, as `image build` recorded them. */
function builtRecords(home: Home, names: Record<Pool, string>): Record<Pool, ImageRecord> {
  let built: unknown = null;
  try {
    built = home.readJson('images.json');
  } catch {
    // Unreadable: nothing is recorded.
  }
  const of = (pool: Pool) =>
    recordedImage((built as Record<string, unknown> | null)?.[pool], names[pool]);
  return { linux: of('linux'), macos: of('macos') };
}

/** The newest minitart released, as `1.2.3`, or `null` when GitHub cannot be asked. */
async function newestMinitart(): Promise<string | null> {
  try {
    const response = await fetch('https://api.github.com/repos/zurfyx/minitart/releases/latest', {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'minitart' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const tag = ((await response.json()) as { tag_name?: unknown }).tag_name;
    return typeof tag === 'string' ? (/^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** Runs a command with the terminal attached, so it can ask for a password. */
function runAttached(command: readonly string[], env = process.env): number | null {
  const [program, ...args] = command;
  if (program === undefined) return 1;
  const result = spawnSync(program, args, { stdio: 'inherit', env });
  // No such program is told apart from a program that failed.
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
  if (result.signal === 'SIGINT') return INTERRUPTED;
  return result.status ?? 1;
}

/** The exit code of a command ended with Ctrl-C. */
const INTERRUPTED = 130;

/** Ctrl-C while `minitart start` sets the Mac up. */
function stopped(): never {
  console.log(`\nStopped. Run \`${START}\` again to carry on: what is done is not done again.`);
  process.exit(INTERRUPTED);
}

/** `minitart service install`: minitart's own LaunchAgent, with these flags. */
function installOwnService(home: Home, args: string[]): Promise<string> {
  return installService({
    main: lasting(fileURLToPath(import.meta.url)),
    args,
    log: home.path('logs', 'manager.log'),
  });
}

/** Which of minitart's services launchd has loaded. */
function loadedService(): Service {
  const loaded = (label: string) =>
    spawnSync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${label}`]).status === 0;
  if (loaded(LABEL)) return 'own';
  return BREW_SERVICE_LABELS.some(loaded) ? 'brew' : 'none';
}

/** `minitart image build <kind>`: builds the kind's image and keeps what it holds. */
async function buildKind(
  home: Home,
  settings: Settings,
  pool: Pool,
  /** `from`: what `--from` gave. Without it, a rebuild starts where the last build did. */
  options: { from?: string } & Pick<
    BuildOptions,
    'network' | 'print' | 'step' | 'signal' | 'phase' | 'room' | 'size'
  >,
): Promise<void> {
  // From a terminal or from the dashboard, one at a time: two would delete each other's VMs.
  // A minitart that crashes leaves the lock, which tells the next one that the VM is left over.
  const release = claim(buildLock(home, pool), buildRuns);
  if (release === null) {
    throw new Error(`The ${pool} image is being built already: wait until that build is done`);
  }
  try {
    await buildClaimed(home, settings, pool, options);
  } finally {
    release();
  }
}

const buildLock = (home: Home, pool: Pool) => home.path(`build-${pool}.lock`);

async function buildClaimed(
  home: Home,
  settings: Settings,
  pool: Pool,
  options: Parameters<typeof buildKind>[3],
): Promise<void> {
  const name = settings[pool].image;
  const known = builtRecords(home, { linux: settings.linux.image, macos: settings.macos.image });
  const own = name === IMAGES[pool] || known[pool].builtAt !== null;
  if (!own && (await new TartCli().has(name))) {
    // The owner made it, and named it in settings.json: a build would delete it.
    throw new Error(
      `minitart did not build ${name}, so it does not replace it. To build from it, stop minitart, take \`image\` out of settings.json, run \`minitart image build ${pool} --from ${name}\`, and start minitart again`,
    );
  }
  const from = startingImage(options.from, () => home.readJson('images.json'), pool, name);
  (options.step ?? options.print)(`Starting from ${from}`);
  const runner = await latestRunner(pool);
  // Kept with minitart's events (D30), beside the history a running minitart writes to.
  const keep = (detail: Record<string, unknown>) => {
    try {
      const history = openHistory(home.dir, () => {});
      history.addEvent({ at: Date.now(), kind: 'image', detail });
      history.close();
    } catch (error) {
      console.warn(`minitart: could not keep the build in history.db: ${(error as Error).message}`);
    }
  };
  try {
    await buildImage({
      tart: new TartCli(),
      pool,
      runner,
      published,
      ...options,
      name,
      from,
      record: (built) => {
        let all: unknown;
        try {
          all = home.readJson('images.json');
        } catch {
          // Unreadable: it starts again from this build.
        }
        home.writeJson('images.json', { ...(all as Record<string, BuiltImage>), [pool]: built });
      },
    });
  } catch (error) {
    keep({
      pool,
      runner: runner.version,
      from,
      ok: false,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
    });
    throw error;
  }
  keep({ pool, runner: runner.version, from, ok: true });
}

/** This Mac, for `minitart start` typed in a terminal (first-start.ts). */
function fromTerminal(port: number, portAsked: boolean): FirstStartDeps {
  const own = ownPlist();
  keepFolders(own);
  const home = new Home();
  const settings = loadSettings(home);
  const install = installKind(fileURLToPath(import.meta.url));
  let last: unknown;
  try {
    last = (home.readJson('running.json') as { port?: unknown } | undefined)?.port;
  } catch {
    // Unreadable: the usual ports are asked.
  }
  const run = (argv: string[]) => {
    // Homebrew asks before it installs, on a terminal: that question was just answered.
    const env = { ...process.env, HOMEBREW_NO_ASK: '1' };
    const status = runAttached(withBrew(install, argv), env);
    // Ctrl-C in a command ends the setup too, before the next command is run.
    if (status === INTERRUPTED) stopped();
    return status;
  };
  const check = async () =>
    runChecks({
      network: 'softnet',
      settings,
      images: await images(new TartCli(), settings),
      neverBuilt: unbuilt(home),
      hasApp: loadApp(home) !== null,
      fromBrew: install.kind === 'brew',
    });
  return {
    install,
    version: VERSION,
    port,
    portAsked,
    defaultPort: Number(flag('port').default),
    elsewhere: Object.keys(foldersElsewhere()).length > 0,
    keepAwake: settings.keepAwake,
    lastPort: typeof last === 'number' && Number.isInteger(last) ? last : null,
    ownPlist: own,
    claim: () => {
      const release = claim(home.path('setup.lock'));
      if (release !== null) process.once('exit', release);
      return release !== null;
    },
    loaded: loadedService,
    log: (service) =>
      service === 'brew' && install.kind === 'brew'
        ? `${install.prefix}/var/log/minitart.log`
        : home.path('logs', 'manager.log'),
    check,
    applyFixes: (options) => applyFixes(check, run, (line) => console.log(line), options),
    buildLinux: async () => {
      const progress = new Progress();
      let built = false;
      try {
        await awakeWhile(() =>
          buildKind(home, settings, 'linux', {
            network: 'softnet',
            print: (line) => progress.detail(line),
            step: (line) => progress.step(line),
          }),
        );
        built = true;
      } finally {
        progress.end(!built);
      }
    },
    run,
    installOwn: (args) => installOwnService(home, args),
    answers: whatAnswers,
    ask: askYesNo,
    // Over SSH, the browser that would open is on a screen the owner is not at.
    open: process.env['SSH_CONNECTION'] ? null : (url) => runAttached(['open', url]) === 0,
    print: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** The Homebrew that installed minitart, not whichever comes first on the PATH. */
function withBrew(install: Install, argv: string[]): string[] {
  if (argv[0] !== 'brew' || install.kind !== 'brew') return argv;
  return [`${install.prefix}/bin/brew`, ...argv.slice(1)];
}

function printChecks(checks: readonly Check[]): boolean {
  for (const check of checks) {
    const mark = check.ok ? '  ok ' : check.optional ? ' note' : ' FIX ';
    console.log(`${mark} ${check.title}: ${check.detail}`);
    if (check.fix) console.log(`        ${check.fix}`);
  }
  return allPass(checks);
}

/** The charts' points, of this Mac or of the demo's. */
type Charts = Pick<Resources, 'view' | 'sample'> & {
  seed?: Resources['seed'];
  readGpu?: Resources['readGpu'];
  vmUsage?: Resources['vmUsage'];
};

/**
 * What `start` runs on: this Mac, or the demo's made-up one. `start` picks one, from `--demo`,
 * and runs either without asking which. Each is a plain function: none relies on `this`.
 */
interface Host {
  tart: Tart;
  /** The GitHub App, once it exists. */
  app: () => AppCredentials | null;
  /** What was asked of GitHub in the last hour, and the rate limit left. */
  githubUsage: () => ApiUsage | null;
  /** GitHub, through the App. */
  github: () => GitHub | null;
  /** Who a login is on GitHub, for the card over a name (D39). */
  people: PeopleSource;
  /** Keeps the App the dashboard's setup created, and uses it from then on. */
  saveApp: (app: AppCredentials) => void;
  settings: Settings;
  saveSettings: (settings: Settings) => void;
  /** The jobs that ran and the charts' minutes (D24, D27). */
  history: History;
  /** What the checks found when they last ran. */
  health: () => Check[];
  /** Runs the checks again. */
  check: () => Promise<void>;
  /** Why no VM may start now, or null (D04, D21). */
  blocked: () => string | null;
  /** What the image a kind's VMs are cloned from was built with (images.json). */
  image: (pool: Pool, name: string) => ImageIdentity | null;
  /** What each kind's image, by name, is (images.json), and what its registry has now. */
  built: (names: Record<Pool, string>) => Record<Pool, BuiltNow>;
  /** Builds a kind's image from the one it was built from before (D38). */
  buildImage: (pool: Pool, hooks: BuildHooks) => Promise<void>;
  /** Deletes what a build left that was ended by force. */
  tidy: () => Promise<void>;
  /** What macOS had to spare when last read. */
  memory: () => Memory | null;
  /** Reads what macOS has to spare again. */
  readMemory: () => Promise<void>;
  charts: Charts;
  /** Writes a line a VM printed, as it comes. */
  vmLog?: (vm: string, line: string) => void;
  /** A VM's output once the VM is gone, its last `maxBytes`. */
  vmLogFile: (name: string, maxBytes: number) => string | null;
  /** What the VM logs take. */
  logs: () => { files: number; bytes: number };
  /** minitart's own log files, and what each takes. */
  ownLogs: () => { path: string; bytes: number }[];
  /** Deletes the older VM logs, keeping those of `keep`. */
  pruneLogs: (keep: ReadonlySet<string>) => void;
  /** When GitHub stops giving the runner each kind's VMs run jobs, as last read (D31, D32). */
  runners?: () => Partial<Record<Pool, Deadline>>;
  /** GitHub refused a runner as too old: its date is read again. */
  runnerRefused?: () => void;
  /** Whether a runner sent in reached a VM that was not stopped meanwhile (D32). */
  runnerDelivered?: (pool: Pool, ok: boolean) => void;
  /** Sends the runner kept on the Mac into a VM, when newer than its image's (D32). */
  sendRunner?: (
    vm: string,
    pool: Pool,
    imageRunner: string | null,
  ) => Promise<{ version: string; ok: boolean } | null>;
  /** The minitart Homebrew has in place now, when this one is Homebrew's (D36). */
  installed?: Installed;
  /** The Mac's name, as the page shows it. */
  machineName: () => string;
  /** Whether this is the demo's Mac, for `minitart start` not to take it for the real one. */
  madeUp?: boolean;
  /** The dashboard listens on this port. */
  listening?: (port: number) => void;
  /** Whether there is a job's work to do, said on every change (D40). */
  working?: (now: boolean) => void;
  /** What to say once the dashboard listens, if anything. */
  greeting: () => string | null;
  stop: () => void;
}

/**
 * What a host asks of `start` once it runs: the manager's settings and VMs, and the tailnet
 * names. The manager is made after the host, so none of it may be asked for while the host is
 * being made.
 */
interface Started {
  settings: () => Settings;
  vms: () => VmView[];
  /** The kinds that jobs wait for a VM of. */
  queued: () => ReadonlySet<Pool>;
  tailnet: () => readonly TailnetName[];
  /** A repo the App is on, to ask GitHub about runner versions with. */
  repo: () => string | null;
}

/** This Mac: its Tart, its GitHub App, `~/.minitart`, its checks, memory and charts. */
function thisMac(options: {
  network: Network;
  running: Started;
  /** Said on the dashboard once the manager exists, the same trouble once. */
  warn: (text: string) => void;
  /** Said on the dashboard once the manager exists. */
  note: (text: string) => void;
}): Host {
  const { network, running } = options;
  const home = new Home();
  const tart = new TartCli();
  let app = loadApp(home);
  // Every request to GitHub, the App's own for its tokens too, is counted for the GitHub view.
  const meter = new ApiMeter();
  const metered = meter.wrap(fetch);
  const connect = (credentials: AppCredentials) =>
    new GitHubClient(new AppAuth(credentials, metered, Date.now, options.warn), metered);
  let github: GitHub | null = app ? connect(app) : null;
  // An App can be renamed on GitHub, which changes its address: the saved one is refreshed.
  const refreshApp = async () => {
    if (!app) return;
    const now = await appIdentity(app).catch(() => null);
    if (now === null || (now.slug === app.slug && now.htmlUrl === app.htmlUrl)) return;
    app = { ...app, ...now };
    home.writeJson('app.json', app);
  };
  // A link that stays stale is the worst of it: nothing here may stop minitart starting.
  refreshApp().catch(() => {});

  // The jobs that ran, a year of them (D24).
  let history: History;
  let kept = true;
  try {
    history = openHistory(home.dir, options.note);
  } catch (error) {
    // A damaged file must not stop the jobs: they run, and are remembered until a restart.
    options.note(
      `Could not open history.db (${(error as Error).message}): jobs are kept in memory until it is moved aside`,
    );
    history = new MemoryHistory();
    kept = false;
  }

  const install = installKind(fileURLToPath(import.meta.url));
  let name = hostname();
  let health: Check[] = [];
  const updates = new ImageUpdates(tart, published);
  let latestVersion: string | null = null;
  let newestAt = 0;
  // The runner releases and GitHub's dates are read once a day, and kept (runner-deadline.ts).
  const runnerDates = new RunnerDeadlines({ releases: () => runnerReleases(fetch) });
  let deadlines: Partial<Record<Pool, Deadline>> = {};
  // The newest runner, kept here and sent into VMs whose image is older (D32). GitHub is asked
  // every hour, and at once after it refused a runner; a download never holds up a check.
  const store = new RunnerStore({ dir: home.path('runners') });
  // Whether the last send of each kind reached its VM: one that fails is not what VMs run.
  const delivered: Partial<Record<Pool, boolean>> = {};
  let storedAt = 0;
  const keepNewestRunner = (): void => {
    storedAt = Date.now();
    store
      .refresh(builtRunners(home))
      .then(() => check())
      .catch((error: unknown) => options.note((error as Error).message));
  };
  // One at a time: each check runs a few commands.
  const check: () => Promise<void> = oneAtATime(async () => {
    // The Mac can be renamed.
    name = await macName();
    // The newest minitart is asked for once a day.
    if (Date.now() - newestAt > 24 * 60 * 60_000) {
      latestVersion = await newestMinitart();
      newestAt = Date.now();
    }
    if (Date.now() - storedAt > 60 * 60_000) keepNewestRunner();
    const { linux, macos } = running.settings();
    // On its own: a registry slow to answer must not hold the checks up.
    void updates
      .check(Object.values(builtRecords(home, { linux: linux.image, macos: macos.image })))
      .catch((error: unknown) => console.error(error));
    const have = runnersRun(builtRunners(home), store, delivered);
    // Kept as they were until the manager knows a repo to ask GitHub with; it checks again
    // right after its first poll.
    deadlines = (await readDeadlines(runnerDates, have, github, running.repo())) ?? deadlines;
    health = await runChecks({
      network,
      manager: process.pid,
      settings: running.settings(),
      images: await images(tart, running.settings()),
      neverBuilt: unbuilt(home),
      hasApp: app !== null,
      runners: { have, latest: runnerDates.latest, deadlines },
      versions: { running: VERSION, latest: latestVersion },
      tailnet: running.tailnet(),
      fromBrew: install.kind === 'brew',
    });
  });

  const settings = loadSettings(home, options.note);
  const awake = new Awake({
    warn: options.note,
    changed: () => void check().catch((error: unknown) => console.error(error)),
  });
  awake.need('always', settings.keepAwake).catch((error: unknown) => console.error(error));

  let memory: Memory | null = null;
  let readingFree = false;
  const readMemoryNow = async () => {
    // One at a time: a slow answer must not arrive after a newer one and replace it.
    if (readingFree) return;
    readingFree = true;
    try {
      memory = await readMemory();
    } finally {
      readingFree = false;
    }
  };

  return {
    tart,
    app: () => app,
    githubUsage: () => meter.usage(),
    github: () => github,
    people: new People({ github: () => github, repo: running.repo, fetch: metered }),
    saveApp: (created) => {
      home.writeJson('app.json', created);
      app = created;
      github = connect(created);
      check().catch((error: unknown) => console.error(error));
    },
    settings,
    saveSettings: (next) => {
      home.writeJson('settings.json', next);
      // The health line follows a settings change without waiting a minute.
      awake
        .need('always', next.keepAwake)
        .then(check)
        .catch((error: unknown) => console.error(error));
    },
    history,
    health: () => withQueue(health, running.queued()),
    check,
    runners: () => deadlines,
    runnerRefused: () => {
      runnerDates.recheck();
      keepNewestRunner();
      check().catch((error: unknown) => console.error(error));
    },
    sendRunner: async (vm, pool, imageRunner) => {
      const kept = store.newerThan(pool, imageRunner);
      if (kept === null) return null;
      // A plain shell: the pieces need no login, and each one is a command of its own.
      const ok = await sendRunner(tart, vm, pool, kept, (script) => ['/bin/sh', '-c', script]);
      return { version: kept.version, ok };
    },
    runnerDelivered: (pool, ok) => {
      delivered[pool] = ok;
    },
    // A restart by itself is written to the history, which is what keeps it from being tried
    // for ever: with no history kept, there is none.
    ...(install.kind === 'brew'
      ? { installed: brewInstalled(install.prefix, kept && underBrewService()) }
      : {}),
    blocked: () => blockedBy(health, network),
    image: (pool, name) => builtImage(home, pool, name),
    built: (names) => {
      const { linux, macos } = builtRecords(home, names);
      return {
        linux: { ...linux, latest: updates.latest(linux) },
        macos: { ...macos, latest: updates.latest(macos) },
      };
    },
    buildImage: async (pool, hooks) => {
      const size = () => {
        const { cpu, memoryMb } = running.settings()[pool];
        return { cpu, memoryMb };
      };
      // Jobs hold the Mac themselves while the build waits for its turn among them.
      await awake.during((waiting) =>
        buildKind(home, running.settings(), pool, {
          ...hooks,
          network,
          size,
          room: () => waiting(hooks.room),
        }),
      );
      check().catch((error: unknown) => console.error(error));
    },
    tidy: async () => {
      const vms = await tart.list();
      for (const pool of POOLS) {
        // A build by an older minitart, in a terminal, holds no lock: its VM is left to it.
        const going = vms.some((vm) => vm.running && vm.name === `minitart-build-${pool}`);
        if (going && !existsSync(buildLock(home, pool))) continue;
        // This process has not begun a build: a lock with its number is an earlier one's.
        const release = claim(
          buildLock(home, pool),
          (pid) => pid !== process.pid && buildRuns(pid),
        );
        if (release === null) continue;
        await removeLeftBuild(tart, pool, running.settings()[pool].image).finally(release);
      }
    },
    memory: () => memory,
    readMemory: readMemoryNow,
    charts: liveResources({
      cores: machine.cpus,
      memoryBytes: machine.memoryBytes,
      availableMb: () => memory?.availableMb ?? null,
      images: () => [running.settings().linux.image, running.settings().macos.image],
    }),
    vmLog: (vm, line) => home.appendLog(`${vm}.log`, line),
    vmLogFile: (name, maxBytes) => home.readLog(`${name}.log`, maxBytes),
    logs: () => home.logsUsage(),
    // Where the service writes: Homebrew's log folder, or the folder of `service install`.
    ownLogs: () =>
      [
        '/opt/homebrew/var/log/minitart.log',
        '/usr/local/var/log/minitart.log',
        home.path('logs', 'manager.log'),
      ].flatMap((path) => {
        try {
          return [{ path, bytes: statSync(path).size }];
        } catch {
          return [];
        }
      }),
    pruneLogs: (keep) => home.pruneLogs(KEPT_VM_LOGS, keep),
    // For the next `minitart start`, which must not start a second one.
    listening: (port) => {
      try {
        home.writeJson('running.json', { port });
      } catch (error) {
        console.error(error);
      }
    },
    machineName: () => name,
    greeting: () =>
      blockedBy(health, network) ?? (app ? null : 'open it on this Mac to create the GitHub App.'),
    // A minute longer than until GitHub is next asked, for the job that follows.
    working: (now) => awake.jobs(now, 60_000 + running.settings().pollSeconds * 1000),
    // The VMs are still to be deleted: the hold ends with this process.
    stop: () => awake.leave(),
  };
}

/**
 * The demo's made-up Mac (`--demo`): a GitHub and a Tart in memory, made-up jobs and charts.
 * Nothing of this Mac is read or written (but the tailnet names, which `start` reads), and it
 * has nothing to isolate, so nothing blocks.
 */
function demoMac(running: Started): Host {
  const demo = demoWorld(machine);
  const charts = demo.resources(running.vms);
  return {
    tart: demo.tart,
    image: () => DEMO_IMAGE,
    built: demo.images.built,
    buildImage: demo.images.build,
    tidy: async () => {},
    app: () => DEMO_APP,
    githubUsage: demoGitHubUsage,
    github: () => demo.github,
    people: DEMO_PEOPLE,
    saveApp: () => {},
    settings: demoSettings(machine),
    saveSettings: () => {},
    history: new MemoryHistory(demo.history, demo.samples, demo.more),
    health: () => [],
    check: async () => {},
    blocked: () => null,
    memory: () => charts.memory(),
    readMemory: async () => {},
    charts,
    vmLogFile: () => null,
    logs: () => ({ files: 0, bytes: 0 }),
    ownLogs: () => [],
    pruneLogs: () => {},
    machineName: () => 'Mac mini',
    madeUp: true,
    greeting: () => null,
    stop: () => demo.stop(),
  };
}

async function start(flags: { port: number; network: Network; demo: boolean }): Promise<void> {
  // What goes wrong before the manager exists is said once it does, so the dashboard shows it.
  const early: string[] = [];
  let say: ((text: string) => void) | null = null;
  const note = (text: string) => (say ? say(text) : early.push(text));
  let lastWarning = '';
  const warn = (text: string) => {
    // The same trouble every poll is said once.
    if (text === lastWarning) return;
    lastWarning = text;
    note(text);
  };
  let tailnet: TailnetName[] = [];
  // The manager is made with what the host has, and the host asks it back.
  const running: Started = {
    settings: () => manager.settings,
    vms: () => manager.snapshot().vms,
    queued: () => manager.queuedPools(),
    tailnet: () => tailnet,
    repo: () => manager.appRepo(),
  };
  const host = flags.demo
    ? demoMac(running)
    : thisMac({ network: flags.network, running, warn, note });
  const { history, charts } = host;

  const stamp = (at: number) => new Date(at).toISOString();
  const pruneHistory = () => {
    try {
      history.prune(Date.now() - KEEP_MS);
      // The charts' minutes are kept forever, unless the owner set how many days.
      const days = manager.settings.keepChartsDays;
      if (days !== null) history.pruneSamples(Date.now() - days * 24 * 60 * 60_000);
    } catch (error) {
      console.error(error);
    }
  };
  const builds: ImageBuilds = new ImageBuilds({
    build: host.buildImage,
    manager: () => manager,
    blocked: host.blocked,
  });
  const manager = new Manager({
    blocked: host.blocked,
    building: () => builds.vm,
    ...(host.runners ? { runners: host.runners } : {}),
    ...(host.runnerRefused ? { runnerRefused: host.runnerRefused } : {}),
    ...(host.sendRunner ? { sendRunner: host.sendRunner } : {}),
    ...(host.runnerDelivered ? { runnerDelivered: host.runnerDelivered } : {}),
    memory: host.memory,
    github: host.github,
    tart: host.tart,
    network: flags.network,
    settings: host.settings,
    saveSettings: host.saveSettings,
    history,
    ...(host.vmLog ? { vmLog: host.vmLog } : {}),
    version: VERSION,
    image: host.image,
    vmUsage: (name) => charts.vmUsage?.(name) ?? null,
    log: (line: LogLine) =>
      console.log(`${stamp(line.at)} ${line.level === 'warn' ? 'WARN ' : ''}${line.text}`),
  });
  if (host.working) manager.onChange(() => host.working?.(manager.working));
  say = (text) => manager.warn(text);
  for (const text of early) say(text);

  // The tailnet names are read on their own, so nothing else that is slow can keep a name
  // that has just been published to the internet answered for longer.
  const readNames = async () => {
    tailnet = await readTailnet(flags.port);
  };
  await readNames();
  // Homebrew may put another minitart in place of this one while it runs (D36).
  let lastStop: MinitartEvent | null = null;
  try {
    lastStop = history.lastEvent(['stopped']);
  } catch (error) {
    console.error(error);
  }
  const replaced = host.installed
    ? new Replaced({
        running: VERSION,
        installed: host.installed,
        manager,
        lastStop,
        building: () => builds.busy,
        restart: (version) => {
          console.log(`minitart: ${version} is installed, so this one, ${VERSION}, ends for it`);
          shutdown(undefined, version);
        },
      })
    : null;
  const everyHalfMinute = setInterval(() => {
    void readNames();
    replaced?.check().catch((error: unknown) => console.error(error));
  }, 30_000);
  // What macOS has to spare is read as often as the queue is.
  await host.readMemory();
  const everyFewSeconds = setInterval(() => void host.readMemory(), 5000);
  // The hour before a restart, from the minutes kept, so the charts do not start empty.
  try {
    const now = Date.now();
    charts.seed?.(history.samples(now - 60 * 60_000, now).map(asPoint));
  } catch (error) {
    console.error(error);
  }
  // The charts' points every ten seconds (D23), and each minute of them kept, its average and
  // its peak, for the History view (D27).
  const minutes = new Minutes();
  const sampleCharts = () =>
    charts
      .sample()
      .then(() => {
        const newest = charts.view().points.at(-1);
        const minute = newest ? minutes.add(newest) : null;
        // With why jobs waited in that minute, as the manager saw it (D30).
        if (minute) history.addSample(minute, manager.queueMinute(minute.at));
      })
      .catch((error: unknown) => console.error(error));
  void sampleCharts();
  const everyTenSeconds = setInterval(() => void sampleCharts(), STEP_MS);
  // How busy the GPU is changes from one moment to the next: read more often than the points,
  // and averaged into them (D29).
  const everyTwoSeconds = setInterval(
    () => void charts.readGpu?.().catch((error: unknown) => console.error(error)),
    GPU_EVERY_MS,
  );
  await host.check();
  const prune = () => host.pruneLogs(new Set(manager.snapshot().vms.map((vm) => `${vm.name}.log`)));
  prune();
  pruneHistory();
  const everyMinute = setInterval(() => {
    // A check that throws is tried again in a minute; it must not stop the manager.
    host.check().catch((error: unknown) => console.error(error));
    prune();
    pruneHistory();
  }, 60_000);

  // Before the page can ask for a build.
  await host.tidy().catch((error: unknown) => {
    manager.warn(`Could not delete what a build left: ${(error as Error).message}`);
  });

  const server = createDashboardServer({
    manager,
    github: host.github,
    app: host.app,
    saveApp: host.saveApp,
    health: () => {
      const checks = host.health();
      return [...labelChecks(manager.strangers()), ...(replaced?.health(checks) ?? checks)];
    },
    restartsAs: () => replaced?.restartsAs ?? null,
    githubUsage: host.githubUsage,
    people: host.people,
    built: host.built,
    builds,
    resources: () => charts.view(),
    history,
    vmLogFile: host.vmLogFile,
    ownLogs: host.ownLogs,
    logs: () => ({ ...host.logs(), kept: KEPT_VM_LOGS }),
    tailnet: () => tailnet,
    machine,
    machineName: host.machineName,
    ...(host.madeUp ? { madeUp: true } : {}),
    port: flags.port,
    dashboardDir: fileURLToPath(new URL('../dashboard/', import.meta.url)),
  });
  server.listen(flags.port, '127.0.0.1', () => {
    console.log(`minitart: the dashboard is at http://127.0.0.1:${flags.port}`);
    for (const name of tailnet) {
      if (name.refused === null) console.log(`minitart: and at ${name.origin} for your tailnet`);
    }
    if (flags.network === 'shared') {
      console.log('minitart: WARNING: --unsafe-shared-network lets jobs reach your LAN.');
    }
    host.listening?.(flags.port);
    const greeting = host.greeting();
    if (greeting) console.log(`minitart: ${greeting}`);
  });

  // An error nothing caught ends minitart as before, and is kept first (D30).
  process.on('uncaughtExceptionMonitor', (error) => manager.crashed(error));
  let stopping = false;
  const shutdown = (signal?: NodeJS.Signals, replacedBy?: string) => {
    if (stopping) return;
    stopping = true;
    console.log('minitart: stopping, and deleting every VM');
    clearInterval(everyMinute);
    clearInterval(everyHalfMinute);
    clearInterval(everyFewSeconds);
    clearInterval(everyTenSeconds);
    clearInterval(everyTwoSeconds);
    // The minute being gathered is kept as far as it went.
    try {
      const minute = minutes.flush();
      if (minute) history.addSample(minute, manager.queueMinute(minute.at));
    } catch (error) {
      console.error(error);
    }
    host.stop();
    server.close();
    server.closeAllConnections();
    // A build's VM is stopped and deleted too. A service is ended by force if it takes long.
    const built = Promise.race([builds.end(), new Promise((r) => setTimeout(r, 15_000))]);
    void Promise.all([manager.stop(signal, replacedBy), built]).then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  try {
    await manager.start();
  } catch (error) {
    // minitart ends on it, as before (main's catch), and keeps why first (D30).
    manager.crashed(error);
    throw error;
  }
  // The first poll has read the repos: GitHub can now be asked for the runners' dates (D31).
  host.check().catch((error: unknown) => console.error(error));
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: parseOptions(
      process.env['MINITART_PORT'] ? { port: process.env['MINITART_PORT'] } : {},
    ),
  });
  const [command, ...rest] = positionals;
  const network: Network = values['unsafe-shared-network'] ? 'shared' : 'softnet';
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be a port');

  if (values.version) {
    console.log(`minitart ${VERSION}`);
    return 0;
  }

  if (values.help || command === undefined || command === 'help') {
    console.log(USAGE);
    return 0;
  }

  // Where the service was told its files are, for a shell that does not say: `image build` must
  // build where the service looks. A service runs `start`, and has been told.
  if (command !== 'start') keepFolders(ownPlist());

  if (command === 'start') {
    const demo = values.demo === true;
    // A service, a pipe and CI run minitart here and now, as does the owner who asks for it.
    if (!demo && typedInTerminal()) {
      if (process.getuid?.() === 0) {
        throw new Error(`Run \`${START}\` without sudo: it asks for the password itself`);
      }
      const portAsked =
        process.env['MINITART_PORT'] !== undefined ||
        process.argv.some((word) => word === '--port' || word.startsWith('--port='));
      const here = fromTerminal(port, portAsked);
      if (values.foreground !== true && network === 'softnet') {
        process.once('SIGINT', stopped);
        return firstStart(here);
      }
      const running = await findRunning(here);
      if (running !== null) {
        throw new Error(
          'silent' in running
            ? `minitart's service is loaded, and does not answer. Its log: ${here.log(running.silent)}`
            : `minitart is already running, at http://127.0.0.1:${running.port}`,
        );
      }
    }
    await start({ port, network, demo });
    return new Promise(() => {});
  }

  if (command === 'doctor') {
    const home = new Home();
    const settings = loadSettings(home);
    const app = loadApp(home);
    // GitHub's date for the runner each kind's VMs run, asked of a repo that is served (D31).
    const runnerDates = new RunnerDeadlines({ releases: () => runnerReleases(fetch) });
    const github = app ? new GitHubClient(new AppAuth(app)) : null;
    const check = async () => {
      // This process cannot know whether sends work: the kept runner is taken as run.
      const store = new RunnerStore({ dir: home.path('runners') });
      const have = runnersRun(builtRunners(home), store, {});
      // A repo the App is on, a served one first, to ask GitHub with.
      const installed = github ? await github.repos().catch(() => []) : [];
      const served = settings.repos.map((name) => name.toLowerCase());
      const repo = (
        installed.find((one) => served.includes(one.fullName.toLowerCase())) ?? installed[0]
      )?.fullName;
      const deadlines =
        (await readDeadlines(runnerDates, have, repo ? github : null, repo ?? null)) ?? {};
      return runChecks({
        network,
        ...managerThere(await whatAnswers(port), VERSION),
        sharedService: serviceArgs(ownPlist() ?? '').includes('--unsafe-shared-network'),
        settings,
        images: await images(new TartCli(), settings),
        neverBuilt: unbuilt(home),
        hasApp: app !== null,
        runners: { have, latest: runnerDates.latest, deadlines },
        versions: { running: VERSION, latest: await newestMinitart() },
        tailnet: await readTailnet(port),
        fromBrew: installKind(fileURLToPath(import.meta.url)).kind === 'brew',
      });
    };
    const install = installKind(fileURLToPath(import.meta.url));
    const checks = values.fix
      ? await applyFixes(
          async () => fixable(await check(), process.stdin.isTTY),
          (argv) => runAttached(withBrew(install, argv)),
          (line) => console.log(line),
        )
      : await check();
    // The jobs that wait are the running minitart's to know, when there is one.
    const ok = printChecks(withQueue(checks, await new Running(port).queued()));
    if (checks.some((one) => one.by === START)) {
      console.log(`\nThis Mac is not set up yet: \`${START}\` does it, and asks first.`);
    }
    return ok ? 0 : 1;
  }

  if (command === 'drain' || command === 'resume') {
    const running = new Running(port);
    if (!(await running.drain(command === 'drain'))) {
      throw new Error(`No minitart is answering on port ${port}`);
    }
    console.log(
      command === 'drain'
        ? 'Draining: the jobs that are running finish, and no new one starts. `minitart resume` undoes it.'
        : 'Resumed.',
    );
    return 0;
  }

  if (command === 'upgrade') {
    const install = installKind(fileURLToPath(import.meta.url));
    // How minitart is kept running here, and with which flags: the service's own, not this
    // command's defaults.
    const own = ownPlist();
    const brewService = BREW_SERVICE_LABELS.some(
      (label) =>
        spawnSync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${label}`]).status === 0,
    );
    const service = own !== null ? 'own' : brewService ? 'brew' : 'none';
    const flags = own !== null ? serviceArgs(own) : [];
    const servicePort = Number(flags[flags.indexOf('--port') + 1]);
    const running = new Running(
      flags.includes('--port') && Number.isInteger(servicePort) ? servicePort : port,
    );
    if (values.now) {
      console.log('Not waiting for running jobs: they fail on GitHub and can be re-run.');
      // Still drained: no job starts on a half-done upgrade, and the restart is this command's.
      await running.drainNow({ patient: service !== 'none' });
    } else if (
      await running.drained((line) => console.log(line), { patient: service !== 'none' })
    ) {
      console.log('No job is running.');
    } else {
      console.log('No minitart is answering, so there is nothing to wait for.');
    }
    const steps = upgradeSteps(install, {
      node: process.execPath,
      service,
      serviceArgs: flags,
      // The menu bar app is in Homebrew's Caskroom when it was installed with it (D26).
      app: install.kind === 'brew' && existsSync(`${install.prefix}/Caskroom/minitart-app`),
    });
    for (const step of steps) {
      console.log(`${step.what}: ${step.command.join(' ')}`);
      const status = runAttached(step.command);
      if (status === 0) continue;
      if (step.optional) {
        console.log(`  (${status === null ? 'not found' : `exit ${status}`}; carrying on)`);
        continue;
      }
      // minitart is still draining, on purpose: nothing new starts on a half-done upgrade.
      throw new Error(
        `That step failed (${status === null ? 'the program was not found' : `exit ${status}`}). Put it right and run \`minitart upgrade\` again, or \`minitart resume\` to start jobs again without it.`,
      );
    }
    if (service === 'none') {
      console.log(
        'minitart is not run as a service here. If it is running, stop it where it runs. Then start it again: `minitart start`.',
      );
    }
    return 0;
  }

  if (command === 'image' && rest[0] === 'build') {
    const pool = rest[1];
    if (pool !== 'linux' && pool !== 'macos')
      throw new Error('Say which: minitart image build linux, or macos');
    const home = new Home();
    const settings = loadSettings(home);
    const missing = network === 'softnet' ? firewallMissing() : null;
    if (missing !== null) {
      // The build boots a VM that runs the upstream image and the install script.
      console.warn(
        `minitart: the firewall rule is not installed, so the VM that builds the image can reach what this Mac serves to every network. \`${missing}\` installs it.`,
      );
    }
    await awakeWhile(() =>
      buildKind(home, settings, pool, {
        ...(typeof values.from === 'string' ? { from: values.from } : {}),
        network,
        print: (line) => console.log(line),
      }),
    );
    return 0;
  }

  if (command === 'selftest') {
    const settings = loadSettings(new Home());
    const results = await selftest({
      tart: new TartCli(),
      image: settings.linux.image,
      network,
      // Read before the selftest VM boots: what is there now is other VMs' networks.
      host: {
        addresses: hostAddresses(),
        bridges: otherVmNetworks(),
        gateway: await defaultGateway(),
        listening: await listening(),
      },
      print: (line) => console.log(line),
    });
    const want = { reachable: 'reachable', blocked: 'blocked', closed: 'dropped: a timeout' };
    for (const result of results) {
      const verdict = result.ok ? '  ok ' : ' FAIL';
      console.log(`${verdict} ${result.what}: ${result.saw} (should be ${want[result.expect]})`);
    }
    const gateway = results.filter((result) => result.expect === 'closed');
    if (gateway.some((result) => reached(result.saw))) {
      console.log(
        "An answer from the VM's gateway usually means the firewall rule is not installed (`minitart doctor --fix` installs it), not loaded (firewall/install.sh run again, or a restart of the Mac, loads it), or that so many VMs are running that this one's interface is past bridge131, which the rule does not name.",
      );
    }
    if (gateway.some((result) => result.saw === 'open')) {
      console.log(
        "A port open at the VM's gateway is a service on this Mac that listens on every network: a job can talk to it. Turn that service off, or have it listen on 127.0.0.1.",
      );
    }
    const ok = results.every((result) => result.ok);
    console.log(
      ok
        ? 'A job can reach the internet, but not your network or this Mac.'
        : 'A job can reach more than the internet. Do not run jobs until this passes.',
    );
    return ok ? 0 : 1;
  }

  if (command === 'service' && rest[0] === 'install') {
    const home = new Home();
    const args = ['--port', String(port)];
    if (network === 'shared') args.push('--unsafe-shared-network');
    const path = await installOwnService(home, args);
    console.log(`Installed ${path}. minitart now starts at login.`);
    console.log(`Its log: ${home.path('logs', 'manager.log')}`);
    return 0;
  }

  if (command === 'service' && rest[0] === 'uninstall') {
    await uninstallService();
    console.log(`Removed ${LABEL}.`);
    return 0;
  }

  console.error(USAGE);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`minitart: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
