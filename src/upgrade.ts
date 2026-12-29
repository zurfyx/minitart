// `minitart upgrade`: a new minitart without losing a job, and with the Mac's password asked
// for once, at the moment it is needed (D16).
//
// The order matters. Jobs finish first (drain). Then the software changes. Then whatever the
// change undid as root is put back (`doctor --fix`: a new Softnet binary has lost its
// permission). Then minitart starts again.

import type { Pool } from './settings.ts';

/** How this copy of minitart got onto the Mac. */
export type Install =
  | { kind: 'brew'; prefix: string }
  /** A checkout of the source, run where it stands. */
  | { kind: 'git'; root: string };

/** Where `main.ts` lives says which: Homebrew keeps it under a `Cellar/minitart` folder. */
export function installKind(mainPath: string): Install {
  const cellar = /^(.*)\/Cellar\/minitart\/[^/]+\/libexec\/src\/main\.ts$/.exec(mainPath);
  if (cellar?.[1] !== undefined) return { kind: 'brew', prefix: cellar[1] };
  return { kind: 'git', root: mainPath.replace(/\/src\/main\.ts$/, '') };
}

/**
 * The path to one of minitart's files that an upgrade leaves right: Homebrew's folder for a
 * version is deleted with it, and its `opt/minitart` link leads to the one in place.
 */
export function lasting(path: string): string {
  return path.replace(/\/Cellar\/minitart\/[^/]+\//, '/opt/minitart/');
}

export interface Step {
  what: string;
  command: string[];
  /**
   * A step whose failure does not stop the upgrade: a formula that is not pinned or not
   * installed, and doctor, which also fails for things an upgrade has nothing to do with.
   */
  optional?: boolean;
}

/**
 * How the minitart that runs on this Mac is kept running: the LaunchAgent that
 * `minitart service install` wrote, Homebrew's service, or neither (someone started it in a
 * terminal, and will start it again themselves).
 */
export type Service = 'own' | 'brew' | 'none';

/**
 * What Homebrew calls its service for minitart in launchd. It has used both prefixes; which
 * one depends on the Homebrew that started the service.
 */
export const BREW_SERVICE_LABELS = ['sh.brew.minitart', 'homebrew.mxcl.minitart'];

/** The flags a LaunchAgent written by `service install` starts minitart with. */
export function serviceArgs(plist: string): string[] {
  const strings = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1] ?? '');
  const start = strings.indexOf('start');
  if (start === -1) return [];
  const args: string[] = [];
  for (const value of strings.slice(start + 1)) {
    // The arguments end where the next key's values begin; flags and their numbers only.
    if (!/^(--[a-z-]+|\d+)$/.test(value)) break;
    args.push(value);
  }
  return args;
}

/** The commands of an upgrade, after the drain. */
export function upgradeSteps(
  install: Install,
  options: {
    node: string;
    service: Service;
    serviceArgs: readonly string[];
    /** Whether the menu bar app's cask is installed (D26): upgraded with the rest when it is. */
    app?: boolean;
  },
): Step[] {
  const restart = (minitart: string[], brew?: string): Step[] => {
    if (options.service === 'own') {
      return [
        {
          what: 'Starting minitart again',
          command: [...minitart, 'service', 'install', ...options.serviceArgs],
        },
      ];
    }
    if (options.service === 'brew' && brew !== undefined) {
      return [
        {
          what: 'Starting minitart again',
          command: [brew, 'services', 'restart', 'zurfyx/tap/minitart'],
        },
      ];
    }
    // Nothing keeps it running, so nothing is started behind the owner's back.
    return [];
  };
  // The new doctor, not this one: it knows what the new version needs. It comes before the
  // restart, since a minitart restarted before Softnet has its permission back starts no VM;
  // and it never stops the upgrade, since it also fails for things that have nothing to do
  // with one (a full disk), and those must not leave minitart stopped.
  const doctor = (minitart: string[]): Step => ({
    what: 'Putting right what needs the password',
    command: [...minitart, 'doctor', '--fix'],
    optional: true,
  });

  if (install.kind === 'git') {
    const minitart = [options.node, `${install.root}/src/main.ts`];
    return [
      { what: 'Getting the new source', command: ['git', '-C', install.root, 'pull', '--ff-only'] },
      doctor(minitart),
      ...restart(minitart),
    ];
  }
  const brew = `${install.prefix}/bin/brew`;
  const minitart = [`${install.prefix}/bin/minitart`];
  return [
    { what: 'Asking Homebrew what is new', command: [brew, 'update', '--quiet'] },
    { what: 'Upgrading minitart', command: [brew, 'upgrade', 'zurfyx/tap/minitart'] },
    // Tart and Softnet change with it, and are put right with it. Softnet is kept pinned, so
    // that only this command replaces its binary, which costs it its permission. Tart depends
    // on Softnet, and Homebrew will not upgrade it while a newer Softnet is pinned, so Softnet
    // is unpinned and upgraded first. Each on its own line: one that is not installed fails
    // alone.
    { what: 'Unpinning Softnet', command: [brew, 'unpin', 'softnet'], optional: true },
    {
      what: 'Upgrading Softnet',
      command: [brew, 'upgrade', 'openai/tools/softnet'],
      optional: true,
    },
    { what: 'Upgrading Tart', command: [brew, 'upgrade', 'openai/tools/tart'], optional: true },
    { what: 'Pinning Softnet', command: [brew, 'pin', 'softnet'], optional: true },
    ...(options.app
      ? [
          {
            what: 'Upgrading the menu bar app',
            command: [brew, 'upgrade', '--cask', 'zurfyx/tap/minitart-app'],
            optional: true,
          },
        ]
      : []),
    doctor(minitart),
    ...restart(minitart, brew),
  ];
}

