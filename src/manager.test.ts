import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blockedBy, runChecks } from './doctor.ts';
import { isJobVm, Manager, RUN_SCRIPT, RUNNER_TOO_OLD, type ManagerDeps } from './manager.ts';
import type { Deadline } from './runner-deadline.ts';
import { defaultSettings, type Settings } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';
import { GitHubError } from './github/types.ts';
import type { Network } from './tart.ts';
import { MemoryHistory, openHistory, type History } from './history.ts';

const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };

function setup(
  options: {
    settings?: Partial<Settings>;
    network?: Network;
    history?: History;
    deps?: Partial<ManagerDeps>;
  } = {},
) {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const github = new FakeGitHub(() => now);
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const saved: { settings: Settings | null } = { settings: null };
  const history = options.history ?? new MemoryHistory();
  const manager = new Manager({
    ...options.deps,
    github: () => github,
    tart,
    network: options.network ?? 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED, ...options.settings },
    saveSettings: (settings) => (saved.settings = settings),
    history,
    now: () => now,
    // A real turn of the event loop, so a VM waiting to boot does not starve the test.
    sleep: options.deps?.sleep ?? (() => new Promise((resolve) => setImmediate(resolve))),
  });
  return {
    github,
    tart,
    manager,
    saved,
    history,
    advance: (ms: number) => (now += ms),
    now: () => now,
    /** Lets the VM lifecycles run as far as they can. */
    settle: async () => {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const jobVms = (tart: FakeTart) => [...tart.vms.keys()].filter(isJobVm);

type Size = { cpu: number; memoryMb: number };

/** The defaults, serving the test repo, with each kind at its own size. */
function sized(linux: Size, macos: Size): Settings {
  const defaults = defaultSettings(machine);
  return {
    ...defaults,
    repos: SERVED,
    linux: { ...defaults.linux, ...linux },
    macos: { ...defaults.macos, ...macos },
  };
}

test('a queued job gets a VM, and the VM is deleted when the job ends', async () => {
  const { github, tart, manager, history, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');

  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name && isJobVm(name), 'a job VM runs the runner');
  assert.deepEqual(tart.networks, ['softnet']);
  assert.equal(manager.snapshot().vms[0]?.status, 'waiting');
  // The runner is registered under the VM's name, and its config reaches the guest on stdin.
  const [runner] = [...github.runners.values()];
  assert.deepEqual(runner, {
    repo: 'octo/app',
    name,
    labels: ['self-hosted', 'linux', 'arm64', 'minitart-linux'],
  });
  assert.match(tart.stdin(name) ?? '', /^jit-\d+\n$/);
  assert.ok(!RUN_SCRIPT.includes('--jitconfig'), 'the config is never an argument');

  assert.equal(github.take(name)?.id, job.id);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  assert.equal(manager.snapshot().vms[0]?.status, 'running');
  await manager.tick();
  assert.equal(manager.snapshot().vms[0]?.job?.id, job.id);
  assert.equal(manager.snapshot().queued.length, 0);

  tart.print(name, '2026-11-18 10:00:09Z: Job test completed with result: Succeeded');
  github.complete(job);
  tart.exit(name, 0);
  await settle();

  assert.deepEqual(jobVms(tart), [], 'the VM is deleted');
  assert.equal(manager.snapshot().vms.length, 0);
  const [done] = manager.snapshot().done;
  assert.equal(done?.conclusion, 'success');
  assert.equal(done?.job.id, job.id);
  assert.equal(done?.job.url, job.url);
  assert.equal(history.recent(0, 100).length, 1, 'and saved');
  assert.deepEqual(github.removed, [], 'a runner that ran is not removed twice');
  assert.equal(manager.repoOfJob(job.id), 'octo/app');
  assert.ok(manager.vmLog(name)?.some((line) => line.includes('Running job: test')));
});

test('the images are looked for before there is an App, and not told as missing until then', async () => {
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  const manager = new Manager({
    github: () => null,
    tart,
    network: 'softnet',
    settings: defaultSettings(machine),
    saveSettings: () => {},
    history: new MemoryHistory(),
  });
  assert.equal(manager.snapshot().images, null);
  await manager.tick();
  assert.deepEqual(manager.snapshot().images, { linux: true, macos: false });
});

test('the page is sent the last hour of jobs and today’s figures, not the whole history', async () => {
  const { manager, history } = setup();
  const now = Date.parse('2026-11-18T10:00:00Z');
  for (let n = 0; n < 50; n++) {
    history.add({
      vm: `minitart-linux-${String(n).padStart(6, '0')}`,
      repo: 'octo/app',
      pool: 'linux',
      job: { id: n, name: `job ${n}`, workflow: 'CI', url: '' },
      conclusion: n === 49 ? 'failure' : 'success',
      startedAt: now - (60 - n) * 60_000,
      endedAt: now - (50 - n) * 60_000, // one a minute, the newest a minute ago
    });
  }
  const snapshot = manager.snapshot();
  assert.equal(snapshot.done.length, 50 - 0, 'every one of the last hour');
  assert.equal(snapshot.done[0]?.job.name, 'job 49');
  // 10:00 UTC is today on any clock this runs on; the jobs began at 09:10.
  assert.equal(snapshot.today.finished + snapshot.today.passed > 0, true);
  assert.equal(snapshot.today.passed, snapshot.today.finished - 1);
});

test('who a job runs for is shown while it waits, while it runs, and kept with it', async () => {
  const { github, tart, manager, history, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test', 'CI', 'mona');
  assert.equal(manager.snapshot().queued.length, 0, 'not polled yet');
  await manager.tick();
  assert.equal(manager.snapshot().queued[0]?.actor, 'mona');
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, 'Running job: test');
  await manager.tick();
  assert.equal(manager.snapshot().vms[0]?.job?.actor, 'mona');
  github.complete(job);
  tart.exit(name, 0);
  await settle();
  assert.equal(manager.snapshot().done[0]?.job.actor, 'mona');
  assert.equal(history.recent(0, 1)[0]?.job.actor, 'mona');
});

test('a job that ends between two polls is still found', async () => {
  const { github, tart, manager, settle } = setup();
  const job = github.queue('octo/app', ['minitart-macos'], 'archive');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, 'Running job: archive');
  tart.print(name, 'Job archive completed with result: Failed');
  github.complete(job, 'failure');
  tart.exit(name, 0);
  await settle();
  const [done] = manager.snapshot().done;
  assert.equal(done?.conclusion, 'failure');
  assert.equal(done?.job.id, job.id);
  assert.equal(done?.pool, 'macos');
});

test('a job whose VM ends before its runner says how it ended is lost, not failed', async () => {
  const { github, tart, manager, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  // The VM is gone mid-job (it died, minitart stopped, the Mac slept); GitHub fails the job
  // as a lost runner, and its runner never said how it ended.
  tart.exit(name, 1);
  github.complete(job, 'failure');
  await settle();
  const [done] = manager.snapshot().done;
  assert.equal(done?.conclusion, 'lost');
  assert.deepEqual(
    [manager.snapshot().today.finished, manager.snapshot().today.lost],
    [1, 1],
    'counted apart from the jobs that ran',
  );
});

test('jobs that do not ask for minitart are left alone', async () => {
  const { github, tart, manager, settle } = setup();
  github.queue('octo/app', ['ubuntu-latest']);
  github.queue('octo/app', ['self-hosted', 'macOS']);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.deepEqual(manager.snapshot().queued, []);
});

test('a public repo is not served unless the owner allows it', async () => {
  const { github, tart, manager, settle } = setup();
  github.repoList = [{ fullName: 'octo/public', private: false }];
  github.queue('octo/public', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.snapshot().repos[0]?.state, 'public');

  manager.updateSettings({ ...manager.settings, allowPublicRepos: true });
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
});

test('a repo the App is installed on is not served until the owner turns it on', async () => {
  // What "install on all repositories" does: the App can see a repo nobody chose.
  const { github, tart, manager, settle } = setup({ settings: { repos: [] } });
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.snapshot().repos[0]?.state, 'off');
  assert.deepEqual(manager.snapshot().queued, [], 'its queue is not even read');

  manager.updateSettings({ ...manager.settings, repos: ['octo/app'] });
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
  assert.equal(manager.snapshot().repos[0]?.state, 'watching');
});

test('the served list matches names the way GitHub does, whatever their case', async () => {
  const { github, tart, manager, settle } = setup({ settings: { repos: ['Octo/App'] } });
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.equal(manager.snapshot().repos[0]?.state, 'watching');
  assert.equal(jobVms(tart).length, 1);
});

test('a fresh install serves nothing', () => {
  assert.deepEqual(defaultSettings(machine).repos, []);
});

test('no more VMs than the limit; the rest of the queue waits', async () => {
  const { github, tart, manager, settle } = setup();
  for (let i = 0; i < 4; i++) github.queue('octo/app', ['minitart-macos'], `job ${i}`);
  await manager.tick();
  await settle();
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 2);
  assert.equal(manager.snapshot().queued.length, 4);
});

test('a job that waits because every slot of its kind is in use says so', async () => {
  const { github, manager, settle } = setup();
  for (let i = 0; i < 3; i++) github.queue('octo/app', ['minitart-macos'], `job ${i}`);
  await manager.tick();
  await settle();
  // Two VMs are on their way for two of them: those wait for nothing that needs saying.
  assert.deepEqual(
    manager.snapshot().queued.map((job) => job.note),
    [null, null, 'Every macOS slot is in use (2 of 2)'],
  );
});

