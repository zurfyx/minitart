// Keeping this Mac awake (D40): a sleeping Mac runs no jobs. Always while minitart runs, or only
// while there is a job's work to do, as the setting says. macOS's own `caffeinate` holds it, as a
// child of this process. That takes no password and changes no
// setting of the Mac's, and macOS lets go by itself once minitart ends, however it ends.

import { spawn, type ChildProcess } from 'node:child_process';

/** Whether `pmset -g batt` lists a battery of the Mac's own. An UPS is listed too, by its name. */
export function hasBattery(batt: string | null): boolean {
  return /^\s*-InternalBattery/m.test(batt ?? '');
}

/** macOS asked to stay awake: until `end`, or until it ends by itself. */
export interface Hold {
  /** Settles once it is asked, or could not be. */
  asked: Promise<unknown>;
  /** Settles once it is over, with why. */
  over: Promise<string>;
  end: () => void;
}

/** Long enough that one that fails at once costs nothing. */
const AGAIN_MS = 60_000;

/**
 * `-i` keeps the Mac from sleeping because nobody uses it, and from nothing else: a closed lid, the
 * Apple menu and a low battery still put it to sleep. `-w` ends it with this process, also when
 * that is killed.
 */
export function caffeinate(
  pid = process.pid,
  run: (program: string, args: string[], options: { stdio: 'ignore' }) => ChildProcess = spawn,
): Hold {
  let child: ChildProcess;
  try {
    child = run('/usr/bin/caffeinate', ['-i', '-w', String(pid)], { stdio: 'ignore' });
  } catch (error) {
    // A Mac out of memory throws here: one that ended, like any other.
    const over = Promise.resolve((error as Error).message);
    return { asked: over, over, end: () => {} };
  }
  // It is no reason for this process to go on.
  child.unref();
  const over = new Promise<string>((resolve) => {
    child.once('error', (error) => resolve(error.message));
    child.once('exit', (code, signal) => resolve(`it ended (${signal ?? `code ${code}`})`));
  });
  const asked = new Promise((resolve) => child.once('spawn', resolve));
  return { asked: Promise.race([asked, over]), over, end: () => child.kill() };
}

/** Holds this Mac awake while `work` runs: what its owner asked for is not left half done. */
export async function awakeWhile<T>(work: () => Promise<T>, hold = () => caffeinate()): Promise<T> {
  const held = hold();
  try {
    return await work();
  } finally {
    held.end();
  }
}

/** What the Mac is held awake for. */
type Reason = 'always' | 'jobs' | 'build';

/** One hold, for as long as there is any reason for it. */
export class Awake {
  readonly #hold: () => Hold;
  readonly #warn: (text: string) => void;
  readonly #changed: () => void;
  readonly #againMs: number;
  readonly #reasons = new Set<Reason>();
  #held: Hold | null = null;
  #again: NodeJS.Timeout | null = null;
  #jobsEnd: NodeJS.Timeout | null = null;
  #warned = false;
  #left = false;

  constructor(deps: {
    hold?: () => Hold;
    warn: (text: string) => void;
    /** It was lost, or came back, by itself. */
    changed?: () => void;
    againMs?: number;
  }) {
    this.#hold = deps.hold ?? (() => caffeinate());
    this.#warn = deps.warn;
    this.#changed = deps.changed ?? (() => {});
    this.#againMs = deps.againMs ?? AGAIN_MS;
  }

  /** Says whether there is this reason to stay awake. Resolves once macOS has been told. */
  async need(reason: Reason, wanted: boolean): Promise<void> {
    if (this.#left) return;
    if (wanted) this.#reasons.add(reason);
    else this.#reasons.delete(reason);
    if (this.#reasons.size > 0) {
      if (this.#held === null && this.#again === null) this.#start();
      return void (await this.#held?.asked);
    }
    this.#warned = false;
    if (this.#again !== null) clearTimeout(this.#again);
    this.#again = null;
    const held = this.#held;
    this.#held = null;
    held?.end();
    await held?.over;
  }

  /**
   * Whether there is a job's work to do, said as often as anybody likes. Once there is none, the
   * hold stays for `waitMs`: a workflow's next job is only seen when GitHub is next asked.
   */
  jobs(working: boolean, waitMs: number): void {
    if (working) {
      if (this.#jobsEnd !== null) clearTimeout(this.#jobsEnd);
      this.#jobsEnd = null;
      if (!this.#reasons.has('jobs')) void this.need('jobs', true);
    } else if (this.#reasons.has('jobs') && this.#jobsEnd === null) {
      this.#jobsEnd = setTimeout(() => {
        this.#jobsEnd = null;
        void this.need('jobs', false);
      }, waitMs);
      this.#jobsEnd.unref();
    }
  }

  /** Stays awake while an image is built, but for what the build does in `waiting`. */
  async during<T>(
    build: (waiting: (wait: () => Promise<void>) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const waiting = async (wait: () => Promise<void>) => {
      void this.need('build', false);
      try {
        await wait();
      } finally {
        void this.need('build', true);
      }
    };
    void this.need('build', true);
    try {
      return await build(waiting);
    } finally {
      void this.need('build', false);
    }
  }

  /** Leaves the hold to end with this process, which is ending: nothing is said or tried again. */
  leave(): void {
    this.#left = true;
    if (this.#again !== null) clearTimeout(this.#again);
    this.#again = null;
    this.#held = null;
  }

  #start(): void {
    this.#again = null;
    const hold = this.#hold();
    this.#held = hold;
    void hold.over.then((why) => {
      // Let go on purpose, or asked for again since.
      if (this.#held !== hold) return;
      this.#held = null;
      if (!this.#warned) {
        this.#warned = true;
        this.#warn(`This Mac may sleep: caffeinate does not keep it awake (${why}). Trying again`);
        this.#changed();
      }
      this.#again = setTimeout(() => {
        this.#start();
        void this.#held?.asked.then(() => this.#changed());
      }, this.#againMs);
      this.#again.unref();
    });
  }
}
