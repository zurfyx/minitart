import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
