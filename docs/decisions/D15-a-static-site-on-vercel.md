# D15: minitart.dev is one static page, on Vercel

Status: `DECIDED`

## Decision

The website is `site/`: one HTML page, one stylesheet, images. No framework and no build.
Vercel serves the folder (`vercel.json`) and deploys every push to `main`; pull requests get
a preview. It uses the dashboard's tokens (`site/tokens.css` is a copy of
`dashboard/tokens.css`, kept identical by a test).

## Why

The site says what minitart is, shows the dashboard and links to the repo. A page that does
that needs no generator. If the docs outgrow the repo's Markdown, a docs site is a new
decision.

## Consequences

- No deploy secret is stored in GitHub: Vercel's Git integration deploys.
- minitart.dev is the site's one address, and demo.minitart.dev the demo's. `homepage` in
  `package.json` holds it, and `SITE` in `src/site.ts` for the code (the usage text, the
  GitHub App's manifest, the demo's banner). `scripts/site-address.test.mjs` fails when a
  link in the repository names another minitart address, and when the canonical link, the
  formula or the cask does not name this one.
- minitart.rovira.sh and demo.minitart.rovira.sh redirect to them, for good: posts that
  cannot be edited link to them, and so does the homepage of a GitHub App whose manifest named
  them.
- The screenshots on the page are taken from `pnpm demo` and committed: the dashboard's in a
  browser, the menu bar's with the menu bar app watching the demo.
