// `minitart start` typed in a terminal (D37): sets this Mac up when it is not, after one
// question, then hands minitart to the service that keeps it running and shows the dashboard.
// The service runs the very same `minitart start`, with no terminal, and never comes here.

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { atLeast, blockedBy, START, type ApplyOptions, type Check } from './doctor.ts';
import { serviceArgs, type Install, type Service } from './upgrade.ts';
import { DEVELOPMENT } from './version.ts';

/**
 * Whether a person typed this in a terminal and can answer a question. A pipe, a file, a CI
 * job and launchd are not that: launchd is told by being the parent, whatever else it gave.
 */
export function typedInTerminal(
  given: { stdin: boolean; stdout: boolean; parent: number; env: NodeJS.ProcessEnv } = {
    stdin: process.stdin.isTTY === true,
    stdout: process.stdout.isTTY === true,
    parent: process.ppid,
    env: process.env,
  },
): boolean {
  if (given.parent === 1) return false;
  if (!['', '0', 'false'].includes(given.env['CI'] ?? '')) return false;
  return given.stdin && given.stdout;
}

/** One change the setup makes to the Mac, as it is said before it is made. */
export interface Change {
  /** The check that passes once it is made. */
  id: 'tart' | 'network' | 'firewall';
  /** What `applyFixes` may run for it: nothing that is not here is run. */
  runs: ('commands' | 'sudo')[];
  what: string;
}

const canRun = (check: Check | undefined, kind: 'commands' | 'sudo') =>
  check !== undefined && !check.ok && check[kind] !== undefined;

/**
 * What setting this Mac up changes, from its checks. Installing Tart or Softnet leaves a
 * Softnet that cannot run as root yet, which only shows afterwards: it is said now.
 */
export function changes(checks: readonly Check[]): Change[] {
  const of = (id: string) => checks.find((check) => check.id === id);
  const tart = canRun(of('tart'), 'commands');
  const softnet = canRun(of('network'), 'commands');
  const found: Change[] = [];
  if (tart || softnet) {
    const names = [
      ...(tart ? ['Tart, which runs the VMs'] : []),
      ...(softnet ? ['Softnet, which keeps them off your network'] : []),
    ].join(', and ');
    found.push({
      id: tart ? 'tart' : 'network',
      runs: ['commands'],
      what: `Install ${names}. Homebrew is told to trust Tart's and Softnet's formulae, from openai/tools, and to pin Softnet.`,
    });
  }
  if (tart || softnet || canRun(of('network'), 'sudo')) {
    found.push({
      id: 'network',
      runs: tart || softnet ? ['commands', 'sudo'] : ['sudo'],
      what: "Let Softnet run as root. It needs that to make a VM's network.",
    });
  }
  if (canRun(of('firewall'), 'sudo')) {
    found.push({
      id: 'firewall',
      runs: ['sudo'],
      what: "Add a firewall rule, loaded each time the Mac starts. It keeps jobs off what this Mac itself serves. VMs of your own on macOS's shared network may get no address behind it.",
    });
  }
  return found;
}

/** What is said as each fix is run, in place of doctor's "Fixing". */
function doing(check: Check, kind: 'commands' | 'sudo', both: boolean): string {
  if (kind === 'commands') {
    if (check.id === 'tart') return both ? 'Installing Tart and Softnet' : 'Installing Tart';
    return 'Installing Softnet';
  }
  if (check.id === 'network') return 'Letting Softnet run as root';
  return 'Adding the firewall rule';
}

/** What answers on a port of this Mac. */
export type Answer = 'nothing' | 'another program' | Found;

/** A minitart that answers, and what the owner may have to know of it. */
export interface Found {
  /** Whether the GitHub App exists. */
  connected: boolean;
  /** Older versions do not say which they are. */
  version: string | null;
  draining: boolean;
  /** The version it is about to restart as by itself (D36). */
  restartsAs: string | null;
  /** Started with --unsafe-shared-network. */
  unsafe: boolean;
}

