import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiMeter } from './meter.ts';

const API = 'https://api.github.com';
const answer = (status: number, headers: Record<string, string> = {}) =>
  new Response(status === 304 ? null : '{}', { status, headers });
const limits = (remaining: number, reset = 1_800_000_000, extra: Record<string, string> = {}) => ({
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': String(remaining),
  'x-ratelimit-reset': String(reset),
  ...extra,
});
const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

test('each request is counted by how it was answered, for the last hour', async () => {
  let now = 1_000_000_000;
  const meter = new ApiMeter(() => now);
  const answers = [answer(200), answer(304), answer(304), answer(502)];
  const fetch = meter.wrap(async () => answers.shift() ?? answer(200));
  for (let i = 0; i < 4; i++) await fetch(`${API}/x`);
  const offline = meter.wrap(async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(offline(`${API}/x`));
  assert.deepEqual(meter.usage(), {
    requests: 5,
    notModified: 2,
    failed: 2,
    since: 1_000_000_000,
    rateLimit: null,
  });

  // Since minitart started, until it has run an hour; then the last hour, and no more.
  now += 61 * 60_000;
  assert.equal(meter.usage().requests, 0);
  assert.equal(meter.usage().since, now - 60 * 60_000);
});

test('the rate limit is the REST API’s, of the installation with the least left', async () => {
  const now = 1_700_000_000_000;
  const meter = new ApiMeter(() => now);
  const queue: Response[] = [];
  const fetch = meter.wrap(async () => queue.shift() ?? answer(200));
  const ask = async (path: string, token: string, response: Response) => {
    queue.push(response);
    await fetch(`${API}${path}`, as(token));
  };
  // One installation with plenty left, another nearly out: the second is the one shown,
  // whichever answered last.
  await ask('/repos/a/x', 'one', answer(200, limits(4900)));
  await ask('/repos/b/x', 'two', answer(304, limits(40)));
  await ask('/repos/a/y', 'one', answer(200, limits(4890)));
  assert.equal(meter.usage().rateLimit?.remaining, 40);
  // Out of order within the window: the least left is believed.
  await ask('/repos/b/y', 'two', answer(200, limits(45)));
  assert.equal(meter.usage().rateLimit?.remaining, 40);
  // Not the App's own requests, nor another resource's limit, nor a header that is no number.
  await ask('/app/installations', 'jwt', answer(200, limits(1)));
  await ask(
    '/search/x',
    'two',
    answer(200, limits(2, 1_800_000_000, { 'x-ratelimit-resource': 'search' })),
  );
  await ask('/repos/c/x', 'three', answer(200, { ...limits(0), 'x-ratelimit-remaining': '' }));
  assert.deepEqual(meter.usage().rateLimit, {
    limit: 5000,
    remaining: 40,
    resetAt: 1_800_000_000_000,
  });
});

test('a rate limit whose reset has passed is no longer shown', async () => {
  let now = 1_700_000_000_000;
  const meter = new ApiMeter(() => now);
  await meter.wrap(async () => answer(200, limits(10, (now + 60_000) / 1000)))(`${API}/repos/a/x`);
  assert.equal(meter.usage().rateLimit?.remaining, 10);
  now += 61_000;
  assert.equal(meter.usage().rateLimit, null);
});
