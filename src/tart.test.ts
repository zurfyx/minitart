import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TartCli } from './tart.ts';

test('tart gets every argument as it was given, never through a shell', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-tart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stands in for tart: prints each argument on a line, and fails, so that the commands whose
  // output is not passed on say it in their error.
  const bin = join(dir, 'tart');
  writeFileSync(bin, `#!/bin/sh\nprintf '<%s>\\n' "$@"\nprintf '<%s>\\n' "$@" >&2\nexit 1\n`, {
    mode: 0o755,
  });
  const tart = new TartCli(bin);
  // To a shell, two words and a command that leaves a file.
  const name = `a b;touch\${IFS}'${join(dir, 'ran')}'`;
  const lines: string[] = [];
  const said = (line: string) => lines.push(line);

  const calls: Record<string, () => Promise<unknown>> = {
    resize: () => tart.resize(name, 50),
    pull: () => tart.pull(name, said),
    clone: () => tart.clone(name, name),
    rename: () => tart.rename(name, name),
    configure: () => tart.configure(name, { cpu: 4, memoryMb: 8192 }),
    boot: () => tart.boot(name, 'softnet', said),
    exec: () => tart.exec(name, [name], { onLine: said }),
    stop: () => tart.stop(name),
    remove: () => tart.remove(name),
  };
  for (const [what, call] of Object.entries(calls)) {
    lines.length = 0;
    await call().catch((error: Error) => lines.push(error.message));
    assert.ok(lines.join('\n').includes(`<${name}>`), `${what}: ${lines.join('\n')}`);
  }
  assert.deepEqual(readdirSync(dir), ['tart'], 'nothing in a name was run');
});

test('booting a VM says which signal ended it, and none when it ended by itself', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-tart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // As Homebrew's own `tart` does, it becomes the program it runs.
  const bin = join(dir, 'tart');
  writeFileSync(bin, `#!/bin/sh\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
  const tart = new TartCli(bin);
  const said = () => {};
  assert.equal(await tart.boot('kill -TERM $$', 'softnet', said), 'SIGTERM');
  assert.equal(await tart.boot('exit 0', 'softnet', said), null);
  assert.equal(await tart.boot('exit 1', 'softnet', said), null);
  assert.equal(await new TartCli(join(dir, 'none')).boot('vm', 'softnet', said), null);
});

test('the version of an image on this Mac is its digest, and none is null', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-tart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'tart');
  const digest = `sha256:${'a'.repeat(64)}`;
  writeFileSync(
    bin,
    `#!/bin/sh\ncase "$2" in *:latest) echo "ghcr.io/octo/image@${digest}" ;; my-macos | *@sha256:*) echo "$2" ;; *) exit 2 ;; esac\n`,
    { mode: 0o755 },
  );
  const tart = new TartCli(bin);
  assert.equal(await tart.digest('ghcr.io/octo/image:latest'), digest);
  // Where Tart keeps the tag: a link, as old as its last move.
  const tags = join(dir, 'home', 'cache', 'OCIs', 'ghcr.io', 'octo', 'image');
  mkdirSync(tags, { recursive: true });
  symlinkSync(join(tags, digest), join(tags, 'latest'));
  const before = process.env['TART_HOME'];
  process.env['TART_HOME'] = join(dir, 'home');
  t.after(() => {
    if (before === undefined) delete process.env['TART_HOME'];
    else process.env['TART_HOME'] = before;
  });
  assert.equal(await tart.digest('ghcr.io/octo/image:latest', Date.now() + 60_000), digest);
  assert.equal(await tart.digest('ghcr.io/octo/image:latest', Date.now() - 60_000), null);
  assert.equal(await tart.digest('my-macos'), null, "one of the owner's own has no version");
  assert.equal(await tart.digest('ghcr.io/octo/image:27.2'), null);
  // Tart says a version's own name back without looking for it.
  assert.equal(await tart.digest(`ghcr.io/octo/image@${digest}`), null);
});
