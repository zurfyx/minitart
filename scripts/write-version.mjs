// Writes the commit a build is made from to <dir>/version.txt, served as /version.txt by the
// site and the demo. .github/workflows/live-site.yml compares it with main after each push, so
// a push that does not reach production fails there instead of going unnoticed.
//
//   node scripts/write-version.mjs <dir>
//
// Workers Builds names the commit (WORKERS_CI_COMMIT_SHA). Elsewhere it is this repository's
// HEAD, with `-dirty` when the working tree has changes the commit does not, and outside a
// checkout `unknown`.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export function commit(env = process.env, root = ROOT) {
  if (env['WORKERS_CI_COMMIT_SHA']) return env['WORKERS_CI_COMMIT_SHA'];
  // Without the caller's GIT_* variables: inside a git hook they name the hook's repository,
  // whatever folder git is run in.
  const clean = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  );
  try {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: root,
        env: clean,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    return git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-dirty' : '');
  } catch {
    return 'unknown';
  }
}

/** Writes `<dir>/version.txt`. */
export function writeVersion(dir, env = process.env) {
  writeFileSync(join(dir, 'version.txt'), `${commit(env)}\n`);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node scripts/write-version.mjs <dir>');
    process.exit(2);
  }
  writeVersion(dir);
}
