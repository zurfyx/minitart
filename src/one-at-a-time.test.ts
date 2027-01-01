import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oneAtATime } from './one-at-a-time.ts';

test('asked for while it runs, it runs once more, for what changed meanwhile', async () => {
  let setting = 'on';
  const saw: string[] = [];
  let together = 0;
  const check = oneAtATime(async () => {
    assert.equal(++together, 1);
    const now = setting;
    await new Promise((resolve) => setTimeout(resolve, 5));
    saw.push(now);
    together--;
  });
  const first = check();
  setting = 'off';
  await Promise.all([first, check(), check()]);
  assert.deepEqual(saw, ['on', 'off'], 'whoever asked waits for an answer from after they asked');
  await check();
  assert.equal(saw.length, 3);
});

test('a run that fails is said, and does not lose the one asked for meanwhile', async () => {
  let runs = 0;
  const check = oneAtATime(async () => {
    await Promise.resolve();
    if (++runs !== 2) throw new Error(`run ${runs}`);
  });
  const first = check();
  await Promise.all([first, check()]);
  assert.equal(runs, 2);
  await assert.rejects(check(), /run 3/);
});
