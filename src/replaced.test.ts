// A plain `brew upgrade` under a running minitart (D36): what it does about it, against the
// real manager and a pretend Homebrew.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryHistory } from './history.ts';
import { Manager } from './manager.ts';
import { brewInstalled, Replaced, underBrewService } from './replaced.ts';
import { defaultSettings } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function world(options: { restarts?: boolean; history?: MemoryHistory } = {}) {
  const github = new FakeGitHub();
  github.repoList = [{ fullName: 'octo/app', private: true }];
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  const history = options.history ?? new MemoryHistory();
  const manager = new Manager({
    github: () => github,
    tart,
    network: 'softnet',
    settings: {
      ...defaultSettings({ cpus: 15, memoryBytes: 64 * 1024 ** 3 }),
      repos: SERVED,
    },
    saveSettings: () => {},
    history,
    sleep: () => new Promise((resolve) => setImmediate(resolve)),
  });
  const brew = { version: '1.0.0' as string | null, starts: true, building: false };
  const restarts: string[] = [];
  const replaced = new Replaced({
    running: '1.0.0',
    installed: {
      version: () => brew.version,
      starts: async () => brew.starts,
      restarts: options.restarts ?? true,
    },
    manager,
    lastStop: history.lastEvent(['stopped']),
    building: () => brew.building,
    restart: (version) => restarts.push(version),
  });
  /** What Health says of it, if anything. */
  const said = () => replaced.health([]).find((check) => check.id === 'replaced');
  const checks = async (times: number) => {
    for (let i = 0; i < times; i++) await replaced.check();
  };
  /** A job that is running in a VM; resolves with what ends it. */
  const job = async () => {
    const queued = github.queue('octo/app', ['minitart-linux'], 'long');
    await manager.tick();
    await settle();
    const name = tart.runners().at(-1);
    assert.ok(name);
    github.take(name);
    tart.print(name, 'Running job: long');
    return async () => {
      tart.print(name, 'Job long completed with result: Succeeded');
      github.complete(queued);
      tart.exit(name, 0);
      await settle();
    };
  };
  return { manager, history, brew, restarts, replaced, said, checks, job, github, tart };
}

test('replaced while a job runs: the job ends well, no other starts, then minitart restarts', async () => {
  const { manager, history, brew, restarts, replaced, said, checks, job, github, tart } = world();
  const end = await job();
  await checks(3);
  assert.equal(manager.drain, null, 'nothing was replaced');
  assert.equal(said(), undefined);

  brew.version = '1.0.1';
  await checks(1);
  assert.equal(manager.drain, null, 'seen once: the upgrade may only have begun');
  await checks(1);
  assert.deepEqual(manager.drain, { by: 'replaced' });
  assert.equal(replaced.restartsAs, '1.0.1');
  assert.match(
    said()?.detail ?? '',
    /1\.0\.1 is installed.*1\.0\.0 is still running.*restarts when/,
  );
  assert.equal(said()?.optional, true, 'nothing for the owner to do');

  github.queue('octo/app', ['minitart-linux'], 'later');
  await manager.tick();
  await settle();
  await checks(3);
  assert.equal(tart.runners().length, 1, 'the job that came later waits on GitHub');
  assert.deepEqual(restarts, [], 'not while the job runs');

  await end();
  assert.equal(manager.snapshot().done[0]?.conclusion, 'success');
  await checks(1);
  assert.deepEqual(restarts, ['1.0.1']);
  await manager.stop(undefined, '1.0.1');
  assert.deepEqual(history.lastEvent(['drain'])?.detail, { draining: true, by: 'replaced' });
  assert.deepEqual(history.lastEvent(['stopped'])?.detail, {
    reason: 'replaced',
    version: '1.0.1',
  });
});

test('a restart waits for an image that is being updated', async () => {
  const { brew, restarts, checks } = world();
  brew.version = '1.0.1';
  brew.building = true;
  await checks(4);
  assert.deepEqual(restarts, []);
  brew.building = false;
  await checks(1);
  assert.deepEqual(restarts, ['1.0.1']);
});

test('a downgrade is a restart too: what is installed is what the owner chose', async () => {
  const { brew, restarts, checks } = world();
  brew.version = '0.9.0';
  await checks(2);
  assert.deepEqual(restarts, ['0.9.0']);
});

test('nothing is done while Homebrew is at work, or for the version that is running', async () => {
  const { manager, brew, restarts, said, checks } = world();
  // The link is gone for a moment, then there; then back to the version that runs.
  for (const version of [null, '1.0.1', null, '1.0.1', '1.0.0', '1.0.1', '1.0.2', '1.0.0']) {
    brew.version = version;
    await checks(1);
  }
  assert.equal(manager.drain, null);
  assert.equal(said(), undefined);
  assert.deepEqual(restarts, []);
});