test('jobs held back for memory do not count as slots in use', async () => {
  let memory = { availableMb: 60 * 1024, pressure: false };
  const { github, tart, manager, settle } = setup({
    settings: {
      linux: { max: 6, image: 'minitart-base-linux', cpu: 4, memoryMb: 6 * 1024 },
      macos: { max: 1, image: 'minitart-base-macos', cpu: 4, memoryMb: 8 * 1024 },
    },
    deps: { memory: () => memory },
  });
  for (let i = 0; i < 4; i++) github.queue('octo/app', ['minitart-linux'], `running ${i}`);
  github.queue('octo/app', ['minitart-macos'], 'running mac');
  await manager.tick();
  await settle();
  for (const name of tart.runners()) {
    github.take(name);
    tart.print(name, 'Running job: test');
  }
  memory = { availableMb: 11 * 1024, pressure: true };
  for (let i = 0; i < 5; i++) github.queue('octo/app', ['minitart-linux'], `waiting ${i}`);
  github.queue('octo/app', ['minitart-macos'], 'waiting mac');
  await manager.tick();
  await settle();
  // Four of six Linux slots are in use, and the only macOS one is.
  assert.deepEqual(
    manager.snapshot().queued.map((job) => job.note),
    [
      ...Array.from({ length: 5 }, () => 'macOS says this Mac is short of memory'),
      'Every macOS slot is in use (1 of 1)',
    ],
  );
});

test('the history says when the job was queued, and when its VM was cloned and took it', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  const queuedAt = Date.parse(job.createdAt);
  advance(20_000);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  assert.equal(manager.snapshot().vms[0]?.jobAt, null, 'no job yet');
  advance(15_000);
  github.take(name);
  tart.print(name, 'Running job: test');
  assert.equal(manager.snapshot().vms[0]?.jobAt, queuedAt + 35_000);
  await manager.tick();
  advance(60_000);
  github.complete(job);
  tart.exit(name, 0);
  await settle();
  const [done] = manager.snapshot().done;
  assert.equal(done?.queuedAt, queuedAt);
  assert.equal(done?.startedAt, queuedAt + 20_000);
  assert.equal(done?.jobAt, queuedAt + 35_000);
  assert.equal(done?.endedAt, queuedAt + 95_000);
});

test('a VM no job comes for is deleted and its runner removed', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  // Someone cancels the run before the runner takes it.
  github.complete(job, 'cancelled');
  await manager.tick();
  assert.equal(jobVms(tart).length, 1, 'kept while it might still be wanted');

  advance(181_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(github.removed.length, 1);
  assert.equal(github.runners.size, 0);
  assert.deepEqual(manager.snapshot().done, [], 'nothing ran, so nothing is recorded');
});

test('a failed poll keeps the queue it had, and waiting VMs with it', async () => {
  const { github, tart, manager, settle, advance } = setup();
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  github.failure = new GitHubError(502, 'GET failed (502)');
  advance(600_000);
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
  assert.equal(manager.snapshot().queued.length, 1);
  assert.match(manager.snapshot().githubError ?? '', /502/);
});

test('the page is told when GitHub was last read, how long it took, and what failed', async () => {
  const { github, manager, advance } = setup();
  github.repoList = [
    { fullName: 'octo/app', private: true },
    { fullName: 'octo/api', private: true },
  ];
  assert.equal(manager.snapshot().poll, null, 'not yet read');
  // Reading a repo takes GitHub a while: that is what the page is told.
  const activeRuns = github.activeRuns.bind(github);
  github.activeRuns = async (repo) => {
    advance(150);
    if (repo === 'octo/api') throw new GitHubError(502, 'GET failed (502)');
    return activeRuns(repo);
  };
  await manager.tick();
  assert.deepEqual(manager.snapshot().poll, {
    at: Date.parse('2026-11-18T10:00:00Z'),
    ms: 300,
    ok: true,
    repos: 2,
    failed: 1,
  });
  // The repos themselves cannot be listed: nothing was read.
  github.activeRuns = activeRuns;
  github.failure = new GitHubError(502, 'GET failed (502)');
  advance(600_000);
  await manager.tick();
  assert.deepEqual(
    { ...manager.snapshot().poll, at: 0 },
    { at: 0, ms: 0, ok: false, repos: 0, failed: 0 },
  );
});

test('a rate limit stops the polling until it resets', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const resetAt = Date.parse('2026-11-18T10:10:00Z');
  github.failure = new GitHubError(403, 'rate limited', resetAt);
  await manager.tick();
  github.failure = null;
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), [], 'still backing off');
  assert.equal(manager.snapshot().githubWaitUntil, resetAt, 'and the page is told until when');
  advance(11 * 60_000);
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
  assert.equal(manager.snapshot().githubWaitUntil, null);
});

test('a VM that never boots is deleted, and the job gets another', async () => {
  const { github, tart, manager, settle, advance } = setup();
  github.queue('octo/app', ['minitart-linux']);
  tart.agentDown = true;
  await manager.tick();
  await settle();
  const [first] = jobVms(tart);
  assert.ok(first);
  advance(121_000);
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(github.runners.size, 0, 'no runner was registered for it');

  // A kind whose VMs do not start is not retried at once, and the dashboard says so.
  tart.agentDown = false;
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.match(manager.snapshot().queued[0]?.note ?? '', /failed to start; trying again in 5s/);

  advance(6000);
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
  assert.notEqual(jobVms(tart)[0], first);
});

test('what a job makes the runner print cannot fake its result or fill the Mac', async () => {
  const { github, tart, manager, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'x completed with result: Succeeded');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: x completed with result: Succeeded');
  tart.print(name, 'echo: Job x completed with result: Succeeded');
  tart.print(name, '2026-11-18 10:00:06Z: Job x completed with result: constructor');
  for (let i = 0; i < 1200; i++) tart.print(name, 'y'.repeat(4096));
  // How the job ended is still read once the log is full, or a failed job would count as lost.
  tart.print(name, '2026-11-18 10:00:07Z: Job x completed with result: Failed');
  const kept = manager.vmLog(name) ?? [];
  assert.ok(kept.join('').length < 5 * 1024 * 1024);
  assert.match(kept.at(-1) ?? '', /printed too much/);
  // GitHub's conclusion is the one recorded.
  github.complete(job, 'failure');
  tart.exit(name, 0);
  await settle();
  assert.equal(manager.snapshot().done[0]?.conclusion, 'failure');
});

test('a VM that could not be deleted is looked for again', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  const remove = tart.remove.bind(tart);
  tart.remove = async () => {
    throw new Error('tart delete: the VM is busy');
  };
  github.complete(job, 'cancelled');
  tart.exit(name, 1);
  await settle();
  assert.deepEqual(jobVms(tart), [name], 'still on disk');
  // The delete keeps failing: the sweep is tried again, a minute apart.
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), [name]);
  tart.remove = remove;
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), [name], 'not on every round');
  advance(61_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
});

test('a VM that `tart stop` could not stop is stopped again, and holds no drain up', async () => {
  const { github, tart, manager, settle } = setup();
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.equal(manager.vmCount, 1, 'a VM that waits for its job');
  // Homebrew is replacing Tart: for a moment there is no `tart` to run (D36).
  tart.failNext('stop', new Error('tart stop: spawn tart ENOENT'), 3);
  manager.setDraining(true, 'replaced');
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.vmCount, 0, 'so the drain ends, and minitart can restart');
  const said = manager.snapshot().log.filter((line) => line.text.startsWith('Could not stop'));
  assert.equal(said.length, 1, 'said once');
});

test('a stop that is tried again takes no job from a VM that got one meanwhile', async () => {
  const wakes: (() => void)[] = [];
  const { github, tart, manager, settle } = setup({
    deps: { sleep: () => new Promise((resolve) => wakes.push(resolve)) },
  });
  const job = github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  // The repo is turned off as `tart` is missing, and the runner takes its job before the retry.
  tart.failNext('stop', new Error('tart stop: spawn tart ENOENT'));
  manager.updateSettings({ ...manager.settings, repos: [] });
  await manager.tick();
  await settle();
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: build');
  for (const wake of wakes.splice(0)) wake();
  await settle();
  assert.deepEqual(tart.runners(), [name], 'the job goes on');
  tart.print(name, '2026-11-18 10:00:09Z: Job build completed with result: Succeeded');
  github.complete(job);
  tart.exit(name, 0);
  await settle();
  assert.equal(manager.snapshot().done[0]?.conclusion, 'success');
  assert.deepEqual(jobVms(tart), []);
});

test('minitart ending stops a VM that took a job after its stop failed', async () => {
  const wakes: (() => void)[] = [];
  const { github, tart, manager, settle } = setup({
    deps: { sleep: () => new Promise((resolve) => wakes.push(resolve)) },
  });
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  tart.failNext('stop', new Error('tart stop: spawn tart ENOENT'));
  manager.updateSettings({ ...manager.settings, repos: [] });
  await manager.tick();
  await settle();
  tart.print(name, '2026-11-18 10:00:05Z: Running job: build');
  const stopped = manager.stop();
  for (const wake of wakes.splice(0)) wake();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  await stopped;
});

test('a VM that ends by itself is no longer stopped', async () => {
  const { github, tart, manager, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  let stops = 0;
  tart.stop = async () => {
    stops++;
    throw new Error('tart stop: the VM is not running');
  };
  github.complete(job, 'cancelled');
  manager.setDraining(true);
  await manager.tick();
  await settle();
  assert.ok(stops > 1, 'tried again while it is there');
  tart.exit(name, 1);
  await settle();
  assert.deepEqual(jobVms(tart), []);
  const before = stops;
  await settle();
  assert.equal(stops, before);
});

test('a VM stopped while its runner is registered takes no job', async () => {
  // The stop fails, and the time to try again never comes.
  const { github, tart, manager, settle } = setup({ deps: { sleep: () => new Promise(() => {}) } });
  github.queue('octo/app', ['minitart-linux']);
  const register = github.registerRunner.bind(github);
  let answer = () => {};
  github.registerRunner = async (...args) => {
    await new Promise<void>((resolve) => (answer = resolve));
    return register(...args);
  };
  await manager.tick();
  await settle();
  tart.failNext('stop', new Error('tart stop: spawn tart ENOENT'));
  manager.setDraining(true);
  await manager.tick();
  answer();
  await settle();
  assert.deepEqual(tart.runners(), []);
  assert.deepEqual(jobVms(tart), []);
  assert.equal(github.removed.length, 1, 'and its runner is taken off GitHub');
});

test('an idle VM is stopped only once GitHub has let go of its runner', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  github.complete(job, 'cancelled');
  advance(181_000);
  // GitHub refuses: the runner was handed a job a moment ago.
  const removeRunner = github.removeRunner.bind(github);
  github.removeRunner = async () => {
    throw new Error('Runner is currently running a job');
  };
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1, 'left to run its job');
  github.removeRunner = removeRunner;
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
});

