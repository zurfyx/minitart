// The security rules of AGENTS.md that no run can show, because they are about code that must not
// be there. Each is read from the source. What a run can show is tested by running it: main.ts in
// src/main.test.ts, the `tart` command line in src/tart.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Code without its comments. */
const uncommented = (code) =>
  code
    .split('\n')
    .map((line) => line.replace(/^\s*(\/?\*|\/\/).*|\s\/\/ .*/, ''))
    .join('\n');

/** The files under `dir` that match `name`, as `[path, code]`. */
const sources = (dir, name) =>
  readdirSync(join(root, dir), { recursive: true })
    .filter((file) => name.test(file))
    .sort()
    .map((file) => [`${dir}/${file}`, uncommented(readFileSync(join(root, dir, file), 'utf8'))]);

/** What `pattern` finds, as `path: what`. */
const found = (files, pattern) =>
  files.flatMap(([file, code]) =>
    [...code.matchAll(pattern)].map((match) => `${file}: ${match[0].replace(/\s+/g, ' ')}`),
  );

const src = sources('src', /^(?!testing\/).*(?<!\.test)\.ts$/);

test('only src/tart.ts runs tart, but for `tart --version` in doctor (D01)', () => {
  const others = src.filter(([file]) => file !== 'src/tart.ts');
  // As a program with arguments: first in a call or a list, with more after it.
  assert.deepEqual(found(others, /[([]\s*(['"`])([^'"`\s]*\/)?tart\1\s*,[^,)\]]*/g), [
    "src/doctor.ts: ('tart', ['--version'",
    // The ids of two checks, not a command.
    "src/first-start.ts: ['tart', 'disk'",
  ]);
  // By a name given to it, or as a whole command line.
  assert.deepEqual(found(others, /(?<!=)=\s*(['"`])([^'"`\s]*\/)?tart\1/g), []);
  assert.deepEqual(
    found(others, /['"`]([^'"`\s]*\/)?tart (run|exec|clone|set|stop|delete)\b/g),
    [],
  );
});

test('no program on the Mac is run through a shell (D01)', () => {
  // What a guest runs, a shell among it, is an argument of `tart exec`.
  assert.deepEqual(
    found(src, /import \{[^}]*\bexec(Sync)?\b[^}]*\} from 'node:child_process'/g),
    [],
  );
  assert.deepEqual(found(src, /\bshell:\s*(true|['"`])/g), []);
  assert.deepEqual(
    found(src, /\b(spawn|execFile)(Sync)?\(\s*['"`]([^'"`\s]*\/)?(ba|z)?sh['"`]/g),
    [],
  );
});

test("only src/github/app.ts reads the App's key (D03)", () => {
  // demo.ts makes up an App, with an empty key.
  const named = src.filter(([, code]) => /\bpem\b/.test(code)).map(([file]) => file);
  assert.deepEqual(named, ['src/demo.ts', 'src/github/app.ts']);
});

test('the manager, the server, the API and the dashboard do not ask whether it is a demo (D28)', () => {
  const asked = [
    ...src.filter(([file]) => /\/(manager|server|api)\.ts$/.test(file)),
    ...sources('dashboard', /\.(js|html)$/),
  ].flatMap(([file, code]) =>
    code
      .split('\n')
      .filter((line) => /demo|madeUp/i.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );
  // The API passes on what the host says of itself, for `minitart start` and the menu bar app.
  assert.deepEqual(asked, [
    'src/api.ts: madeUp?: boolean;',
    'src/api.ts: madeUp: deps.madeUp ?? false,',
  ]);
});

test("every CI job runs on GitHub's own runners, and no checkout keeps its token (D05)", () => {
  for (const [file, text] of sources('.github/workflows', /\.ya?ml$/)) {
    const runners = [...text.matchAll(/\bruns-on\b['"]?:(.*)/g)].map((match) =>
      match[1].replace(/\s#.*/, '').trim(),
    );
    assert.ok(runners.length > 0, `${file} names no runner`);
    for (const runner of runners) {
      assert.match(runner, /^(ubuntu|macos)-(latest|\d[\w.-]*)$/, `${file} runs on "${runner}"`);
    }
    // zizmor finds a checkout that does not say; one that says `true` it takes at its word.
    assert.doesNotMatch(text, /persist-credentials['"]?:(?!\s*false\b)/, file);
  }
});
