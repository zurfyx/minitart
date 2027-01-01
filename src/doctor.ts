// The checks behind `minitart doctor` and the dashboard's health line: is this Mac set up
// the way the security model assumes (docs/security.md)?

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGES, type Pool, type Settings } from './settings.ts';
import type { TailnetName } from './tailnet.ts';
import type { Network } from './tart.ts';
import { atLeast, deadlineClause, SOON_MS, type Deadline } from './runner-deadline.ts';
import { lasting } from './upgrade.ts';
import { DEVELOPMENT } from './version.ts';

export interface Check {
  id: string;
  ok: boolean;
  title: string;
  detail: string;
  /** What to run or do when the check fails. */
  fix: string | null;
  /** Advice: worth doing, and `doctor` still passes without it. */
  optional?: boolean;
  /**
   * The same fix as commands to run as root, one argument list each, for `doctor --fix`.
   * Only fixes that are a command and nothing else have one.
   */
  sudo?: string[][];
  /**
   * A fix that is commands to run as the owner, in order, for `doctor --fix`: installing a
   * tool that is missing. One that `mayFail` (a Homebrew too old to know the command) does
   * not stop the rest.
   */
  commands?: { argv: string[]; mayFail?: boolean }[];
  /**
   * The minitart command that does it for the owner: START on a Mac that was never set up,
   * REPAIR where something broke since. The menu bar app reads it too.
   */
  by?: string;
}

/** What sets a Mac up the first time (D37). */
export const START = 'minitart start';
/** What puts right a Mac that was set up. */
export const REPAIR = 'minitart doctor --fix';

/**
 * Installing Tart or Softnet from their tap. Homebrew refuses a formula from a tap it has
 * not been told to trust, so that is said first, for these two formulae and no others. And
 * Softnet is pinned, so that only `minitart upgrade` replaces its binary.
 */
function brewInstall(formula: 'tart' | 'softnet'): { argv: string[]; mayFail?: boolean }[] {
  return [
    {
      argv: ['brew', 'trust', '--formula', 'openai/tools/tart', 'openai/tools/softnet'],
      mayFail: true,
    },
    { argv: ['brew', 'install', `openai/tools/${formula}`] },
    { argv: ['brew', 'pin', 'softnet'], mayFail: true },
  ];
}

/** Older versions have bugs minitart would hit: leaked sockets and a spinning `exec -i`. */
export const MIN_TART = '2.42.0';
/**
 * Older versions drop packets. Since 0.24 Softnet also answers a VM's DHCP itself, so DHCP
 * never reaches the Mac: the firewall rules let DNS alone through, and the ones from before
 * that let DHCP in too are no worse (D21). Do not lower this below 0.24.
 */
export const MIN_SOFTNET = '0.24.1';
const MIN_FREE_DISK_GB = 30;
/** The version of the rules firewall/install.sh writes. A change to the rules changes it. */
const FIREWALL_RULES = 2;
/** The first line firewall/install.sh writes. */
export const FIREWALL_VERSION = `minitart firewall v${FIREWALL_RULES}`;
/**
 * The oldest rules that still close this Mac to its VMs. All that v1 lets in beyond v2 is DHCP,
 * and nothing asks the Mac for that from behind a Softnet of MIN_SOFTNET or later, which
 * answers it itself (D21). So `runChecks` does not count v1 beside a Softnet known to be older,
 * and the network's own check stops every VM there too.
 */
const OLDEST_FIREWALL_RULES = 1;

/** The version of the rules a file holds, from its first line; null when it does not say. */
export function firewallVersion(rules: string | null): number | null {
  const version = /^# minitart firewall v(\d+)\./.exec(rules ?? '')?.[1];
  return version === undefined ? null : Number(version);
}

/** Whether these rules close this Mac to its VMs. A newer minitart's do. */
function firewallCloses(firewall: { rules: string | null; daemon: boolean }): boolean {
  const version = firewallVersion(firewall.rules);
  return firewall.daemon && version !== null && version >= OLDEST_FIREWALL_RULES;
}