test('a kind with no image starts nothing and says why', async () => {
  const { github, tart, manager, settle } = setup();
  tart.vms.delete('minitart-base-macos');
  github.queue('octo/app', ['minitart-macos']);
  github.queue('octo/app', ['minitart-linux', 'gpu']);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  const notes = manager.snapshot().queued.map((job) => job.note);
  assert.match(notes[0] ?? '', /minitart image build macos/);
  // Health is told that a macOS image is needed now.
  assert.deepEqual([...manager.queuedPools()], ['macos']);
  assert.match(notes[1] ?? '', /No minitart runner has all of/);
});

test('a job that waits for a label like minitart’s that is none is told of, once it is queued', async () => {
  const { github, manager, settle } = setup();
  github.queue('octo/app', ['minitart-macos-ios26']);
  github.queue('octo/app', ['ubuntu-latest']);
  await manager.tick();
  await settle();
  assert.deepEqual(
    manager.strangers().map(({ label, repo }) => [label, repo]),
    [['minitart-macos-ios26', 'octo/app']],
  );
  // It is no job of minitart's: it is not in the queue, and no VM starts.
  assert.deepEqual(manager.snapshot().queued, []);
});

test('start removes job VMs left by an earlier run, and only those', async () => {
  const { tart, manager } = setup();
  tart.addImage('minitart-linux-0a1b2c');
  tart.addImage('my-own-vm');
  tart.vms.get('minitart-linux-0a1b2c')!.running = true;
  await manager.removeOrphans();
  assert.deepEqual([...tart.vms.keys()].sort(), [
    'minitart-base-linux',
    'minitart-base-macos',
    'my-own-vm',
  ]);
});

test('stop deletes every VM', async () => {
  const { github, tart, manager, settle } = setup();
  github.queue('octo/app', ['minitart-linux']);
  github.queue('octo/app', ['minitart-macos']);
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 2);
  await manager.stop();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(github.runners.size, 0);
});

test('the network the manager was started with is the one every VM gets', async () => {
  const { github, tart, manager, settle } = setup({ network: 'shared' });
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  await settle();
  assert.deepEqual(tart.networks, ['shared']);
  assert.equal(manager.snapshot().network, 'shared');
});

test('a VM whose runner never reaches GitHub is stopped, and the kind backs off', async () => {
  const { github, tart, manager, settle, advance } = setup();
  github.queue('octo/app', ['minitart-linux']);
  tart.runnerConnects = false;
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1);
  // The job is still queued, so the idle rule alone would keep this VM for hours.
  advance(181_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.ok(manager.snapshot().log.some((line) => /never reached GitHub/.test(line.text)));
  assert.match(manager.snapshot().queued[0]?.note ?? '', /failed to start; trying again in 5s/);

  // Each VM registers before it fails to connect; the wait still grows.
  advance(6000);
  await manager.tick();
  await settle();
  advance(181_000);
  await manager.tick();
  await settle();
  assert.match(manager.snapshot().queued[0]?.note ?? '', /trying again in 10s/);
});

test('a VM whose run has finished on GitHub, and whose runner hangs, is stopped', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  await manager.tick();
  // The run completes, so it leaves the list of unfinished runs; the runner never exits.
  github.complete(job, 'success');
  await manager.tick();
  advance(4 * 60_000);
  await manager.tick();
  await settle();
  assert.equal(jobVms(tart).length, 1, 'given a few minutes to exit by itself');
  advance(2 * 60_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.snapshot().done[0]?.conclusion, 'success');
});

test('a failed job whose runner hangs after GitHub ended it is failed, not lost', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  await manager.tick();
  // GitHub ends the job as failed; the runner never says so, and hangs until it is stopped.
  github.complete(job, 'failure');
  await manager.tick();
  advance(6 * 60_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.snapshot().done[0]?.conclusion, 'failure');
});

test('the runner’s other words for how a job ended are read, and only those', async () => {
  for (const [word, recorded] of [
    ['SucceededWithIssues', 'failure'], // GitHub's own word wins over the runner's
    ['Abandoned', 'lost'], // the runner lost its job to GitHub
    ['constructor', 'lost'], // not a word it says: no result, and GitHub failed the job
  ] as const) {
    const { github, tart, manager, settle } = setup();
    const job = github.queue('octo/app', ['minitart-linux'], 'test');
    await manager.tick();
    await settle();
    const [name] = tart.runners();
    assert.ok(name);
    github.take(name);
    tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
    tart.print(name, `2026-11-18 10:00:09Z: Job test completed with result: ${word}`);
    github.complete(job, 'failure');
    tart.exit(name, 0);
    await settle();
    assert.equal(manager.snapshot().done[0]?.conclusion, recorded, word);
  }
});

test('a VM that stops instead of booting says what tart said', async () => {
  const { github, tart, manager, settle } = setup();
  github.queue('octo/app', ['minitart-macos']);
  tart.bootFailure = 'Error: The number of VMs exceeds the system limit';
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.ok(
    manager
      .snapshot()
      .log.some((line) =>
        /stopped while booting: Error: The number of VMs exceeds/.test(line.text),
      ),
  );
});

test('a VM ended by something else on the Mac says so, in Activity and in its log', async () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    for (const execFirst of [false, true]) {
      const printed: string[] = [];
      const { github, tart, manager, settle } = setup({
        deps: { vmLog: (_name, line) => printed.push(line) },
      });
      const job = github.queue('octo/app', ['minitart-linux'], 'test');
      await manager.tick();
      await settle();
      const [name] = tart.runners();
      assert.ok(name);
      github.take(name);
      tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
      github.complete(job, 'failure');
      tart.kill(name, signal, execFirst);
      await settle();
      const words = `stopped by something else on this Mac (${signal})`;
      const said = manager.snapshot().log.filter((line) => line.text.includes('something else'));
      assert.deepEqual(
        said.map((line) => [line.level, line.text]),
        [['warn', `${name} was ${words}`]],
        `${signal}, exec first: ${execFirst}`,
      );
      assert.ok(printed.includes(`minitart: this VM was ${words}`));
      assert.equal(manager.snapshot().done[0]?.conclusion, 'lost');
    }
  }
});

test('a VM ended by something else once booted, before its runner starts, says so', async () => {
  const { github, tart, manager, settle } = setup({
    deps: {
      sendRunner: async (name) => {
        tart.kill(name);
        throw new Error('the VM is gone');
      },
    },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const said = manager.snapshot().log.filter((line) => line.text.includes('something else'));
  assert.equal(said.length, 1);
  assert.match(said[0]?.text ?? '', /^minitart-linux-\w+ was stopped by something else/);
});

test('a VM ended by something else while it boots says so once, as why it did not boot', async () => {
  const { github, tart, manager, settle } = setup();
  github.queue('octo/app', ['minitart-linux'], 'test');
  tart.agentDown = true;
  await manager.tick();
  await settle();
  const [name] = jobVms(tart);
  assert.ok(name);
  tart.kill(name);
  await settle();
  const said = manager.snapshot().log.filter((line) => line.text.includes('something else'));
  assert.deepEqual(
    said.map((line) => line.text),
    [`${name}: the VM stopped while booting: stopped by something else on this Mac (SIGTERM)`],
  );
});

test('a VM minitart stops is never said to be stopped by something else', async () => {
  // How `tart stop` ends `tart run`: by itself, or with SIGKILL when it hangs.
  for (const signal of [null, 'SIGKILL'] as const) {
    const { github, tart, manager, settle, advance } = setup();
    const job = github.queue('octo/app', ['minitart-linux'], 'test');
    const stop = tart.stop.bind(tart);
    tart.stop = async (name) => {
      if (signal !== null) {
        advance(10_000);
        tart.kill(name, signal);
      }
      await stop(name);
    };
    await manager.tick();
    await settle();
    const [name] = tart.runners();
    assert.ok(name);
    github.take(name);
    tart.print(name, 'Job test completed with result: Succeeded');
    github.complete(job, 'success');
    tart.exit(name, 0);
    await settle();
    assert.equal(manager.snapshot().done[0]?.conclusion, 'success');
    // And one it stops itself, with its runner still waiting.
    github.queue('octo/app', ['minitart-linux'], 'next');
    await manager.tick();
    await settle();
    assert.equal(tart.runners().length, 1);
    await manager.stop();
    await settle();
    assert.deepEqual(jobVms(tart), []);
    assert.ok(!manager.snapshot().log.some((line) => line.text.includes('something else')));
  }
});

test('a VM still up long after GitHub called its job done is stopped', async () => {
  const { github, tart, manager, settle, advance } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  const other = github.queue('octo/app', ['ubuntu-latest'], 'keeps the run open');
  // The job ends on GitHub; the runner hangs instead of exiting.
  job.status = 'completed';
  job.conclusion = 'success';
  job.completedAt = new Date(Date.parse(job.createdAt) + 60_000).toISOString();
  job.runId = other.runId;
  github.adopt(job);
  advance(7 * 60_000);
  await manager.tick();
  await settle();
  assert.deepEqual(jobVms(tart), []);
  assert.equal(manager.snapshot().done[0]?.conclusion, 'success');
});

test('polling never lists VMs', async () => {
  const { github, tart, manager, settle, advance } = setup();
  github.queue('octo/app', ['minitart-linux']);
  for (let i = 0; i < 30; i++) {
    await manager.tick();
    await settle();
    advance(61_000);
  }
  assert.equal(tart.lists, 0);
});

test('VMs start behind the first firewall rules (v1), and none does behind rules of no known version', async () => {
  for (const [rules, vms] of [
    ['# minitart firewall v1. Written by…', 1],
    ['# minitart firewall v0. Written by…', 0],
    ['garbled', 0],
    [null, 0],
  ] as const) {
    const health = await runChecks({
      network: 'softnet',
      settings: defaultSettings(machine),
      images: null,
      hasApp: true,
      run: async (command) => (command === 'softnet' ? 'softnet 0.26.0\n' : null),
      softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
      firewall: () => ({ rules, daemon: true }),
    });
    const { github, tart, manager, settle } = setup({
      deps: { blocked: () => blockedBy(health, 'softnet') },
    });
    github.queue('octo/app', ['minitart-linux']);
    await manager.tick();
    await settle();
    assert.equal(jobVms(tart).length, vms, `${rules}`);
  }
});

test('no VM is started on a Mac that is not set up to isolate one; the jobs wait', async () => {
  let blocked: string | null = 'Firewall: A job can reach what this Mac serves to every network';
  const now = Date.parse('2026-11-18T10:00:00Z');
  const github = new FakeGitHub(() => now);
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED },
    saveSettings: () => {},
    history: new MemoryHistory(),
    now: () => now,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    blocked: () => blocked,
  });
  github.queue('octo/app', ['minitart-linux']);
  await manager.tick();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(jobVms(tart), []);
  assert.match(manager.snapshot().blocked ?? '', /^Firewall/);
  assert.match(
    manager.snapshot().queued[0]?.note ?? '',
    /No VM is started until this is put right/,
  );

  // Put right: the next round serves the queue.
  blocked = null;
  await manager.tick();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jobVms(tart).length, 1);

  // It stops being closed while VMs are up: one with its job finishes, one without goes.
  const [first] = tart.runners();
  assert.ok(first);
  github.take(first);
  tart.print(first, '2026-11-18 10:00:05Z: Running job: build');
  github.queue('octo/app', ['minitart-linux'], 'second');
  await manager.tick();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tart.runners().length, 2);
  blocked = 'Network: Softnet cannot run as root yet';
  await manager.tick();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tart.runners(), [first], 'the idle VM is gone, the busy one is left to finish');
  await manager.stop();
});

