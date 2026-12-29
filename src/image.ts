// `minitart image build <kind>`: the image every job VM of that kind is cloned from (D11).
// It is an upstream image, downloaded again when the registry has a newer one, plus a base script (images/<kind>.sh: the system, and on Linux
// Docker and the common tools), plus what GitHub's jobs need (images/github/<kind>.sh: the
// runner and gh), built on this Mac by scripts anyone can read.

import { readFileSync } from 'node:fs';
import type { Fetch } from './github/client.ts';
import { guestShell } from './manager.ts';
import { parseRef, type Answer } from './registry.ts';
import type { Pool } from './settings.ts';
import type { Network, Tart } from './tart.ts';

/** Where a kind's first image starts from when `--from` is not given. */
export const UPSTREAM: Record<Pool, string> = {
  linux: 'ghcr.io/cirruslabs/ubuntu:latest',
  macos: 'ghcr.io/cirruslabs/macos-tahoe-base:latest',
};

const RUNNER_ASSET: Record<Pool, string> = { linux: 'linux-arm64', macos: 'osx-arm64' };

export interface RunnerRelease {
  version: string;
  url: string;
  sha256: string;
}

/** The newest runner release and the checksum GitHub publishes for it. */
export async function latestRunner(pool: Pool, fetchImpl: Fetch = fetch): Promise<RunnerRelease> {
  const response = await fetchImpl('https://api.github.com/repos/actions/runner/releases/latest', {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'minitart' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Could not read the runner release (${response.status})`);
  const release = (await response.json()) as { tag_name: string; body: string };
  return parseRunnerRelease(release, pool);
}

export function parseRunnerRelease(
  release: { tag_name: string; body: string },
  pool: Pool,
): RunnerRelease {
  const asset = RUNNER_ASSET[pool];
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  const sha256 = new RegExp(`BEGIN SHA ${asset} -->([0-9a-f]{64})<!--`).exec(release.body)?.[1];
  if (!version || !sha256) {
    throw new Error(`The runner release ${release.tag_name} has no checksum for ${asset}`);
  }
  return {
    version,
    sha256,
    url: `https://github.com/actions/runner/releases/download/v${version}/actions-runner-${asset}-${version}.tar.gz`,
  };
}

export interface BuildOptions {
  tart: Tart;
  pool: Pool;
  /** The image to start from. */
  from: string;
  /** The name the finished image gets: the kind's image in the settings. */
  name: string;
  network: Network;
  runner: RunnerRelease;
  /** What the registry has of an image now (registry.ts). */
  published: (ref: string) => Promise<Answer>;
  print: (line: string) => void;
  /** Says which part of the build has begun; `print` when not given. */
  step?: (line: string) => void;
  /** Called with what the finished image holds, so its age can be checked later. */
  record?: (built: BuiltImage) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface BuiltImage {
  runner: string;
  from: string;
  builtAt: string;
  /** The image's name. Absent from records written before minitart kept it. */
  name?: string;
  /**
   * Which of TOOLS the finished image has on its PATH, in TOOLS' order. Absent from records
   * written before minitart looked.
   */
  tools?: string[];
  /** The version of `from` it was built from, `sha256:…`; absent for an image of this Mac. */
  digest?: string;
  /** What else the finished image said it has: each absent when it did not say. */
  about?: Partial<About>;
}

/** The versions an image is chosen for, as the dashboard shows them. */
export interface About {
  /** `macOS 26.2`, `Ubuntu 24.04`. */
  system: string;
  /** `Xcode 27.2`. */
  xcode: string;
  /** The newest simulator: `iOS 27.2`. */
  simulator: string;
}

/** What each of About may say: a name and a version, and nothing a page could read as more. */
const ABOUT: Record<keyof About, RegExp> = {
  system: /^[A-Za-z][A-Za-z ]{0,30} \d+(\.\d+){0,3}$/,
  xcode: /^Xcode \d+(\.\d+){0,3}$/,
  simulator: /^iOS \d+(\.\d+){0,3}$/,
};

const ABOUT_MARK = 'minitart-about ';

/** The guest command that prints ABOUT_MARK, a key of About and what it is, for each it has. */
export function aboutSearch(pool: Pool): string {
  return (
    pool === 'linux'
      ? [`. /etc/os-release && echo "${ABOUT_MARK}system $NAME $VERSION_ID"`]
      : [
          `echo "${ABOUT_MARK}system macOS $(sw_vers -productVersion)"`,
          `xcodebuild -version 2>/dev/null | sed -n 's/^Xcode /${ABOUT_MARK}xcode &/p'`,
          `xcrun simctl list runtimes 2>/dev/null | sed -n 's/^\\(iOS [0-9.]*\\) .*/${ABOUT_MARK}simulator \\1/p' | tail -1`,
        ]
  )
    .concat('true')
    .join('\n');
}

/** What the search found, from the lines it printed: only what reads as it should. */
export function foundAbout(lines: readonly string[]): Partial<About> {
  const said: Record<string, string> = {};
  for (const line of lines) {
    const [, key, value] = /^minitart-about (\w+) (.+)$/.exec(line.trim()) ?? [];
    if (key !== undefined && value !== undefined) said[key] = value;
  }
  return recordedAbout(said);
}

function recordedAbout(value: unknown): Partial<About> {
  if (typeof value !== 'object' || value === null) return {};
  const about: Partial<About> = {};
  for (const key of ['system', 'xcode', 'simulator'] as const) {
    const said = (value as Record<string, unknown>)[key];
    if (typeof said === 'string' && ABOUT[key].test(said)) about[key] = said;
  }
  return about;
}

/**
 * The tools a job is most likely to call without installing first, looked for in every
 * image when it is built, so what a job starts with is written down, not guessed (D11).
 */
export const TOOLS = [
  'git',
  'curl',
  'jq',
  'yq',
  'make',
  'gcc',
  'cmake',
  'python3',
  'pip3',
  'docker',
  'gh',
  'node',
  'npm',
  'pnpm',
  'go',
  'rustc',
  'cargo',
  'java',
  'ruby',
  'swift',
  'xcodebuild',
  'fastlane',
  'brew',
  'aws',
] as const;

/** A line the tool search prints, so nothing else the guest's shell prints is read as one. */
const TOOL_MARK = 'minitart-tool ';

/**
 * The guest command that prints TOOL_MARK and the name of each of TOOLS that runs. A tool
 * counts only if asking its version succeeds: macOS keeps stand-ins in /usr/bin for `java`,
 * `xcodebuild`, `git` and the rest of the developer tools, which are on the PATH and only
 * say how to install the real one.
 */
export function toolSearch(): string {
  return [
    `for t in ${TOOLS.join(' ')}; do`,
    '  case "$t" in java|xcodebuild) v=-version ;; go) v=version ;; *) v=--version ;; esac',
    `  command -v "$t" >/dev/null 2>&1 && "$t" "$v" </dev/null >/dev/null 2>&1 && echo "${TOOL_MARK}$t"`,
    'done',
    'true',
  ].join('\n');
}

/** The tools the search found, in TOOLS' order, from the lines it printed. */
export function foundTools(lines: readonly string[]): string[] {
  const found = new Set(
    lines
      .filter((line) => line.startsWith(TOOL_MARK))
      .map((line) => line.slice(TOOL_MARK.length).trim()),
  );
  return TOOLS.filter((tool) => found.has(tool));
}

/**
 * The kinds images.json (`record`) has no build of. A file that is not there is a Mac that built
 * none; one that holds something else says nothing, so none is taken for never built.
 */
export function neverBuilt(record: unknown): Set<Pool> {
  if (record === undefined) return new Set(['linux', 'macos']);
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return new Set();
  return new Set((['linux', 'macos'] as const).filter((pool) => !(pool in record)));
}

/** What images.json says of an image, for the dashboard: null, or left out, when not recorded. */
export interface ImageRecord {
  /** Which of TOOLS it has. */
  tools: string[] | null;
  /** The image it was built from, so a rebuild keeps what that image brought. */
  from: string | null;
  /** Which version of `from` that was. */
  digest: string | null;
  builtAt: number | null;
  about: Partial<About>;
}

const NOTHING: ImageRecord = { tools: null, from: null, digest: null, builtAt: null, about: {} };

/** An image reference as `--from` takes it, and nothing a page or a shell could read as more. */
export function isImageRef(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= 200 && /^[a-z0-9][a-z0-9._/:@-]*$/i.test(value)
  );
}

/**
 * What an images.json record says of the image `name`: nothing when it is another image's.
 * The file is read, not trusted: a list with anything but names from TOOLS is refused whole,
 * and so is a `from` that is not a plain image reference.
 */
export function recordedImage(record: unknown, name: string): ImageRecord {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return NOTHING;
  const {
    name: named,
    tools,
    from,
    digest,
    builtAt,
    about,
  } = record as { [key in keyof BuiltImage]?: unknown };
  if (named !== undefined && named !== name) return NOTHING;
  const at = typeof builtAt === 'string' ? Date.parse(builtAt) : Number.NaN;
  const known: readonly unknown[] = TOOLS;
  const listed =
    Array.isArray(tools) &&
    tools.every((tool) => known.includes(tool)) &&
    new Set(tools).size === tools.length;
  return {
    tools: listed ? [...(tools as string[])] : null,
    from: isImageRef(from) ? from : null,
    digest: typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null,
    builtAt: Number.isFinite(at) ? at : null,
    about: recordedAbout(about),
  };
}

/**
 * The image a build starts from: `asked`, what `--from` gave; else the one this image was last
 * built from (`images` reads images.json), so a rebuild keeps what the owner chose; else, on
 * the first build, the kind's default.
 */
export function startingImage(
  asked: string | undefined,
  images: () => unknown,
  pool: Pool,
  name: string,
): string {
  if (asked !== undefined) {
    if (isImageRef(asked)) return asked;
    throw new Error(
      `--from takes the name of an image, such as ${UPSTREAM[pool]}, or one of \`tart list\``,
    );
  }
  let recorded: unknown;
  try {
    recorded = images();
  } catch {
    // Not the default: it could leave out what the owner chose, such as Xcode.
    throw new Error(
      `images.json cannot be read, so what the ${pool} image was built from is not known. Say it: minitart image build ${pool} --from ${UPSTREAM[pool]}, or the image you chose`,
    );
  }
  const record =
    typeof recorded === 'object' && recorded !== null
      ? (recorded as Record<string, unknown>)[pool]
      : null;
  return recordedImage(record, name).from ?? UPSTREAM[pool];
}

/** Upstream Linux images have a 20 GB disk, which one Docker build fills. */
const LINUX_DISK_GB = 50;

/** As the dashboard counts them, so the two say the same of one download. */
function gigabytes(bytes: number): string {
  const value = bytes / 1024 ** 3;
  return `${value < 10 ? Math.max(value, 0.1).toFixed(1) : Math.round(value)} GB`;
}

/**
 * Puts the image a build starts from on this Mac. The registry is asked what a tag stands for
 * every time, since that changes, and Tart downloads it when this Mac has another version. With
 * no answer from the registry, the version already here is used, and the build says so.
 */
async function fetchImage(
  options: BuildOptions,
  existing: ReadonlySet<string>,
  step: (line: string) => void,
): Promise<void> {
  const { tart, from, print } = options;
  const image = parseRef(from);
  if (image === null) {
    if (existing.has(from)) return;
    if (from.includes('/')) {
      throw new Error(`${from} is not an image: it is host/name:tag, or host/name@sha256:…`);
    }
    throw new Error(
      `There is no image named ${from} on this Mac. Name one of \`tart list\`, or a registry's: minitart image build ${options.pool} --from ${UPSTREAM[options.pool]}`,
    );
  }
  if (image.digest !== null && existing.has(from)) return;
  const here = await tart.digest(from);
  const latest = await options.published(from);
  if (latest === null || latest === 'unreachable') {
    // Tart asks again, with the owner's login if there is one.
    step(here === null ? `Downloading ${from}` : `Looking for a newer ${from}`);
  } else if (latest.digest === here) {
    return;
  } else {
    step(`Downloading ${from}: ${gigabytes(latest.bytes)}`);
  }
  try {
    await tart.pull(from, print);
  } catch (error) {
    // A registry that answered and a download that failed is not a reason to build an old image.
    if (here === null || latest !== 'unreachable') throw error;
    step(`No answer from ${image.host}: building from the ${from} already on this Mac`);
  }
}

export async function buildImage(options: BuildOptions): Promise<void> {
  const { tart, pool, from, name, network, runner, print } = options;
  const step = options.step ?? print;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const staging = `minitart-build-${pool}`;
  const base = readFileSync(new URL(`../images/${pool}.sh`, import.meta.url), 'utf8');
  const github = readFileSync(new URL(`../images/github/${pool}.sh`, import.meta.url), 'utf8');

  const existing = new Set((await tart.list()).map((vm) => vm.name));
  if (existing.has(staging)) {
    await tart.stop(staging).catch(() => {});
    await tart.remove(staging);
  }
  await fetchImage(options, existing, step);
  // Read before the clone: a tag can move during the hour a build takes.
  const ref = parseRef(from);
  const digest = ref === null ? null : (ref.digest ?? (await tart.digest(from)));
  await tart.clone(from, staging);
  // Set by the search inside the try, when it ran.
  let tools: string[] | undefined;
  let about: Partial<About>;
  try {
    if (pool === 'linux') await tart.resize(staging, LINUX_DISK_GB);
    step(`Booting ${staging}`);
    let exited = false;
    void tart.boot(staging, network, print).then(() => {
      exited = true;
    });
    for (let waited = 0; (await tart.exec(staging, ['true'])) !== 0; waited++) {
      if (exited) throw new Error('the VM stopped while booting');
      if (waited > 300) throw new Error('the VM did not come up in time');
      await sleep(1000);
    }
    step('Installing the base');
    const baseCode = await tart.exec(staging, guestShell(pool, base), { onLine: print });
    if (baseCode !== 0) throw new Error(`images/${pool}.sh exited with code ${baseCode}`);
    step(`Installing what GitHub's jobs need, and the runner ${runner.version}`);
    const githubCode = await tart.exec(
      staging,
      guestShell(
        pool,
        `export RUNNER_URL='${runner.url}' RUNNER_SHA256='${runner.sha256}'\n${github}`,
      ),
      { onLine: print },
    );
    if (githubCode !== 0) {
      throw new Error(`images/github/${pool}.sh exited with code ${githubCode}`);
    }
    const lines: string[] = [];
    // Each tool is run, so one that waits on a prompt is cut off, not waited for: two minutes
    // is far more than the whole search takes.
    const searched = await tart.exec(staging, guestShell(pool, toolSearch()), {
      onLine: (line) => lines.push(line),
      timeoutMs: 120_000,
    });
    // A failed search costs the record its list, not the image: no list is not "no tools".
    if (searched === 0) {
      tools = foundTools(lines);
      step(`The image has: ${tools.join(', ') || 'none of the tools minitart looks for'}`);
    } else {
      step(
        `Could not look for the image's tools (exit code ${searched}); it is kept without a list`,
      );
    }
    const said: string[] = [];
    // Xcode lists its simulators slowly the first time it is asked. What is not said in time
    // is left out, and the image is as good.
    await tart.exec(staging, guestShell(pool, aboutSearch(pool)), {
      onLine: (line) => said.push(line),
      timeoutMs: 180_000,
    });
    about = foundAbout(said);
    await tart.stop(staging);
  } catch (error) {
    await tart.stop(staging).catch(() => {});
    await tart.remove(staging).catch(() => {});
    throw error;
  }
  // The old image goes only once the new one is whole.
  if (existing.has(name)) await tart.remove(name);
  await tart.rename(staging, name);
  options.record?.({
    runner: runner.version,
    from,
    builtAt: new Date().toISOString(),
    name,
    ...(tools === undefined ? {} : { tools }),
    ...(digest === null ? {} : { digest }),
    about,
  });
  step(`${name} is ready`);
}
