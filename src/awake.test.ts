import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { Awake, awakeWhile, caffeinate, hasBattery, type Hold } from './awake.ts';
import { heldAwakeFor } from './doctor.ts';

/** Holds in memory, each ended by the test or by what it tests. */
function holds() {
  const all: { ended: boolean; dies: (why: string) => void }[] = [];
  const hold = (): Hold => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const one = { ended: false, dies: resolve };
    all.push(one);
    return {
      asked: Promise.resolve(),
      over: promise,
      end: () => {
        one.ended = true;
        resolve('it ended (SIGTERM)');
      },
    };
  };
  return { all, hold };
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 15));

test('the Mac is held awake once, let go at once, and held again', async () => {
  const { all, hold } = holds();
  const said: string[] = [];
  const awake = new Awake({ hold, warn: (text) => said.push(text), againMs: 1 });
  await awake.need('always', false);
  assert.equal(all.length, 0);
  await awake.need('always', true);
  await awake.need('always', true);
  assert.deepEqual([all.length, all[0]?.ended], [1, false]);
  await awake.need('always', false);
  await soon();
  assert.deepEqual([all.length, all[0]?.ended], [1, true], 'not taken for one that failed');
  await awake.need('always', true);
  assert.equal(all.length, 2);
  assert.deepEqual(said, []);
});

test('a hold that ends by itself is asked for again, and said once', async () => {
  const { all, hold } = holds();
  const said: string[] = [];
  const awake = new Awake({ hold, warn: (text) => said.push(text), againMs: 1 });
  await awake.need('always', true);
  all[0]?.dies('it ended (code 1)');
  await soon();
  assert.equal(all.length, 2);
  all[1]?.dies('it ended (code 1)');
  await soon();
  assert.equal(all.length, 3);
  assert.equal(said.length, 1);
  assert.match(said[0] ?? '', /may sleep.*caffeinate.*code 1/);
});

test('turned off between two tries, nothing is tried again', async () => {
  const { all, hold } = holds();
  const awake = new Awake({ hold, warn: () => {}, againMs: 5 });
  await awake.need('always', true);
  all[0]?.dies('it ended (code 1)');
  await Promise.resolve();
  await awake.need('always', false);
  await soon();
  assert.equal(all.length, 1);
});

test('what changes Health is told: a hold that is lost, and one that came back', async () => {
  const { all, hold } = holds();
  let changes = 0;
  const awake = new Awake({ hold, warn: () => {}, changed: () => changes++, againMs: 20 });
  await awake.need('always', true);
  assert.equal(changes, 0, 'who turns it on looks by itself');
  all[0]?.dies('it ended (code 1)');
  await soon();
  assert.equal(changes, 1);
  await soon();
  await soon();
  assert.deepEqual([all.length, changes], [2, 2]);
});

test('one hold for every reason there is, until none is left', async () => {
  const { all, hold } = holds();
  const awake = new Awake({ hold, warn: () => {} });
  awake.jobs(true, 5);
  await awake.need('always', true);
  await awake.during(async () => {
    assert.equal(all.length, 1);
    await awake.need('always', false);
    awake.jobs(false, 5);
    await soon();
    assert.equal(all[0]?.ended, false, 'an image is being built');
  });
  assert.deepEqual([all.length, all[0]?.ended], [1, true]);
  await assert.rejects(
    awake.during(async () => {
      throw new Error('no route to host');
    }),
    /no route/,
  );
  assert.equal(all[1]?.ended, true);
});

test('a build that waits for room lets the Mac go, and holds it again once it goes on', async () => {
  const { all, hold } = holds();
  const awake = new Awake({ hold, warn: () => {} });
  const held = () => all.some((one) => !one.ended);
  await awake.during(async (waiting) => {
    assert.ok(held());
    const room = Promise.withResolvers<void>();
    const waits = waiting(() => room.promise);
    assert.ok(!held());
    room.resolve();
    await waits;
    assert.ok(held());
    await assert.rejects(
      waiting(async () => {
        throw new Error('stopped');
      }),
      /stopped/,
    );
  });
  assert.ok(!held());
});

test('between two jobs that follow each other, the hold stays', async () => {
  const { all, hold } = holds();
  const awake = new Awake({ hold, warn: () => {} });
  awake.jobs(true, 20);
  awake.jobs(false, 20);
  // Said on every change of the manager's: the wait does not start again each time.
  await soon();
  awake.jobs(false, 20);
  awake.jobs(true, 20);
  await soon();
  await soon();
  assert.deepEqual([all.length, all[0]?.ended], [1, false]);
  awake.jobs(false, 20);
  await soon();
  awake.jobs(false, 20);
  await soon();
  assert.deepEqual([all.length, all[0]?.ended], [1, true]);
});

test('a battery is known from what macOS lists, and an UPS is none', () => {
  assert.ok(
    hasBattery(
      "Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t100%; charged; 0:00 remaining present: true\n",
    ),
  );
  assert.ok(!hasBattery("Now drawing from 'AC Power'\n"));
  assert.ok(!hasBattery("Now drawing from 'AC Power'\n -Back-UPS ES 700 (id=1)\t100%; charged\n"));
  assert.ok(!hasBattery(null), 'not known');
});

test('as minitart ends, the hold is left to end with it, and nothing is said or tried', async () => {
  const { all, hold } = holds();
  const said: string[] = [];
  const awake = new Awake({ hold, warn: (text) => said.push(text), againMs: 1 });
  await awake.need('always', true);
  awake.leave();
  awake.jobs(true, 1);
  awake.jobs(false, 1);
  await awake.need('always', false);
  await soon();
  assert.equal(all[0]?.ended, false, 'its VMs are still being deleted');
  // Ctrl-C in a terminal reaches caffeinate too.
  all[0]?.dies('it ended (SIGINT)');
  await soon();
  assert.deepEqual([all.length, said], [1, []]);
});

test('a caffeinate that cannot be started at all is one that ended', async () => {
  const hold = caffeinate(1, () => {
    throw new Error('spawn ENOMEM');
  });
  await hold.asked;
  assert.equal(await hold.over, 'spawn ENOMEM');
  hold.end();
});

test('the Mac is held awake for as long as a piece of work takes, also one that fails', async () => {
  const { all, hold } = holds();
  const during: (boolean | undefined)[] = [];
  const work = async () => {
    during.push(all.at(-1)?.ended);
    return 'built';
  };
  assert.equal(await awakeWhile(work, hold), 'built');
  await assert.rejects(
    awakeWhile(async () => {
      await work();
      throw new Error('no route to host');
    }, hold),
    /no route/,
  );
  assert.deepEqual(during, [false, false]);
  assert.deepEqual(
    all.map((one) => one.ended),
    [true, true],
  );
});

test(
  "macOS's own caffeinate holds it on behalf of a process, and lets go when that is killed",
  { skip: process.platform !== 'darwin' },
  async () => {
    const other = spawn('/bin/sleep', ['60']);
    const hold = caffeinate(other.pid);
    await hold.asked;
    // As `doctor` reads it: what macOS really prints, and not only what the tests say it does.
    const held = () =>
      heldAwakeFor(spawnSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' }).stdout).includes(
        Number(other.pid),
      );
    for (let tries = 0; tries < 40 && !held(); tries++) await soon();
    assert.ok(held());
    other.kill('SIGKILL');
    await once(other, 'exit');
    assert.match(await hold.over, /ended/);
    assert.ok(!held());
  },
);