export async function whatAnswers(port: number, fetchImpl = fetch): Promise<Answer> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/state`, {
      signal: AbortSignal.timeout(5000),
    });
    const state = (await response.json()) as Record<string, unknown>;
    if (!Array.isArray(state['vms']) || !Array.isArray(state['repos'])) return 'another program';
    // The demo is a page to look at: it runs no jobs, and stands in for no minitart.
    if (state['madeUp'] === true) return 'another program';
    return {
      connected: state['app'] !== null && state['app'] !== undefined,
      version: typeof state['version'] === 'string' ? state['version'] : null,
      draining: state['draining'] === true,
      restartsAs: typeof state['restartsAs'] === 'string' ? state['restartsAs'] : null,
      unsafe: state['network'] === 'shared',
    };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    return cause === 'ECONNREFUSED' ? 'nothing' : 'another program';
  }
}

/**
 * What `doctor`, in version `version`, knows of the minitart that answers. An older one keeps no Mac
 * awake: `minitart upgrade` restarts it as this version, after its `doctor --fix`.
 */
export function managerThere(answer: Answer, version: string): { manager?: 'another' | 'older' } {
  if (typeof answer !== 'object') return {};
  const older =
    version !== DEVELOPMENT && (answer.version === null || !atLeast(answer.version, version));
  return { manager: older ? 'older' : 'another' };
}

export interface FirstStartDeps {
  install: Install;
  /** This minitart's. */
  version: string;
  /** The port to use, whether the owner named it, and the one minitart has when nobody does. */
  port: number;
  portAsked: boolean;
  defaultPort: number;
  /** Whether minitart's files or Tart's are somewhere Homebrew's service would not look. */
  elsewhere: boolean;
  /** Whether this Mac is to stay awake between jobs too (D40). */
  keepAwake: boolean;
  /** The port the last minitart listened on, if known. */
  lastPort: number | null;
  /** The LaunchAgent of `minitart service install`, when there is one. */
  ownPlist: string | null;
  /** Makes this the one setup under way: false when another window has one. */
  claim: () => boolean;
  /** Which service launchd has loaded for minitart. */
  loaded: () => Service;
  /** Where a service writes. */
  log: (service: Service) => string;
  check: () => Promise<Check[]>;
  applyFixes: (options: ApplyOptions) => Promise<Check[]>;
  buildLinux: () => Promise<void>;
  /** Runs a command with the terminal attached: its exit code, or null when not found. */
  run: (argv: string[]) => number | null;
  /** `minitart service install`. */
  installOwn: (args: string[]) => Promise<unknown>;
  answers: (port: number) => Promise<Answer>;
  ask: (question: string) => Promise<boolean>;
  /** Opens a page in the browser of this Mac, or null when nobody is at it (SSH). */
  open: ((url: string) => boolean) | null;
  print: (line: string) => void;
  sleep: (ms: number) => Promise<unknown>;
}

const AGAIN = `Run \`${START}\` again to carry on: what is done is not done again.`;
const address = (port: number) => `http://127.0.0.1:${port}`;

const portOf = (plist: string | null): number | null => {
  if (plist === null) return null;
  const args = serviceArgs(plist);
  const port = Number(args[args.indexOf('--port') + 1]);
  return args.includes('--port') && Number.isInteger(port) ? port : null;
};

type Where = Pick<
  FirstStartDeps,
  'port' | 'defaultPort' | 'lastPort' | 'ownPlist' | 'loaded' | 'answers' | 'sleep' | 'print'
>;

/** The minitart that answers now, on any port this Mac's may have. */
async function answering(deps: Where): Promise<({ port: number } & Found) | null> {
  const ports = new Set(
    [deps.port, deps.lastPort, portOf(deps.ownPlist), deps.defaultPort].filter(
      (port) => port !== null,
    ),
  );
  for (const port of ports) {
    const answer = await deps.answers(port);
    if (typeof answer === 'object') return { port, ...answer };
  }
  return null;
}

/**
 * The minitart that is running on this Mac, wherever it listens: two would delete each
 * other's VMs. One whose service is loaded may be starting, and is waited for.
 */
