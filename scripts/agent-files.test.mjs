// The files an agent loads whole, each with a ceiling. Such a file grows a sentence at a time,
// and each sentence is justified: the ceiling makes the growth a decision. What may be added, and
// what goes elsewhere, is in AGENTS.md ("What goes in this file").
//
// A size is in estimated tokens, the bytes of the file divided by four: the unit the limits of
// agent tools are stated in, near enough to compare with them.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { skillProblems } from './check-skills.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tokens = (text) => Math.ceil(Buffer.byteLength(text) / 4);
const over = (file, size, ceiling, elsewhere) =>
  `${file} is ${size}, over its ceiling of ${ceiling}: cut something, ${elsewhere}, or raise the ` +
  'ceiling in scripts/agent-files.test.mjs and say why in the pull request';

test('AGENTS.md stays under its ceiling', () => {
  const ceiling = 2600;
  const size = tokens(readFileSync(join(root, 'AGENTS.md'), 'utf8'));
  assert.ok(
    size <= ceiling,
    over('AGENTS.md', `${size} tokens`, `${ceiling} tokens`, 'move it to a skill'),
  );
});

test('CLAUDE.md loads AGENTS.md', () => {
  assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md');
});

test('every skill stays under the size a tool loads whole', () => {
  // The same two numbers for every skill: what the tools that load skills ask of one.
  const limit = { lines: 500, tokens: 5000 };
  for (const entry of readdirSync(join(root, '.agents/skills'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = `.agents/skills/${entry.name}/SKILL.md`;
    const text = readFileSync(join(root, file), 'utf8');
    const beside = 'move it to a file beside the skill';
    const lines = text.split('\n').length;
    assert.ok(lines <= limit.lines, over(file, `${lines} lines`, `${limit.lines} lines`, beside));
    assert.ok(
      tokens(text) <= limit.tokens,
      over(file, `${tokens(text)} tokens`, `${limit.tokens} tokens`, beside),
    );
  }
});

test('every skill is linked for Claude Code and named as its folder', () => {
  assert.deepEqual(skillProblems(root).problems, []);
});

test('the skill check names an unlinked, misnamed or orphaned skill', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-skills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.agents/skills/some-skill'), { recursive: true });
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  writeFileSync(
    join(dir, '.agents/skills/some-skill/SKILL.md'),
    '---\nname: other\ndescription: Use when testing.\n---\n',
  );
  symlinkSync('../../.agents/skills/gone', join(dir, '.claude/skills/gone'));
  const { problems } = skillProblems(dir);
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems.join('\n'), /should be a link/);
  assert.match(problems.join('\n'), /a skill is named as its folder/);
  assert.match(problems.join('\n'), /not in \.agents\/skills/);
});
