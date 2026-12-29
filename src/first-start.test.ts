import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyFixes, FIREWALL_VERSION, runChecks } from './doctor.ts';
import {
  changes,
  claim,
  firstStart,
  Progress,
  typedInTerminal,
  whatAnswers,
  type Answer,
  type FirstStartDeps,
  type Found,
} from './first-start.ts';
import { defaultSettings } from './settings.ts';
import type { Service } from './upgrade.ts';

const settings = defaultSettings({ cpus: 15, memoryBytes: 64 * 1024 ** 3 });
const SOFTNET = '/opt/homebrew/Cellar/softnet/0.26.0/bin/softnet';

/** A Mac in memory: the real checks and the real fixes, over commands that only change this. */
function pretendMac(
  has: {
    tart?: boolean;
    softnet?: string | null;
    setuid?: boolean;
    firewall?: boolean;
    awake?: boolean;
    linux?: boolean;
    connected?: boolean;
    /** What the firewall's file begins with, once it is there. */
    rules?: string;
  } = {},
) {
  const mac = {
    tart: false,
    softnet: null as string | null,
    setuid: false,
    firewall: false,
    awake: false,
    linux: false,
    connected: false,
    rules: `# ${FIREWALL_VERSION}.`,
    ...has,
  };
  const ran: string[] = [];
  const said: string[] = [];
  const asked: string[] = [];
  const opened: string[] = [];
  /** What answers on each port. */
  const ports = new Map<number, Answer>();
  const found = (connected: boolean): Found => ({
    connected,
    version: '0.2.0',
    draining: false,
    restartsAs: null,
    unsafe: false,
  });
  /** Commands that fail, by how they start. */
  const failing = new Set<string>();
  const control = {
    yes: true,
    loaded: 'none' as Service,
    imageError: null as string | null,
    halfway: false,
  };
  const check = () =>
    runChecks({
      network: 'softnet',
      settings,
      images: new Set(mac.linux ? ['minitart-base-linux'] : []),
      neverBuilt: new Set(['macos']),
      hasApp: mac.connected,
      tartInstalled: () => mac.tart,
      run: async (command) => {
        if (command === 'tart') return mac.tart ? '2.42.0\n' : null;
        if (command === 'softnet') return mac.softnet;
        return command === 'pmset' ? ` sleep ${mac.awake ? 0 : 1}\n` : null;
      },
      softnet: () =>
        mac.softnet === null
          ? null
          : {
              path: SOFTNET,
              uid: mac.setuid ? 0 : 501,
              mode: mac.setuid ? 0o104755 : 0o100755,
              pinned: true,
            },
      firewall: () =>
        mac.firewall ? { rules: mac.rules, daemon: true } : { rules: null, daemon: false },
      freeDiskGb: 200,
      fromBrew: true,
    });
  const run = (argv: string[]): number => {
    const line = argv.join(' ');
    ran.push(line);
    // The firewall's script may have written its files before it fails.
    if (line.startsWith('sudo sh') && control.halfway) mac.firewall = true;
    if ([...failing].some((start) => line.startsWith(start))) return 1;
    if (line === 'brew install openai/tools/tart') {
      mac.tart = true;
      mac.softnet ??= 'softnet 0.26.0';
    }
    if (line === 'brew install openai/tools/softnet') mac.softnet = 'softnet 0.26.0';
    if (line.startsWith('sudo chmod u+s')) mac.setuid = true;
    if (/^sudo sh .*firewall\/install\.sh$/.test(line)) mac.firewall = true;
    if (line === 'sudo pmset -a sleep 0') mac.awake = true;
    if (line.startsWith('brew services start')) up(4141);
    return 0;
  };
  const up = (port: number) => ports.set(port, found(mac.connected));
  const deps: FirstStartDeps = {
    install: { kind: 'brew', prefix: '/opt/homebrew' },
    version: '0.2.0',
    port: 4141,
    portAsked: false,
    defaultPort: 4141,
    elsewhere: false,
    lastPort: null,
    ownPlist: null,
    claim: () => true,
    loaded: () => control.loaded,
    log: (service) => `/logs/${service}.log`,
    check,
    applyFixes: (options) => applyFixes(check, run, (line) => said.push(line), options),
    buildLinux: async () => {
      // An image is built in a VM.
      assert.ok(mac.setuid && mac.firewall, 'no VM before the network is closed');
      ran.push('(build linux)');
      if (control.imageError !== null) throw new Error(control.imageError);
      mac.linux = true;
    },
    run,
    installOwn: async (args) => {
      ran.push(`(service install ${args.join(' ')})`);
      up(Number(args[1]));
    },
    answers: async (port) => ports.get(port) ?? 'nothing',
    ask: async (question) => {
      asked.push(question);
      return control.yes;
    },
    open: (url) => opened.push(url) > 0,
    print: (line) => said.push(line),
    sleep: async () => {},
  };
  return { mac, ran, said, asked, opened, ports, found, failing, control, deps };
}