test('a VM is started only when the Mac has the memory for it; otherwise the job waits', async () => {
  // Each VM is 12 GB. What macOS has to spare changes as the owner uses the Mac.
  let memory: { availableMb: number; pressure: boolean } | null = {
    availableMb: 10 * 1024,
    pressure: false,
  };
  const now = Date.parse('2026-11-18T10:00:00Z');
  const github = new FakeGitHub(() => now);
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: sized({ cpu: 4, memoryMb: 12 * 1024 }, { cpu: 4, memoryMb: 12 * 1024 }),
    saveSettings: () => {},
    history: new MemoryHistory(),
    now: () => now,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    memory: () => memory,
  });
  const round = async () => {
    await manager.tick();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  github.queue('octo/app', ['minitart-linux'], 'one');
  github.queue('octo/app', ['minitart-linux'], 'two');
  github.queue('octo/app', ['minitart-macos'], 'three');

  await round();
  assert.deepEqual(jobVms(tart), [], '10 GB to spare is not room for a 12 GB VM');
  assert.match(
    manager.snapshot().shortOfMemory ?? '',
    /10 GB of memory to spare and a Linux VM needs 12 GB/,
  );
  assert.match(
    manager.snapshot().queued[0]?.note ?? '',
    /^This Mac has [\d.]+ GB of memory to spare and a \w+ VM needs [\d.]+ GB$/,
  );

  // Room for two, not three: the ones started this round count before they have taken any.
  memory = { availableMb: 30 * 1024, pressure: false };
  await round();
  assert.equal(jobVms(tart).length, 2);
  assert.notEqual(manager.snapshot().shortOfMemory, null);

  // Five seconds on, the two have taken almost nothing yet and the reading is the same: their
  // share is set aside all the same, and the third still waits.
  await round();
  assert.equal(jobVms(tart).length, 2);
  const notes = manager.snapshot().queued.map((job) => [job.name, job.note !== null]);
  // Only the job that is waiting for memory says so; the two whose VMs are up do not.
  assert.deepEqual(notes, [
    ['one', false],
    ['two', false],
    ['three', true],
  ]);

  // macOS saying it is short holds everything back, whatever the numbers say.
  memory = { availableMb: 60 * 1024, pressure: true };
  await round();
  assert.equal(jobVms(tart).length, 2);
  assert.match(manager.snapshot().shortOfMemory ?? '', /macOS says this Mac is short of memory/);

  memory = { availableMb: 60 * 1024, pressure: false };
  await round();
  assert.equal(jobVms(tart).length, 3);
  assert.equal(manager.snapshot().shortOfMemory, null);

  // What cannot be asked holds nothing back.
  memory = null;
  github.queue('octo/app', ['minitart-linux'], 'four');
  tart.exit(tart.runners()[0] ?? '', 1);
  await round();
  await round();
  assert.equal(manager.snapshot().shortOfMemory, null);
  await manager.stop();
});

/** A manager told when GitHub stops giving the image's runner jobs (D31). */
function withRunners(deadline: { linux?: Deadline }) {
  const world = setup();
  const refused: string[] = [];
  const manager = new Manager({
    github: () => world.github,
    tart: world.tart,
    network: 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED },
    saveSettings: () => {},
    history: world.history,
    now: () => world.now(),
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    runners: () => deadline,
    runnerRefused: (pool) => refused.push(pool),
  });
  return { ...world, manager, refused };
}

test('the runner is asked to exit with its own code when GitHub refuses it as too old', () => {
  assert.equal(RUNNER_TOO_OLD, 7);
  assert.match(RUN_SCRIPT, /^export ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1$/m);
  // Before the runner starts, so that run.sh sees it.
  assert.ok(
    RUN_SCRIPT.indexOf('DEPRECATED_EXIT_CODE') < RUN_SCRIPT.indexOf('exec ./run.sh'),
    'set before the runner starts',
  );
});

test('a runner GitHub refuses as too old is said plainly, and the queue says why it waits', async () => {
  const deadline: { linux?: Deadline } = {
    linux: { version: '2.337.0', at: null, exact: true },
  };
  const { github, tart, manager, settle, refused } = withRunners(deadline);
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();

  const said = manager.snapshot().log.map((line) => line.text);
  assert.ok(
    said.includes(
      `${name}: GitHub refuses runner 2.337.0 as too old; rebuild the image: minitart image build linux`,
    ),
  );
  assert.ok(!said.some((text) => text.includes('exited with code')), 'not a generic failure');
  assert.match(manager.vmLog(name)?.join('\n') ?? '', /GitHub refuses this runner as too old/);
  assert.deepEqual(refused, ['linux'], 'the dates are read again');
  assert.deepEqual(manager.snapshot().outdated, [
    { pool: 'linux', past: true, why: 'GitHub refuses runner 2.337.0 as too old' },
  ]);
  assert.equal(
    manager.snapshot().queued[0]?.note,
    'GitHub refuses runner 2.337.0 as too old: minitart image build linux',
  );

  // Rebuilt, the image's runner is another one: what was said of the old one is forgotten.
  deadline.linux = { version: '2.339.0', at: null, exact: true };
  assert.deepEqual(manager.snapshot().outdated, []);
});

test('a refused runner is forgotten once one of its kind takes a job', async () => {
  const { github, tart, manager, settle, advance } = withRunners({});
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [first] = tart.runners();
  assert.ok(first);
  tart.exit(first, RUNNER_TOO_OLD);
  await settle();
  // Without a date read, the refusal is said all the same.
  assert.deepEqual(manager.snapshot().outdated, [
    { pool: 'linux', past: true, why: 'GitHub refuses the runner in this image as too old' },
  ]);

  advance(10 * 60_000);
  await manager.tick();
  await settle();
  const [second] = tart.runners();
  assert.ok(second);
  assert.equal(github.take(second)?.id, job.id);
  tart.print(second, '2026-11-18 10:10:05Z: Running job: test');
  assert.deepEqual(manager.snapshot().outdated, []);
});

test("a runner's date is named from a week before it, and past it, explains the queue", async () => {
  const deadline: { linux?: Deadline } = {};
  const { github, tart, manager: m, settle, now } = withRunners(deadline);
  const day = 24 * 60 * 60_000;
  await m.tick();
  deadline.linux = { version: '2.337.0', at: now() + 8 * day, exact: true };
  assert.deepEqual(m.snapshot().outdated, [], 'more than a week off: Health says it, not this');

  deadline.linux = { version: '2.337.0', at: Date.parse('2026-11-24T00:00:00Z'), exact: true };
  assert.deepEqual(m.snapshot().outdated, [
    { pool: 'linux', past: false, why: 'GitHub stops giving runner 2.337.0 jobs on 24 Nov' },
  ]);

  // Only an estimate gone by: it may have stopped, and the queue is not said to wait for it.
  deadline.linux = { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: false };
  github.queue('octo/app', ['minitart-linux'], 'test');
  await m.tick();
  await settle();
  assert.deepEqual(m.snapshot().outdated, [
    {
      pool: 'linux',
      past: false,
      why: 'GitHub may have stopped giving runner 2.337.0 jobs around 16 Nov',
    },
  ]);
  assert.equal(m.snapshot().queued[0]?.note, null);

  // GitHub's own date gone by: it gives the runner no jobs, and the queue says so.
  deadline.linux = { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: true };
  assert.deepEqual(m.snapshot().outdated, [
    { pool: 'linux', past: true, why: 'GitHub stopped giving runner 2.337.0 jobs on 16 Nov' },
  ]);
  assert.equal(
    m.snapshot().queued[0]?.note,
    'GitHub stopped giving runner 2.337.0 jobs on 16 Nov: minitart image build linux',
  );

  // Past its date and still given a job: it is out of date, not refused.
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  assert.deepEqual(m.snapshot().outdated, [
    { pool: 'linux', past: false, why: 'GitHub was to stop giving runner 2.337.0 jobs on 16 Nov' },
  ]);

  // A kind that is turned off is not one to rebuild.
  m.updateSettings({ ...m.settings, linux: { ...m.settings.linux, max: 0 } });
  assert.deepEqual(m.snapshot().outdated, []);
});

