// Analytics are on the site and nowhere else (D34): the dashboard runs on the owner's Mac and
// calls out to nobody, and the demo is built from it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const BEACON = 'static.cloudflareinsights.com/beacon.min.js';

// Every page of the site renders this component once: site/scripts/check-links.mjs checks the
// build. Here, the component itself.
test('the site loads the beacon once, with its token', () => {
  const page = readFileSync(
    new URL('../site/src/components/Analytics.astro', import.meta.url),
    'utf8',
  );
  const scripts = [...page.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
  assert.equal(scripts.filter((tag) => tag.includes(BEACON)).length, 1);
  assert.ok(page.includes(`src="https://${BEACON}"`));
  const config = /data-cf-beacon='([^']*)'/.exec(page)?.[1];
  assert.ok(config, 'site/src/components/Analytics.astro: no data-cf-beacon');
  const { token, ...options } = JSON.parse(config);
  assert.match(token, /^[0-9a-f]{32}$/);
  // Without it, a click on a link to a heading counts as one more page view.
  assert.deepEqual(options, { spa: false });
});

test('no file but the site and the docs names the beacon', () => {
  let found = '';
  try {
    found = execFileSync(
      'git',
      ['grep', '-l', '--untracked', '-F', 'cloudflareinsights', '--', '.', ':!docs/'],
      { cwd: root, encoding: 'utf8' },
    );
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  assert.deepEqual(found.split('\n').filter(Boolean).sort(), [
    'scripts/analytics.test.mjs',
    'site/scripts/check-links.mjs',
    'site/src/components/Analytics.astro',
  ]);
});
