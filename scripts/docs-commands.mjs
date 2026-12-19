// Every command the repository shows is one minitart has: each `minitart …` and
// `node src/main.ts …` in inline code or a fenced block of a Markdown file, and in the site's
// pages, is read against src/cli.ts (its words, its argument and its flags). So a command that
// is renamed, or a flag that goes, fails here until the docs say what is true.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS, GLOBAL_FLAGS, flag } from '../src/cli.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The repository's own files that show commands: Markdown, and the site's pages. */
export function sources() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => /\.md$/.test(file) || /^site\/src\/.*\.astro$/.test(file));
}

/**
 * The code in a file: in Markdown, its fenced blocks' lines and its inline code spans; in a
 * page of the site, its <code> elements (its backticks are JavaScript's).
 */
export function codeIn(text, { markdown = true } = {}) {
  if (!markdown) return [...text.matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map((match) => match[1]);
  const code = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      else code.push(line);
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    for (const span of line.matchAll(/(`+)(.+?)\1/g)) code.push(span[2]);
    // HTML in the Markdown shows a command in a <code> element.
    for (const span of line.matchAll(/<code[^>]*>([^<]+)<\/code>/g)) code.push(span[1]);
  }
  return code;
}

/** What is wrong with one command as written, the words after `minitart`; undefined if nothing. */
export function problemWith(words) {
  if (words.length === 0) return undefined;
  const command = COMMANDS.filter((one) => one.words.every((word, i) => words[i] === word)).sort(
    (a, b) => b.words.length - a.words.length,
  )[0];
  let rest = words;
  let allowed = GLOBAL_FLAGS.map((one) => one.name);
  if (command) {
    rest = words.slice(command.words.length);
    allowed = [...allowed, ...command.flags];
    if (command.argument) {
      const [argument] = rest;
      // A placeholder (`<kind>`) or one of its values.
      if (argument && !argument.startsWith('-')) {
        if (!/^<.+>$/.test(argument) && command.values && !command.values.includes(argument)) {
          return `${argument} is not one of ${command.values.join(', ')}`;
        }
        rest = rest.slice(1);
      }
    }
  } else if (!words[0].startsWith('-')) {
    return `minitart has no command "${words[0]}"`;
  }
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (!word.startsWith('--')) continue;
    const name = word.slice(2).split('=')[0];
    if (!allowed.includes(name)) {
      return `--${name} is not a flag of ${command ? `minitart ${command.words.join(' ')}` : 'minitart'}`;
    }
    if (flag(name).value && !word.includes('=')) i += 1;
  }
  return undefined;
}

/** Every command the repository shows that minitart does not have: `file: command: why`. */
export function commandProblems(files = sources()) {
  const problems = [];
  for (const file of files) {
    const markdown = file.endsWith('.md');
    for (const code of codeIn(readFileSync(`${root}/${file}`, 'utf8'), { markdown })) {
      // A shell comment is prose, and so is what a log line or a diagram shows: a command is
      // its words one space apart, each a word a command line takes.
      const line = code.replace(/(^|\s)#.*$/, '');
      for (const found of line.matchAll(
        /(?:^|[\s;&|($])(?:minitart|node src\/main\.ts)((?: [^\s;&|)`'"]+)*)/g,
      )) {
        const words = found[1].trim().split(' ').filter(Boolean);
        const end = words.findIndex(
          (word) => !/^(--?[a-z][\w-]*(=\S*)?|<[\w-]+>|[a-z][\w.:/-]*)$/.test(word),
        );
        const command = end === -1 ? words : words.slice(0, end);
        const problem = problemWith(command);
        if (problem) problems.push(`${file}: minitart ${command.join(' ')}: ${problem}`);
      }
    }
  }
  return problems;
}