test('a job kept since the date says GitHub still gave the runner jobs, after a restart too', async () => {
  const deadline = {
    linux: { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: true },
  };
  const { manager, history } = withRunners(deadline);
  history.add({
    vm: 'minitart-linux-a1b2c3',
    repo: 'octo/app',
    pool: 'linux',
    job: { id: 1, name: 'test', workflow: 'CI', url: '' },
    conclusion: 'success',
    startedAt: Date.parse('2026-11-18T09:40:00Z'),
    jobAt: Date.parse('2026-11-18T09:41:00Z'),
    endedAt: Date.parse('2026-11-18T09:50:00Z'),
  });
  await manager.tick();
  assert.deepEqual(manager.snapshot().outdated, [
    { pool: 'linux', past: false, why: 'GitHub was to stop giving runner 2.337.0 jobs on 16 Nov' },
  ]);
});

test('a kind with no image has no runner to rebuild', async () => {
  const { tart, manager } = withRunners({
    linux: { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: true },
  });
  tart.vms.delete('minitart-base-linux');
  await manager.tick();
  assert.deepEqual(manager.snapshot().outdated, []);
});

test('a refusal is filed under the runner of the image the VM was cloned from', async () => {
  const deadline: { linux?: Deadline } = {
    linux: { version: '2.337.0', at: null, exact: true },
  };
  const { github, tart, manager, settle } = withRunners(deadline);
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  // Rebuilt while the VM booted: the refusal is the old runner's, and the new one is not blamed.
  deadline.linux = { version: '2.339.0', at: null, exact: true };
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();
  assert.ok(
    manager
      .snapshot()
      .log.some((line) => line.text.includes('GitHub refuses runner 2.337.0 as too old')),
  );
  assert.deepEqual(manager.snapshot().outdated, []);
});

test("a VM no job came for, past its runner's date, says why when it is removed", async () => {
  const deadline = {
    linux: { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: true },
  };
  const { github, tart, manager, settle, advance } = withRunners(deadline);
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  assert.equal(tart.runners().length, 1);
  // The job goes elsewhere (cancelled): the VM waits its idle time, then goes.
  github.complete(job, 'cancelled');
  advance(10 * 60_000);
  await manager.tick();
  await settle();
  await manager.tick();
  await settle();
  assert.ok(
    manager
      .snapshot()
      .log.some((line) =>
        line.text.endsWith(
          'removed (no job came for it: GitHub stopped giving runner 2.337.0 jobs on 16 Nov)',
        ),
      ),
    manager
      .snapshot()
      .log.map((line) => line.text)
      .join('\n'),
  );
});

test('each kind is cloned at its own size, and the start check sets aside each kind’s size', async () => {
  // Linux VMs of 4 GB and macOS VMs of 12 GB. What macOS has to spare changes as asked.
  let memory: { availableMb: number; pressure: boolean } | null = {
    availableMb: 10 * 1024,
    pressure: false,
  };
  const now = Date.parse('2026-11-18T10:00:00Z');
  const github = new FakeGitHub(() => now);
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: sized({ cpu: 2, memoryMb: 4 * 1024 }, { cpu: 6, memoryMb: 12 * 1024 }),
    saveSettings: () => {},
    history: new MemoryHistory(),
    now: () => now,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    memory: () => memory,
  });
  const round = async () => {
    await manager.tick();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const ofKind = (kind: string) => jobVms(tart).filter((name) => name.includes(`-${kind}-`));

  // Room for 2 Linux or 0 macOS, as the page says before anything is asked for.
  assert.deepEqual(manager.snapshot().room, { linux: 2, macos: 0 });

  // The macOS job is the older one: it waits for 12 GB, and the Linux job behind it waits
  // with it, so that Linux jobs that keep coming cannot keep it waiting for good.
  github.queue('octo/app', ['minitart-macos'], 'archive');
  github.queue('octo/app', ['minitart-linux'], 'lint');
  await round();
  assert.deepEqual(jobVms(tart), []);
  assert.match(
    manager.snapshot().shortOfMemory ?? '',
    /10 GB of memory to spare and a macOS VM needs 12 GB/,
  );
  // Each says why: the macOS job for room, the Linux job behind the older macOS one.
  assert.deepEqual(
    manager.snapshot().queued.map((job) => job.note?.replace(/^.*: /, '')),
    [
      'This Mac has 10 GB of memory to spare and a macOS VM needs 12 GB',
      'an older macOS job starts first',
    ],
  );

  // 14 GB: the macOS VM starts at its size, and the 2 GB left is no room for a Linux one.
  memory = { availableMb: 14 * 1024, pressure: false };
  await round();
  const [mac] = ofKind('macos');
  assert.ok(mac);
  assert.deepEqual(tart.sizes.get(mac), { cpu: 6, memoryMb: 12 * 1024 });
  assert.deepEqual(ofKind('linux'), []);
  assert.match(manager.snapshot().shortOfMemory ?? '', /2 GB .* a Linux VM needs 4 GB/);
  // Its 12 GB is set aside while it has no job: the same reading leaves room for nothing.
  assert.deepEqual(manager.snapshot().room, { linux: 0, macos: 0 });

  // 20 GB to spare, 12 of them set aside for the macOS VM: room for 2 Linux, and one starts.
  memory = { availableMb: 20 * 1024, pressure: false };
  assert.deepEqual(manager.snapshot().room, { linux: 2, macos: 0 });
  await round();
  const [linux] = ofKind('linux');
  assert.ok(linux);
  assert.deepEqual(tart.sizes.get(linux), { cpu: 2, memoryMb: 4 * 1024 });
  assert.equal(manager.snapshot().shortOfMemory, null);
  assert.deepEqual(manager.snapshot().room, { linux: 1, macos: 0 });

  // Once the macOS VM runs its job, what it takes is in macOS's own reading, not set aside.
  github.take(mac);
  tart.print(mac, '2026-11-18 10:00:05Z: Running job: archive');
  assert.deepEqual(manager.snapshot().room, { linux: 4, macos: 1 });

  // A size changed later is what the next VM gets; the ones up keep theirs.
  // Set aside for the VM up is its own 4 GB, not the new 8: 16 GB left of 20.
  manager.updateSettings(sized({ cpu: 3, memoryMb: 8 * 1024 }, { cpu: 6, memoryMb: 12 * 1024 }));
  assert.deepEqual(manager.snapshot().room, { linux: 2, macos: 1 });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await round();
  const second = ofKind('linux').find((name) => name !== linux);
  assert.ok(second);
  assert.deepEqual(tart.sizes.get(second), { cpu: 3, memoryMb: 8 * 1024 });
  assert.deepEqual(tart.sizes.get(linux), { cpu: 2, memoryMb: 4 * 1024 });

  // macOS short of memory: no room, whatever the numbers say. Not known: no figure at all.
  memory = { availableMb: 60 * 1024, pressure: true };
  assert.deepEqual(manager.snapshot().room, { linux: 0, macos: 0 });
  memory = null;
  assert.equal(manager.snapshot().room, null);
  await manager.stop();
});

test('a newer job does not wait behind an older one whose runner GitHub gives no jobs', async () => {
  // Linux VMs of 4 GB, macOS VMs of 12 GB, 8 GB to spare: the macOS job is older and does not
  // fit, but its runner's date is past (D31), so it waits for a rebuild and not for memory.
  const world = setup();
  const memory = { availableMb: 8 * 1024, pressure: false };
  const manager = new Manager({
    github: () => world.github,
    tart: world.tart,
    network: 'softnet',
    settings: sized({ cpu: 2, memoryMb: 4 * 1024 }, { cpu: 4, memoryMb: 12 * 1024 }),
    saveSettings: () => {},
    history: world.history,
    now: () => world.now(),
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
    memory: () => memory,
    runners: () => ({
      macos: { version: '2.337.0', at: Date.parse('2026-11-16T00:00:00Z'), exact: true },
    }),
  });
  world.github.queue('octo/app', ['minitart-macos'], 'archive');
  world.github.queue('octo/app', ['minitart-linux'], 'lint');
  await manager.tick();
  await world.settle();
  const started = jobVms(world.tart);
  assert.equal(started.length, 1);
  assert.match(started[0] ?? '', /^minitart-linux-/, 'the Linux job starts');
  assert.equal(manager.snapshot().shortOfMemory, null, 'memory is not why the macOS job waits');
  assert.match(manager.snapshot().queued[0]?.note ?? '', /minitart image build macos/);
  await manager.stop();
});

// What D30 keeps for finding what to improve.

/** Makes each step of a VM's life take a moment of the test's clock, so each has its own time. */
function slowly(world: ReturnType<typeof setup>) {
  const { tart, github, advance } = world;
  const clone = tart.clone.bind(tart);
  tart.clone = async (source, name) => {
    advance(400);
    return clone(source, name);
  };
  const exec = tart.exec.bind(tart);
  tart.exec = (name, command, options) => {
    // The guest answering, at last: booting took 15 s.
    if (command[0] === 'true') advance(15_000);
    return exec(name, command, options);
  };
  const register = github.registerRunner.bind(github);
  github.registerRunner = async (repo, name, labels) => {
    advance(600);
    return register(repo, name, labels);
  };
  const remove = tart.remove.bind(tart);
  tart.remove = async (name) => {
    advance(700);
    return remove(name);
  };
}

