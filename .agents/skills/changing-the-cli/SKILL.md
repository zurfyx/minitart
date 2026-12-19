---
name: changing-the-cli
description: Use when adding, removing or renaming a minitart command or flag, or changing what one does or how it is described. src/cli.ts is the one home of the command line; this is the order to change everything else in.
---

# Changing the command line

`src/cli.ts` is the one home of minitart's commands and flags, with the line `--help` shows
for each. `minitart --help` and `docs/commands.md` are made from it, and
`scripts/cli.test.mjs` fails until every other place agrees with it.

## In this order

1. Change `COMMANDS` or `FLAGS` in `src/cli.ts`.
2. Handle it in `main()` in `src/main.ts`: an arm `command === '…'` (and `rest[0] === '…'`
   for a second word) for a command, a read of `values.…` for a flag.
3. Run `pnpm docs:reference`, and commit `docs/commands.md`. Never edit it by hand: the next
   run overwrites it, and the check fails until it does.
4. Change the pages that say when to use it: `docs/setup.md`, `README.md`, and
   `docs/security.md` if it changes what a job reaches. The site's landing page,
   `site/src/pages/index.astro`, shows commands too.
5. Add or change the tests of what it does, beside the code.
6. Run `pnpm test`. It names each place that disagrees with `src/cli.ts`.

## What the checks hold

- `main.ts` handles exactly the commands of `src/cli.ts` and reads every flag it lists.
- `docs/commands.md` is what `pnpm docs:reference` writes.
- Every `minitart …` and `node src/main.ts …` in inline code or a fenced block of a Markdown
  file, and in a `<code>` of the site's pages, is a command minitart has, with an argument
  it takes and flags of that command. A shell comment, and words two spaces apart (a log
  line), are not read as a command.