test('a new version that does not start is said, and minitart carries on taking jobs', async () => {
  const { manager, brew, restarts, said, checks, job } = world();
  brew.version = '1.0.1';
  brew.starts = false;
  await checks(4);
  assert.equal(manager.drain, null);
  assert.deepEqual(restarts, []);
  assert.match(said()?.detail ?? '', /1\.0\.1 is installed and does not start/);
  assert.ok(!said()?.optional, 'the owner has to put it right');

  // Put right, with a job running; then broken again before the job ends.
  const end = await job();
  brew.starts = true;
  await checks(1);
  assert.deepEqual(manager.drain, { by: 'replaced' });
  brew.starts = false;
  await checks(1);
  assert.equal(manager.drain, null, 'its own drain ends with the reason for it');
  await end();
  await checks(1);
  assert.deepEqual(restarts, []);
});

test('its drain does not outlast an uninstall, or the old version put back', async () => {
  for (const version of [null, '1.0.0']) {
    const { manager, brew, restarts, said, checks, job } = world();
    const end = await job();
    brew.version = '1.0.1';
    await checks(2);
    assert.deepEqual(manager.drain, { by: 'replaced' });
    brew.version = version;
    await checks(1);
    assert.equal(manager.drain, null);
    assert.equal(said(), undefined);
    await end();
    await checks(2);
    assert.deepEqual(restarts, []);
  }
});

test('where nothing would start it again, minitart does not end: it says what to do', async () => {
  const { manager, brew, restarts, said, checks } = world({ restarts: false });
  brew.version = '1.0.1';
  await checks(4);
  assert.equal(manager.drain, null);
  assert.deepEqual(restarts, []);
  assert.equal(said()?.fix, 'minitart upgrade');
});

test('a drain that somebody else asked for is theirs, before or after its own', async () => {
  for (const by of ['dashboard', 'cli', 'upgrade', null] as const) {
    const before = world();
    before.manager.setDraining(true, by);
    before.brew.version = '1.0.1';
    await before.checks(4);
    assert.deepEqual(before.manager.drain, { by });
    assert.deepEqual(before.restarts, [], `drained by ${by}: with no VM left, and not ended`);
    assert.match(before.said()?.detail ?? '', /does not restart while it is drained/);
    assert.equal(before.replaced.restartsAs, null);

    // `minitart upgrade` and `minitart drain` while minitart waits to restart by itself.
    const after = world();
    const end = await after.job();
    after.brew.version = '1.0.1';
    await after.checks(2);
    after.manager.setDraining(true, by);
    assert.deepEqual(after.manager.drain, { by });
    assert.deepEqual(after.history.lastEvent(['drain'])?.detail, { draining: true, by });
    await end();
    await after.checks(3);
    assert.deepEqual(after.restarts, []);
    assert.deepEqual(after.manager.drain, { by });
    // Theirs over, the restart goes ahead, as it does after a drain from before.
    after.manager.setDraining(false, by);
    await after.checks(1);
    assert.deepEqual(after.restarts, ['1.0.1']);
  }
  // The owner's own drain over, the restart goes ahead.
  const { manager, brew, restarts, checks } = world();
  manager.setDraining(true, 'dashboard');
  brew.version = '1.0.1';
  await checks(3);
  manager.setDraining(false, 'dashboard');
  await checks(1);
  assert.deepEqual(restarts, ['1.0.1']);
});

test('the owner who resumes is not drained again, until yet another version is installed', async () => {
  const { manager, brew, restarts, said, checks, job } = world();
  const end = await job();
  brew.version = '1.0.1';
  await checks(2);
  manager.setDraining(false, 'dashboard');
  assert.equal(said()?.fix, 'minitart upgrade', 'said at once, not at the next check');
  await checks(3);
  assert.equal(manager.drain, null);
  assert.equal(said()?.fix, 'minitart upgrade');
  // Not even after a check that found it would not start (Homebrew replacing Node, say).
  brew.starts = false;
  await checks(1);
  brew.starts = true;
  await checks(2);
  assert.equal(manager.drain, null);
  await end();
  await checks(1);
  assert.deepEqual(restarts, []);
  brew.version = '1.0.2';
  await checks(2);
  assert.deepEqual(restarts, ['1.0.2']);
});

test('a resume, or an upgrade, while the new version is being tried is heeded', async () => {
  const { manager, brew, restarts, replaced, job } = world();
  const end = await job();
  brew.version = '1.0.1';
  await replaced.check();
  await replaced.check();
  await end();
  // The check has begun, and waits for `--version`, when the owner resumes.
  const checking = replaced.check();
  manager.setDraining(false, 'cli');
  await checking;
  assert.equal(manager.drain, null);
  assert.deepEqual(restarts, []);

  const other = world();
  other.brew.version = '1.0.1';
  await other.checks(1);
  const second = other.replaced.check();
  other.manager.setDraining(true, 'upgrade');
  await second;
  assert.deepEqual(other.manager.drain, { by: 'upgrade' });
  assert.deepEqual(other.restarts, []);
});