const FIREWALL_SCRIPT = lasting(fileURLToPath(new URL('../firewall/install.sh', import.meta.url)));

export { atLeast };

export interface Softnet {
  path: string;
  uid: number;
  mode: number;
  pinned?: boolean;
}

export interface DoctorInput {
  network: Network;
  settings: Settings;
  /**
   * The minitart that runs here: its process number when it is this one, 'another' when one
   * answers, 'older' when that is a version before this one. Absent when none does, or nobody
   * looked.
   */
  manager?: number | 'another' | 'older';
  /** Names of the VMs and images Tart has, or `null` when Tart could not be asked. */
  images: ReadonlySet<string> | null;
  hasApp: boolean;
  /**
   * The kinds no image was ever built for, by minitart's own record. Absent when that is not
   * known: an image that is missing is then taken for one that is gone.
   */
  neverBuilt?: ReadonlySet<Pool>;
  /** Runs a command and resolves with its output, or `null` when it fails. */
  run?: (command: string, args: string[]) => Promise<string | null>;
  /** Whether a program of this name is on the PATH. */
  tartInstalled?: (name: string) => boolean;
  /**
   * The Softnet binary's real path, owner and mode, and whether Homebrew has it pinned (absent
   * when it did not install it), or `null` when it is not installed.
   */
  softnet?: () => Softnet | null;
  /**
   * Whether minitart's service here runs on the shared network, whatever this command was told:
   * `minitart upgrade` runs `doctor --fix` with no flags.
   */
  sharedService?: boolean;
  /** Whether the rules that close this Mac to its VMs are installed, and at which version. */
  firewall?: () => { rules: string | null; daemon: boolean };
  /**
   * The runner version in each kind's image, GitHub's newest, and when GitHub stops giving
   * the runner each kind's VMs run jobs, where known (runner-deadline.ts).
   */
  runners?: {
    have: Partial<Record<Pool, string>>;
    latest: string | null;
    deadlines?: Partial<Record<Pool, Deadline>>;
  };
  /** The time the dates are told against. */
  now?: number;
  /** The version running, and the newest one released, where known. */
  versions?: { running: string; latest: string | null };
  /** Free space on the disk that holds the VMs, in GB. */
  freeDiskGb?: number | null;
  /** The tailnet names Tailscale forwards to the dashboard. */
  tailnet?: readonly TailnetName[];
  /**
   * Whether minitart came from Homebrew: then `minitart upgrade` is the way to a newer Tart or
   * Softnet, since it drains first and puts Softnet's pin and permission back.
   */
  fromBrew?: boolean;
}

/**
 * The runner a kind's VMs run, when there is something to say of it: the image's, or the
 * newer one minitart keeps and sends in (D32). GitHub stops giving an old runner jobs
 * (runner-deadline.ts): with a date, the check says it, and from a week before, or once
 * past, it is no longer only advice. Kept up to date, there is nothing to say; a rebuilt
 * image fixes it when minitart cannot get the newest runner.
 */
export function runnerCheck(
  pool: Pool,
  runners: DoctorInput['runners'],
  now: number,
): Check | null {
  const have = runners?.have[pool];
  if (have === undefined) return null;
  const latest = runners?.latest ?? null;
  const deadline = runners?.deadlines?.[pool];
  const title = pool === 'linux' ? 'Linux runner' : 'macOS runner';
  const fix = `minitart image build ${pool}`;
  if (deadline !== undefined && deadline.version === have && deadline.at !== null) {
    const at = deadline.at;
    return {
      id: `runner-${pool}`,
      ok: false,
      ...(at - now > SOON_MS ? { optional: true } : {}),
      title,
      detail: `${deadlineClause({ ...deadline, at }, now)}: rebuild the image`,
      fix,
    };
  }
  if (latest === null || atLeast(have, latest)) return null;
  return {
    id: `runner-${pool}`,
    ok: false,
    optional: true,
    title,
    detail:
      deadline?.exact === true
        ? `VMs run runner ${have}; ${latest} is out. GitHub has set no date to stop it yet`
        : `VMs run runner ${have}; ${latest} is out. GitHub stops giving old runners jobs`,
    fix,
  };
}

