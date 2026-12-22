// `minitart service install`: a LaunchAgent in the owner's account (D09), so minitart
// starts at login and comes back if it stops. An agent, not a daemon: Tart runs VMs from a
// logged-in session.

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

export const LABEL = 'sh.rovira.minitart';

/** Homebrew's bin, where tart and softnet live, is not on a LaunchAgent's PATH. */
const SYSTEM_PATH = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export function plistPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The folders a service has to be told of: launchd passes on nothing of the shell's. */
export function foldersElsewhere(
  env: NodeJS.ProcessEnv = process.env,
  user = homedir(),
): { home?: string; tartHome?: string } {
  const moved = (value: string | undefined, usual: string) =>
    value && value !== join(user, usual) ? value : null;
  const home = moved(env['MINITART_HOME'], '.minitart');
  const tartHome = moved(env['TART_HOME'], '.tart');
  return { ...(home ? { home } : {}), ...(tartHome ? { tartHome } : {}) };
}

/**
 * Where an earlier LaunchAgent was told minitart's and Tart's files are, for this process to
 * look there too: the shell that restarts it may not know.
 */
export function keepFolders(plist: string | null, env: NodeJS.ProcessEnv = process.env): void {
  for (const key of ['MINITART_HOME', 'TART_HOME']) {
    const kept = new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(plist ?? '')?.[1];
    if (kept === undefined || env[key] !== undefined) continue;
    env[key] = kept.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  }
}

/** The LaunchAgent of `minitart service install`, as written, or null when there is none. */
export function ownPlist(): string | null {
  try {
    return readFileSync(plistPath(), 'utf8');
  } catch {
    return null;
  }
}

export function plist(options: {
  node: string;
  main: string;
  args: readonly string[];
  log: string;
  path: string;
  /** Where minitart keeps its files, when that is not ~/.minitart. */
  home?: string;
  /** Where Tart keeps its VMs and images, when that is not ~/.tart. */
  tartHome?: string;
}): string {
  const args = [options.node, options.main, 'start', ...options.args]
    .map((arg) => `    <string>${escape(arg)}</string>`)
    .join('\n');
  const folder = (key: string, path: string | undefined) =>
    path === undefined ? '' : `\n    <key>${key}</key>\n    <string>${escape(path)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escape(options.path)}</string>${folder('MINITART_HOME', options.home)}${folder('TART_HOME', options.tartHome)}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${escape(options.log)}</string>
  <key>StandardErrorPath</key>
  <string>${escape(options.log)}</string>
</dict>
</plist>
`;
}

/**
 * The path to run Node by. `process.execPath` is the real file, which under Homebrew is
 * inside a folder named after the version and is gone after the next upgrade; a `node` on
 * the PATH that points at the same file outlives it.
 */
export function stableNode(
  execPath: string,
  pathDirs: readonly string[],
  realpath: (path: string) => string = realpathSync,
): string {
  let real: string;
  try {
    real = realpath(execPath);
  } catch {
    return execPath;
  }
  for (const dir of pathDirs) {
    // launchd needs a full path. And a folder that is itself a link (a version manager's
    // per-shell folder) is no more lasting than the path it stands in for.
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, 'node');
    try {
      if (realpath(dir) === dir && candidate !== real && realpath(candidate) === real) {
        return candidate;
      }
    } catch {
      // No node in this directory.
    }
  }
  return execPath;
}

function launchctl(args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile('launchctl', args, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout}${stderr}`.trim() });
    });
  });
}

export async function installService(options: {
  main: string;
  args: readonly string[];
  log: string;
}): Promise<string> {
  const path = plistPath();
  const domain = `gui/${userInfo().uid}`;
  // The well-known folders first: they are where a lasting link to Node lives.
  const node = stableNode(process.execPath, [
    ...SYSTEM_PATH,
    ...(process.env['PATH'] ?? '').split(delimiter),
  ]);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    plist({
      node,
      main: options.main,
      args: options.args,
      log: options.log,
      path: [...new Set([dirname(node), ...SYSTEM_PATH])].join(':'),
      ...foldersElsewhere(),
    }),
  );
  await launchctl(['bootout', `${domain}/${LABEL}`]);
  // A running minitart deletes its VMs before it exits, and launchd refuses to load the
  // service again until it has: keep trying for a minute.
  let loaded = await launchctl(['bootstrap', domain, path]);
  for (let attempt = 0; !loaded.ok && attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    loaded = await launchctl(['bootstrap', domain, path]);
  }
  if (!loaded.ok) throw new Error(`launchctl could not load ${path}: ${loaded.output}`);
  return path;
}

export async function uninstallService(): Promise<void> {
  await launchctl(['bootout', `gui/${userInfo().uid}/${LABEL}`]);
  rmSync(plistPath(), { force: true });
}
