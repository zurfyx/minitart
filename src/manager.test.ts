import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isJobVm, Manager, RUN_SCRIPT, RUNNER_TOO_OLD } from './manager.ts';
import type { Deadline } from './runner-deadline.ts';
import { defaultSettings, type Settings } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';
import { GitHubError } from './github/types.ts';
import type { Network } from './tart.ts';
import { MemoryHistory } from './history.ts';

const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };

function setup(options: { settings?: Partial<Settings>; network?: Network } = {}) {
  let now = Date.parse('2026-11-18T10:00:00Z');
  const github = new FakeGitHub(() => now);
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  tart.addImage('minitart-base-macos');
  const saved: { settings: Settings | null } = { settings: null };
  const history = new MemoryHistory();
  const manager = new Manager({
    github: () => github,
    tart,
    network: options.network ?? 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED, ...options.settings },
    saveSettings: (settings) => (saved.settings = settings),
    history,
    now: () => now,
    // A real turn of the event loop, so a VM waiting to boot does not starve the test.
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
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
  assert.match(notes[1] ?? '', /No minitart runner has all of/);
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
  assert.match(manager.snapshot().queued[0]?.note ?? '', /the job waits until there is room/);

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
    ['the job waits until there is room', 'an older macOS job starts first'],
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