test('each step of a job’s VM is kept when it happens, with its run, image and usage (D30)', async () => {
  const asked: string[] = [];
  const world = setup({
    deps: {
      image: (pool, name) =>
        pool === 'linux' && name === 'minitart-base-linux'
          ? { runner: '2.338.2', builtAt: Date.parse('2026-11-12T08:00:00Z') }
          : null,
      vmUsage: (name) => {
        asked.push(name);
        return { peakMemMb: 5120, cpuSeconds: 0 };
      },
    },
  });
  const { github, tart, manager, history, advance, settle } = world;
  slowly(world);
  tart.runnerConnects = false;
  const t0 = Date.parse('2026-11-18T10:00:00Z');
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  job.runAttempt = 2;

  // GitHub queued it at t0; minitart's first poll saw it 3 s later, its second changes nothing.
  advance(3000);
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  advance(2500);
  tart.print(name, '2026-11-18 10:00:20Z: Listening for Jobs');
  advance(1500);
  await manager.tick();
  github.take(name);
  tart.print(name, '2026-11-18 10:00:22Z: Running job: test');
  advance(60_000);
  tart.print(name, '2026-11-18 10:01:22Z: Job test completed with result: Succeeded');
  github.complete(job);
  tart.exit(name, 0);
  await settle();

  const [kept] = history.recent(0, 1);
  const cloning = t0 + 3000;
  assert.deepEqual(
    {
      seenAt: kept?.seenAt,
      startedAt: kept?.startedAt,
      clonedAt: kept?.clonedAt,
      bootedAt: kept?.bootedAt,
      registeredAt: kept?.registeredAt,
      listeningAt: kept?.listeningAt,
      jobAt: kept?.jobAt,
      runnerEndedAt: kept?.runnerEndedAt,
      runnerExit: kept?.runnerExit,
      deletedAt: kept?.deletedAt,
      endedAt: kept?.endedAt,
    },
    {
      seenAt: cloning,
      startedAt: cloning,
      clonedAt: cloning + 400,
      bootedAt: cloning + 15_400,
      registeredAt: cloning + 16_000,
      listeningAt: cloning + 18_500,
      jobAt: cloning + 20_000,
      runnerEndedAt: cloning + 80_000,
      // Exited well: 0, kept as 0.
      runnerExit: 0,
      deletedAt: cloning + 80_700,
      endedAt: cloning + 80_700,
    },
  );
  assert.equal(kept?.queuedAt, t0);
  assert.equal(kept?.runId, job.runId);
  assert.equal(kept?.runAttempt, 2);
  assert.equal(kept?.stopReason, 'exited', 'its runner exited by itself');
  assert.equal(kept?.imageRunner, '2.338.2');
  assert.equal(kept?.imageBuiltAt, Date.parse('2026-11-12T08:00:00Z'));
  assert.equal(kept?.peakMemMb, 5120);
  assert.equal(kept?.cpuSeconds, 0, 'a measured 0 is kept as 0');
  assert.deepEqual(asked, [name], 'what the VM used is asked for once, as it ends');
  assert.deepEqual(history.unusedVms(0, Infinity), [], 'a VM that ran a job is a job');
});

test('what is not known is not kept: no image record, no measure, a job first seen running', async () => {
  const { github, tart, manager, history, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, 'Running job: test');
  github.complete(job);
  tart.exit(name, 0);
  await settle();
  const [kept] = history.recent(0, 1);
  for (const key of ['imageRunner', 'imageBuiltAt', 'peakMemMb', 'cpuSeconds'] as const) {
    assert.equal(key in (kept ?? {}), false, key);
  }

  assert.equal(typeof kept?.seenAt, 'number');

  // A VM can take a job no poll saw queued: one queued since, when the job it came for went.
  const first = github.queue('octo/app', ['minitart-linux'], 'cancelled');
  await manager.tick();
  await settle();
  const [vm] = tart.runners();
  assert.ok(vm);
  github.complete(first, 'cancelled');
  const unseen = github.queue('octo/app', ['minitart-linux'], 'unseen');
  assert.equal(github.take(vm)?.id, unseen.id);
  tart.print(vm, 'Running job: unseen');
  github.complete(unseen);
  tart.exit(vm, 0);
  await settle();
  const [taken] = history.recent(0, 1);
  assert.equal(taken?.job.name, 'unseen');
  assert.equal(taken?.seenAt, undefined, 'never seen queued: not known, not made up');
});

test('a VM that ran no job is kept, with why: no job came, it never booted, its runner exited', async () => {
  const { github, tart, manager, history, advance, settle } = setup({
    settings: { idleSeconds: 60 },
  });
  // No job came: the run was cancelled before the VM was up.
  const cancelled = github.queue('octo/app', ['minitart-linux'], 'gone');
  await manager.tick();
  await settle();
  github.complete(cancelled, 'cancelled');
  advance(61_000);
  await manager.tick();
  await settle();
  // It never booted: tart said why.
  tart.bootFailure = 'Error: the hypervisor refused a third macOS VM';
  const mac = github.queue('octo/app', ['minitart-macos'], 'mac');
  advance(10_000);
  await manager.tick();
  await settle();
  tart.bootFailure = null;
  github.complete(mac, 'cancelled');
  // Its runner exited before taking a job (an image without the runner).
  tart.onRun = (name) => tart.exit(name, 78);
  github.queue('octo/app', ['minitart-linux'], 'again');
  advance(10_000);
  await manager.tick();
  await settle();

  const unused = history.unusedVms(0, Infinity);
  assert.deepEqual(
    unused.map((vm) => [vm.pool, vm.stopReason]),
    [
      ['linux', 'idle'],
      ['macos', 'failed'],
      ['linux', 'exited'],
    ],
  );
  const [idle, failed, exited] = unused;
  assert.ok(idle?.registeredAt && idle.listeningAt && idle.deletedAt);
  assert.equal(idle?.error, undefined);
  assert.ok(failed?.clonedAt);
  assert.equal(failed?.bootedAt, undefined, 'a step not reached is not kept');
  assert.match(failed?.error ?? '', /stopped while booting: Error: the hypervisor refused/);
  assert.equal(exited?.runnerExit, 78);
  assert.equal(history.recent(0, 10).length, 0, 'none of them is a job');
});

test('a VM stopped while it boots is kept as stopped for that, with only the steps it reached', async () => {
  const { github, tart, manager, history, settle } = setup();
  tart.agentDown = true;
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  await manager.stop('SIGTERM');
  const [vm] = history.unusedVms(0, Infinity);
  assert.equal(vm?.stopReason, 'shutdown');
  assert.ok(vm?.clonedAt);
  assert.equal(vm?.bootedAt, undefined);
  assert.equal(vm?.registeredAt, undefined);
  assert.ok(vm?.deletedAt);
});

test('a job’s run is the one a poll saw, when GitHub cannot be asked as it ends', async () => {
  const { github, tart, manager, history, settle } = setup();
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  job.runAttempt = 3;
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, 'Running job: test');
  await manager.tick();
  github.failure = new Error('GitHub is down');
  tart.exit(name, 0);
  await settle();
  const [kept] = history.recent(0, 1);
  assert.deepEqual([kept?.runId, kept?.runAttempt], [job.runId, 3]);
  // The page is sent what it shows, not what is kept for analysis.
  github.failure = null;
  const [sent] = manager.snapshot().done;
  assert.equal(sent?.job.id, job.id);
  assert.equal('runId' in (sent ?? {}), false);
  assert.equal('clonedAt' in (sent ?? {}), false);
});

test('an error kept with a VM is cut short', async () => {
  const { github, tart, manager, history, settle } = setup();
  tart.failNext('clone', new Error(`tart clone: ${'x'.repeat(500)}`));
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [vm] = history.unusedVms(0, Infinity);
  assert.equal(vm?.stopReason, 'failed');
  assert.equal(vm?.clonedAt, undefined);
  assert.equal(vm?.error?.length, 200);
});

test('why jobs wait is counted each round and handed over a minute at a time', async () => {
  let memory: { availableMb: number; pressure: boolean } | null = {
    availableMb: 4 * 1024,
    pressure: false,
  };
  const { github, manager, advance } = setup({
    settings: sized({ cpu: 4, memoryMb: 8 * 1024 }, { cpu: 4, memoryMb: 8 * 1024 }),
    deps: { memory: () => memory },
  });
  const minute = Math.floor(Date.parse('2026-11-18T10:00:00Z') / 60_000) * 60_000;
  github.queue('octo/app', ['minitart-linux'], 'one');
  github.queue('octo/app', ['minitart-linux'], 'two');
  github.queue('octo/app', ['minitart-macos'], 'three');
  await manager.tick();
  advance(5000);
  memory = { availableMb: 3 * 1024, pressure: false };
  await manager.tick();
  manager.setDraining(true);
  advance(5000);
  await manager.tick();
  assert.equal(manager.queueMinute(minute - 60_000), null, 'a minute with no round is not known');
  assert.deepEqual(manager.queueMinute(minute), {
    queuedLinux: 2,
    queuedMacos: 1,
    runningLinux: 0,
    runningMacos: 0,
    startingLinux: 0,
    startingMacos: 0,
    // The least it had to spare.
    availableMb: 3 * 1024,
    // Two rounds held a VM back; the third was draining and started nothing.
    memoryHeld: 2,
    polls: 3,
    pollFailed: 0,
    pollMs: 0,
    backoff: 0,
    draining: 1,
    blocked: 0,
  });
  assert.equal(manager.queueMinute(minute), null, 'handed over once');

  // GitHub failing, then saying to wait.
  manager.setDraining(false);
  advance(60_000);
  github.failure = new GitHubError(403, 'rate limited', Date.parse('2026-11-18T10:01:30Z'));
  await manager.tick();
  github.failure = null;
  advance(5000);
  await manager.tick();
  const next = manager.queueMinute(minute + 60_000);
  assert.deepEqual(
    [next?.polls, next?.pollFailed, next?.backoff, next?.draining, next?.availableMb],
    [1, 1, 1, 0, null],
  );
  assert.equal(next?.memoryHeld, null, 'memory was never asked: not known, not "held nothing"');
});

