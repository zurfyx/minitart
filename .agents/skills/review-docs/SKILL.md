---
name: review-docs
description: Use when reviewing minitart's documentation for accuracy, structure and voice, before calling a docs change done.
---

# Review docs

Run the review in a fresh agent, one that did not write the pages. It reads `docs-voice`,
reviews the given files (or the Markdown and site copy changed on this branch when none are
given), and returns only the problems. It rewrites nothing and lists nothing that passed.

## What to look for, in this order

1. Accuracy. A claim the code does not back: a flag, a path, a label, what `doctor` checks,
   what a VM reaches. Check it in `src/` before reporting it either way.
2. Promises. A sentence that makes a job sound more contained than `docs/security.md` says.
3. Two homes. A fact this change states that another page already states, or a table of
   commands outside `docs/commands.md`. Name both places.
4. Wrong page. Content for a different reader from the page's (`docs-voice`, "Who reads
   what"), or an internal page linked from the site as if it were published.
5. Weight. A page that opens with a corner case where it should lead with what happens
   every day.
6. Words and sentences. A second word for a thing that has a name; an exception folded into
   its rule; history told on a page.

## What a tool already checks

Run `pnpm docs:check` and `pnpm docs:lint`, and include what they report for the files
under review.

- `docs:check`: `docs/commands.md` is what `src/cli.ts` makes; every command a page shows is
  one minitart has; every skill is linked and named.
- `pnpm test`: the same, with `main.ts` handling exactly the commands of `src/cli.ts`, the
  site's address and analytics guards, and `AGENTS.md` and each skill under their ceilings.
- `pnpm site:build`: every published page builds, every link and anchor on the site leads
  somewhere, and each heading keeps the id GitHub gives it.
- `docs:lint`: em dashes and run-on sentences. With `--minAlertLevel=warning`, also long
  sentences and table cells, the words to avoid and the amendment words.

## Output

A checklist, most serious first. Each item gives the file, the line, the rule it breaks and
a one-line fix. If nothing is wrong, say so in one line.