export async function findRunning(
  deps: Where,
): Promise<({ port: number } & Found) | { silent: Service } | null> {
  const now = await answering(deps);
  if (now !== null) return now;
  const service = deps.loaded();
  if (service === 'none') return null;
  deps.print('minitart is starting.');
  const port = service === 'own' ? (portOf(deps.ownPlist) ?? deps.defaultPort) : deps.defaultPort;
  const answer = await waitFor(port, deps);
  return answer === null ? { silent: service } : { port, ...answer };
}

/** The service that suits this Mac, and the port it is to have. */
function service(deps: FirstStartDeps): { own: boolean; port: number } {
  // Homebrew's takes no flags: a port, or a folder, of the owner's own needs minitart's.
  const own =
    deps.ownPlist !== null ||
    deps.install.kind !== 'brew' ||
    deps.port !== deps.defaultPort ||
    deps.elsewhere;
  return { own, port: deps.portAsked ? deps.port : (portOf(deps.ownPlist) ?? deps.port) };
}

/** Waits a minute for minitart to answer. */
async function waitFor(
  port: number,
  deps: Pick<FirstStartDeps, 'answers' | 'sleep'>,
): Promise<Found | null> {
  for (let left = 60; left > 0; left--) {
    const answer = await deps.answers(port);
    if (typeof answer === 'object') return answer;
    await deps.sleep(1000);
  }
  return null;
}

/** A paragraph on lines a terminal of 80 columns holds, the ones after the first indented. */
function folded(text: string, indent: number): string {
  const lines = [''];
  for (const word of text.split(' ')) {
    const line = lines.at(-1) ?? '';
    if (line.length + word.length + 1 > 78 - indent) lines.push(word);
    else lines[lines.length - 1] = line === '' ? word : `${line} ${word}`;
  }
  return lines.map((line, index) => ' '.repeat(index === 0 ? 2 : indent) + line).join('\n');
}

/** Sets the Mac up, once the owner agreed. Null when minitart is not to be started. */
async function setUp(deps: FirstStartDeps, before: Check[]): Promise<Check[] | null> {
  const { print } = deps;
  const wanted = changes(before);
  // What a command of the setup cannot put right (a Softnet that is too old) comes first.
  const network = before.find((check) => check.id === 'network');
  if (network && !network.ok && !network.commands && !network.sudo) {
    print(`${network.title}: ${network.detail}.`);
    print(`Run: ${network.fix}`);
    print(`Then run \`${START}\` again.`);
    return null;
  }
  if (wanted.length === 0) return before;

  const image = before.some((check) => check.id === 'image-linux' && !check.ok);
  print('This Mac needs setting up first. minitart will:');
  print('');
  wanted.forEach((change, index) => print(folded(`${index + 1}. ${change.what}`, 5)));
  print('');
  print(
    image
      ? 'Then it builds the image for Linux jobs, from Ubuntu (a 3 GB download), and\nruns in the background, now and from every login.'
      : 'Then it runs in the background, now and from every login.',
  );
  print(
    deps.keepAwake
      ? 'It keeps this Mac awake while it runs, so that it can take a job at any time.\nSettings, on the dashboard, changes that.'
      : 'It keeps this Mac awake only while jobs run: jobs wait while it sleeps.\nSettings, on the dashboard, changes that.',
  );
  print("Each command is shown as it runs. You are asked for this Mac's password once.");
  print('');
  if (!(await deps.ask('Go ahead? [y/N] '))) {
    print('');
    const running = await answering(deps);
    print(
      running === null
        ? 'Nothing was changed, and minitart was not started.'
        : `Nothing was changed. The minitart that is running stays: ${address(running.port)}`,
    );
    print('Without this, no job runs: minitart starts no VM until its network is closed.');
    print(`To set the Mac up later, run \`${START}\` again.`);
    return null;
  }

  const failed = new Set<string>();
  const after = await deps.applyFixes({
    // Only what was agreed to: a check that starts failing meanwhile is not a yes to it. And in
    // order: a step that failed ends it there, with no password asked for what comes after.
    allowed: (check, kind, now) => {
      const at = wanted.findIndex((change) => change.id === check.id && change.runs.includes(kind));
      const earlier = wanted.slice(0, at).filter((change) => change.id !== check.id);
      return (
        at !== -1 &&
        earlier.every(({ id }) => now.some((one) => one.id === id && one.ok && !failed.has(id)))
      );
    },
    announce: (check, kind) => `\n${doing(check, kind, canRun(network, 'commands'))}`,
    // A check can pass on what a failed command left behind: the command is believed.
    failed: (check) => failed.add(check.id),
  });
  print('');
  const left = after.filter(
    (check) => (!check.ok || failed.has(check.id)) && wanted.some(({ id }) => id === check.id),
  );
  for (const check of left) {
    print(`Not done yet. ${check.title}: ${check.ok ? 'its command failed' : check.detail}.`);
  }
  if (left.length > 0) {
    print(`minitart was not started, and no VM runs until this is done. ${AGAIN}`);
    return null;
  }
  return after;
}