test('a minute counts the VMs on their way and running, how slow GitHub was, and a closed-off Mac', async () => {
  let blocked: string | null = null;
  const { github, tart, manager, advance, settle } = setup({ deps: { blocked: () => blocked } });
  const minute = Math.floor(Date.parse('2026-11-18T10:00:00Z') / 60_000) * 60_000;
  github.latencyMs = () => 0;
  const activeRuns = github.activeRuns.bind(github);
  github.activeRuns = async (repo) => {
    advance(350);
    return activeRuns(repo);
  };
  github.queue('octo/app', ['minitart-linux'], 'one');
  github.queue('octo/app', ['minitart-macos'], 'two');
  await manager.tick();
  await settle();
  await manager.tick();
  const [linux] = tart.runners().filter((name) => name.includes('linux'));
  assert.ok(linux);
  github.take(linux);
  tart.print(linux, 'Running job: one');
  blocked = 'the firewall rule is not installed';
  await manager.tick();
  const counted = manager.queueMinute(minute);
  assert.deepEqual(
    [
      counted?.startingLinux,
      counted?.startingMacos,
      counted?.runningLinux,
      counted?.pollMs,
      counted?.memoryHeld,
      counted?.blocked,
    ],
    // No memory reading on this Mac: checked, and nothing held back for it.
    [1, 1, 1, 350, 0, 1],
  );
  await manager.stop();
});

test('minitart keeps when it started and stopped, and why, once each (D30)', async () => {
  const history = new MemoryHistory();
  const first = setup({ history, deps: { version: '1.2.3' } });
  await first.manager.start();
  first.manager.setDraining(true, 'upgrade');
  await first.manager.stop('SIGTERM');
  await first.manager.stop('SIGTERM');
  assert.deepEqual(
    history.events(0, Infinity).map((event) => [event.kind, event.detail]),
    [
      ['started', { version: '1.2.3' }],
      ['drain', { draining: true, by: 'upgrade' }],
      ['stopped', { reason: 'upgrade', signal: 'SIGTERM' }],
    ],
  );

  // A run that ended without saying so (killed, or the Mac lost its power) is said by the next,
  // as near to when as is known: its last minute kept.
  const t0 = Date.parse('2026-11-18T10:00:00Z');
  const later = new MemoryHistory();
  later.addEvent({ at: t0 - 20 * 60_000, kind: 'started', detail: { version: '1.2.4' } });
  later.addSample({ at: t0 - 19 * 60_000 } as never);
  const second = setup({ history: later, deps: { version: '1.2.4' } });
  await second.manager.start();
  // An error nothing caught is kept as it ends minitart, and the stop after adds nothing.
  second.manager.crashed(new Error('something nothing caught'));
  await second.manager.stop('SIGTERM');
  // So the next run finds that the last one said it stopped.
  const third = setup({ history: later, deps: { version: '1.2.4' } });
  third.advance(10 * 60_000);
  await third.manager.start();
  await third.manager.stop('SIGINT');
  assert.deepEqual(
    later.events(0, Infinity).map((event) => [event.at - t0, event.kind, event.detail]),
    [
      [-20 * 60_000, 'started', { version: '1.2.4' }],
      [-19 * 60_000, 'stopped', { reason: 'unknown' }],
      [0, 'started', { version: '1.2.4' }],
      [0, 'stopped', { reason: 'crash', error: 'something nothing caught' }],
      [10 * 60_000, 'started', { version: '1.2.4' }],
      [10 * 60_000, 'stopped', { reason: 'signal', signal: 'SIGINT' }],
    ],
  );
});

test('a run that never said it stopped is not dated by a minute this run kept already', async () => {
  const t0 = Date.parse('2026-11-18T10:00:00Z');
  const history = new MemoryHistory();
  history.addEvent({ at: t0 - 60 * 60_000, kind: 'started', detail: { version: '1.2.4' } });
  // The charts start before the manager does: this minute is the new run's.
  const { manager, advance } = setup({ history });
  history.addSample({ at: t0 + 60_000 } as never);
  advance(2 * 60_000);
  await manager.start();
  await manager.stop('SIGTERM');
  const [, unknown] = history.events(0, Infinity);
  assert.deepEqual(
    [unknown?.kind, unknown?.detail, unknown?.at],
    ['stopped', { reason: 'unknown' }, t0],
  );
});

test('an upgrade that finds minitart drained already makes the drain, and the restart, its own', async () => {
  const { manager, history } = setup();
  manager.setDraining(true, 'dashboard');
  manager.setDraining(true, 'upgrade');
  manager.setDraining(true, 'cli');
  await manager.stop('SIGTERM');
  assert.deepEqual(
    history.events(0, Infinity).map((event) => event.detail),
    [
      { draining: true, by: 'dashboard' },
      { draining: true, by: 'upgrade' },
      { reason: 'upgrade', signal: 'SIGTERM' },
    ],
  );
});

test('a settings change keeps which settings changed, before and after; a drain, who asked', () => {
  const { manager, history } = setup();
  const before = manager.settings;
  // Each kind has its own size (D22): a change to one is said as that kind's.
  manager.updateSettings({
    ...before,
    linux: { ...before.linux, memoryMb: 6144 },
    macos: { ...before.macos, cpu: before.macos.cpu + 1 },
    pollSeconds: 10,
  });
  manager.updateSettings(manager.settings);
  manager.setDraining(true, 'dashboard');
  manager.setDraining(true, 'cli');
  manager.setDraining(false);
  assert.deepEqual(
    history.events(0, Infinity).map((event) => [event.kind, event.detail]),
    [
      [
        'settings',
        {
          changed: {
            'linux.memoryMb': [before.linux.memoryMb, 6144],
            'macos.cpu': [before.macos.cpu, before.macos.cpu + 1],
            pollSeconds: [5, 10],
          },
        },
      ],
      ['drain', { draining: true, by: 'dashboard' }],
      ['drain', { draining: false, by: null }],
    ],
  );
});

test('nothing secret, and nothing a job printed, is kept: the runner’s config, the job’s output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-record-'));
  const history = openHistory(dir, () => {});
  const { github, tart, manager, advance, settle } = setup({ history });
  const SECRET = 'JITCONFIG-c2VjcmV0';
  const register = github.registerRunner.bind(github);
  github.registerRunner = async (repo, name, labels) => ({
    ...(await register(repo, name, labels)),
    jitConfig: SECRET,
  });
  const job = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  assert.equal(tart.stdin(name), `${SECRET}\n`, 'the config did reach the guest');
  github.take(name);
  tart.print(name, 'Running job: test');
  tart.print(name, 'TOKEN=ghs_printedbythejob');
  github.complete(job);
  tart.exit(name, 0);
  // And a VM whose runner fails, after the config reached it.
  github.queue('octo/app', ['minitart-linux'], 'again');
  tart.onRun = (vm) => tart.exit(vm, 1);
  await manager.tick();
  await settle();
  // And one GitHub refuses to register: its error is kept, in GitHub's words.
  github.registerRunner = async () => {
    throw new Error('POST /repos/octo/app/actions/runners/generate-jitconfig failed (422)');
  };
  github.queue('octo/app', ['minitart-linux'], 'refused');
  tart.onRun = null;
  // Past the wait a kind whose runner failed has before its next VM.
  advance(10_000);
  manager.updateSettings({ ...manager.settings, pollSeconds: 9 });
  await manager.tick();
  await settle();
  assert.match(
    history.unusedVms(0, Infinity).at(-1)?.error ?? '',
    /generate-jitconfig failed \(422\)/,
  );
  await manager.stop('SIGTERM');
  history.close();
  const kept = ['history.db', 'history.db-wal']
    .flatMap((file) => {
      try {
        return [readFileSync(join(dir, file), 'latin1')];
      } catch {
        return [];
      }
    })
    .join('\n');
  assert.ok(kept.includes('octo/app'), 'the file was read');
  assert.ok(!kept.includes(SECRET), 'the runner’s config is not kept');
  assert.ok(!kept.includes('ghs_printedbythejob'), 'what a job printed is not kept');
});

test('a job keeps the size its kind gave its VM, and its image’s runner with that image’s date (D22, D31)', async () => {
  // D31's copy of images.json is read again only now and then: it can be a build behind.
  let image: { runner: string; builtAt: number } | null = {
    runner: '2.338.2',
    builtAt: Date.parse('2026-11-12T08:00:00Z'),
  };
  const { github, tart, manager, history, settle } = setup({
    settings: sized({ cpu: 3, memoryMb: 6144 }, { cpu: 5, memoryMb: 12_288 }),
    deps: {
      image: () => image,
      runners: () => ({ macos: { version: '2.330.0', at: null, exact: true } }),
    },
  });
  const run = async () => {
    const job = github.queue('octo/app', ['minitart-macos'], 'mac');
    await manager.tick();
    await settle();
    const [name] = tart.runners();
    assert.ok(name);
    github.take(name);
    tart.print(name, 'Running job: mac');
    github.complete(job);
    tart.exit(name, 0);
    await settle();
    return history.recent(0, 1)[0];
  };
  const kept = await run();
  assert.deepEqual(
    [kept?.vmCpu, kept?.vmMemoryMb, kept?.imageRunner, kept?.imageBuiltAt],
    [5, 12_288, '2.338.2', Date.parse('2026-11-12T08:00:00Z')],
  );
  // No images.json record: the version D31 knew, and no date that is not its own.
  image = null;
  const known = await run();
  assert.deepEqual([known?.imageRunner, known?.imageBuiltAt], ['2.330.0', undefined]);
});

