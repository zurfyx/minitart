---
name: docs-voice
description: Use when writing or editing minitart's documentation (README.md, docs/, the site's pages in site/src/). Who reads which page, the voice, and one home per fact.
---

# minitart docs: voice and style

These rules hold for `README.md`, every page in `docs/` and the copy in `site/src/`.
`pnpm docs:lint` runs the part a tool can check, and `pnpm test` holds every `minitart …`
command a page shows to `src/cli.ts`. The rest needs a reader: `review-docs`.

`pnpm docs:lint` runs Vale (`.vale.ini`, `.vale/styles/Minitart`), which `pnpm install` does
not bring: run `pnpm docs:setup` once. It shows errors only, and they fail CI: an em dash, and a
sentence over 80 words. `pnpm docs:lint --minAlertLevel=warning` also shows what may be right and
is worth a second look in what you wrote: a sentence over 40 words, a table cell over 25, the
words to avoid and the amendment words. To quote a bad example, switch its rule off around
it: `<!-- vale Minitart.EmDash = NO -->` before, the same with `YES` after, and a comment
saying why.

## Who reads what

- `README.md` is for someone deciding whether to run minitart: what it is, what it promises,
  how to set it up. It is also the site's `/docs`. `docs/is-it-for-you.md` is for the same
  reader: when something else fits better, and the questions asked before installing.
- `docs/setup.md`, `docs/tailnet.md`, `docs/moving-from-github.md`, `docs/testflight.md` and
  `docs/security.md` are for someone running it. `docs/commands.md` is made from `src/cli.ts` and never edited
  by hand (`changing-the-cli`).
- The other pages of `docs/` and `docs/decisions/` are for whoever changes minitart. GitHub
  shows them; the site does not.
- The README's "Documentation" section is the site's sidebar and the one list of published
  pages. A new page in `docs/` is a row there, or is named in `INTERNAL`
  (`site/src/repo-docs.ts`): the site build fails until it is one or the other. Link pages
  with relative links (`security.md#the-dashboard`); the site makes them its own addresses,
  and a link to an internal page goes to GitHub.

## Sentences and words

- One idea per sentence; aim for under 25 words. A rule comes first, its exception after,
  in a sentence of its own.
- Say what a thing does before naming it. Present tense, active voice, "you" for the owner.
- Promises are exact. A page never says a job is safer than `docs/security.md` says it is.
- Avoid "simple", "easy", "just", "obviously" and time estimates.
- `minitart` is lowercase, the product and the command alike. Tart, Softnet, GitHub and
  Tailscale are written as their makers write them. British spelling: licence, colour.
- Names in examples are made up (`octo/app`); the owner's repos never appear.

## The landing page

`site/src/pages/index.astro` has to win someone over in a few seconds, so it is written the way you
would tell a friend. The rules above hold, with these on top:

- Use contractions: can't, what's, you'd. `README.md`'s opening and `docs/is-it-for-you.md` do too.
- A heading makes sense alone, to someone who reads only the headings. It says what you get or what
  to do, and nothing in the text under it hangs off it half-said.
- Say why someone would want it before how it works, and say each thing once.
- "It" has one owner in a paragraph. Name the job, the Mac or minitart again when in doubt.
- Claims stay true. Their exceptions go in the diagram and on `docs/security.md`.
- A measured time may be given, with the machine it was measured on.
- Nothing is called fastest or cheaper, and no other provider is run down.

## Formatting

- `Inline code` for what is typed or read in a terminal: commands, flags, paths, labels.
- A list item may open with a bold phrase that names it (`**No fleets.** One Mac.`); bold is
  otherwise for the one place a term is defined.
- No em dashes: a full stop, a comma or a colon.
- A line of prose wraps at about 92 columns, as the lines around it do. Prettier keeps line
  breaks as written.

## One home per fact

- Each fact is stated on one page, and the others link to it. Search before writing a rule.
- What a command or flag does lives in `src/cli.ts`, so in `docs/commands.md`.
- What a job can reach lives in `docs/security.md`, and a change to a row of its table
  changes the table in the same pull request.
- A choice and its reasons live in its decision record.

## Rewritten, never amended (D14)

- When behaviour changes, the page is rewritten to read as if written today: no
  "previously", "no longer" or "as of" for history. Git holds the history.
- The same words describing what is true today are fine ("a VM that is no longer
  needed").
