import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RunnerRelease } from './image.ts';
import { PIECE_BYTES, RunnerStore, runnersRun, sendRunner } from './runner-store.ts';
import type { Pool } from './settings.ts';
import { FakeTart } from './testing/fakes.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A GitHub with one runner release per kind, whose downloads count. */
function releases(version: string, bytes: Record<Pool, Uint8Array>, lie = false) {
  const downloads: string[] = [];
  const latest = async (pool: Pool): Promise<RunnerRelease> => ({
    version,
    sha256: lie ? 'f'.repeat(64) : sha(bytes[pool]),
    url: `https://example.test/${pool}-${version}.tar.gz`,
  });
  const fetch = async (url: string) => {
    downloads.push(url);
    const pool = url.includes('/linux-') ? 'linux' : 'macos';
    return new Response(bytes[pool]);
  };
  return { latest, fetch, downloads };
}

const bytes = { linux: new Uint8Array([1, 2, 3]), macos: new Uint8Array([4, 5, 6, 7]) };

test("the newest runner is kept when it is newer than the image's, checked, and once (D32)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const github = releases('2.340.0', bytes);
  const store = new RunnerStore({ dir, latest: github.latest, fetch: github.fetch });
  // Linux's image has it already; macOS's is older.
  await store.refresh({ linux: '2.340.0', macos: '2.339.0' });
  assert.equal(store.kept('linux'), null);
  assert.equal(store.kept('macos')?.version, '2.340.0');
  assert.equal(store.kept('macos')?.sha256, sha(bytes.macos));
  assert.equal(github.downloads.length, 1);
  // Asked again, nothing is downloaded twice.
  await store.refresh({ linux: '2.340.0', macos: '2.339.0' });
  assert.equal(github.downloads.length, 1);
  // Sent only into a VM whose image is older; an unknown image gets it too.
  assert.equal(store.newerThan('macos', '2.339.0')?.version, '2.340.0');
  assert.equal(store.newerThan('macos', null)?.version, '2.340.0');
  assert.equal(store.newerThan('macos', '2.340.0'), null);
  assert.equal(store.newerThan('macos', '2.341.0'), null);
  // An image rebuilt with it: the kept copy goes.
  await store.refresh({ linux: '2.340.0', macos: '2.340.0' });
  assert.equal(store.kept('macos'), null);
  assert.deepEqual(readdirSync(dir), []);
});

test('a download that does not match the checksum GitHub publishes is not kept (D32)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const github = releases('2.340.0', bytes, true);
  const store = new RunnerStore({ dir, latest: github.latest, fetch: github.fetch });
  await assert.rejects(
    store.refresh({ linux: '2.339.0', macos: '2.339.0' }),
    /does not match the checksum GitHub publishes/,
  );
  assert.equal(store.kept('linux'), null);
  assert.equal(store.kept('macos'), null);
  assert.deepEqual(readdirSync(dir), [], 'and no part of it is left');
});

test('a kind that fails keeps what it had, and the other is still kept (D32)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const good = releases('2.340.0', bytes);
  const store = new RunnerStore({
    dir,
    latest: async (pool) => {
      if (pool === 'linux') throw new Error('GitHub is down');
      return good.latest(pool);
    },
    fetch: good.fetch,
  });
  await assert.rejects(
    store.refresh({ linux: '2.339.0', macos: '2.339.0' }),
    /linux: GitHub is down/,
  );
  assert.equal(store.kept('macos')?.version, '2.340.0');
});

test('a restart finds the newest whole runner of each kind and clears the rest (D32)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const a = 'a'.repeat(64);
  const names = [
    `linux-2.339.0-${a}.tar.gz`,
    `linux-2.340.0-${a}.tar.gz`,
    `macos-2.340.0-${a}.tar.gz`,
    `linux-2.341.0-${a}.tar.gz.123.part`,
    `linux-2.341.0-${a}.tar.gz.456.part`,
    'something-else',
  ];
  for (const name of names) writeFileSync(join(dir, name), 'x');
  // One download was cut short long ago; the other may be another process's, under way.
  const old = (Date.now() - 2 * 60 * 60_000) / 1000;
  utimesSync(join(dir, names[3] ?? ''), old, old);
  const store = new RunnerStore({ dir });
  assert.equal(store.kept('linux')?.version, '2.340.0');
  assert.equal(store.kept('macos')?.version, '2.340.0');
  assert.deepEqual(readdirSync(dir).sort(), [names[1], names[4], names[2]].sort());
});

