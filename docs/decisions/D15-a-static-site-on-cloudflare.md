# D15: minitart.dev is a static site, on Cloudflare

Status: `DECIDED`

## Decision

The website is static files: the landing page and the docs, built from `site/` (D35). It uses
the dashboard's tokens (`site/public/tokens.css` is a copy of `dashboard/tokens.css`, kept
identical by a test).

A Cloudflare Worker serves the build as static assets (`cloudflare/site.jsonc`). Its script
(`cloudflare/worker.ts`, tested beside it) sees every request first: one to another of the
site's addresses gets a 308 to minitart.dev with the same path and query, and every answer
carries `Strict-Transport-Security`. Workers Builds, connected to this repo in the Cloudflare
dashboard, deploys every push to `main` and gives every other branch a Preview at
`<branch>-minitart.rovira.workers.dev`; the commands it runs are written in the config.

## Why

The site says what minitart is, shows the dashboard and publishes the docs. Static files need
no server to run, pay for or watch, and a Worker in front of them is enough to give the site
one address and its headers.

## Consequences

- No deploy secret is stored in GitHub, and nothing deploys from it: Workers Builds does.
- The deploy commands name `wrangler` at an exact version, so a deploy runs what the repo
  says and a bump is made by hand and read (D07). It is not a development dependency: CI and
  `pnpm install` have no use for it, and `package.json` changing would release minitart (D16).
- The script runs for every request, the site's files included, so it can send another host
  home whatever the path. It costs a Worker request a file; the free plan's daily allowance is
  far above what the site is visited.
- The Worker's routes are the site's addresses, in the `minitart.dev` and `rovira.sh` zones,
  both in the same Cloudflare account. Each address has a proxied DNS record, made by hand
  once; the route answers before anything the record points at is reached, and it points at
  nothing that answers (`100::`, or minitart.dev for a CNAME), so nothing else can. Not custom
  domains: Cloudflare puts one only on a name with no record, so moving a name to it would
  mean deleting the record first, and a resolver that asked in between would be told, for
  up to half an hour, that the name does not exist. A record turned proxied switches at once.
- minitart.dev is the site's one address, and demo.minitart.dev the demo's. `homepage` in
  `package.json` holds it, and `SITE` in `src/site.ts` for the code (the usage text, the
  GitHub App's manifest, the demo's banner). `scripts/site-address.test.mjs` fails when a
  link in the repository names another minitart address, and when the canonical link, the
  formula or the cask does not name this one.
- www.minitart.dev, minitart.rovira.sh and demo.minitart.rovira.sh (D28) redirect to them,
  for good:
  posts that cannot be edited link to the rovira.sh ones, and so does the homepage of a GitHub
  App whose manifest named them. The Worker redirects any host but the site's own, so an
  address is added by adding a route, with no second list.
- The screenshots on the landing page are taken from `pnpm demo` and committed: the
  dashboard's in a browser, the menu bar's with the menu bar app watching the demo.
