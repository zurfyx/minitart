# D28: A demo of the dashboard, run in the visitor's browser

Status: `DECIDED`

## Decision

demo.minitart.dev shows the dashboard on a made-up Mac, the same one `minitart start --demo`
makes up. Nothing serves it but static files on Cloudflare: the manager, its history and the
dashboard's API run in the page, and the dashboard's requests to `/api/` are answered by
them instead of a server. Each visitor has a Mac of their own. Draining it, serving a repo
or changing a setting changes only theirs, and it is gone when they close the page.

The API's answers live in `src/api.ts`, apart from HTTP. The server (`server.ts`) still says
who may ask, and asks `api.ts` for the answer; the demo page (`src/demo-page.ts`) asks it in
the browser (`src/demo-browser.ts`, which `demo-page.ts` puts in the page). So the demo
cannot drift from what minitart serves.

`scripts/build-demo.mjs` builds it into a folder of static files, `demo/dist`: the dashboard
as it is, and the demo's TypeScript with its types stripped by Node's own
`stripTypeScriptTypes`, a module a file. No bundler and no new dependency (D07). A second
Worker serves it, `minitart-demo` (`cloudflare/demo.jsonc`), deployed by Workers Builds next
to the site's (D15) on every push, which runs `pnpm demo:build` first. The build writes the
commit it is made from to `/version.txt`, and `.github/workflows/live-site.yml` fails when the
demo does not serve main's commit after a push. Its script gives every
answer a Content-Security-Policy that lets the page load only its own files, be framed by no
one and send no referrer.

demo.minitart.rovira.sh, the demo's first address, is a custom domain of the same Worker,
whose script redirects it to demo.minitart.dev. It is two names under rovira.sh, which the
zone's free certificate does not cover; a custom domain gets a certificate of its own, where
an Advanced certificate would cost a monthly fee. Cloudflare creates a custom domain's DNS
record and refuses one on a name that already has a record, so moving a name to one means
deleting its record first. A resolver that asks in between is told the name does not exist,
and may keep that answer for up to half an hour (D15). So the domain is attached in the
dashboard the moment the record is deleted, and `main` deploys the config that names it
right after: a deploy whose config leaves it out detaches it.

## Why

The owner wanted a way to see the dashboard without installing anything. It brings little to
those who run minitart, so it had to cost close to nothing to keep.

Run in the browser, it has no server to pay for, deploy, restart or watch, and a visitor
cannot change what another sees. Built from the same files on every push, it is never behind.

Not a server running `--demo`: every visitor would share one Mac (one presses Drain, it is
drained for all), it would need a deploy for each release, and its kept minutes grow until
it is restarted. Never on the owner's Mac mini: it runs CI, and a page served to the internet
from it widens what the security model keeps closed.

## Consequences

- What the demo page imports must run in a browser: no Node module called, only Web APIs both
  have (`crypto.getRandomValues`, `fetch`, `EventTarget`). Some files it imports also hold
  code that needs Node, such as the SQLite history; each such import of a Node module is
  pointed at a stand-in that throws if it is called. The build's tests load every module
  built, so one that calls a stand-in as it loads, or imports a name none provides, fails
  them, and an import the build cannot read stops the build. They also run the built demo
  for ten minutes of a mocked clock: VMs take jobs, jobs are kept, the charts are kept, the
  page's `fetch` and `EventSource` answer as the server does, and nothing logs an error, so
  shared code that reaches for Node while it runs fails them too.
- The page's `fetch` and `EventSource` are replaced before the dashboard starts. The
  dashboard itself is not changed for the demo.
- Creating the GitHub App is not in the demo: its made-up GitHub already has repos, so the
  page never offers it. A job's log comes from the made-up GitHub, as everything else does.
- The demo has no analytics (D34): it is built from the dashboard, which runs on the owner's
  Mac and must not call out to anyone.
