import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiMeter } from './meter.ts';

const answer = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 304 ? null : '{}', { status, headers });

test('each request of the last hour is counted by how it was answered', async () => {
  let now = 1_000_000;
  const meter = new ApiMeter(() => now);
  const answers = [answer(200), answer(304), answer(304), answer(502)];
  const fetch = meter.wrap(async () => answers.shift() ?? answer(200));
  for (let i = 0; i < 4; i++) await fetch('https://api.github.com/x');
  const offline = meter.wrap(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(offline('https://api.github.com/x'));
  assert.deepEqual(meter.usage(), { requests: 5, notModified: 2, failed: 2, rateLimit: null });

  // An hour on, they are forgotten.
  now += 60 * 60_000 + 1;
  assert.equal(meter.usage().requests, 0);
});

test('the rate limit is the REST API’s, as the latest answer reported it', async () => {
  const meter = new ApiMeter(() => 0);
  const headers = (remaining: string, resource = 'core') => ({
    'x-ratelimit-limit': '5000',
    'x-ratelimit-remaining': remaining,
    'x-ratelimit-reset': '1800000000',
    'x-ratelimit-resource': resource,
  });
  const answers = [
    answer(200, headers('4999')),
    answer(304, headers('4999')),
    answer(200, headers('29', 'search')),
  ];
  const fetch = meter.wrap(async () => answers.shift() ?? answer(200));
  await fetch('https://api.github.com/a');
  await fetch('https://api.github.com/b');
  await fetch('https://api.github.com/search');
  assert.deepEqual(meter.usage().rateLimit, {
    limit: 5000,
    remaining: 4999,
    resetAt: 1_800_000_000_000,
  });
  // An answer without the headers leaves what was known.
  await meter.wrap(async () => answer(200))('https://api.github.com/c');
  assert.equal(meter.usage().rateLimit?.remaining, 4999);
});
