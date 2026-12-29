// The real main.ts, run whole on a Mac that is only a folder: the security rules that hold
// there and that no part of minitart tested alone can show.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const { privateKey: KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** What GitHub gives for a signature by KEY. It stays in minitart's memory. */
const TOKEN = 'ghs_madeUpInstallationToken';

/**
 * Loaded before main.ts. GitHub gives an App with KEY for a manifest's code, installed on no
 * repo, and refuses the rest; files are as open as their writer lets them be; every address listened on is said.
 */
const PRELOAD = `
import { Server } from 'node:net';
process.umask(0);
const app = ${JSON.stringify({ id: 42, slug: 'made-up', pem: KEY, html_url: 'https://github.com/apps/made-up' })};
const answers = [
  ['/conversions', app],
  ['/access_tokens', { token: '${TOKEN}', expires_at: '2999-01-01T00:00:00Z' }],
  ['/app/installations', [{ id: 1 }]],
  ['/installation/repositories', { repositories: [] }],
];
globalThis.fetch = async (url) => {
  const path = new URL(url).pathname;
  const found = answers.find(([end]) => path.endsWith(end));
  if (!found) throw new Error('offline');
  if (path.endsWith('/access_tokens')) console.log('gives a token;');
  return Response.json(found[1]);
};
const { emit } = Server.prototype;
Server.prototype.emit = function (event, ...rest) {
  if (event === 'listening') console.log('listens on ' + this.address().address + ';');
  return emit.call(this, event, ...rest);
};
`;

/** An empty Mac: every program that could change this one only writes down how it was run. */
function emptyMac(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'minitart-main-'));
  const kill: (() => Promise<void>)[] = [];
  // Whatever still runs ends before its folder goes: it writes there, and would keep the test open.
  t.after(async () => {
    await Promise.all(kill.map((end) => end()));
    rmSync(root, { recursive: true, force: true });
  });
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  mkdirSync(bin);
  for (const name of ['brew', 'sudo', 'launchctl', 'open', 'tart', 'tailscale', 'pmset']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexit 1\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return {
    home: join(root, '.minitart'),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8') : ''),
    run(...args: string[]) {
      const child = spawn(
        process.execPath,
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(PRELOAD)}`,
          fileURLToPath(new URL('./main.ts', import.meta.url)),
          ...args,
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            HOME: root,
            PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
          },
        },
      );
      let output = '';
      const ended = new Promise<void>((resolve) => child.on('close', () => resolve()));
      kill.push(() => {
        child.kill('SIGKILL');
        return ended;
      });
      const says = (text: string) =>
        new Promise<void>((resolve, reject) => {
          const late = () => reject(new Error(`did not say "${text}":\n${output}`));
          setTimeout(late, 30_000).unref();
          const look = () => output.includes(text) && resolve();
          child.stdout.on('data', look);
          child.stderr.on('data', look);
          look();
          child.on('close', () => reject(new Error(`ended without "${text}":\n${output}`)));
        });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (chunk: Buffer) => (output += String(chunk)));
      }
      return { says, ended, output: () => output, stop: () => child.kill('SIGTERM') };
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The key is spread over lines, and a log could have any of them. */
const holdsKey = (text: string) =>
  KEY.split('\n').some((line) => line !== '' && !line.startsWith('-----') && text.includes(line));

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test(
  "minitart listens on 127.0.0.1 only, and the App's key is in app.json only, for the owner alone",
  { timeout: 90_000 },
  async (t) => {
    const mac = emptyMac(t);
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const ready = `the dashboard is at ${origin}`;
    const listening = (output: string) =>
      [...output.matchAll(/^listens on (.*);$/gm)].map((m) => m[1]);

    // The App is created in the dashboard: main.ts gets its key from GitHub, and keeps it.
    const first = mac.run('start', '--port', String(port));
    await first.says(ready);
    const { action } = (await (await fetch(`${origin}/setup/manifest`)).json()) as {
      action: string;
    };
    const state = new URL(action).searchParams.get('state');
    const back = await fetch(`${origin}/setup/callback?code=made-up&state=${state}`, {
      redirect: 'manual',
    });
    assert.equal(back.status, 302, await back.text());
    first.stop();
    await first.ended;

    // Then it is read from the disk, by the next start and by `doctor`.
    const second = mac.run('start', '--port', String(port));
    await second.says(ready);
    await second.says('gives a token;');
    const seen = await (await fetch(`${origin}/api/state`)).text();
    assert.match(seen, /"slug":"made-up"/, 'the App was loaded');
    const { network } = JSON.parse(seen) as { network: string };
    assert.equal(network, 'softnet', 'a VM would get the network minitart was started with');
    second.stop();
    await second.ended;
    const doctor = mac.run('doctor', '--port', String(port));
    await doctor.ended;
    assert.match(doctor.output(), /GitHub App/);

    assert.deepEqual(listening(first.output()), ['127.0.0.1']);
    assert.deepEqual(listening(second.output()), ['127.0.0.1']);
    assert.deepEqual(listening(doctor.output()), []);

    for (const [what, text] of Object.entries({
      'the first start': first.output(),
      'the second start': second.output(),
      doctor: doctor.output(),
      'the state the page is sent': seen,
      'the arguments of a program': mac.calls(),
    })) {
      assert.ok(!holdsKey(text), `the App's key is in ${what}`);
      assert.ok(!text.includes(TOKEN), `an installation token is in ${what}`);
    }
    assert.equal(statSync(mac.home).mode & 0o777, 0o700);
    const kept = files(mac.home);
    assert.deepEqual(
      kept.filter((file) => holdsKey(readFileSync(file, 'latin1').replaceAll('\\n', '\n'))),
      [join(mac.home, 'app.json')],
    );
    for (const file of kept) {
      assert.ok(!readFileSync(file, 'latin1').includes(TOKEN), relative(mac.home, file));
      assert.equal(statSync(file).mode & 0o777, 0o600, relative(mac.home, file));
    }
  },
);

test('a rebuild starts from the image the last one did, and an unreadable record says so', async (t) => {
  const mac = emptyMac(t);
  const build = async (...flags: string[]) => {
    const run = mac.run('image', 'build', 'macos', ...flags);
    await run.ended;
    return run.output();
  };
  const xcode = 'ghcr.io/octo/macos-xcode:27.2';
  const record = join(mac.home, 'images.json');
  mkdirSync(mac.home);
  writeFileSync(
    record,
    JSON.stringify({ macos: { runner: '2.338.2', name: 'minitart-base-macos', from: xcode } }),
  );
  assert.ok((await build()).includes(`Starting from ${xcode}\n`));
  assert.ok((await build('--from', 'my-macos')).includes('Starting from my-macos\n'));

  writeFileSync(record, '{ no');
  assert.match(await build(), /images\.json cannot be read.*--from/);
  assert.match(await build('--from=--x'), /--from takes the name of an image/);
  assert.equal(mac.calls().includes('clone'), false);
});

test('an image minitart did not build is not replaced by one that it does', async (t) => {
  const mac = emptyMac(t);
  mkdirSync(mac.home);
  writeFileSync(join(mac.home, 'settings.json'), JSON.stringify({ linux: { image: 'my-linux' } }));
  const vm = join(mac.home, '..', '.tart', 'vms', 'my-linux');
  mkdirSync(vm, { recursive: true });
  writeFileSync(join(vm, 'config.json'), '{}');
  const run = mac.run('image', 'build', 'linux');
  await run.ended;
  assert.match(run.output(), /did not build my-linux.*--from my-linux/);
  assert.doesNotMatch(mac.calls(), /delete|rename|clone/);
});