type Sleep = (ms: number) => Promise<unknown>;
const pause: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How often a minitart that a service keeps is asked, two seconds apart, before it is given up on. */
const PATIENT_TRIES = 30;

/** Talks to the minitart that is running on this Mac, if one is. */
export class Running {
  readonly #origin: string;

  constructor(port: number) {
    this.#origin = `http://127.0.0.1:${port}`;
  }

  /** How many VMs it has and whether it updates an image, or `null` when nothing answers. */
  async busy(): Promise<{ vms: number; updating: boolean } | null> {
    try {
      const response = await fetch(`${this.#origin}/api/state`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return null;
      const { vms, built } = (await response.json()) as {
        vms: unknown[];
        built?: Record<string, { update?: { phase?: unknown } | null }> | null;
      };
      const updating = Object.values(built ?? {}).some((image) => image.update?.phase != null);
      return { vms: vms.length, updating };
    } catch {
      return null;
    }
  }

  /** The kinds its jobs wait for a VM of: none when nothing answers. */
  async queued(): Promise<Set<Pool>> {
    try {
      const response = await fetch(`${this.#origin}/api/state`, {
        signal: AbortSignal.timeout(5000),
      });
      const { queued } = (await response.json()) as { queued: { pool?: unknown }[] };
      return new Set(
        (['linux', 'macos'] as const).filter((pool) => queued.some((job) => job.pool === pool)),
      );
    } catch {
      return new Set();
    }
  }

  /** Drains or resumes, saying who asks: the command line, or an upgrade (D30). */
  async drain(draining: boolean, by: 'cli' | 'upgrade' = 'cli'): Promise<boolean> {
    try {
      const response = await fetch(`${this.#origin}/api/drain`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: this.#origin },
        body: JSON.stringify({ draining, by }),
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Asks for the upgrade's drain, and does not wait for it: `upgrade --now`. Where a service
   * keeps minitart (`patient`), one that does not answer may be restarting (D36), so it is
   * asked for a minute.
   */
  async drainNow(options: { patient?: boolean; sleep?: Sleep } = {}): Promise<boolean> {
    for (let left = options.patient ? PATIENT_TRIES : 1; ;) {
      if (await this.drain(true, 'upgrade')) return true;
      if (--left === 0) return false;
      await (options.sleep ?? pause)(2000);
    }
  }

  /** Drains, and resolves once no VM is left and no image is being updated. `false` when no minitart is running. */
  async drained(
    print: (line: string) => void,
    options: { patient?: boolean; sleep?: Sleep } = {},
  ): Promise<boolean> {
    const sleep = options.sleep ?? pause;
    let said = '';
    let silent = 0;
    let answered = false;
    for (;;) {
      // Asked every time: a minitart that restarted meanwhile came back undrained.
      const asked = await this.drain(true, 'upgrade');
      answered ||= asked;
      const busy = asked ? await this.busy() : null;
      if (busy?.vms === 0 && !busy.updating) return true;
      if (busy === null) {
        // One answer missed is not a minitart that has gone: its jobs may still be running.
        if (options.patient && silent === 2) print('minitart does not answer: trying for a minute');
        if (++silent >= (options.patient ? PATIENT_TRIES : answered ? 3 : 1)) return false;
        await sleep(2000);
        continue;
      }
      silent = 0;
      const { vms } = busy;
      const waiting =
        vms > 0
          ? `Waiting for ${vms} VM${vms === 1 ? '' : 's'} to finish its job`
          : 'Waiting for an image to be updated. The dashboard can stop that, in Settings';
      if (waiting !== said) print(waiting);
      said = waiting;
      await sleep(5000);
    }
  }
}