/** Softnet creates a network interface, which takes root: the binary must be setuid root. */
export function softnetIsSetuidRoot(file: { uid: number; mode: number }): boolean {
  return file.uid === 0 && (file.mode & 0o4000) !== 0;
}

/** macOS's `pmset -g` prints ` sleep  0` when the Mac never sleeps on its own. */
export function neverSleeps(pmset: string): boolean {
  return /^\s*sleep\s+0\b/m.test(pmset);
}

/**
 * The processes `caffeinate -i` holds this Mac awake for, as `pmset -g assertions` lists them:
 * each hold on a line of its own, and on those under it whom it is for.
 */
export function heldAwakeFor(assertions: string): number[] {
  const pids: number[] = [];
  let hold = false;
  for (const line of assertions.split('\n')) {
    if (/^\s*pid \d+\(/.test(line)) {
      hold = /\(caffeinate\):.* PreventUserIdleSystemSleep /.test(line);
    }
    const pid = /^\s*Created for PID: (\d+)\b/.exec(line)?.[1];
    if (hold && pid !== undefined) pids.push(Number(pid));
  }
  return pids;
}

/** Whether this Mac stays awake for its jobs, from what macOS says now (D40). */
async function sleepCheck(
  input: DoctorInput,
  pmset: string,
  run: (command: string, args: string[]) => Promise<string | null>,
): Promise<Check> {
  const say = (detail: string, fix: string | null, more: Partial<Check>): Check => ({
    id: 'sleep',
    ok: false,
    title: 'Sleep',
    detail,
    fix,
    ...more,
  });
  if (neverSleeps(pmset)) return say('This Mac never sleeps by itself', null, { ok: true });
  if (!input.settings.keepAwake) {
    return say(
      'This Mac may sleep between jobs, and jobs then wait until it wakes',
      'To keep it awake all the time, turn on Keep this Mac awake in Settings, on the dashboard',
      { optional: true },
    );
  }
  // macOS is asked first: a minitart may listen where nobody looked.
  const held = heldAwakeFor((await run('pmset', ['-g', 'assertions'])) ?? '');
  let own = held.includes(Number(input.manager));
  if (typeof input.manager !== 'number') {
    for (const pid of held) {
      const command = await run('ps', ['-o', 'command=', '-p', String(pid)]);
      own ||= /main\.ts\b.*\bstart\b/.test(command ?? '');
    }
  }
  if (!own && (input.manager === undefined || input.manager === 'older')) {
    const then = input.manager === 'older' ? 'restarts' : 'runs';
    return say(`This Mac may sleep until minitart ${then}: it then keeps it awake`, null, {
      optional: true,
    });
  }
  if (!own) {
    return say(
      'This Mac may sleep, and a sleeping Mac runs no jobs: minitart does not keep it awake',
      'Activity, on the Health view of the dashboard, says why. minitart tries again each minute',
      {},
    );
  }
  return say('minitart keeps this Mac awake', null, { ok: true });
}

export async function runChecks(input: DoctorInput): Promise<Check[]> {
  const run = input.run ?? runCommand;
  const checks: Check[] = [];

  const version = (await run('tart', ['--version']))?.trim() ?? null;
  const tartOk = version !== null && atLeast(version, MIN_TART);
  checks.push({
    id: 'tart',
    ok: tartOk,
    title: 'Tart',
    detail:
      version === null
        ? 'Tart is not installed'
        : tartOk
          ? `Tart ${version}`
          : `Tart ${version} is older than ${MIN_TART}, which fixed bugs minitart would hit`,
    fix:
      version === null
        ? 'brew install openai/tools/tart'
        : tartOk
          ? null
          : input.fromBrew
            ? 'minitart upgrade'
            : 'brew upgrade openai/tools/tart',
    // Tart brings Softnet with it: it is one of Tart's own dependencies. Only a Tart that
    // is not there is installed: one that is there and did not answer is left alone.
    ...(version === null && !(input.tartInstalled ?? onPath)('tart')
      ? { commands: brewInstall('tart') }
      : {}),
  });

  let softnetTooOld = false;
  if (input.network === 'shared') {
    checks.push({
      id: 'network',
      ok: false,
      title: 'Network',
      detail: 'Started with --unsafe-shared-network: jobs can reach your LAN',
      fix: 'Restart minitart without --unsafe-shared-network',
    });
  } else {
    const softnet = (input.softnet ?? findSoftnet)();
    const setuid = softnet !== null && softnetIsSetuidRoot(softnet);
    const softnetVersion = softnet === null ? null : await run('softnet', ['--version']);
    const current = softnetVersion === null || atLeast(softnetVersion, MIN_SOFTNET);
    softnetTooOld = !current;
    checks.push({
      id: 'network',
      ok: setuid && current,
      title: 'Network',
      detail:
        softnet === null
          ? 'Softnet is not installed, so no VM can start'
          : !current
            ? `Softnet is older than ${MIN_SOFTNET}, which drops packets`
            : setuid
              ? 'Softnet: jobs reach the internet and nothing private'
              : 'Softnet cannot run as root yet, so no VM can start',
      fix:
        softnet === null
          ? 'brew install openai/tools/softnet'
          : !current
            ? input.fromBrew
              ? 'minitart upgrade'
              : // Pinned when doctor --fix installed it (D16), and a pinned formula is not
                // upgraded; doctor --fix then gives the new binary its permission back.
                'brew unpin softnet; brew upgrade openai/tools/softnet; brew pin softnet'
            : setuid
              ? null
              : `sudo chown root ${softnet.path} && sudo chmod u+s ${softnet.path}`,
      ...(softnet === null ? { commands: brewInstall('softnet') } : {}),
      ...(softnet !== null && current && !setuid
        ? {
            sudo: [
              ['chown', 'root', softnet.path],
              ['chmod', 'u+s', softnet.path],
            ],
          }
        : {}),
    });
    // The pin is what keeps a plain `brew upgrade` off the binary that has the permission. Not
    // for one too old: a pin would keep it so.
    if (current && softnet?.pinned === false) {
      checks.push({
        id: 'softnet-pin',
        ok: false,
        optional: true,
        title: 'Softnet pin',
        detail:
          'Softnet is not pinned: a `brew upgrade` that replaces it stops new jobs until `minitart doctor --fix`',
        fix: 'brew pin softnet',
        commands: [{ argv: ['brew', 'pin', 'softnet'] }],
      });
    }
  }

  // A VM can always reach the Mac at its own gateway, where macOS answers its DNS. The
  // firewall rules are what close the rest of the Mac to it (D21).
  const firewall = (input.firewall ?? readFirewall)();
  const rules = firewallVersion(firewall.rules) ?? 0;
  const closed = firewallCloses(firewall) && (rules >= FIREWALL_RULES || !softnetTooOld);
  const install = { fix: `sudo sh ${FIREWALL_SCRIPT}`, sudo: [['sh', FIREWALL_SCRIPT]] };
  checks.push({
    id: 'firewall',
    ok: closed,
    title: 'Firewall',
    detail: closed
      ? rules === FIREWALL_RULES
        ? 'A VM reaches this Mac for DNS only'
        : rules < FIREWALL_RULES
          ? 'A VM reaches this Mac for DHCP and DNS only'
          : "A newer minitart's rules keep VMs off this Mac"
      : firewall.rules === null
        ? 'A job can reach what this Mac serves to every network (AirPlay, Handoff, sharing)'
        : 'The firewall rules are from an older minitart, or are not loaded at boot',
    ...(closed ? { fix: null } : install),
  });
  // Advice, as those rules close the Mac too. Not on the shared network, where it is the Mac
  // that answers a VM's DHCP.
  const shared = input.network === 'shared' || input.sharedService === true;
  if (closed && rules < FIREWALL_RULES && !shared) {
    checks.push({
      id: 'firewall-rules',
      ok: false,
      optional: true,
      title: 'Firewall rule',
      detail:
        "A newer firewall rule is out: it lets a VM reach this Mac for DNS only. Your own VMs on macOS's shared network are expected to get no address behind it",
      ...install,
    });
  }

  for (const pool of ['linux', 'macos'] as const satisfies readonly Pool[]) {
    const name = input.settings[pool].image;
    const off = input.settings[pool].max === 0;
    const present = input.images?.has(name) ?? false;
    // The setup builds the Linux image. The macOS one is a long download, for macOS jobs alone:
    // until there is one (`withQueue`), not having built it is no fault. One that is gone is, and
    // so is one the owner named that is not there.
    const later =
      pool === 'macos' &&
      !present &&
      !off &&
      name === IMAGES[pool] &&
      input.neverBuilt?.has(pool) === true;
    checks.push({
      id: `image-${pool}`,
      ok: present || off,
      ...(later ? { optional: true } : {}),
      title: pool === 'linux' ? 'Linux image' : 'macOS image',
      detail: off
        ? 'Turned off'
        : present
          ? name
          : later
            ? 'Not built: only macOS jobs need it'
            : `${name} has not been built`,
      fix: present || off ? null : `minitart image build ${pool}`,
    });
    const runner = runnerCheck(pool, input.runners, input.now ?? Date.now());
    if (present && !off && runner !== null) checks.push(runner);
  }

  checks.push({
    id: 'github',
    ok: input.hasApp,
    title: 'GitHub App',
    detail: input.hasApp ? 'Connected' : 'Not created yet',
    fix: input.hasApp ? null : 'Open the dashboard on this Mac and create the GitHub App',
  });

  const pmset = await run('pmset', ['-g']);
  if (pmset !== null) checks.push(await sleepCheck(input, pmset, run));

  // Tart runs VMs from a logged-in session, so after a restart nothing runs until someone
  // logs in. Automatic login fixes that and needs FileVault off: the owner's trade to make.
  const autoLogin = await run('defaults', [
    'read',
    '/Library/Preferences/com.apple.loginwindow',
    'autoLoginUser',
  ]);
  if (pmset !== null) {
    const fileVault = /FileVault is On/.test((await run('fdesetup', ['status'])) ?? '');
    checks.push({
      id: 'login',
      ok: autoLogin !== null,
      optional: true,
      title: 'Restart',
      detail:
        autoLogin !== null
          ? 'This Mac logs in by itself after a restart'
          : 'After a restart, no job runs until you log in',
      fix:
        autoLogin !== null
          ? null
          : fileVault
            ? 'Automatic login needs FileVault off. Leaving it on is a fair choice: log in after a restart'
            : 'System Settings, Users & Groups: Automatically log in as',
    });
  }

  for (const name of input.tailnet ?? []) {
    const why = {
      // A page with no login, that changes settings, on the internet.
      funnel: `Tailscale Funnel publishes ${name.host} to the internet, so the dashboard does not answer to it`,
      'plain-http': `${name.host} is plain HTTP, so the dashboard does not answer to it`,
      'raw-tcp': `Tailscale forwards bare TCP (${name.host}) to the dashboard, which no name check can guard`,
    };
    checks.push({
      id: `tailnet-${name.host}`,
      ok: name.refused === null,
      title: 'Tailnet',
      detail:
        name.refused === null
          ? `The dashboard is at ${name.origin} for your tailnet`
          : why[name.refused],
      fix: name.fix,
    });
  }

  // A newer minitart is advice, never a failure: this one works.
  const { running, latest } = input.versions ?? { running: DEVELOPMENT, latest: null };
  if (running !== DEVELOPMENT && latest !== null && !atLeast(running, latest)) {
    checks.push({
      id: 'version',
      ok: false,
      optional: true,
      title: 'Version',
      detail: `minitart ${latest} is out; this is ${running}`,
      fix: 'minitart upgrade',
    });
  }

  const free = input.freeDiskGb === undefined ? freeDiskGb() : input.freeDiskGb;
  if (free !== null) {
    checks.push({
      id: 'disk',
      ok: free >= MIN_FREE_DISK_GB,
      title: 'Disk',
      detail: `${Math.round(free)} GB free`,
      fix: free >= MIN_FREE_DISK_GB ? null : 'Free some space: tart prune, or delete old images',
    });
  }
  // The firewall's daemon outlasts upgrades. A first setup adds it only once Tart and Softnet are
  // in order (first-start.ts), and only once its rules are loaded: with none, no setup was ever
  // finished.
  const by = firewall.daemon ? REPAIR : START;
  for (const check of checks) {
    if (check.ok || check.optional) continue;
    const does = check.sudo !== undefined || check.commands !== undefined;
    if (does || (by === START && check.id === 'image-linux')) check.by = by;
  }
  return checks;
}

function freeDiskGb(): number | null {
  try {
    const stats = statfsSync(process.env['TART_HOME'] ?? homedir());
    return (stats.bavail * stats.bsize) / 1024 ** 3;
  } catch {
    return null;
  }
}

function readFirewall(): { rules: string | null; daemon: boolean } {
  let rules: string | null = null;
  try {
    rules = readFileSync('/etc/pf.anchors/minitart', 'utf8');
  } catch {
    // Not installed.
  }
  return { rules, daemon: existsSync('/Library/LaunchDaemons/sh.rovira.minitart.firewall.plist') };
}

function runCommand(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });
}

