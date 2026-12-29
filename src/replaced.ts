// A plain `brew upgrade` puts a new minitart in place of the one that is running, deletes the
// old one's files, and leaves its process as it was (D36). This finds out, lets the running
// jobs finish, and ends minitart so that Homebrew's service starts the new one. Where nothing
// would start it again, or the owner said otherwise, it only says so.

import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { Check } from './doctor.ts';
import type { MinitartEvent } from './history.ts';
import type { Manager } from './manager.ts';
import { BREW_SERVICE_LABELS } from './upgrade.ts';
import { DEVELOPMENT, readVersion } from './version.ts';

/** The minitart that Homebrew has on this Mac now, which may not be the one that is running. */
export interface Installed {
  /** Its version, or null when that cannot be read: Homebrew is in the middle of changing it. */
  version: () => string | null;
  /** Whether it starts, and says it is `version`. */
  starts: (version: string) => Promise<boolean>;
  /** Whether ending this process has it started. */
  restarts: boolean;
}

/**
 * Homebrew's `opt/minitart` is a link it moves to a version once that version is wholly in
 * place, and what its service starts: so what is read through it is what would run next.
 */
export function brewInstalled(prefix: string, restarts: boolean): Installed {
  const opt = `${prefix}/opt/minitart`;
  return {
    version: () => {
      const version = readVersion(pathToFileURL(`${opt}/libexec/VERSION`));
      return version === DEVELOPMENT ? null : version;
    },
    // `--version` loads every module of minitart, with the Node it would run on.
    starts: (version) =>
      new Promise((resolve) => {
        execFile(`${opt}/bin/minitart`, ['--version'], { timeout: 30_000 }, (error, stdout) =>
          resolve(!error && stdout.trim() === `minitart ${version}`),
        );
      }),
    restarts,
  };
}

/**
 * Whether Homebrew's service runs this process, and so starts minitart again when it ends.
 * launchd names the service in the environment, which a program started from it would inherit:
 * only launchd's own child has process 1 as its parent.
 */
export function underBrewService(env = process.env, parent = process.ppid): boolean {
  return parent === 1 && BREW_SERVICE_LABELS.includes(env['XPC_SERVICE_NAME'] ?? '');
}

export interface ReplacedDeps {
  running: string;
  installed: Installed;
  manager: Pick<Manager, 'drain' | 'setDraining' | 'vmCount'>;
  /** What the last run of minitart ended with, if known: `Manager.stop` writes it. */
  lastStop: MinitartEvent | null;
  /** Whether an image is being updated, which a restart would end. */
  building: () => boolean;
  /** Ends minitart, for `version` to be started. */
  restart: (version: string) => void;
}

export class Replaced {
  readonly #deps: ReplacedDeps;
  /** The other version found in place by the last check. */
  #seen: string | null = null;
  /** The version minitart drained for. */
  #drainedFor: string | null = null;
  /** A version not to restart into by itself: tried already, or the owner resumed instead. */
  #leave: string | null = null;
  #said: { version: string; how: 'restarting' | 'held' | 'broken' | 'by hand' } | null = null;
  #checking = false;

  constructor(deps: ReplacedDeps) {
    this.#deps = deps;
    // The last run ended for this version, and yet here is another: a second try would end the
    // same way, over and over.
    const { reason, version } = deps.lastStop?.detail ?? {};
    if (reason === 'replaced' && typeof version === 'string') this.#leave = version;
  }

  /** Looks at what is installed, and does what it calls for. Called every half a minute. */
  async check(): Promise<void> {
    if (this.#checking) return;
    this.#checking = true;
    try {
      await this.#check();
    } finally {
      this.#checking = false;
    }
  }

  async #check(): Promise<void> {
    const { running, installed, manager, restart } = this.#deps;
    const version = installed.version();
    if (version === null || version === running) {
      this.#seen = null;
      this.#standDown();
      this.#said = null;
      return;
    }
    // Twice in a row, so that an upgrade that has only begun gets to end.
    if (version !== this.#seen) {
      this.#seen = version;
      return;
    }
    // The owner resumed what this drained: they want this minitart to go on.
    const byHand = () => {
      if (this.#drainedFor === version && manager.drain === null) this.#leave = version;
      return !installed.restarts || this.#leave === version;
    };
    // A drain somebody else asked for is theirs: a restart would end it, and `minitart
    // upgrade` restarts minitart itself, once Softnet has its permission back.
    const held = () => {
      if (manager.drain === null || manager.drain.by === 'replaced') return false;
      this.#drainedFor = null;
      this.#said = { version, how: 'held' };
      return true;
    };
    if (byHand()) {
      // Whether it starts was asked once, and nothing more is to be done.
      if (this.#said?.version === version && this.#said.how === 'by hand') return;
    } else if (held()) return;
    if (!(await installed.starts(version))) {
      this.#standDown();
      this.#said = { version, how: 'broken' };
      return;
    }
    // Asked again: the owner, or an upgrade, may have come in meanwhile.
    if (byHand()) {
      this.#standDown();
      this.#said = { version, how: 'by hand' };
      return;
    }
    if (held()) return;
    this.#said = { version, how: 'restarting' };
    this.#drainedFor = version;
    if (manager.drain === null) manager.setDraining(true, 'replaced');
    if (manager.vmCount === 0 && !this.#deps.building()) restart(version);
  }

  /** Ends the drain this began, when there is no longer anything to restart into. */
  #standDown(): void {
    // Already ended, and not by this: the owner resumed, and is not drained again for it.
    if (this.#drainedFor !== null && this.#deps.manager.drain === null) {
      this.#leave = this.#drainedFor;
    }
    this.#drainedFor = null;
    if (this.#deps.manager.drain?.by === 'replaced') {
      this.#deps.manager.setDraining(false, 'replaced');
    }
  }

  /** How things stand now: a drain can end, or change hands, between two checks. */
  get #how() {
    const { drain } = this.#deps.manager;
    if (this.#said?.how !== 'restarting' || drain?.by === 'replaced') return this.#said?.how;
    return drain === null ? 'by hand' : 'held';
  }

  /** The version minitart is about to restart as, for the headline. */
  get restartsAs(): string | null {
    return this.#how === 'restarting' ? (this.#said?.version ?? null) : null;
  }

  /** The checks as Health shows them, with what this found. */
  health(checks: Check[]): Check[] {
    const how = this.#how;
    if (this.#said === null || how === undefined) return checks;
    const { version } = this.#said;
    const both = `minitart ${version} is installed, and ${this.#deps.running} is still running`;
    const say = {
      restarting: { detail: `${both}. It restarts when the running jobs end`, fix: null },
      held: { detail: `${both}. It does not restart while it is drained`, fix: null },
      broken: {
        detail: `minitart ${version} is installed and does not start, so ${this.#deps.running} is still running`,
        fix: 'brew reinstall zurfyx/tap/minitart',
      },
      'by hand': { detail: both, fix: 'minitart upgrade' },
    }[how];
    return [
      // Said in place of "a newer minitart is out": it is out, and here.
      ...checks.filter((check) => check.id !== 'version'),
      {
        id: 'replaced',
        ok: false,
        title: 'Version',
        ...say,
        ...(say.fix === null ? { optional: true } : {}),
      },
    ];
  }
}
