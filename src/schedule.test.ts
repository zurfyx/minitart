import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plan, room, route, strangeLabel } from './schedule.ts';

test("route: a job is minitart's only when it asks for a minitart label", () => {
  assert.equal(route(['ubuntu-latest']), null);
  assert.equal(route(['self-hosted', 'linux']), null);
  assert.equal(route(['minitart-linux']), 'linux');
  assert.equal(route(['minitart-macos']), 'macos');
  assert.equal(route(['self-hosted', 'macOS', 'ARM64', 'Minitart-macOS']), 'macos');
});

test('strangeLabel: one that begins as minitart’s and is none of them, and no other job’s', () => {
  assert.equal(strangeLabel(['minitart-macos-ios26']), 'minitart-macos-ios26');
  assert.equal(strangeLabel(['self-hosted', 'Minitart-Lunix']), 'Minitart-Lunix');
  assert.equal(strangeLabel(['minitart-macos']), null);
  // One of them and something else: the queue says it already.
  assert.equal(strangeLabel(['minitart-macos', 'minitart-ios26']), null);
  assert.equal(strangeLabel(['ubuntu-latest', 'my-minitart-box']), null);
});

test('route: a minitart job that asks for a label no runner has is unsatisfiable', () => {
  assert.equal(route(['minitart-linux', 'x64']), 'unsatisfiable');
  assert.equal(route(['minitart-linux', 'macos']), 'unsatisfiable');
  assert.equal(route(['minitart-linux', 'minitart-macos']), 'unsatisfiable');
});

const job = (id: number, repo: string, pool: 'linux' | 'macos', createdAt = '2026-01-01') => ({
  id,
  repo,
  pool,
  createdAt,
});

test('plan: one VM per queued job, up to the limit of its kind', () => {
  const queued = [job(1, 'a/x', 'linux'), job(2, 'a/x', 'linux'), job(3, 'a/x', 'linux')];
  assert.deepEqual(plan(queued, [], { linux: 2, macos: 2 }), [
    { repo: 'a/x', pool: 'linux' },
    { repo: 'a/x', pool: 'linux' },
  ]);
});

test('plan: a VM that is starting or waiting for the repo covers a job', () => {
  const queued = [job(1, 'a/x', 'linux'), job(2, 'a/x', 'linux')];
  const vms = [{ repo: 'a/x', pool: 'linux' as const, busy: false }];
  assert.deepEqual(plan(queued, vms, { linux: 4, macos: 2 }), [{ repo: 'a/x', pool: 'linux' }]);
});

test('plan: a busy VM, or one for another repo, covers nothing but holds its slot', () => {
  const queued = [job(1, 'a/x', 'macos')];
  const busy = [{ repo: 'a/x', pool: 'macos' as const, busy: true }];
  assert.deepEqual(plan(queued, busy, { linux: 2, macos: 2 }), [{ repo: 'a/x', pool: 'macos' }]);
  const full = [...busy, { repo: 'a/y', pool: 'macos' as const, busy: false }];
  assert.deepEqual(plan(queued, full, { linux: 2, macos: 2 }), []);
});

test('plan: the oldest job gets the last slot, whichever repo it is in', () => {
  const queued = [job(1, 'a/new', 'linux', '2026-01-02'), job(2, 'a/old', 'linux', '2026-01-01')];
  assert.deepEqual(plan(queued, [], { linux: 1, macos: 0 }), [{ repo: 'a/old', pool: 'linux' }]);
});

test('plan: the kinds do not share slots', () => {
  const queued = [job(1, 'a/x', 'macos'), job(2, 'a/x', 'linux')];
  assert.deepEqual(plan(queued, [], { linux: 0, macos: 1 }), [{ repo: 'a/x', pool: 'macos' }]);
});

test('room: how many more of each kind the memory to spare holds, each at its own size', () => {
  const sizes = { linux: 4096, macos: 12_288 };
  const spare = (availableMb: number, pressure = false) => ({ availableMb, pressure });
  // 30 GB: 7 Linux VMs of 4 GB, or 2 macOS VMs of 12 GB. Whole VMs only.
  assert.deepEqual(room(spare(30 * 1024), 0, sizes), { linux: 7, macos: 2 });
  // What VMs with no job yet have set aside is not there to give.
  assert.deepEqual(room(spare(30 * 1024), 12_288, sizes), { linux: 4, macos: 1 });
  // More set aside than there is to spare is no room, never less than none.
  assert.deepEqual(room(spare(8 * 1024), 12_288, sizes), { linux: 0, macos: 0 });
  assert.deepEqual(room(spare(0), 0, sizes), { linux: 0, macos: 0 });
  // Exactly one VM's worth is room for it, as the start check counts it.
  assert.deepEqual(room(spare(12_288), 0, sizes), { linux: 3, macos: 1 });
  // macOS saying it is short: no room, whatever the numbers.
  assert.deepEqual(room(spare(60 * 1024, true), 0, sizes), { linux: 0, macos: 0 });
  // Not known: no figure, since nothing is held back either.
  assert.equal(room(null, 0, sizes), null);
});
