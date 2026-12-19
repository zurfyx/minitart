import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { commit } from './write-version.mjs';

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-version-'));
  made.push(dir);
  return dir;
};
// As a git hook runs it: GIT_DIR names the hook's repository, which commit() must not read.
const hook = {
  PATH: process.env.PATH,
  GIT_DIR: fileURLToPath(new URL('../.git', import.meta.url)),
};

/** A repository of one commit, in a folder of its own. */
function repository() {
  const dir = temp();
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    }).trim();
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-q', '-m', 'a');
  return { dir, head: git('rev-parse', 'HEAD') };
}

test('the commit is the one Workers Builds names, before git', () => {
  assert.equal(commit({ WORKERS_CI_COMMIT_SHA: 'abc123' }, temp()), 'abc123');
});

test("outside Workers Builds it is the repository's HEAD", () => {
  const { dir, head } = repository();
  assert.equal(commit({ PATH: process.env.PATH }, dir), head);
  assert.equal(commit(hook, dir), head);
});

test('a working tree with changes the commit does not have is marked dirty', () => {
  const { dir, head } = repository();
  writeFileSync(join(dir, 'a.txt'), 'b\n');
  assert.equal(commit(hook, dir), `${head}-dirty`);
});

test('outside a checkout it is unknown', () => {
  assert.equal(commit(hook, temp()), 'unknown');
});

test('it writes the commit to version.txt in the folder it is given', () => {
  const dir = temp();
  execFileSync('node', [fileURLToPath(new URL('./write-version.mjs', import.meta.url)), dir], {
    env: { ...process.env, WORKERS_CI_COMMIT_SHA: 'def456' },
  });
  assert.ok(existsSync(join(dir, 'version.txt')));
  assert.equal(readFileSync(join(dir, 'version.txt'), 'utf8'), 'def456\n');
});