function onPath(name: string): boolean {
  return (process.env['PATH'] ?? '').split(delimiter).some((dir) => existsSync(join(dir, name)));
}

/** The checks as they stand while jobs of these kinds wait: an image one waits for is needed. */
export function withQueue(checks: Check[], queued: ReadonlySet<Pool>): Check[] {
  if (!queued.has('macos')) return checks;
  return checks.map((check) => {
    if (check.id !== 'image-macos' || check.ok || !check.optional) return check;
    return { ...check, optional: false, detail: 'Not built, and a macOS job waits for it' };
  });
}

/** A check for each label that jobs wait for and no minitart runner has. */
export function labelChecks(
  jobs: readonly { label: string; name: string; repo: string }[],
): Check[] {
  const byLabel = Map.groupBy(jobs, (job) => job.label.toLowerCase());
  return [...byLabel.values()].map((waiting) => {
    const [first] = waiting as [(typeof jobs)[number], ...(typeof jobs)[number][]];
    const more = waiting.length - 1;
    const kind = /mac|ios|xcode/i.test(first.label) ? 'macos' : 'linux';
    return {
      id: `label-${first.label.toLowerCase()}`,
      ok: false,
      title: 'Unknown label',
      detail: `${first.name} in ${first.repo}${more ? ` and ${more} more` : ''} ${more ? 'wait' : 'waits'} for ${first.label}, a label minitart does not have. In the workflow, use one it has:`,
      fix: `runs-on: minitart-${kind}`,
    };
  });
}