const SET_UP = {
  tart: true,
  softnet: 'softnet 0.26.0',
  setuid: true,
  firewall: true,
  awake: true,
  linux: true,
  connected: true,
};
const ROOT = [
  `sudo chown root ${SOFTNET}`,
  `sudo chmod u+s ${SOFTNET}`,
  'sudo sh firewall/install.sh',
  'sudo pmset -a sleep 0',
];
const BREW = [
  'brew trust --formula openai/tools/tart openai/tools/softnet',
  'brew install openai/tools/tart',
  'brew pin softnet',
];
/** The firewall script's path is this checkout's. */
const plain = (ran: string[]) =>
  ran.map((line) =>
    line.replace(/ \/\S+(\/firewall)/, ' firewall').replace('firewall/firewall', 'firewall'),
  );

test('the first start says what it changes, asks once, sets the Mac up, and hands over to the service', async () => {
  const { deps, ran, said, asked, opened } = pretendMac();
  let told = '';
  let before = -1;
  const ask = deps.ask;
  deps.ask = (question) => {
    told = said.join('\n').replace(/\s+/g, ' ');
    before = ran.length;
    return ask(question);
  };
  assert.equal(await firstStart(deps), 0);
  assert.equal(asked.length, 1);
  assert.equal(before, 0, 'nothing runs before the yes');
  for (const change of [
    /Install Tart, .* and Softnet/,
    /trust Tart's and Softnet's formulae, from openai\/tools, and to pin Softnet/,
    /Softnet run as root/,
    /firewall rule/,
    /VMs of your own on macOS's shared network may get no address/,
    /Stop this Mac from sleeping/,
    /builds the image for Linux jobs, from Ubuntu \(a 3 GB download\)/,
    /in the background, now and from every login/,
    /password once/,
  ]) {
    assert.match(told, change);
  }
  assert.deepEqual(plain(ran), [
    ...BREW,
    ...ROOT,
    '(build linux)',
    'brew services start zurfyx/tap/minitart',
  ]);
  assert.deepEqual(opened, ['http://127.0.0.1:4141']);
  const text = said.join('\n');
  assert.match(text, /minitart image build macos/, 'the macOS download is named, never begun');
  assert.doesNotMatch(text, /fix/i, 'nothing is to be fixed on a new Mac');
});

test('a Mac already set up is asked nothing, and a second start finds the first', async () => {
  const { deps, ran, asked, opened, said } = pretendMac(SET_UP);
  assert.equal(await firstStart(deps), 0);
  assert.deepEqual(ran, ['brew services start zurfyx/tap/minitart']);
  assert.equal(await firstStart(deps), 0);
  assert.deepEqual(ran, ['brew services start zurfyx/tap/minitart']);
  assert.deepEqual([asked, opened], [[], []]);
  assert.match(said.join('\n'), /already running.\nThe dashboard: http:\/\/127\.0\.0\.1:4141/);
});