test('a resume is heeded whatever the check after it finds', async () => {
  // Homebrew is moving the link; or the new version fails the try the resume came in during.
  for (const during of [false, true]) {
    const { manager, brew, restarts, checks, job, replaced } = world();
    await job();
    brew.version = '1.0.1';
    await checks(2);
    if (during) {
      brew.starts = false;
      const checking = replaced.check();
      manager.setDraining(false, 'dashboard');
      await checking;
      brew.starts = true;
    } else {
      manager.setDraining(false, 'dashboard');
      brew.version = null;
      await checks(1);
      brew.version = '1.0.1';
    }
    await checks(4);
    assert.equal(manager.drain, null);
    assert.deepEqual(restarts, []);
  }
});

test('two checks at once are one', async () => {
  const { brew, restarts, replaced } = world();
  brew.version = '1.0.1';
  await replaced.check();
  await Promise.all([replaced.check(), replaced.check()]);
  assert.deepEqual(restarts, ['1.0.1']);
});

test('its drain ends when what is installed goes back to a version the owner resumed over', async () => {
  const { manager, brew, restarts, said, checks, job } = world();
  const end = await job();
  brew.version = '1.0.1';
  await checks(2);
  manager.setDraining(false, 'dashboard');
  await checks(1);
  brew.version = '1.0.2';
  await checks(2);
  assert.deepEqual(manager.drain, { by: 'replaced' });
  brew.version = '1.0.1';
  await checks(2);
  assert.equal(manager.drain, null);
  assert.equal(said()?.fix, 'minitart upgrade');
  await end();
  await checks(2);
  assert.deepEqual(restarts, []);
});

test('started again as the old version after ending for a new one, it does not try again', async () => {
  const history = new MemoryHistory();
  const first = world({ history });
  first.brew.version = '1.0.1';
  await first.checks(2);
  assert.deepEqual(first.restarts, ['1.0.1']);
  await first.manager.stop(undefined, '1.0.1');

  const second = world({ history });
  second.brew.version = '1.0.1';
  await second.checks(5);
  assert.deepEqual(second.restarts, []);
  assert.equal(second.manager.drain, null);
  assert.equal(second.said()?.fix, 'minitart upgrade');
});

test('Health says it in place of the newer version being out', async () => {
  for (const restarts of [true, false]) {
    const { replaced, brew, checks, job } = world({ restarts });
    await job();
    const version = { id: 'version', ok: false, title: 'Version', detail: 'x', fix: null };
    assert.deepEqual(replaced.health([version]), [version]);
    brew.version = '1.0.1';
    await checks(2);
    assert.deepEqual(
      replaced.health([version]).map((check) => check.id),
      ['replaced'],
    );
  }
});

test('only a process that launchd runs as Homebrew’s service counts as one', () => {
  assert.ok(underBrewService({ XPC_SERVICE_NAME: 'sh.brew.minitart' }, 1));
  assert.ok(underBrewService({ XPC_SERVICE_NAME: 'homebrew.mxcl.minitart' }, 1));
  // A program started from the service, a terminal, one that outlived it, another agent.
  assert.ok(!underBrewService({ XPC_SERVICE_NAME: 'sh.brew.minitart' }, 4242));
  assert.ok(!underBrewService({ XPC_SERVICE_NAME: '0' }, 1));
  assert.ok(!underBrewService({}, 1));
  assert.ok(!underBrewService({ XPC_SERVICE_NAME: 'sh.rovira.minitart' }, 1));
});

test('what is installed is read through the link that Homebrew moves last', async () => {
  const prefix = mkdtempSync(join(tmpdir(), 'minitart-brew-'));
  const keg = (version: string, script: string) => {
    const dir = join(prefix, 'Cellar/minitart', version);
    mkdirSync(join(dir, 'libexec'), { recursive: true });
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'libexec/VERSION'), `${version}\n`);
    writeFileSync(join(dir, 'bin/minitart'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'bin/minitart'), 0o755);
    mkdirSync(join(prefix, 'opt'), { recursive: true });
    symlinkSync(dir, join(prefix, 'opt/next'));
    return () => renameSync(join(prefix, 'opt/next'), join(prefix, 'opt/minitart'));
  };
  const installed = brewInstalled(prefix, true);
  assert.equal(installed.version(), null);
  keg('1.0.0', 'echo minitart 1.0.0')();
  assert.equal(installed.version(), '1.0.0');
  assert.equal(await installed.starts('1.0.0'), true);

  const link = keg('1.0.1', 'echo minitart 1.0.1; exit 1');
  assert.equal(installed.version(), '1.0.0', 'copied, and not in place yet');
  link();
  assert.equal(installed.version(), '1.0.1');
  assert.equal(await installed.starts('1.0.1'), false, 'it fails');
  assert.equal(await installed.starts('1.0.0'), false, 'it is another');
});
