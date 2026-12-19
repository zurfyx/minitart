// The Workers that serve the site and the demo (D15, D28), run in Node against Workers assets
// in memory. Host names here are made up but for the site's own, which the Workers derive from
// SITE: any host but the site's is another address of it, and is sent home.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import demo from '../cloudflare/demo.ts';
import site from '../cloudflare/site.ts';
import { redirectFor } from '../cloudflare/worker.ts';
import { SITE } from '../src/site.ts';

const home = new URL(SITE).hostname;

/** Workers assets that answer every path with a page, and record what they were asked. */
function assets() {
  const asked = [];
  return {
    asked,
    ASSETS: {
      fetch: async (request) => {
        asked.push(request.url);
        return new Response('<p>page</p>', { headers: { 'Content-Type': 'text/html' } });
      },
    },
  };
}

test('the home name and Previews are answered, everything else is sent home', () => {
  for (const url of ['https://site.example/a?b=1', 'http://site.example/a']) {
    assert.equal(redirectFor(new URL(url), 'site.example'), undefined, url);
  }
  for (const preview of ['feat-x-site.acct.workers.dev', 'feat-x-site.acct.workers.dev.']) {
    assert.equal(redirectFor(new URL(`https://${preview}/`), 'site.example'), undefined, preview);
  }
  assert.equal(
    redirectFor(new URL('https://site.example./a'), 'site.example'),
    'https://site.example/a',
  );
  for (const other of ['localhost:8787', '192.168.1.10:8787', 'workers.dev.example']) {
    assert.equal(
      redirectFor(new URL(`http://${other}/a/b?c=1&d=2`), 'site.example'),
      'https://site.example/a/b?c=1&d=2',
      other,
    );
  }
});

test("an asset's answer keeps its status and Location, and gets the host's headers", async () => {
  const ASSETS = {
    fetch: async (request) =>
      new URL(request.url).pathname === '/index.html'
        ? new Response(null, { status: 307, headers: { Location: '/' } })
        : new Response(null, { status: 404 }),
  };
  const moved = await demo.fetch(new Request(`https://demo.${home}/index.html`), { ASSETS });
  assert.equal(moved.status, 307);
  assert.equal(moved.headers.get('Location'), '/');
  const missing = await demo.fetch(new Request(`https://demo.${home}/nope`), { ASSETS });
  assert.equal(missing.status, 404);
  for (const answer of [moved, missing]) {
    assert.equal(answer.headers.get('Strict-Transport-Security'), 'max-age=63072000');
    assert.equal(answer.headers.get('X-Content-Type-Options'), 'nosniff');
  }
});

test('the site redirects its other addresses with a 308 and serves its own from assets', async () => {
  const env = assets();
  const moved = await site.fetch(new Request('https://old.example/x?y=1'), env);
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get('Location'), `${SITE}/x?y=1`);
  assert.equal(moved.headers.get('Strict-Transport-Security'), 'max-age=63072000');
  assert.deepEqual(env.asked, []);

  const page = await site.fetch(new Request(`${SITE}/`), env);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), '<p>page</p>');
  assert.equal(page.headers.get('Content-Type'), 'text/html');
  assert.equal(page.headers.get('Strict-Transport-Security'), 'max-age=63072000');
  assert.equal(page.headers.get('Content-Security-Policy'), null);
});

test('the demo lives at demo. on the same domain, with its policy on every answer', async () => {
  const env = assets();
  const moved = await demo.fetch(new Request('https://old.example/?a=1'), env);
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get('Location'), `https://demo.${home}/?a=1`);

  const page = await demo.fetch(new Request(`https://demo.${home}/`), env);
  assert.equal(page.status, 200);
  for (const answer of [moved, page]) {
    assert.match(answer.headers.get('Content-Security-Policy') ?? '', /^default-src 'self';/);
    assert.equal(answer.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(answer.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(answer.headers.get('Strict-Transport-Security'), 'max-age=63072000');
  }
});