test("the firewall's first rule closes the Mac too: a newer one adds no question and no step", async () => {
  const v1 = '# minitart firewall v1. Written by firewall/install.sh';
  const { deps, ran, asked } = pretendMac({ ...SET_UP, rules: v1 });
  assert.ok(
    (await deps.check()).some((check) => check.id === 'firewall-rules'),
    'a note',
  );
  assert.equal(await firstStart(deps), 0);
  assert.deepEqual([ran, asked], [['brew services start zurfyx/tap/minitart'], []]);

  // Not even when something else is asked for: it was not listed.
  const awake = pretendMac({ ...SET_UP, rules: v1, awake: false });
  assert.equal(await firstStart(awake.deps), 0);
  assert.ok(!awake.ran.some((line) => line.includes('install.sh')));
});

test('a partly set up Mac is told of, and changed in, only what is left', async () => {
  const { deps, ran, said } = pretendMac({ ...SET_UP, firewall: false });
  assert.equal(await firstStart(deps), 0);
  assert.deepEqual(plain(ran), [
    'sudo sh firewall/install.sh',
    'brew services start zurfyx/tap/minitart',
  ]);
  assert.doesNotMatch(said.join('\n'), /Install Tart|sleeping|Linux/);
});

test('"no" changes nothing, starts nothing, and says what will not work', async () => {
  const { deps, ran, said, control } = pretendMac();
  control.yes = false;
  assert.equal(await firstStart(deps), 1);
  assert.deepEqual(ran, []);
  assert.match(said.join('\n'), /Nothing was changed.*\nWithout this, no job runs/);

  const awake = pretendMac({ ...SET_UP, awake: false });
  awake.control.yes = false;
  assert.equal(await firstStart(awake.deps), 1);
  assert.match(
    awake.said.join('\n'),
    /jobs stop whenever this Mac sleeps.*\n.*brew services start minitart/,
  );
});

test('"no" to a Mac kept awake never leads to a second minitart, and names the right service', async () => {
  const no = async (over: Partial<FirstStartDeps>, runs?: number) => {
    const { deps, said, control, ports, found } = pretendMac({ ...SET_UP, awake: false });
    control.yes = false;
    if (runs !== undefined) ports.set(runs, found(true));
    assert.equal(await firstStart({ ...deps, ...over }), 1);
    return said.join('\n');
  };
  const running = await no({ lastPort: 4200 }, 4200);
  assert.match(running, /The minitart that is running stays: http:\/\/127\.0\.0\.1:4200/);
  assert.doesNotMatch(running, /not started|To run minitart/);
  assert.match(
    await no({ port: 4200, portAsked: true }),
    /anyway: `minitart service install --port 4200`/,
  );
  assert.match(
    await no({ install: { kind: 'git', root: '/m' } }),
    /anyway: `node src\/main\.ts service install --port 4141`/,
  );
});

test('a step that fails is named, no VM starts, and the next start carries on from there', async () => {
  for (const [step, title] of [
    ['brew install', 'Tart'],
    ['sudo chown', 'Network'],
    ['sudo chmod', 'Network'],
    ['sudo sh', 'Firewall'],
  ] as const) {
    const { deps, ran, said, failing } = pretendMac();
    failing.add(step);
    assert.equal(await firstStart(deps), 1, step);
    assert.match(said.join('\n'), new RegExp(`Not done yet\\. ${title}: `), step);
    assert.match(said.join('\n'), /Run `minitart start` again to carry on/);
    assert.ok(!ran.includes('(build linux)') && !ran.some((line) => /services/.test(line)), step);

    // It ends there: what comes after is not run, and no password is asked for it.
    assert.ok(ran.at(-1)?.startsWith(step), `${step}: ${ran.at(-1)}`);

    const done = ran.filter((line) => !line.startsWith(step));
    ran.length = 0;
    failing.clear();
    assert.equal(await firstStart(deps), 0, step);
    assert.ok(ran.includes('(build linux)'));
    if (done.includes('brew install openai/tools/tart')) {
      assert.ok(!ran.some((line) => /brew install/.test(line)), 'not installed twice');
    }
  }
});

