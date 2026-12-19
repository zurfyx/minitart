// src/cli.ts is the one list of minitart's commands and flags: main.ts handles each of them and
// no other, docs/commands.md is what it makes, and every command the docs show is one of them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COMMANDS, FLAGS, GLOBAL_FLAGS, usage } from '../src/cli.ts';
import { FILE, STALE_FIX, current } from './cli-reference.mjs';
import { codeIn, commandProblems, problemWith } from './docs-commands.mjs';

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');

test('main.ts handles every command of src/cli.ts, and no other', () => {
  for (const { words } of COMMANDS) {
    const arm = new RegExp(
      `command === '${words[0]}'${words[1] ? ` && rest\\[0\\] === '${words[1]}'` : ''}`,
    );
    const shared = new RegExp(
      `command === '\\w+' \\|\\| command === '${words[0]}'|command === '${words[0]}' \\|\\| command === '\\w+'`,
    );
    assert.ok(
      arm.test(main) || shared.test(main),
      `src/main.ts: no arm for minitart ${words.join(' ')}`,
    );
  }
  const handled = new Set([...main.matchAll(/command === '([\w-]+)'/g)].map((match) => match[1]));
  handled.delete('help');
  for (const word of handled) {
    assert.ok(
      COMMANDS.some((command) => command.words[0] === word),
      `src/main.ts handles "${word}", which src/cli.ts does not list: add it there`,
    );
  }
});

test('main.ts reads every flag of src/cli.ts', () => {
  for (const { name } of [...FLAGS, ...GLOBAL_FLAGS]) {
    const read = name.includes('-') ? `values['${name}']` : `values.${name}`;
    assert.ok(main.includes(read), `src/main.ts never reads --${name}: drop it from src/cli.ts`);
  }
});

test('--help names every command and flag', () => {
  const text = usage('https://minitart.dev');
  for (const { words } of COMMANDS) assert.ok(text.includes(`minitart ${words.join(' ')}`));
  for (const { name } of [...FLAGS, ...GLOBAL_FLAGS]) assert.ok(text.includes(`--${name}`));
});

test(`${FILE} is what src/cli.ts makes`, () => {
  assert.ok(current(), `${FILE} is stale: ${STALE_FIX}`);
});

test('every command the docs show is one minitart has', () => {
  assert.deepEqual(commandProblems(), []);
});

test('a command that is not there, a wrong argument or a foreign flag is named', () => {
  assert.equal(problemWith(['doctor', '--fix']), undefined);
  assert.equal(problemWith(['image', 'build', 'linux', '--from', 'ghcr.io/x:1']), undefined);
  assert.equal(problemWith(['image', 'build', '<kind>']), undefined);
  assert.equal(problemWith(['--version']), undefined);
  assert.match(problemWith(['restart']) ?? '', /no command "restart"/);
  assert.match(problemWith(['image', 'build', 'windows']) ?? '', /not one of linux, macos/);
  assert.match(problemWith(['doctor', '--now']) ?? '', /--now is not a flag of minitart doctor/);
  assert.match(problemWith(['start', '--prot', '4141']) ?? '', /--prot is not a flag/);
});

test('commands are read from code only: fenced blocks, inline code and <code>', () => {
  const text = [
    'minitart starts at login.',
    '`minitart doctor --fix`',
    '```bash',
    'minitart drain # then wait',
    '```',
    '<code>minitart selftest</code>',
  ].join('\n');
  assert.deepEqual(codeIn(text), [
    'minitart doctor --fix',
    'minitart drain # then wait',
    'minitart selftest',
  ]);
});