test('a runner is sent into a VM in pieces, checked against its checksum, and unpacked (D32)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const big = new Uint8Array(PIECE_BYTES * 2 + 5);
  const path = join(dir, 'r.tar.gz');
  writeFileSync(path, big);
  const kept = { version: '2.340.0', sha256: sha(big), path };
  for (const pool of ['linux', 'macos'] as const) {
    const tart = new FakeTart();
    tart.addImage('base');
    await tart.clone('base', 'vm');
    void tart.boot('vm', 'softnet', () => {});
    const shell = (script: string) => ['/bin/sh', '-c', script];
    assert.equal(await sendRunner(tart, 'vm', pool, kept, shell), true);
    // Three pieces, none over the size `tart exec` takes.
    assert.deepEqual(
      tart.sent.map(([, length]) => length),
      [PIECE_BYTES, PIECE_BYTES, 5],
    );
    const scripts = tart.commands.map((command) => command[3] ?? '');
    assert.match(scripts[0] ?? '', /^rm -rf "\$HOME\/actions-runner-fresh"/);
    const unpack = scripts.at(-1) ?? '';
    assert.ok(unpack.includes(`echo "${kept.sha256}  $HOME/.minitart-runner.tar.gz"`));
    assert.match(unpack, pool === 'macos' ? /shasum -a 256 -c -/ : /sha256sum -c -/);
    assert.match(
      unpack,
      /tar xzf "\$HOME\/\.minitart-runner\.tar\.gz" -C "\$HOME\/actions-runner-fresh"/,
    );
    // Unpacked only once it matches; otherwise nothing of it is left.
    assert.match(unpack, /-c - >\/dev\/null && mkdir/);
    assert.match(unpack, /\|\| \{ rm -rf "\$HOME\/actions-runner-fresh"/);
  }
});

test("a piece that does not arrive stops the send, and the VM keeps its image's runner (D32)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const path = join(dir, 'r.tar.gz');
  writeFileSync(path, new Uint8Array(PIECE_BYTES + 1));
  const tart = new FakeTart();
  tart.addImage('base');
  await tart.clone('base', 'vm');
  void tart.boot('vm', 'softnet', () => {});
  tart.sendFails = true;
  const kept = { version: '2.340.0', sha256: 'a'.repeat(64), path };
  assert.equal(await sendRunner(tart, 'vm', 'linux', kept, (s) => ['/bin/sh', '-c', s]), false);
  assert.equal(tart.sent.length, 1, 'no more pieces after the one that failed');
  // The piece's own cleanup, then the send's: nothing half-sent is left for RUN_SCRIPT.
  assert.match(tart.commands.at(-2)?.[3] ?? '', /^rm -f "\$HOME\/\.minitart-runner\.tar\.gz"/);
  assert.match(
    tart.commands.at(-1)?.[3] ?? '',
    /^rm -rf "\$HOME\/actions-runner-fresh" "\$HOME\/\.minitart-runner\.tar\.gz"$/,
  );
  // What does not look like a version and a checksum is never put in a command.
  const odd = { version: '1; rm -rf /', sha256: 'a'.repeat(64), path };
  assert.equal(await sendRunner(tart, 'vm', 'linux', odd, (s) => ['/bin/sh', '-c', s]), false);
  assert.ok(existsSync(path));
});

test('a kind with no image built by minitart gets no runner downloaded (D32)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runners-'));
  const github = releases('2.340.0', bytes);
  const store = new RunnerStore({ dir, latest: github.latest, fetch: github.fetch });
  await store.refresh({ linux: '2.339.0' });
  assert.equal(store.kept('linux')?.version, '2.340.0');
  assert.equal(store.kept('macos'), null);
  assert.deepEqual(github.downloads, ['https://example.test/linux-2.340.0.tar.gz']);
});

test('the runner VMs run is the kept one only while sending it works (D31, D32)', () => {
  const store = {
    newerThan: (pool: Pool, image: string | null) =>
      pool === 'linux' && image === '2.339.0'
        ? { version: '2.340.0', sha256: 'a'.repeat(64), path: '/x' }
        : null,
  };
  const images = { linux: '2.339.0', macos: '2.340.0' };
  assert.deepEqual(runnersRun(images, store, {}), { linux: '2.340.0', macos: '2.340.0' });
  assert.deepEqual(runnersRun(images, store, { linux: true }), {
    linux: '2.340.0',
    macos: '2.340.0',
  });
  // A send that failed: the VMs run the image's, and that is the one GitHub's date is read for.
  assert.deepEqual(runnersRun(images, store, { linux: false }), {
    linux: '2.339.0',
    macos: '2.340.0',
  });
});

test('a runner file gone before a send starts sends nothing (D32)', async () => {
  const tart = new FakeTart();
  tart.addImage('base');
  await tart.clone('base', 'vm');
  void tart.boot('vm', 'softnet', () => {});
  const kept = { version: '2.340.0', sha256: 'a'.repeat(64), path: '/nonexistent/r.tar.gz' };
  assert.equal(await sendRunner(tart, 'vm', 'linux', kept, (s) => ['/bin/sh', '-c', s]), false);
  assert.deepEqual(tart.commands, [], 'nothing reached the VM');
});