/**
 * Why no VM may be started, from the checks: `null` when the Mac is set up to isolate one.
 * A VM that would not be isolated is not started at all (D04, D21); the owner who asked for
 * the unsafe network has said they know.
 */
export function blockedBy(checks: readonly Check[], network: Network): string | null {
  if (network === 'shared') return null;
  for (const id of ['network', 'firewall']) {
    const found = checks.find((c) => c.id === id);
    // Not knowing is not the same as being closed.
    if (found === undefined) return 'This Mac has not been checked yet';
    if (found.ok) continue;
    if (found.by === START) {
      return `This Mac is not set up yet (${found.title}). Run in Terminal: ${START}`;
    }
    // `doctor --fix` when it can do it; the command itself when it cannot.
    return `${found.title}: ${found.detail}. Run: ${found.by ?? found.fix ?? REPAIR}`;
  }
  return null;
}

/**
 * What installs the firewall rule, or null when its files are in place: for commands that boot
 * a VM by themselves.
 */
export function firewallMissing(firewall = readFirewall()): string | null {
  if (firewallCloses(firewall)) return null;
  return firewall.daemon ? REPAIR : START;
}

/** Whether the Mac is set up: what is only advice does not count against it. */
export function allPass(checks: readonly Check[]): boolean {
  return checks.every((check) => check.ok || check.optional);
}