test('a firewall script that failed is not a closed network, whatever files it left', async () => {
  const { deps, ran, said, failing, control } = pretendMac();
  failing.add('sudo sh');
  control.halfway = true;
  assert.equal(await firstStart(deps), 1);
  assert.match(said.join('\n'), /Not done yet\. Firewall: its command failed/);
  assert.ok(!ran.includes('(build linux)') && !ran.some((line) => /pmset|services/.test(line)));
});

test('one setup at a time: a second window does nothing, and a dead one holds nothing up', async () => {
  const { deps, ran, asked } = pretendMac();
  assert.equal(await firstStart({ ...deps, claim: () => false }), 1);
  assert.deepEqual([ran, asked], [[], []]);

  const lock = join(mkdtempSync(join(tmpdir(), 'minitart-lock-')), 'setup.lock');
  // Given back: free again, for this process too.
  const release = claim(lock);
  assert.ok(release && existsSync(lock));
  release();
  assert.ok(!existsSync(lock));
  assert.ok(claim(lock));
  assert.ok(!claim(lock, () => true));
  assert.ok(
    claim(lock, () => false),
    'its owner is gone',
  );
  // The real question, of a process that ended and of one that is no `minitart start`.
  writeFileSync(lock, String(spawnSync(process.execPath, ['--version']).pid));
  assert.ok(claim(lock));
  writeFileSync(lock, String(process.pid));
  assert.ok(claim(lock));
});

test('what the owner must know of the minitart that runs is said with "already running"', async () => {
  const say = async (over: Partial<Found>, firewall = true) => {
    const { deps, said, ports, found } = pretendMac({ ...SET_UP, firewall });
    ports.set(4141, { ...found(true), ...over });
    assert.equal(await firstStart(deps), 0);
    return said.join('\n');
  };
  assert.doesNotMatch(await say({}), /draining|installed|unsafe/);
  assert.match(await say({ draining: true }), /draining: no new job starts/);
  // A drain may be an upgrade's: how to end it is not said.
  const replaced = await say({ draining: true, version: '0.1.9', restartsAs: '0.2.0' });
  assert.match(replaced, /restarts by itself as 0\.2\.0/);
  assert.doesNotMatch(replaced, /resume|stop it/);
  assert.match(await say({ version: '0.1.9' }), /It is minitart 0\.1\.9, and 0\.2\.0 is installed/);
  const unsafe = await say({ unsafe: true }, false);
  assert.match(unsafe, /--unsafe-shared-network, so jobs can reach your network/);
  assert.doesNotMatch(unsafe, /sees that this Mac is set up/);
});

test('a Mac that may not be kept awake still starts, and says so', async () => {
  const { deps, said, failing } = pretendMac();
  failing.add('sudo pmset');
  assert.equal(await firstStart(deps), 0);
  assert.match(said.join('\n'), /Not done yet\. Sleep:/);
});

test('an image that does not build is not a start, and only it is done again', async () => {
  const { deps, ran, said, control } = pretendMac();
  control.imageError = 'no route to host';
  assert.equal(await firstStart(deps), 1);
  assert.match(said.join('\n'), /The Linux image was not built: no route to host/);
  ran.length = 0;
  control.imageError = null;
  assert.equal(await firstStart(deps), 0);
  assert.deepEqual(ran, ['(build linux)', 'brew services start zurfyx/tap/minitart']);
});

test('only what was agreed to is run: a check that starts failing meanwhile waits', async () => {
  const { deps, mac, ran } = pretendMac({ ...SET_UP, firewall: false });
  deps.ask = async () => {
    mac.awake = false;
    return true;
  };
  await firstStart(deps);
  assert.ok(!ran.some((line) => line.includes('pmset')));
});

test('a Softnet that the setup cannot put right is said before anything is asked', async () => {
  const { deps, ran, asked, said } = pretendMac({ ...SET_UP, softnet: 'softnet 0.24.0' });
  assert.equal(await firstStart(deps), 1);
  assert.deepEqual([ran, asked], [[], []]);
  assert.match(said.join('\n'), /older than 0\.24\.1.*\nRun: minitart upgrade/);
});

