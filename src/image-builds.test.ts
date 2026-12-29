import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from './api.ts';
import { DEMO_BUILT } from './demo.ts';
import { MemoryHistory } from './history.ts';
import { ImageBuilds, type BuildHooks } from './image-builds.ts';
import { Manager } from './manager.ts';
import type { Memory } from './memory.ts';
import { defaultSettings, type Pool } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';

const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A manager and its updates, with a build that goes on when the test says. */
function world() {
  const github = new FakeGitHub();
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const mac = { blocked: null as string | null, memory: null as Memory | null };
  const asked: { pool: Pool; hooks: BuildHooks; end: (error?: Error) => void }[] = [];
  const builds: ImageBuilds = new ImageBuilds({
    build: (pool, hooks) =>
      new Promise((resolve, reject) => {
        hooks.signal.addEventListener('abort', () => reject(new Error('the VM is gone')));
        asked.push({ pool, hooks, end: (error) => (error ? reject(error) : resolve()) });
      }),
    manager: () => manager,
    blocked: () => mac.blocked,
    waitMs: 1,
  });
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED },
    saveSettings: () => {},
    history: new MemoryHistory(),
    memory: () => mac.memory,
    building: () => builds.vm,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
  });
  const api = createApi({
    manager,
    github: () => github,
    app: () => null,
    health: () => [],
    built: () => DEMO_BUILT,
    builds,
    machine,
    machineName: () => 'mac-mini.local',
  });
  const ask = (body: unknown) => api.post('/api/image', JSON.stringify(body));
  return { github, tart, mac, asked, builds, manager, api, ask };
}

test('an update from the page says where it is, and that it is over', async () => {
  const { asked, builds, manager, api, ask } = world();
  assert.equal(builds.view('macos'), null);
  assert.equal(ask({ pool: 'macos', update: true })?.status, 200);
  assert.deepEqual(builds.view('macos'), { phase: 'downloading', percent: null });
  const { built } = api.state() as { built: Record<Pool, { update: unknown }> };
  assert.deepEqual(built.macos.update, { phase: 'downloading', percent: null });
  assert.equal(built.linux.update, null);

  const hooks = asked[0]?.hooks;
  assert.ok(hooks);
  let changes = 0;
  manager.onChange(() => changes++);
  hooks.print('pulling disk (66.0 GB compressed)...');
  assert.equal(changes, 0, 'nothing the page shows');
  hooks.print('42%');
  assert.deepEqual(builds.view('macos'), { phase: 'downloading', percent: 42 });
  assert.equal(changes, 1);
  hooks.phase('building');
  // What a script prints is not the download.
  hooks.print('70%');
  assert.deepEqual(builds.view('macos'), { phase: 'building', percent: null });

  // One at a time.
  const second = ask({ pool: 'linux', update: true });
  assert.deepEqual(second, { status: 409, text: 'The macOS image is being updated' });
  asked[0]?.end();
  await settle();
  assert.equal(builds.busy, false);
  assert.equal(builds.view('macos'), null);
  assert.match(manager.snapshot().log.at(-1)?.text ?? '', /macOS image is updated/);
});

test('an update that fails says why until the next one, and one that is stopped does not', async () => {
  const { asked, builds, ask } = world();
  ask({ pool: 'linux', update: true });
  asked[0]?.end(new Error('no space left'));
  await settle();
  assert.deepEqual(builds.view('linux'), { failed: 'no space left' });
  ask({ pool: 'linux', update: true });
  assert.deepEqual(builds.view('linux'), { phase: 'downloading', percent: null });
  assert.equal(builds.stop('macos'), false, 'not the one that runs');
  assert.equal(ask({ pool: 'linux', update: false })?.status, 200);
  await settle();
  assert.equal(builds.view('linux'), null);
  assert.equal(builds.busy, false);
});

test('the page says which kind and nothing else: no image to build from', async () => {
  const { asked, api, ask } = world();
  for (const bad of [
    null,
    {},
    { pool: 'windows', update: true },
    { pool: 'linux' },
    { pool: 'linux', update: 'true' },
    { pool: ['linux'], update: true },
  ]) {
    assert.equal(ask(bad)?.status, 400, JSON.stringify(bad));
  }
  assert.equal(api.post('/api/image', '{')?.status, 400);
  assert.equal(asked.length, 0);
  ask({ pool: 'linux', update: true, from: 'ghcr.io/octo/other:latest' });
  assert.deepEqual(Object.keys(asked[0]?.hooks ?? {}).sort(), ['phase', 'print', 'room', 'signal']);
});

