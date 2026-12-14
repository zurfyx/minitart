// The newest GitHub Actions runner, kept on the Mac and sent into each VM whose image has an
// older one (D32). The runner baked into an image never updates, and GitHub stops giving an
// old runner jobs a month after a newer one is out, sooner after a critical release (D31).
// With the newest one kept here, a new release reaches the next job without a rebuild.
//
// A kept runner is the release GitHub published, checked against the checksum GitHub
// publishes, while it downloads and again in the guest after it is sent. It goes into the VM
// on standard input, in pieces: `tart exec` drops a single input much past 16 MB. Nothing
// goes from the VM to the Mac.

import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Fetch } from './github/client.ts';
import { latestRunner, type RunnerRelease } from './image.ts';
import { atLeast } from './runner-deadline.ts';
import type { Pool } from './settings.ts';
import type { Tart } from './tart.ts';

/** A runner release kept on the Mac, whole and checked. */
export interface KeptRunner {
  version: string;
  sha256: string;
  /** The release's .tar.gz on the Mac. */
  path: string;
}

/** What one piece sent into a VM holds: well under where `tart exec` drops its input. */
export const PIECE_BYTES = 8 * 1024 * 1024;
/** How long one step of a send may take: a piece takes well under a second. */
const STEP_MS = 60_000;

const POOLS: readonly Pool[] = ['linux', 'macos'];
const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface RunnerStoreOptions {
  /** The folder the runners are kept in (`~/.minitart/runners`). */
  dir: string;
  fetch?: Fetch;
  /** The newest release for a kind: GitHub's, by default. */
  latest?: (pool: Pool) => Promise<RunnerRelease>;
}

export class RunnerStore {
  readonly #dir: string;
  readonly #fetch: Fetch;
  readonly #latest: (pool: Pool) => Promise<RunnerRelease>;
  #kept: Partial<Record<Pool, KeptRunner>> = {};
  #refreshing: Promise<void> | null = null;

  constructor(options: RunnerStoreOptions) {
    this.#dir = options.dir;
    this.#fetch = options.fetch ?? fetch;
    this.#latest = options.latest ?? ((pool) => latestRunner(pool, this.#fetch));
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    this.#kept = this.#read();
  }

  /** The runner kept for a kind, or `null`. */
  kept(pool: Pool): KeptRunner | null {
    return this.#kept[pool] ?? null;
  }

  /**
   * The runner to send into a VM whose image has runner `imageRunner`: the kept one when it
   * is newer, otherwise `null`, and the image's own runs. An image whose runner is not known
   * gets the kept one, if one is kept.
   */
  newerThan(pool: Pool, imageRunner: string | null): KeptRunner | null {
    const kept = this.kept(pool);
    if (kept === null) return null;
    if (imageRunner !== null && atLeast(imageRunner, kept.version)) return null;
    return kept;
  }

  /**
   * Asks GitHub for the newest runner of each kind that has an image (`imageRunners`) and
   * keeps it when it is newer than both what is kept and the image's. A kind with no image
   * built by minitart is left alone: nothing would use it. One refresh at a time; a second
   * call waits for the first. A kind that fails keeps what it had.
   */
  refresh(imageRunners: Partial<Record<Pool, string>>): Promise<void> {
    this.#refreshing ??= this.#refreshAll(imageRunners).finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #refreshAll(imageRunners: Partial<Record<Pool, string>>): Promise<void> {
    const errors: string[] = [];
    for (const pool of POOLS) {
      if (imageRunners[pool] === undefined) continue;
      try {
        await this.#refreshOne(pool, imageRunners[pool] ?? null);
      } catch (error) {
        errors.push(`${pool}: ${(error as Error).message}`);
      }
    }
    if (errors.length > 0)
      throw new Error(`Could not keep the newest runner (${errors.join('; ')})`);
  }

