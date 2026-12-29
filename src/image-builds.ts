// An image updated from the dashboard (D38): one at a time, beside the jobs. It is the build
// `minitart image build` runs, with where it is, a way to stop it, and its turn among the
// VMs: it waits for a slot and for memory as a job does.

import type { Phase } from './image.ts';
import type { Manager } from './manager.ts';
import type { Pool } from './settings.ts';

/** What a build is given by this, and tells it. */
export interface BuildHooks {
  /** Aborted when the owner stops the build, or minitart ends. */
  signal: AbortSignal;
  phase: (phase: Phase) => void;
  print: (line: string) => void;
  /** Settles once there is room for the build's VM. */
  room: () => Promise<void>;
}

/** An update as the dashboard shows it: where it is, or how the last one failed. */
export type UpdateView = { phase: Phase; percent: number | null } | { failed: string };

export interface ImageBuildsDeps {
  /** Builds the kind's image from the one it was built from before, and puts it in place. */
  build: (pool: Pool, hooks: BuildHooks) => Promise<void>;
  /** The manager, which is made with this and so comes after it: the jobs' VMs are its own. */
  manager: () => Pick<Manager, 'drain' | 'fits' | 'say' | 'touch'>;
  /** Why no VM may start now, or null (D04, D21). */
  blocked?: () => string | null;
  /** How long between two looks for room. */
  waitMs?: number;
}

/** How long a VM just started is taken to have none of its memory yet. */
const STARTS_MS = 2 * 60_000;

const NAME: Record<Pool, string> = { linux: 'Linux', macos: 'macOS' };

interface Running {
  pool: Pool;
  phase: Phase;
  percent: number | null;
  /** When its VM was started, or null while it has none. */
  vmAt: number | null;
  abort: AbortController;
  ended: Promise<void>;
}

export class ImageBuilds {
  readonly #deps: ImageBuildsDeps;
  #running: Running | null = null;
  readonly #failed = new Map<Pool, { why: string; at: number }>();

  constructor(deps: ImageBuildsDeps) {
    this.#deps = deps;
  }

  /** Begins an update. Returns why it does not, or null once it has begun. */
  start(pool: Pool): string | null {
    if (this.#running) return `The ${NAME[this.#running.pool]} image is being updated`;
    const blocked = this.#deps.blocked?.() ?? null;
    if (blocked !== null) return blocked;
    // What drains is about to restart, or is kept quiet on purpose.
    if (this.#deps.manager().drain) return 'minitart is draining: resume it first';
    const abort = new AbortController();
    const running: Running = {
      pool,
      phase: 'downloading',
      percent: null,
      vmAt: null,
      abort,
      ended: Promise.resolve(),
    };
    this.#running = running;
    this.#failed.delete(pool);
    this.#deps.manager().say('info', `Updating the ${NAME[pool]} image`);
    running.ended = this.#run(running);
    this.#deps.manager().touch();
    return null;
  }

  async #run(running: Running): Promise<void> {
    const { pool, abort } = running;
    try {
      await this.#deps.build(pool, {
        signal: abort.signal,
        phase: (phase) => {
          running.phase = phase;
          running.percent = null;
          running.vmAt = phase === 'building' || phase === 'checking' ? Date.now() : null;
          this.#deps.manager().touch();
        },
        print: (line) => {
          const percent = /^\s*(\d{1,3})%\s*$/.exec(line)?.[1];
          if (percent === undefined || running.phase !== 'downloading') return;
          running.percent = Math.min(100, Number(percent));
          this.#deps.manager().touch();
        },
        room: () => this.#room(pool, abort.signal),
      });
      this.#deps
        .manager()
        .say('info', `The ${NAME[pool]} image is updated: the next job starts from it`);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (abort.signal.aborted) {
        this.#deps.manager().say('info', `The update of the ${NAME[pool]} image was stopped`);
      } else {
        this.#failed.set(pool, { why: why.slice(0, 300), at: Date.now() });
        this.#deps.manager().say('warn', `The ${NAME[pool]} image was not updated: ${why}`);
      }
    } finally {
      this.#running = null;
      this.#deps.manager().touch();
    }
  }

  async #room(pool: Pool, signal: AbortSignal): Promise<void> {
    while (!this.#deps.manager().fits(pool)) {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, this.#deps.waitMs ?? 1000));
    }
    signal.throwIfAborted();
  }

  /** Stops the kind's update, if one runs. The image jobs use stays. */
  stop(pool: Pool): boolean {
    if (this.#running?.pool !== pool) return false;
    this.#running.abort.abort(new Error('stopped'));
    return true;
  }

  /** Stops whatever runs, and waits until its VM is gone. */
  async end(): Promise<void> {
    this.#running?.abort.abort(new Error('minitart ended'));
    await this.#running?.ended;
  }

  /** `builtAt`: when the kind's image was built, which a failure before it is no news of. */
  view(pool: Pool, builtAt: number | null = null): UpdateView | null {
    if (this.#running?.pool === pool) {
      return { phase: this.#running.phase, percent: this.#running.percent };
    }
    const failed = this.#failed.get(pool);
    return !failed || (builtAt !== null && builtAt >= failed.at) ? null : { failed: failed.why };
  }

  /** Whether an update runs: minitart does not restart by itself under it (D36). */
  get busy(): boolean {
    return this.#running !== null;
  }

  /** The VM the update has, or waits to have, for the manager to leave it its room. */
  get vm(): { pool: Pool; starts: boolean; waits: boolean } | null {
    if (this.#running === null || this.#running.phase === 'downloading') return null;
    const { pool, vmAt } = this.#running;
    const starts = vmAt === null || Date.now() - vmAt < STARTS_MS;
    return { pool, starts, waits: this.#running.phase === 'waiting' };
  }
}