/**
 * The checks as `doctor --fix` acts on them. Without a terminal nobody can type the password (a
 * script, an upgrade run by one): there, a fix that is only advice stays a note, and `sudo` is
 * not asked for it.
 */
export function fixable(checks: readonly Check[], terminal: boolean): Check[] {
  return checks.map((check) => {
    const asked = { ...check };
    if (check.optional && !terminal) delete asked.sudo;
    return asked;
  });
}

/** What `doctor --fix` says as it does what is only advice: nothing was broken. */
const ADVISED: Readonly<Record<string, string>> = {
  'firewall-rules': 'Updating the firewall rule',
  'softnet-pin': 'Pinning Softnet',
};

/** How `minitart start` has `applyFixes` run: only what was agreed to, in its own words. */
export interface ApplyOptions {
  /** Given the checks as they are now, too. */
  allowed?: (check: Check, kind: 'commands' | 'sudo', checks: readonly Check[]) => boolean;
  announce?: (check: Check, kind: 'commands' | 'sudo') => string;
  /** A command that needed root failed, whatever the check says after it. */
  failed?: (check: Check) => void;
}

/**
 * `doctor --fix`, and the setup of `minitart start`: installs what is missing, then runs the fixes that need root, checking
 * again after each so that a fix one check's commands already made is not made twice.
 * `run` runs a command with the terminal attached and resolves with its exit code, or
 * `null` when the program itself was not found.
 */
