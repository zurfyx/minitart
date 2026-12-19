// `pnpm docs:reference`: writes docs/commands.md, the command reference, from src/cli.ts, the
// one place minitart's commands and flags are written (`minitart --help` is made from it too).
//
//   node scripts/cli-reference.mjs           write docs/commands.md
//   node scripts/cli-reference.mjs --check   write nothing; fail when a run would change it
//                                            (`pnpm docs:check` and `pnpm test` run this check)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS, GLOBAL_FLAGS, flag } from '../src/cli.ts';

export const FILE = 'docs/commands.md';
export const STALE_FIX = 'run `pnpm docs:reference` and commit what it writes';
const root = fileURLToPath(new URL('..', import.meta.url));

/** A flag as typed: `--port <n>`. */
const spelled = (one) => `\`--${[one.name, one.value].filter(Boolean).join(' ')}\``;

/** docs/commands.md, as src/cli.ts makes it. */
export function reference() {
  const lines = [
    '# Command reference',
    '',
    '<!-- Made by `pnpm docs:reference` from src/cli.ts. Edit that file, not this one. -->',
    '',
    'Every command and flag of `minitart`, made from the same source as `minitart --help`. A',
    'checkout runs the same commands as `node src/main.ts`, followed by the same words.',
    '',
  ];
  for (const command of COMMANDS) {
    const name = ['minitart', ...command.words, command.argument].filter(Boolean).join(' ');
    lines.push(
      `## \`${name}\``,
      '',
      `${command.about[0].toUpperCase()}${command.about.slice(1)}.`,
      '',
    );
    if (command.values) {
      lines.push(
        `\`${command.argument}\` is one of ${command.values.map((v) => `\`${v}\``).join(', ')}.`,
        '',
      );
    }
    if (command.flags.length > 0) {
      lines.push('| Flag | What it does |', '| ---- | ------------ |');
      for (const name of command.flags) {
        const one = flag(name);
        const about = one.default ? `${one.about} (default ${one.default})` : one.about;
        lines.push(`| ${spelled(one)} | ${about[0].toUpperCase()}${about.slice(1)} |`);
      }
      lines.push('');
    }
  }
  lines.push('## Without a command', '', '| Flag | What it does |', '| ---- | ------------ |');
  for (const one of GLOBAL_FLAGS) {
    lines.push(`| ${spelled(one)} | ${one.about[0].toUpperCase()}${one.about.slice(1)} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** Whether docs/commands.md is what src/cli.ts makes. */
export function current() {
  try {
    return readFileSync(`${root}/${FILE}`, 'utf8') === reference();
  } catch {
    return false;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    if (!current()) {
      console.error(`${FILE} is not what src/cli.ts makes: ${STALE_FIX}`);
      process.exit(1);
    }
    console.log(`${FILE} is current.`);
  } else {
    writeFileSync(`${root}/${FILE}`, reference());
    console.log(`Wrote ${FILE}.`);
  }
}