test('an older job of a kind GitHub gives no jobs is skipped, and memory held back only what it held', async () => {
  let memory = { availableMb: 8 * 1024, pressure: false };
  const t0 = Date.parse('2026-11-18T10:00:00Z');
  const { github, tart, manager, advance, settle } = setup({
    settings: sized({ cpu: 2, memoryMb: 4 * 1024 }, { cpu: 4, memoryMb: 12 * 1024 }),
    deps: {
      memory: () => memory,
      // The macOS image's runner is past its date (D31): its job waits for a rebuild.
      runners: () => ({ macos: { version: '2.330.0', at: t0 - 24 * 60 * 60_000, exact: true } }),
    },
  });
  const minute = Math.floor(t0 / 60_000) * 60_000;
  github.queue('octo/app', ['minitart-macos'], 'old mac');
  advance(1000);
  github.queue('octo/app', ['minitart-linux'], 'linux');
  await manager.tick();
  await settle();
  assert.equal(tart.runners().length, 1, 'the Linux job starts past the macOS one');
  assert.equal(manager.queueMinute(minute)?.memoryHeld, 0, 'only the skipped kind lacked room');
  // A minute on, another Linux job does not fit: that one is held back.
  advance(60_000);
  memory = { availableMb: 2 * 1024, pressure: false };
  github.queue('octo/app', ['minitart-linux'], 'linux 2');
  await manager.tick();
  assert.equal(manager.queueMinute(minute + 60_000)?.memoryHeld, 1);
  await manager.stop();
});

test('a runner GitHub refuses as too old is kept as refused, not as a VM that failed (D31)', async () => {
  const { github, tart, manager, history, settle } = setup({
    settings: sized({ cpu: 3, memoryMb: 6144 }, { cpu: 5, memoryMb: 12_288 }),
    deps: { runners: () => ({ linux: { version: '2.337.0', at: null, exact: true } }) },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();
  const [vm] = history.unusedVms(0, Infinity);
  assert.deepEqual(
    [vm?.stopReason, vm?.runnerExit, vm?.error, vm?.vmCpu, vm?.vmMemoryMb, vm?.imageRunner],
    ['refused', RUNNER_TOO_OLD, undefined, 3, 6144, '2.337.0'],
    'and which runner GitHub refused',
  );
});

test("a runner newer than the image's is sent in before its VM registers, and is the one named (D32)", async () => {
  const asked: { vm: string; pool: string; image: string | null; registered: number }[] = [];
  const { github, tart, manager, settle } = setup({
    deps: {
      image: () => ({ runner: '2.339.0', builtAt: null }),
      sendRunner: async (vm, pool, image) => {
        asked.push({ vm, pool, image, registered: github.runners.size });
        return { version: '2.340.0', ok: true };
      },
    },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  // Asked with the image's runner, before any runner was registered for the VM.
  assert.deepEqual(asked, [{ vm: name, pool: 'linux', image: '2.339.0', registered: 0 }]);
  assert.match(
    manager.vmLog(name)?.join('\n') ?? '',
    /sent runner 2\.340\.0, newer than the image's/,
  );
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();
  // A refusal names the runner that ran, not the image's.
  assert.ok(
    manager
      .snapshot()
      .log.some((line) => line.text.includes('GitHub refuses runner 2.340.0 as too old')),
  );
});

test("a runner that cannot be sent leaves the image's to run, and says so (D32)", async () => {
  const { github, tart, manager, settle } = setup({
    deps: {
      image: () => ({ runner: '2.339.0', builtAt: null }),
      sendRunner: async () => ({ version: '2.340.0', ok: false }),
    },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name, 'the runner still starts');
  assert.match(
    manager.vmLog(name)?.join('\n') ?? '',
    /could not send runner 2\.340\.0; the image's runner runs/,
  );
  assert.ok(
    manager
      .snapshot()
      .log.some((line) => line.text.includes(`${name}: could not send runner 2.340.0`)),
  );
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();
  assert.ok(
    manager
      .snapshot()
      .log.some((line) => line.text.includes('GitHub refuses runner 2.339.0 as too old')),
  );
});

test("the guest runs a runner sent in before the image's own (D32)", () => {
  const fresh = RUN_SCRIPT.indexOf('cd "$HOME/actions-runner-fresh"');
  const own = RUN_SCRIPT.indexOf('cd "$HOME/actions-runner" ');
  assert.ok(fresh >= 0 && own > fresh);
});

test("an image whose runner is not known is sent the kept runner, and history does not call it the image's (D32)", async () => {
  const asked: (string | null)[] = [];
  const { github, tart, manager, history, settle } = setup({
    deps: {
      runners: () => ({ linux: { version: '2.340.0', at: null, exact: true } }),
      sendRunner: async (_vm, _pool, image) => {
        asked.push(image);
        return { version: '2.340.0', ok: true };
      },
    },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  assert.deepEqual(asked, [null], 'asked with no image runner, not the one D31 reads');
  tart.exit(name, RUNNER_TOO_OLD);
  await settle();
  const [vm] = history.unusedVms(0, Infinity);
  assert.equal(vm?.imageRunner, undefined);
});

test("a send that throws is said, and the image's runner runs (D32)", async () => {
  const { github, tart, manager, settle } = setup({
    deps: {
      image: () => ({ runner: '2.339.0', builtAt: null }),
      sendRunner: async () => {
        throw new Error('disk full');
      },
    },
  });
  github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  assert.ok(
    manager
      .snapshot()
      .log.some((line) =>
        line.text.includes(`${name}: could not send the newest runner (disk full)`),
      ),
  );
});

test('there is work from a job that waits until its VM is deleted, with no gap before the next', async () => {
  let memory = { availableMb: 1000, pressure: false };
  const { github, tart, manager, settle } = setup({ deps: { memory: () => memory } });
  const saw: boolean[] = [];
  await manager.tick();
  assert.equal(manager.working, false);
  const first = github.queue('octo/app', ['minitart-linux'], 'test');
  await manager.tick();
  assert.deepEqual([manager.snapshot().vms.length, manager.working], [0, true], 'waits for memory');
  memory = { availableMb: 64_000, pressure: false };
  await manager.tick();
  manager.onChange(() => saw.push(manager.working));
  await settle();
  const [name] = tart.runners();
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  await manager.tick();
  github.queue('octo/app', ['minitart-linux'], 'next');
  tart.print(name, '2026-11-18 10:00:09Z: Job test completed with result: Succeeded');
  github.complete(first);
  await manager.tick();
  tart.exit(name, 0);
  await settle();
  assert.ok(saw.length > 3 && saw.every(Boolean));
});

test('a job that waits for its owner is no work to do', async () => {
  const waits = async (options: Parameters<typeof setup>[0], before = (_: Manager) => {}) => {
    const { github, manager, tart } = setup(options);
    await manager.tick();
    before(manager);
    github.queue('octo/app', ['minitart-macos'], 'ios');
    await manager.tick();
    assert.equal(manager.snapshot().queued.length, 1);
    assert.equal(tart.runners().length, 0);
    return manager.working;
  };
  const macos = { ...defaultSettings(machine).macos };
  assert.equal(await waits({ settings: { macos: { ...macos, max: 0 } } }), false, 'turned off');
  assert.equal(
    await waits({ settings: { macos: { ...macos, image: 'gone' } } }),
    false,
    'no image',
  );
  assert.equal(await waits({ deps: { blocked: () => 'not set up' } }), false, 'not closed');
  assert.equal(await waits({}, (manager) => manager.setDraining(true)), false, 'draining');
});

test('a job that only waits is work to do for an hour, and a new one for another', async () => {
  const MINUTE = 60_000;
  const memory = { availableMb: 1000, pressure: false };
  const { github, manager, advance } = setup({ deps: { memory: () => memory } });
  const after = async (minutes: number) => {
    advance(minutes * MINUTE);
    await manager.tick();
    return manager.working;
  };
  github.queue('octo/app', ['minitart-linux'], 'test');
  assert.equal(await after(0), true);
  // The jobs last seen are kept while GitHub cannot be asked: they may be long gone.
  github.failure = new Error('no route to host');
  assert.equal(await after(59), true);
  assert.equal(await after(2), false);
  assert.equal(await after(48 * 60), false);
  github.failure = null;
  assert.equal(await after(1), false, 'the same job is no news');
  github.queue('octo/app', ['minitart-linux'], 'another');
  assert.equal(await after(1), true);
  assert.equal(await after(61), false);
  // Told to wait by GitHub, nothing is asked, and the hour still ends.
  github.queue('octo/app', ['minitart-linux'], 'third');
  assert.equal(await after(1), true);
  let told = true;
  manager.onChange(() => (told = manager.working));
  github.failure = new GitHubError(403, 'rate limited', manager.snapshot().now + 5 * 60 * MINUTE);
  await after(1);
  await after(61);
  assert.equal(told, false);
});

test('a VM whose job never comes is work to do for an hour, and one that runs its job always', async () => {
  const { github, tart, manager, advance, settle } = setup();
  github.queue('octo/app', ['minitart-linux'], 'test');
  const later = async (minutes: number) => {
    for (let i = 0; i < minutes; i += 2) {
      advance(2 * 60_000);
      await manager.tick();
      await settle();
    }
  };
  await later(50);
  assert.equal(manager.working, true);
  // No runner ever reaches GitHub: each VM is given up, and another is tried.
  await later(20);
  while (manager.snapshot().vms.length === 0) await later(2);
  assert.equal(manager.working, false);
  const name = tart.runners().at(-1);
  assert.ok(name);
  github.take(name);
  tart.print(name, '2026-11-18 10:00:05Z: Running job: test');
  assert.equal(manager.working, true);
  await later(5 * 60);
  assert.equal(manager.snapshot().vms.length, 1);
  assert.equal(manager.working, true);
  tart.exit(name, 0);
  await settle();
  // For the job that may follow.
  github.queue('octo/app', ['minitart-linux'], 'next');
  await manager.tick();
  assert.equal(manager.working, true);
});
