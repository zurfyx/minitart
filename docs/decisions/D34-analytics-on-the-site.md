# D34: The site counts its visits with Cloudflare Web Analytics; the demo counts nothing

Status: `DECIDED`

## Decision

minitart.dev carries Cloudflare Web Analytics: one script tag at the end of every page, in
`site/src/components/Analytics.astro`, the snippet the dashboard gives with one
option added (below): a module script that loads `static.cloudflareinsights.com/beacon.min.js`
with the site's token, public by design. It counts page views and visits, where they came from (referrer, country, device), and how fast
the page was for the visitor who loaded it: the Core Web Vitals (LCP, INP, CLS) of real
visits.

The tag in the page is the only one. The site is set to "Enable with JS Snippet installation"
in the dashboard, so Cloudflare injects nothing of its own and what runs on the page is what
the repo says.

The tag has `"spa": false`. Cloudflare's script otherwise counts every click on a link to a
heading of the same page as one more page view. Every page of the site is a page load, so
nothing is lost. If the site ever changes pages without loading them, the setting has to go,
or only the first page is counted.

demo.minitart.dev has no analytics, and neither has the dashboard.

## Why

The owner wants to know whether the site is read and whether it is fast. Cloudflare's Web
Analytics does that with no cookie and nothing that identifies a visitor, so the page needs no
banner, and it is free with the hosting (D15).

Not automatic injection: the page would change with a setting outside the repo, and a
Preview would differ from production in a way nobody reviewed.

Not the demo: it is the dashboard, built from the same files (D28). The dashboard runs on the
owner's Mac and calls out to nobody; a tag in its files could reach it, and the demo's
Content-Security-Policy, which lets it load only its own files, would have to open for it.

## Consequences

- `scripts/analytics.test.mjs` fails when the site's tag is gone or lacks `"spa": false`, and
  when any other file of the repo but the docs names the beacon: the dashboard, which the demo
  is built from, among them.
- A Preview at `*.workers.dev` loads the tag too; its visits are counted under the Preview's
  host name, apart from minitart.dev's.
- The site has no Content-Security-Policy; one added later has to allow
  `static.cloudflareinsights.com` for the script and `cloudflareinsights.com` for its reports.