/** The whole of it. Resolves with the exit code. */
export async function firstStart(deps: FirstStartDeps): Promise<number> {
  const { print } = deps;
  if (!deps.claim()) {
    print(`\`${START}\` is already at work in another window. Carry on there.`);
    return 1;
  }
  let checks = await deps.check();
  const fresh = changes(checks).length > 0;
  const ready = await setUp(deps, checks);
  if (ready === null) return 1;
  checks = ready;
  const failing = (id: string) => checks.find((check) => check.id === id && !check.ok);

  // Building an image boots a VM: never before the network is closed.
  const blocked = blockedBy(checks, 'softnet');
  if (blocked !== null) {
    print(blocked);
    return 1;
  }
  for (const id of ['tart', 'disk']) {
    const check = failing(id);
    if (check) print(`Note: ${check.title}: ${check.detail}. ${check.fix ?? ''}`.trimEnd());
  }
  if (failing('image-linux')) {
    print('Building the image for Linux jobs. The first time, it downloads Ubuntu: 3 GB.');
    try {
      await deps.buildLinux();
    } catch (error) {
      print(`The Linux image was not built: ${(error as Error).message}`);
      print(`minitart was not started. ${AGAIN}`);
      return 1;
    }
    print('');
  }

  const show = (port: number, connected: boolean) => {
    print(`The dashboard: ${address(port)}`);
    if (connected) return;
    if (deps.open?.(address(port))) print('It is open in your browser. Connect GitHub there next.');
    else print('Open it in a browser on this Mac, and connect GitHub there next.');
  };
  const silent = (service: Service): number => {
    print(`minitart does not answer yet. Its log says why: ${deps.log(service)}`);
    print(`Run \`${START}\` again to look again.`);
    return 1;
  };
  const macos = () => {
    if (!failing('image-macos')) return;
    print('For macOS jobs, build their image too. It has Xcode, and downloads about 70 GB:');
    print('  minitart image build macos');
  };

  const running = await findRunning(deps);
  if (running !== null) {
    if ('silent' in running) return silent(running.silent);
    print('minitart is already running.');
    if (running.unsafe) {
      print('It was started with --unsafe-shared-network, so jobs can reach your network.');
      print(`To close it, end it: Ctrl-C in its window, or \`minitart service uninstall\`.`);
      print(`Then run \`${START}\` again.`);
    } else if (fresh) print('It sees that this Mac is set up within a minute.');
    if (running.restartsAs !== null) {
      print(`It restarts by itself as ${running.restartsAs} once its jobs end.`);
    } else {
      if (running.version !== null && running.version !== deps.version) {
        print(`It is minitart ${running.version}, and ${deps.version} is installed.`);
        print(`If it runs in a window, stop it there and run \`${START}\` again.`);
      }
      // Not how to end the drain: it may be an upgrade's, under way in another window.
      if (running.draining) print('It is draining: no new job starts.');
    }
    show(running.port, running.connected);
    if (fresh) macos();
    return 0;
  }

  const { own, port } = service(deps);
  if ((await deps.answers(port)) !== 'nothing') {
    print(
      `Port ${port} is taken, by another program or minitart's demo. Stop it, or choose another:`,
    );
    print(`  ${START} --port <n>`);
    return 1;
  }
  print('Starting minitart in the background.');
  if (own) {
    // Never with --unsafe-shared-network, even when the last one had it: it was not asked for.
    try {
      await deps.installOwn(['--port', String(port)]);
    } catch (error) {
      print(`It did not start: ${(error as Error).message}`);
      print(AGAIN);
      return 1;
    }
  } else if (deps.run(['brew', 'services', 'start', 'zurfyx/tap/minitart']) !== 0) {
    print(`Homebrew did not start it. ${AGAIN}`);
    return 1;
  }
  const up = await waitFor(port, deps);
  if (up === null) return silent(own ? 'own' : 'brew');
  print('');
  print('minitart is running. It keeps running when you close this window, and starts at login.');
  show(port, up.connected);
  if (fresh || !up.connected) macos();
  return 0;
}