export async function applyFixes(
  check: () => Promise<Check[]>,
  run: (argv: string[]) => number | null,
  print: (line: string) => void,
  options: ApplyOptions = {},
): Promise<Check[]> {
  const announce =
    options.announce ??
    ((check: Check) =>
      `${check.optional ? (ADVISED[check.id] ?? check.title) : `Fixing ${check.title}`}: ${check.detail}`);
  let checks = await check();
  const attempt = (argv: string[]): boolean => {
    print(`  ${argv.join(' ')}`);
    const status = run(argv);
    if (status === null) print(`  ${argv[0]} was not found on this Mac`);
    return status === 0;
  };
  const tried = new Set<string>();
  const next = (kind: 'commands' | 'sudo') =>
    checks.find(
      (c) =>
        !c.ok &&
        c[kind] !== undefined &&
        !tried.has(`${kind} ${c.id}`) &&
        (options.allowed?.(c, kind, checks) ?? true),
    );

  // What is missing is installed first: the checks that follow are about what it brought.
  for (let broken = next('commands'); broken; broken = next('commands')) {
    tried.add(`commands ${broken.id}`);
    print(announce(broken, 'commands'));
    for (const { argv, mayFail } of broken.commands ?? []) {
      if (!attempt(argv) && !mayFail) break;
    }
    checks = await check();
  }
  // Then what needs root; sudo asks for the password itself.
  for (let broken = next('sudo'); broken; broken = next('sudo')) {
    tried.add(`sudo ${broken.id}`);
    print(announce(broken, 'sudo'));
    for (const argv of broken.sudo ?? []) {
      if (!attempt(['sudo', ...argv])) {
        options.failed?.(broken);
        break;
      }
    }
    checks = await check();
  }
  return checks;
}

/** Whether Homebrew keeps the Softnet at `path` from being upgraded; absent when not its own. */
export function softnetPin(path: string): { pinned?: boolean } {
  const prefix = /^(.*)\/Cellar\/softnet\//.exec(path)?.[1];
  if (prefix === undefined) return {};
  // Homebrew's record of a pin is a link of the formula's name.
  const link = lstatSync(`${prefix}/var/homebrew/pinned/softnet`, { throwIfNoEntry: false });
  return { pinned: link !== undefined };
}

function findSoftnet(): Softnet | null {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    try {
      const path = realpathSync(join(dir, 'softnet'));
      const stat = statSync(path);
      return { path, uid: stat.uid, mode: stat.mode, ...softnetPin(path) };
    } catch {
      // Not in this directory.
    }
  }
  return null;
}