  async #refreshOne(pool: Pool, imageRunner: string | null): Promise<void> {
    const release = await this.#latest(pool);
    const kept = this.kept(pool);
    // An image that already has it, or a kept one that is as new, needs nothing.
    const behind = (have: string | null) => have === null || !atLeast(have, release.version);
    if (!behind(imageRunner)) {
      this.#forget(pool);
      return;
    }
    if (!behind(kept?.version ?? null)) return;
    const path = await this.#download(pool, release);
    const previous = kept;
    this.#kept[pool] = { version: release.version, sha256: release.sha256, path };
    if (previous !== undefined && previous !== null && previous.path !== path) {
      rmSync(previous.path, { force: true });
    }
  }

  /** Downloads a release beside its final name, checks it, and renames it into place. */
  async #download(pool: Pool, release: RunnerRelease): Promise<string> {
    if (!VERSION.test(release.version) || !SHA256.test(release.sha256)) {
      throw new Error(`a release that is not a version and a checksum (${release.version})`);
    }
    const target = join(this.#dir, `${pool}-${release.version}-${release.sha256}.tar.gz`);
    const temp = `${target}.${process.pid}.part`;
    const response = await this.#fetch(release.url, {
      headers: { 'user-agent': 'minitart' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!response.ok || response.body === null) {
      throw new Error(`the download of runner ${release.version} failed (${response.status})`);
    }
    const hash = createHash('sha256');
    const file = openSync(temp, 'w', 0o600);
    try {
      for await (const chunk of response.body) {
        hash.update(chunk);
        writeSync(file, chunk);
      }
    } catch (error) {
      closeSync(file);
      rmSync(temp, { force: true });
      throw error;
    }
    closeSync(file);
    const got = hash.digest('hex');
    if (got !== release.sha256) {
      rmSync(temp, { force: true });
      throw new Error(`runner ${release.version} does not match the checksum GitHub publishes`);
    }
    renameSync(temp, target);
    return target;
  }

  #forget(pool: Pool): void {
    const kept = this.kept(pool);
    if (kept === null) return;
    rmSync(kept.path, { force: true });
    delete this.#kept[pool];
  }

  /**
   * What a previous run kept: the newest whole file of each kind, by its name, which says the
   * version and the checksum it was checked against. Anything else in the folder (a download
   * cut short, an older version) is removed.
   */
  #read(): Partial<Record<Pool, KeptRunner>> {
    const found: Partial<Record<Pool, KeptRunner>> = {};
    const names = readdirSync(this.#dir);
    for (const name of names) {
      const match = /^(linux|macos)-(\d+\.\d+\.\d+)-([0-9a-f]{64})\.tar\.gz$/.exec(name);
      if (match === null) continue;
      const [, pool, version, sha256] = match as unknown as [string, Pool, string, string];
      const current = found[pool];
      if (current === undefined || !atLeast(current.version, version)) {
        found[pool] = { version, sha256, path: join(this.#dir, name) };
      }
    }
    const keep = new Set(Object.values(found).map((kept) => kept.path));
    for (const name of names) {
      const path = join(this.#dir, name);
      if (keep.has(path)) continue;
      // A download under way, maybe another process's (`doctor` reads the folder while the
      // manager runs), is left alone; one an hour old was cut short.
      if (name.endsWith('.part')) {
        let age: number;
        try {
          age = Date.now() - statSync(path).mtimeMs;
        } catch {
          continue; // Renamed into place by the manager since the folder was read.
        }
        if (age < 60 * 60_000) continue;
      }
      rmSync(path, { force: true, recursive: true });
    }
    return found;
  }
}

/** The guest's command to check a file against a SHA-256, on each kind's system. */
function checkSum(pool: Pool): string {
  return pool === 'macos' ? 'shasum -a 256 -c -' : 'sha256sum -c -';
}

/** Where a sent runner is put together, then unpacked, in the guest's home. */
const SENT_FILE = '"$HOME/.minitart-runner.tar.gz"';
export const SENT_DIR = '"$HOME/actions-runner-fresh"';

/**
 * Sends a kept runner into a booted VM, piece by piece, then checks it against its checksum
 * and unpacks it where RUN_SCRIPT looks first. Resolves `true` when the VM has it; on any
 * failure the partial copy is removed and it resolves `false`, so the image's runner runs.
 */
export async function sendRunner(
  tart: Tart,
  vm: string,
  pool: Pool,
  kept: KeptRunner,
  shell: (script: string) => string[],
): Promise<boolean> {
  const ok = await sendPieces(tart, vm, pool, kept, shell);
  if (ok === null) return false;
  if (!ok) {
    // Whatever step failed, nothing half-sent or half-unpacked may stay: RUN_SCRIPT would
    // start a runner from it. Bounded, like every step, for a guest that stopped answering.
    await tart
      .exec(vm, shell(`rm -rf ${SENT_DIR} ${SENT_FILE}`), { timeoutMs: STEP_MS })
      .catch(() => 1);
  }
  return ok;
}

async function sendPieces(
  tart: Tart,
  vm: string,
  pool: Pool,
  kept: KeptRunner,
  shell: (script: string) => string[],
): Promise<boolean | null> {
  // `null`: nothing reached the VM, so there is nothing to clear.
  if (!VERSION.test(kept.version) || !SHA256.test(kept.sha256)) return null;
  // Read before the first wait: a refresh may replace or remove the file meanwhile.
  let bytes: Buffer;
  try {
    bytes = readFileSync(kept.path);
  } catch {
    return null;
  }
  // Each step is bounded: a guest that stops answering must not hold its VM's slot.
  const run = (script: string, stdin?: Uint8Array) =>
    tart.exec(vm, shell(script), { timeoutMs: STEP_MS, ...(stdin ? { stdin } : {}) });
  const start = await run(`rm -rf ${SENT_DIR} ${SENT_FILE}`);
  if (start !== 0) return false;
  for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
    const code = await run(`cat >> ${SENT_FILE}`, bytes.subarray(at, at + PIECE_BYTES));
    if (code !== 0) {
      await run(`rm -f ${SENT_FILE}`).catch(() => 1);
      return false;
    }
  }
  const unpack = [
    `echo "${kept.sha256}  $HOME/.minitart-runner.tar.gz" | ${checkSum(pool)} >/dev/null`,
    `mkdir -p ${SENT_DIR}`,
    `tar xzf ${SENT_FILE} -C ${SENT_DIR}`,
    `rm -f ${SENT_FILE}`,
  ].join(' && ');
  const code = await run(`${unpack} || { rm -rf ${SENT_DIR} ${SENT_FILE}; exit 1; }`);
  return code === 0;
}

/**
 * The runner each kind's VMs run (D31 reads GitHub's dates for it): the kept one when it is
 * newer than the image's and sending it works, otherwise the image's. A kind whose last send
 * failed counts as running its image's runner until one works again, so a runner that cannot
 * be delivered is warned of like one that cannot be fetched.
 */
export function runnersRun(
  images: Partial<Record<Pool, string>>,
  store: Pick<RunnerStore, 'newerThan'>,
  delivered: Partial<Record<Pool, boolean>>,
): Partial<Record<Pool, string>> {
  const run = { ...images };
  for (const pool of POOLS) {
    const kept = store.newerThan(pool, images[pool] ?? null);
    if (kept !== null && delivered[pool] !== false) run[pool] = kept.version;
  }
  return run;
}