/** Whether process `pid` is a `minitart start`. Not being able to tell counts as yes. */
function startRuns(pid: number): boolean {
  return runs(pid, /main\.ts\b.*\bstart\b/);
}

function runs(pid: number, command: RegExp): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    // Gone, or another user's.
    return false;
  }
  // The number may be another program's by now.
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return ps.error !== undefined || command.test(ps.stdout);
}

/** Whether process `pid` is a minitart that can be building an image, from either side. */
export function buildRuns(pid: number): boolean {
  return runs(pid, /main\.ts\b.*\b(start|image build)\b/);
}

/**
 * Takes the file at `path` for this process, until it gives it back with what is returned: two
 * setups at once would delete each other's image. Null when a `minitart start` that is still
 * running has it; one left by a process that has ended is taken over.
 */
export function claim(
  path: string,
  running: (pid: number) => boolean = startRuns,
): (() => void) | null {
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Left by one that was killed: taken over.
    let pid = '';
    try {
      pid = readFileSync(path, 'utf8').trim();
    } catch {
      // Its owner has just ended, and taken it away.
    }
    if (/^\d+$/.test(pid) && running(Number(pid))) return null;
    rmSync(path, { force: true });
  }
  return null;
}

/** Asks for a yes or a no on the terminal. Anything but a yes, the end of input too, is no. */
export function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    // Not readline's own editing, so that Ctrl-C stays the terminal's.
    const lines = createInterface({ input: process.stdin, terminal: false });
    let answer = '';
    lines.once('line', (line) => {
      answer = line.trim().toLowerCase();
      lines.close();
    });
    lines.once('close', () => resolve(answer === 'y' || answer === 'yes'));
    process.stdout.write(question);
  });
}

/** What a terminal would act on rather than show. */
// eslint-disable-next-line no-control-regex
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x1f\x7f-\x9f]/g;

/**
 * A long step on the terminal: its parts, a line each, and under them the last line of what it
 * prints, written over by the next. What it printed is shown when it fails.
 */
export class Progress {
  readonly #write: (text: string) => void;
  readonly #width: () => number;
  #last: string[] = [];

  constructor(
    write: (text: string) => void = (text) => void process.stdout.write(text),
    width: () => number = () => process.stdout.columns || 80,
  ) {
    this.#write = write;
    this.#width = width;
  }

  step(line: string): void {
    // What fails is the step under way: a download's percentages before it say nothing of why.
    this.#last = [];
    this.#write(`\r\x1b[K  ${line.replace(CONTROL, '')}\n`);
  }

  /** A line a VM printed: shown as text, whatever is in it. */
  detail(line: string): void {
    const text = line.replace(CONTROL, '').trim();
    if (text === '') return;
    this.#last = [...this.#last, text].slice(-15);
    this.#write(`\r\x1b[K    ${text.slice(0, Math.max(0, this.#width() - 6))}`);
  }

  end(failed: boolean): void {
    this.#write('\r\x1b[K');
    if (failed) for (const line of this.#last) this.#write(`    ${line}\n`);
  }
}
