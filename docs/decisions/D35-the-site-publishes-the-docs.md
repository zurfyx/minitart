# D35: The site publishes the docs, built by Astro from the repository's own Markdown

Status: `DECIDED`

## Decision

minitart.dev has the docs beside its landing page: `README.md` at `/docs`, and each page the
README's "Documentation" section lists at `/docs/<page>`. The pages are the files GitHub
shows, rendered as they are: neither copy repeats the other. A link between pages becomes the
site's own address, and a link to any other file goes to it on GitHub.

The README's section is the one list of published pages, and the sidebar is read from it.
The other pages of `docs/` are for whoever changes minitart and are named, each, in
`INTERNAL` (`site/src/repo-docs.ts`); `docs/decisions/` is kept back whole. A page of `docs/`
in neither list fails the build, so a new page is published or kept back on purpose.

The command reference, `docs/commands.md`, is made from `src/cli.ts`, the one list of
minitart's commands and flags; `minitart --help` is made from it too. A check fails when the
reference is stale, when `main.ts` handles a command `src/cli.ts` does not list, and when a
page shows a `minitart …` command or flag that minitart does not have.

The landing page says what minitart does, gives three reasons to want it, and then follows one job: the dashboard it is seen on, the line in its workflow, its VM and what that reaches, and the VM's end. Then come how to
check it, what a job finds in a VM, how to move one repo, the menu bar app and the setup. What
minitart does not do is not on it: `README.md` ("What it does not do"), so `/docs`, and
`docs/product.md` say that.

Astro builds the site from `site/` into `site/dist`: the landing page, the docs pages, a
Markdown copy of each page at its address plus `.md`, `llms.txt`, `llms-full.txt`, a
sitemap, `robots.txt` and a 404 page. Each Markdown copy ends by naming `llms.txt`, the list of
the others. The build fails when a link or an anchor on the site
leads nowhere, when a heading loses the id GitHub gives it, or when a page does not load the
analytics beacon once (D34) or names another canonical address.

## Why

The owner wanted the docs on the site, and wanted them never to fall behind the code. A
second copy of the docs would; the repository's own files cannot, and the checks hold what a
tool can read (commands, flags, links) to the code.

Astro renders Markdown with GitHub's ids and builds static files with no server (D15). The
landing page is written by hand, from components of its own and one stylesheet, with a script
only for the copy buttons: it reads and works without one.

The landing page follows a job because what sets minitart apart is what happens to a job, and a
list of features leaves the reader to put that together.

It has no "What it is not" section. The owner wants the page to say what minitart does. The
limits (one Mac, arm64, no fallback, no caches between jobs) matter to someone deciding to run
it, who reads the docs' first page, and a second copy of them would be one more to keep true.
The page links the security model, which says what is not covered, and `docs/is-it-for-you.md`,
which says when something else fits better. That page is published because people, and the
assistants they ask, decide before they install, and neither found who minitart is for.

Not the docs on GitHub only: a reader deciding whether to run minitart reads the site, and
the security model is what earns their trust. Not every page of `docs/`: architecture,
design, testing, release and the decisions are for whoever changes minitart, and read best
beside the code.

## Consequences

- What the landing page says of `minitart start` is in `site/src/first-start.ts`, and what its
  pictures show in `site/src/moment.ts`: a change to either behaviour or pictures is made there.
  The drawing of what a job reaches repeats `docs/security.md`'s table
  (`site/src/components/Reach.astro`), and changes with it.
- The site has a build and packages of its own, in `site/package.json` with its own lockfile,
  installed only by the site's commands. minitart itself still has no dependency (D07), and a
  change to the site's packages releases nothing (D16).
- Workers Builds runs no build command of its own: `cloudflare/site.jsonc` names the build,
  and wrangler runs it before every deploy and Preview. Every push builds the site
  (its build watch path is `*`), so a docs change is published, and
  `.github/workflows/live-site.yml` fails when the site or the demo does not serve main's
  commit.
- A page of `docs/` is written for GitHub and the site at once: relative links, headings
  GitHub can link to, images from `site/public/` so both can show them.
- `pnpm docs:lint` runs Vale over `README.md` and `docs/`: an em dash or a run-on sentence
  fails CI. Long sentences, long table cells, the words to avoid and the amendment words of D14
  are shown only when asked for. The rules are the `docs-voice` skill's, in
  `.vale/styles/Minitart`.