test('no update begins while no VM may start, or while minitart drains', () => {
  const { mac, asked, manager, ask } = world();
  mac.blocked = 'The firewall rule is missing';
  assert.deepEqual(ask({ pool: 'linux', update: true }), {
    status: 409,
    text: 'The firewall rule is missing',
  });
  mac.blocked = null;
  manager.setDraining(true);
  assert.equal(ask({ pool: 'linux', update: true })?.status, 409);
  assert.equal(asked.length, 0);
});

test('a macOS update takes one of the two macOS VMs: a job runs in the other', async () => {
  const { github, tart, mac, asked, builds, manager, ask } = world();
  const jobs = ['one', 'two', 'three'].map((name) =>
    github.queue('octo/app', ['minitart-macos'], name),
  );
  await manager.tick();
  await settle();
  const macs = () => tart.runners().filter((name) => name.startsWith('minitart-macos'));
  const [first, second] = tart.runners();
  assert.ok(first && second);
  assert.equal(tart.runners().length, 2);

  ask({ pool: 'macos', update: true });
  const hooks = asked[0]?.hooks;
  assert.ok(hooks);
  assert.equal(builds.vm, null, 'a download needs no VM');
  hooks.phase('waiting');
  let room = false;
  void hooks.room().then(() => (room = true));
  await settle();
  assert.equal(room, false, 'both are jobs’');
  // Until one ends, it holds no memory back from the jobs it does not compete with.
  const spare = manager.settings.linux.memoryMb;
  mac.memory = { availableMb: spare, pressure: false };
  for (const name of tart.runners()) {
    github.take(name);
    tart.print(name, 'Running job: one');
  }
  github.queue('octo/app', ['minitart-linux'], 'beside them');
  await manager.tick();
  await settle();
  const linux = tart.runners().filter((name) => name.startsWith('minitart-linux'));
  assert.equal(linux.length, 1);
  mac.memory = null;

  // One ends: its slot is the update's, though a job waits.
  tart.print(first, 'Job one completed with result: Succeeded');
  github.complete(jobs[0]!);
  tart.exit(first, 0);
  await settle();
  await manager.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  assert.equal(room, true);
  assert.deepEqual(macs(), [second]);
  hooks.phase('building');
  await manager.tick();
  const waits = manager.snapshot().queued.find((job) => job.name === 'three');
  assert.equal(waits?.note, 'The other macOS slot is updating the image');

  // Over: the slot is the jobs' again.
  asked[0]?.end();
  await settle();
  await manager.tick();
  await settle();
  assert.equal(macs().length, 2);
  await manager.stop();
});

test('an update waits for memory, and jobs leave it what it has not taken yet', async () => {
  const { github, tart, mac, asked, manager, ask } = world();
  const need = manager.settings.linux.memoryMb;
  mac.memory = { availableMb: need - 1, pressure: false };
  ask({ pool: 'linux', update: true });
  const hooks = asked[0]?.hooks;
  assert.ok(hooks);
  assert.equal(manager.fits('linux'), false);
  mac.memory = { availableMb: need, pressure: true };
  assert.equal(manager.fits('linux'), false);
  mac.memory = { availableMb: need, pressure: false };
  assert.equal(manager.fits('linux'), true);

  hooks.phase('building');
  github.queue('octo/app', ['minitart-linux'], 'later');
  await manager.tick();
  await settle();
  assert.equal(tart.runners().length, 0, 'what is free is the update’s');
  assert.equal(
    manager.snapshot().queued[0]?.note,
    'The memory to spare is for the update of the Linux image',
  );
  mac.memory = { availableMb: 2 * need, pressure: false };
  await manager.tick();
  await settle();
  assert.equal(tart.runners().length, 1);
  await manager.stop();
});

test('a macOS VM that could not be deleted counts against the two', async () => {
  const { tart, manager, github } = world();
  tart.addImage('minitart-macos-00000a');
  tart.failNext('remove', new Error('busy'), 5);
  await manager.start();
  await settle();
  github.queue('octo/app', ['minitart-macos'], 'one');
  await manager.tick();
  await settle();
  assert.equal(tart.runners().length, 1);
  assert.equal(manager.fits('macos'), false);
  await manager.stop();
});

test('a failure is no news of an image that was built since', async () => {
  const { asked, builds, ask } = world();
  ask({ pool: 'linux', update: true });
  asked[0]?.end(new Error('no space left'));
  await settle();
  assert.deepEqual(builds.view('linux', Date.now() - 60_000), { failed: 'no space left' });
  assert.equal(builds.view('linux', Date.now() + 1), null);
});

test('minitart that ends stops the update, and waits until its VM is gone', async () => {
  const { asked, builds, ask } = world();
  await builds.end();
  ask({ pool: 'linux', update: true });
  await builds.end();
  assert.equal(asked[0]?.hooks.signal.aborted, true);
  assert.equal(builds.busy, false);
});