test('one minitart at a time: found on its own port, on the last one, or starting', async () => {
  const other = pretendMac(SET_UP);
  other.ports.set(4200, other.found(false));
  other.deps.lastPort = 4200;
  assert.equal(await firstStart(other.deps), 0);
  assert.deepEqual([other.ran, other.opened], [[], ['http://127.0.0.1:4200']]);

  // Another port asked for is not another minitart.
  const asked = pretendMac(SET_UP);
  asked.ports.set(4141, asked.found(true));
  assert.equal(await firstStart({ ...asked.deps, port: 4300, portAsked: true }), 0);
  assert.deepEqual(asked.ran, []);

  // The service is loaded and does not answer yet: waited for, never started twice.
  const starting = pretendMac(SET_UP);
  starting.control.loaded = 'brew';
  let looks = 0;
  const answers = async (port: number): Promise<Answer> =>
    port === 4141 && ++looks > 3 ? starting.found(true) : 'nothing';
  assert.equal(await firstStart({ ...starting.deps, answers }), 0);
  assert.deepEqual(starting.ran, []);

  const failing = pretendMac(SET_UP);
  failing.control.loaded = 'own';
  assert.equal(await firstStart(failing.deps), 1);
  assert.deepEqual(failing.ran, []);
  assert.match(failing.said.join('\n'), /does not answer yet\. .*\/logs\/own\.log/);

  const taken = pretendMac(SET_UP);
  taken.ports.set(4141, 'another program');
  assert.equal(await firstStart(taken.deps), 1);
  assert.deepEqual(taken.ran, []);
  assert.match(taken.said.join('\n'), /Port 4141 is taken, by another program/);
});

test("the service suits the install: Homebrew's, or minitart's own for a checkout or a flag", async () => {
  const started = async (over: Partial<FirstStartDeps>) => {
    const { deps, ran } = pretendMac(SET_UP);
    assert.equal(await firstStart({ ...deps, ...over }), 0);
    return ran;
  };
  const checkout = { kind: 'git', root: '/Users/me/minitart' } as const;
  assert.deepEqual(await started({}), ['brew services start zurfyx/tap/minitart']);
  assert.deepEqual(await started({ install: checkout }), ['(service install --port 4141)']);
  // Homebrew's service takes no port, and knows no other folder.
  assert.deepEqual(await started({ port: 4200, portAsked: true }), [
    '(service install --port 4200)',
  ]);
  assert.deepEqual(await started({ elsewhere: true }), ['(service install --port 4141)']);
  // The one there is starts again on its port, and never on the unsafe network by itself.
  const plist =
    '<string>start</string><string>--port</string><string>4300</string><string>--unsafe-shared-network</string>';
  assert.deepEqual(await started({ ownPlist: plist }), ['(service install --port 4300)']);
  // Unless a port is named, the usual one too.
  assert.deepEqual(await started({ ownPlist: plist, portAsked: true }), [
    '(service install --port 4141)',
  ]);
});

test('over SSH the address is printed, and no browser opens on a screen nobody is at', async () => {
  const { deps, said, opened } = pretendMac({ ...SET_UP, connected: false });
  assert.equal(await firstStart({ ...deps, open: null }), 0);
  assert.deepEqual(opened, []);
  assert.match(said.join('\n'), /Open it in a browser on this Mac/);
});

test('only a person at a terminal is asked: not launchd, a pipe, a file or CI', () => {
  const typed = { stdin: true, stdout: true, parent: 812, env: {} };
  assert.ok(typedInTerminal(typed));
  assert.ok(typedInTerminal({ ...typed, env: { CI: 'false' } }));
  assert.ok(!typedInTerminal({ ...typed, stdin: false }), 'a pipe');
  assert.ok(!typedInTerminal({ ...typed, stdout: false }), 'a file, or `| tee`');
  assert.ok(!typedInTerminal({ ...typed, parent: 1 }), 'launchd, whatever it was given');
  assert.ok(!typedInTerminal({ ...typed, env: { CI: 'true' } }), 'CI with a terminal');
});

