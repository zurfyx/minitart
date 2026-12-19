// `pnpm docs:check`: the quick checks of the docs' shape, for a docs edit: the command reference
// is what src/cli.ts makes, every command a page shows is one minitart has, and every skill is
// linked and named. `pnpm test` runs the same checks with the rest; the prose rules are
// `pnpm docs:lint`, and the site's links are checked by `pnpm site:build`.
import { fileURLToPath } from 'node:url';
import { FILE, STALE_FIX, current } from './cli-reference.mjs';
import { skillProblems } from './check-skills.mjs';
import { commandProblems } from './docs-commands.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const problems = [];

if (!current()) problems.push(`${FILE} is not what src/cli.ts makes: ${STALE_FIX}`);
problems.push(...commandProblems());
problems.push(...skillProblems(root).problems);

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(
  'Docs: the command reference is current, every command shown is real, and every skill is linked.',
);