test('installing brings a Softnet that cannot run as root yet: that is said with the rest', async () => {
  const { deps } = pretendMac({ awake: true, firewall: true });
  assert.deepEqual(
    changes(await deps.check()).map((change) => change.id),
    ['tart', 'network'],
  );
});

test('what a VM prints cannot drive the terminal, and is shown when the build fails', () => {
  let written = '';
  const progress = new Progress(
    (text) => (written += text),
    () => 30,
  );
  progress.detail('\x1b]0;title\x07\x1b[2Jone\x1b[31m red');
  progress.detail('x'.repeat(100));
  // eslint-disable-next-line no-control-regex
  const others = written.replace(/\r\x1b\[K/g, '');
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\x00-\x1f]/.test(others));
  assert.ok(others.length < 80);
  progress.detail('pulling disk... 98%');
  progress.step('Booting');
  progress.detail('Error: no room');
  progress.detail('x'.repeat(100));
  written = '';
  progress.end(true);
  assert.match(written, /Error: no room/);
  assert.doesNotMatch(written, /98%/);
  assert.ok(written.endsWith(`    ${'x'.repeat(100)}\n`));
});

test('what answers on a port is told apart: minitart, another program, nothing', async () => {
  const answer = (body: unknown) =>
    (async () => new Response(JSON.stringify(body))) as typeof fetch;
  const plain = {
    connected: false,
    version: null,
    draining: false,
    restartsAs: null,
    unsafe: false,
  };
  const old = { vms: [], repos: [], app: null };
  assert.deepEqual(await whatAnswers(1, answer(old)), plain);
  assert.deepEqual(
    await whatAnswers(
      1,
      answer({ ...old, app: {}, version: '0.2.0', draining: true, network: 'shared' }),
    ),
    { connected: true, version: '0.2.0', draining: true, restartsAs: null, unsafe: true },
  );
  // The demo is not a minitart that runs jobs.
  assert.equal(await whatAnswers(1, answer({ ...old, madeUp: true })), 'another program');
  assert.equal(await whatAnswers(1, answer({ hello: 1 })), 'another program');
  const refused = (async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  assert.equal(await whatAnswers(1, refused), 'nothing');
});

test('`minitart start` with no terminal, as a service runs it, asks, installs and starts nothing', async (t) => {
  // The real main.ts on an empty Mac: every program that could change it only writes it down.
  const root = mkdtempSync(join(tmpdir(), 'minitart-service-'));
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  mkdirSync(bin);
  for (const name of ['brew', 'sudo', 'launchctl', 'open', 'tart', 'tailscale', 'pmset']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexit 1\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address() as AddressInfo;
      server.close(() => resolve(free));
    });
  });
  const offline = 'globalThis.fetch=async()=>{throw new Error("offline")}';
  const child = spawn(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(offline)}`,
      fileURLToPath(new URL('./main.ts', import.meta.url)),
      'start',
      '--port',
      String(port),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: root,
        PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      },
    },
  );
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += String(chunk);
      if (output.includes(`the dashboard is at http://127.0.0.1:${port}`)) resolve();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', () => reject(new Error(output)));
  });
  // What the dashboard and the menu bar read of a Mac never set up.
  const state = (await (await fetch(`http://127.0.0.1:${port}/api/state`)).json()) as {
    blocked: string;
    health: { id: string; optional?: boolean; by?: string }[];
  };
  // Which of the two it says depends on whether the Mac that runs this test has the firewall rule.
  assert.match(state.blocked, /minitart (start|doctor --fix)$/);
  const health = Object.fromEntries(state.health.map((check) => [check.id, check]));
  assert.equal(health['image-macos']?.optional, true);
  assert.ok(health['image-linux'] && !health['image-linux'].optional);
  child.removeAllListeners('exit');
  const ended = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGTERM');
  await ended;
  const ran = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  assert.doesNotMatch(ran, /^(brew|sudo|launchctl|open) /m);
  assert.doesNotMatch(ran, /^tart (run|clone|pull)/m);
  assert.doesNotMatch(output, /y\/N/);
});
