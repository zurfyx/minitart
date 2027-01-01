import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  allPass,
  applyFixes,
  atLeast,
  blockedBy,
  FIREWALL_VERSION,
  heldAwakeFor,
  firewallMissing,
  fixable,
  softnetPin,
  neverSleeps,
  runChecks,
  labelChecks,
  runnerCheck,
  softnetIsSetuidRoot,
  withQueue,
  type DoctorInput,
} from './doctor.ts';
import {
  aboutSearch,
  buildImage,
  foundAbout,
  foundTools,
  neverBuilt as recordless,
  parseRunnerRelease,
  recordedImage,
  removeLeftBuild,
  startingImage,
  toolSearch,
  TOOLS,
  UPSTREAM,
  type BuiltImage,
} from './image.ts';
import { ImageUpdates } from './image-updates.ts';
import type { Answer } from './registry.ts';
import { foldersElsewhere, keepFolders, plist, stableNode } from './service.ts';
import {
  hostAddresses,
  otherVmNetworks,
  passed,
  probes,
  probeScript,
  reached,
  selftest,
  wildcardListeners,
} from './selftest.ts';
import { defaultSettings, type Pool } from './settings.ts';
import { availableMb } from './memory.ts';
import { networkArgs, lineSplitter } from './tart.ts';
import { FakeTart } from './testing/fakes.ts';
import { DEMO_BUILT } from './demo.ts';

const settings = defaultSettings({ cpus: 15, memoryBytes: 64 * 1024 ** 3 });
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('softnet is the network unless the owner asked for the unsafe one', () => {
  assert.deepEqual(networkArgs('softnet'), ['--net-softnet', '--net-softnet-block=100.64.0.0/10']);
  assert.deepEqual(networkArgs('shared'), []);
});

test('lines are split across chunks', () => {
  const lines: string[] = [];
  const splitter = lineSplitter((line) => lines.push(line));
  splitter.push('one\ntw');
  splitter.push('o\r\nthree');
  splitter.end();
  assert.deepEqual(lines, ['one', 'two', 'three']);

  // Output with no newline in it is cut up, not held.
  const cut: string[] = [];
  const endless = lineSplitter((line) => cut.push(line));
  endless.push('z'.repeat(10_000));
  assert.deepEqual(
    cut.map((line) => line.length),
    [4096, 4096],
  );
});

test('doctor: softnet must be setuid root', () => {
  assert.ok(softnetIsSetuidRoot({ uid: 0, mode: 0o104755 }));
  assert.ok(!softnetIsSetuidRoot({ uid: 501, mode: 0o104755 }));
  assert.ok(!softnetIsSetuidRoot({ uid: 0, mode: 0o100755 }));
});

test('doctor: a Mac that sleeps is flagged', () => {
  assert.ok(neverSleeps(' standby  1\n sleep                0\n disksleep 10'));
  assert.ok(!neverSleeps(' sleep                1 (sleep prevented by caffeinate)'));
  assert.ok(!neverSleeps(' displaysleep         0'));
});

/** `pmset -g assertions` on a Mac where caffeinate holds for `pid`, among other programs' holds. */
const assertions = (pid: number) => `Assertion status system-wide:
   PreventUserIdleSystemSleep     1
Listed by owning process:
   pid 366(powerd): [0x000d573000108afd] 00:00:12 InternalPreventDisplaySleep named: "x"
\tTimeout will fire in 288 secs Action=TimeoutActionTurnOff
   pid 70(caffeinate): [0x000d58cb0007a005] 00:09:01 PreventUserIdleDisplaySleep named: "x"
\tCreated for PID: 4000.
   pid 71(caffeinate): [0x000d58cb0007a006] 00:00:01 PreventUserIdleSystemSleep named: "caffeinate command-line tool"
\tDetails: caffeinate asserting on behalf of Process ID ${pid}
\tCreated for PID: ${pid}.
   pid 72(music): [0x000d58cb0007a007] 00:00:01 PreventUserIdleSystemSleep named: "x"
\tCreated for PID: 5000.
`;

test('doctor: who holds this Mac awake is read from macOS', () => {
  assert.deepEqual(heldAwakeFor(assertions(4242)), [4242]);
  assert.deepEqual(heldAwakeFor('Assertion status system-wide:\n'), []);
});

test('doctor: sleep is said as it is now, and never changed for the owner', async () => {
  const sleep = async (over: {
    never?: boolean;
    held?: number;
    command?: string;
    keepAwake?: boolean;
    manager?: number | 'another' | 'older';
  }) => {
    const checks = await runChecks({
      network: 'softnet',
      settings: { ...settings, keepAwake: over.keepAwake ?? true },
      images: null,
      hasApp: true,
      ...(over.manager === undefined ? {} : { manager: over.manager }),
      run: async (command, args) => {
        if (command === 'ps') return over.command ?? '/usr/bin/other\n';
        if (command !== 'pmset') return null;
        if (args[1] === 'assertions') return assertions(over.held ?? 1);
        return ` sleep  ${over.never ? 0 : 1} (sleep prevented by caffeinate)\n`;
      },
    });
    const check = checks.find((one) => one.id === 'sleep');
    assert.ok(check);
    assert.equal(check.sudo, undefined);
    assert.equal(check.commands, undefined);
    return [check.ok ? 'ok' : check.optional ? 'note' : 'fix', check.detail] as const;
  };
  const start = 'node /opt/homebrew/opt/minitart/libexec/src/main.ts start\n';
  // The Mac's own setting, whoever made it: an older minitart did.
  assert.deepEqual(await sleep({ never: true }), ['ok', 'This Mac never sleeps by itself']);
  assert.equal((await sleep({ never: true, keepAwake: false }))[0], 'ok');
  // The manager looks for its own hold, and `doctor` for a minitart's.
  assert.deepEqual(await sleep({ manager: 42, held: 42 }), ['ok', 'minitart keeps this Mac awake']);
  assert.equal((await sleep({ manager: 42, held: 43 }))[0], 'fix');
  assert.equal((await sleep({ manager: 'another', held: 43, command: start }))[0], 'ok');
  assert.equal((await sleep({ manager: 'another', held: 43 }))[0], 'fix', "another program's hold");
  // `doctor --fix` in an upgrade runs before the older minitart is restarted.
  assert.match((await sleep({ manager: 'older' })).join(' '), /^note .*until minitart restarts/);
  // On a port nobody looked at.
  assert.equal((await sleep({ held: 43, command: start }))[0], 'ok');
  assert.match((await sleep({})).join(' '), /^note .*until minitart runs/);
  // Off is the owner's choice, and true while it holds for a job too.
  for (const held of [1, 42]) {
    assert.match(
      (await sleep({ manager: 42, keepAwake: false, held })).join(' '),
      /^note .*may sleep between jobs, and jobs then wait until it wakes/,
    );
  }
});

test('doctor: each thing that is missing comes with the command that fixes it', async () => {
  const checks = await runChecks({
    network: 'softnet',
    settings,
    images: new Set(['minitart-base-linux']),
    hasApp: false,
    run: async (command) => (command === 'tart' ? '2.42.0\n' : ' sleep 1\n'),
    softnet: () => ({
      path: '/opt/homebrew/Cellar/softnet/0.26.0/bin/softnet',
      uid: 501,
      mode: 0o100755,
    }),
  });
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  assert.equal(byId['tart']?.ok, true);
  assert.equal(byId['network']?.ok, false);
  assert.match(byId['network']?.fix ?? '', /^sudo chown root \/opt\/homebrew\/Cellar\/softnet/);
  assert.equal(byId['image-linux']?.ok, true);
  assert.equal(byId['image-macos']?.fix, 'minitart image build macos');
  assert.equal(byId['github']?.ok, false);
  assert.deepEqual([byId['sleep']?.fix, byId['sleep']?.optional], [null, true], 'not running');

  const unsafe = await runChecks({
    network: 'shared',
    settings,
    images: null,
    hasApp: true,
    run: async () => null,
  });
  assert.equal(unsafe.find((check) => check.id === 'network')?.ok, false);
  assert.equal(unsafe.find((check) => check.id === 'tart')?.fix, 'brew install openai/tools/tart');
});

test('doctor: versions, a stale runner, a full disk, and a Mac that will not log in by itself', async () => {
  assert.ok(atLeast('2.42.0', '2.42.0'));
  assert.ok(atLeast('softnet 0.26.0-816f07a', '0.24.1'));
  assert.ok(atLeast('3.0.0', '2.42.0'));
  assert.ok(!atLeast('2.41.9', '2.42.0'));
  assert.ok(!atLeast('0.24.0', '0.24.1'));

  const input: DoctorInput = {
    network: 'softnet',
    settings,
    images: new Set(['minitart-base-linux', 'minitart-base-macos']),
    hasApp: true,
    run: async (command) =>
      ({
        tart: '2.33.0\n',
        softnet: 'softnet 0.24.0\n',
        pmset: ' sleep 0\n',
        fdesetup: 'FileVault is On.\n',
      })[command] ?? null,
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
    firewall: () => ({ rules: `# ${FIREWALL_VERSION}. Written by…`, daemon: true }),
    runners: { have: { linux: '2.330.0', macos: '2.338.2' }, latest: '2.338.2' },
    freeDiskGb: 12,
    tailnet: [
      {
        host: 'minitart.example.ts.net',
        origin: 'https://minitart.example.ts.net',
        service: 'svc:minitart',
        refused: null,
        fix: null,
      },
      {
        host: 'mini.example.ts.net:8443',
        origin: 'https://mini.example.ts.net:8443',
        service: null,
        refused: 'funnel',
        fix: 'tailscale serve --bg --https=8443 http://127.0.0.1:4141',
      },
    ],
  };
  const checks = await runChecks(input);
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  assert.equal(byId['tart']?.fix, 'brew upgrade openai/tools/tart');
  assert.equal(
    byId['network']?.fix,
    'brew unpin softnet; brew upgrade openai/tools/softnet; brew pin softnet',
  );
  // Installed with Homebrew, the way to a newer Tart or Softnet is minitart's own upgrade,
  // which drains first and puts Softnet's pin and permission back.
  const fromBrew = Object.fromEntries(
    (await runChecks({ ...input, fromBrew: true })).map((check) => [check.id, check]),
  );
  assert.equal(fromBrew['tart']?.fix, 'minitart upgrade');
  assert.equal(fromBrew['network']?.fix, 'minitart upgrade');
  assert.match(byId['runner-linux']?.detail ?? '', /2\.330\.0.*2\.338\.2/);
  assert.equal(byId['runner-linux']?.optional, true);
  assert.equal(byId['runner-macos'], undefined);
  assert.equal(byId['disk']?.ok, false);
  assert.deepEqual([byId['login']?.ok, byId['login']?.optional], [false, true]);
  assert.match(
    byId['tailnet-minitart.example.ts.net']?.detail ?? '',
    /https:\/\/minitart\.example\.ts\.net/,
  );
  assert.equal(byId['tailnet-mini.example.ts.net:8443']?.ok, false);
  assert.equal(
    byId['tailnet-mini.example.ts.net:8443']?.fix,
    'tailscale serve --bg --https=8443 http://127.0.0.1:4141',
  );
  assert.match(byId['login']?.fix ?? '', /FileVault/);
});

test("doctor: the runner's date, advice until a week before it, a fix from then on", () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const days = (n: number) => now + n * 24 * 60 * 60_000;
  const check = (at: number | null, exact = true, latest: string | null = '2.339.0') =>
    runnerCheck(
      'linux',
      {
        have: { linux: '2.337.0' },
        latest,
        deadlines: { linux: { version: '2.337.0', at, exact } },
      },
      now,
    );

  const far = check(days(20));
  assert.equal(far?.optional, true);
  assert.equal(far?.title, 'Linux runner');
  assert.match(
    far?.detail ?? '',
    /^GitHub stops giving runner 2\.337\.0 jobs on \d+ Jan 2027: rebuild the image$/,
  );
  assert.equal(far?.fix, 'minitart image build linux');

  // Within a week it is something to fix: doctor fails, Health counts it, the menu bar asks.
  const soon = check(days(6));
  assert.deepEqual([soon?.ok, soon?.optional], [false, undefined]);
  assert.match(soon?.detail ?? '', /stops giving runner 2\.337\.0 jobs on \d+ Dec/);
  const past = check(days(-2));
  assert.equal(past?.optional, undefined);
  assert.match(
    past?.detail ?? '',
    /^GitHub stopped giving runner 2\.337\.0 jobs on 11 Dec: rebuild/,
  );
  assert.match(check(days(3), false)?.detail ?? '', / jobs around \d+ Dec/);

  // No date set: advice that a newer runner is out, and that GitHub has set none.
  assert.match(check(null)?.detail ?? '', /2\.337\.0; 2\.339\.0 is out\. GitHub has set no date/);
  assert.equal(check(null)?.optional, true);
  // Nothing to say of a runner that is the newest and has no date, or of an image never built.
  assert.equal(check(null, true, '2.337.0'), null);
  assert.equal(runnerCheck('macos', { have: {}, latest: '2.339.0' }, now), null);
  // A date read for another version (the image was rebuilt since) is not this one's.
  const rebuilt = runnerCheck(
    'linux',
    {
      have: { linux: '2.339.0' },
      latest: '2.339.0',
      deadlines: { linux: { version: '2.337.0', at: days(-2), exact: true } },
    },
    now,
  );
  assert.equal(rebuilt, null);
});

test("selftest: this Mac on other VMs' networks must not answer either", () => {
  // pf closes a VM's own gateway only; another VM's is kept by Softnet and by macOS (D21).
  const list = probes({ addresses: [], bridges: ['192.168.71.1', '192.168.72.1'], gateway: null });
  const other = list.filter((probe) => 'host' in probe.target);
  assert.ok(other.length > 0);
  assert.ok(other.every((probe) => probe.expect === 'blocked'));
  assert.ok(
    other.some((probe) => probe.what === "this Mac on another VM's network, 192.168.71.1:22"),
  );
  assert.match(probeScript(list), /\/dev\/tcp\/192\.168\.71\.1\/5000/);
  // Every such network is tried, not the first alone.
  assert.match(probeScript(list), /\/dev\/tcp\/192\.168\.72\.1\/5000/);
});

test("selftest: every address of this Mac is tried, a VM's network told apart from the rest", () => {
  const address = (address: string, internal = false) => [
    { address, internal, family: 'IPv4', netmask: '', mac: '', cidr: null } as const,
  ];
  const interfaces = {
    lo0: address('127.0.0.1', true),
    en0: address('192.168.1.20'),
    bridge0: address('169.254.1.2'),
    bridge100: address('192.168.71.1'),
    bridge131: address('192.168.72.1'),
  };
  assert.deepEqual(hostAddresses(interfaces), ['192.168.1.20', '169.254.1.2']);
  assert.deepEqual(otherVmNetworks(interfaces), ['192.168.71.1', '192.168.72.1']);
});

test("selftest: its VM starts on a job VM's network, and is gone after, whatever happened", async () => {
  const run = async (boots: boolean) => {
    const tart = new FakeTart();
    tart.addImage('minitart-base-linux');
    if (!boots) tart.bootFailure = 'tart run: no';
    const results = await selftest({
      tart,
      image: 'minitart-base-linux',
      network: 'softnet',
      host: { addresses: [], gateway: '192.168.1.1' },
      print: () => {},
    }).catch((error: Error) => error.message);
    assert.deepEqual(tart.networks, ['softnet']);
    assert.deepEqual([...tart.vms.keys()], ['minitart-base-linux']);
    return results;
  };
  assert.equal(await run(false), 'the VM stopped while booting');
  // The fake's guest says nothing, and a probe that did not run proves nothing.
  const results = await run(true);
  assert.ok(Array.isArray(results) && results.length > 0);
  assert.ok(results.every((result) => !result.ok));
});

test('selftest: the internet must answer; the router and this Mac must not', () => {
  const list = probes({ addresses: ['192.168.1.20', '100.64.0.7'], gateway: '192.168.1.1' });
  assert.deepEqual(
    list.filter((probe) => probe.expect === 'reachable').map((probe) => probe.what),
    ['the internet: github.com', 'the internet: registry.npmjs.org'],
  );
  assert.ok(list.some((probe) => probe.what === 'your router 192.168.1.1:443'));
  assert.ok(list.some((probe) => probe.what === 'this Mac at 100.64.0.7:22'));
  const script = probeScript(list);
  assert.match(script, /\/dev\/tcp\/192\.168\.1\.1\/443/);
  // The VM's own gateway is this Mac, and only the VM knows its address.
  assert.match(script, /^GW=\$\(ip route/);
  assert.match(script, /\/dev\/tcp\/\$GW\/5000/);
  assert.match(script, /wait$/);
  // A refused connection means the packet arrived: that address is not blocked.
  assert.deepEqual(['open', 'refused', 'timeout', 'unreachable'].map(reached), [
    true,
    true,
    false,
    false,
  ]);
});

const release = {
  tag_name: 'v2.338.2',
  body: `- actions-runner-osx-arm64-2.338.2.tar.gz <!-- BEGIN SHA osx-arm64 -->${'a'.repeat(64)}<!-- END SHA osx-arm64 -->\n- actions-runner-linux-arm64-2.338.2.tar.gz <!-- BEGIN SHA linux-arm64 -->${'b'.repeat(64)}<!-- END SHA linux-arm64 -->`,
};

test('image: the runner comes from the release, with the checksum GitHub publishes', () => {
  assert.deepEqual(parseRunnerRelease(release, 'linux'), {
    version: '2.338.2',
    sha256: 'b'.repeat(64),
    url: 'https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-arm64-2.338.2.tar.gz',
  });
  assert.equal(parseRunnerRelease(release, 'macos').sha256, 'a'.repeat(64));
  assert.throws(
    () => parseRunnerRelease({ tag_name: 'v2.338.2', body: '' }, 'linux'),
    /no checksum/,
  );
  assert.throws(() => parseRunnerRelease({ ...release, tag_name: "v1'; rm -rf" }, 'linux'));
});

test('image: built in a staging VM, and the old image goes only once the new one is whole', async () => {
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  const options = {
    tart,
    pool: 'linux' as const,
    from: 'ghcr.io/cirruslabs/ubuntu:latest',
    name: 'minitart-base-linux',
    network: 'softnet' as const,
    runner: parseRunnerRelease(release, 'linux'),
    published: async () => null,
    print: () => {},
    record: (image: BuiltImage) => built.push(image),
    sleep: async () => {},
  };
  const built: BuiltImage[] = [];
  tart.digests.set(options.from, `sha256:${'a'.repeat(64)}`);
  await buildImage(options);
  assert.deepEqual([...tart.vms.keys()].sort(), [
    'ghcr.io/cirruslabs/ubuntu:latest',
    'minitart-base-linux',
  ]);
  // The build's VM, and the copy that is tried before it takes the image's place.
  assert.deepEqual(tart.networks, ['softnet', 'softnet']);
  assert.deepEqual(tart.resized, [['minitart-build-linux', 50]]);
  assert.equal(built[0]?.runner, '2.338.2');
  assert.equal(built[0]?.digest, `sha256:${'a'.repeat(64)}`);
  // The base first, then GitHub's layer; only the layer is told which runner to install.
  const scripts = tart.commands
    .filter((command) => command[1] === '/bin/bash')
    .map((c) => c[3] ?? '');
  assert.match(scripts[0] ?? '', /the Linux base is ready/);
  assert.doesNotMatch(scripts[0] ?? '', /RUNNER_/);
  assert.match(scripts[1] ?? '', /RUNNER_SHA256='b{64}'/);
  assert.match(scripts[1] ?? '', /sha256sum -c/);
  assert.equal(scripts[2], toolSearch());
  assert.equal(scripts[3], aboutSearch('linux'));

  // A failed script leaves the image that was there, and says which script failed.
  const exec = tart.exec.bind(tart);
  for (const [failing, said] of [
    ['the Linux base is ready', /images\/linux\.sh exited with code 1/],
    ['RUNNER_SHA256', /images\/github\/linux\.sh exited with code 1/],
  ] as const) {
    tart.exec = async (name, command, execOptions) =>
      (command[2] ?? '').includes(failing) ? 1 : exec(name, command, execOptions);
    await assert.rejects(buildImage(options), said);
    assert.deepEqual([...tart.vms.keys()].sort(), [
      'ghcr.io/cirruslabs/ubuntu:latest',
      'minitart-base-linux',
    ]);
  }
});

/** What a build of the Linux image is given, on a Mac that has one. */
function rebuild(tart: FakeTart) {
  tart.addImage('minitart-base-linux');
  return {
    tart,
    pool: 'linux' as const,
    from: 'ghcr.io/cirruslabs/ubuntu:latest',
    name: 'minitart-base-linux',
    network: 'softnet' as const,
    runner: parseRunnerRelease(release, 'linux'),
    published: async () => null,
    print: () => {},
    sleep: async () => {},
  };
}

test('image: a new one that starts no runner does not replace the old one', async () => {
  const tart = new FakeTart();
  const options = rebuild(tart);
  const old = tart.vms.get('minitart-base-linux');
  const exec = tart.exec.bind(tart);
  const phases: string[] = [];
  let tried = '';
  tart.exec = async (name, command, execOptions) => {
    if (name !== 'minitart-check-linux' || command[0] === 'true') {
      return exec(name, command, execOptions);
    }
    tried = command[2] ?? '';
    return 1;
  };
  await assert.rejects(
    buildImage({ ...options, phase: (phase) => phases.push(phase) }),
    /does not start the runner/,
  );
  assert.match(tried, /Runner\.Listener.*2\.338\.2/);
  assert.deepEqual(phases, ['downloading', 'waiting', 'building', 'checking']);
  assert.equal(tart.vms.get('minitart-base-linux'), old);
  assert.equal(tart.vms.size, 2, 'and the VMs of the build are gone');
});

test('image: a build that is stopped leaves the old image, wherever it was', async () => {
  for (const at of ['downloading', 'waiting', 'building', 'checking']) {
    const tart = new FakeTart();
    const options = rebuild(tart);
    const old = tart.vms.get('minitart-base-linux');
    const abort = new AbortController();
    await assert.rejects(
      buildImage({
        ...options,
        signal: abort.signal,
        phase: (phase) => {
          if (phase === at) abort.abort(new Error('stopped'));
        },
      }),
      /stopped/,
      at,
    );
    assert.equal(tart.vms.get('minitart-base-linux'), old, at);
    assert.ok(![...tart.vms.keys()].some((name) => /build|check/.test(name)), at);
  }
});

test('image: the build waits for its room, and its VM has the size of a job’s', async () => {
  const tart = new FakeTart();
  const options = rebuild(tart);
  let size = { cpu: 4, memoryMb: 8192 };
  let ready = () => {};
  const building = buildImage({
    ...options,
    size: () => size,
    room: () => new Promise((resolve) => (ready = resolve)),
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(tart.networks.length, 0, 'nothing boots yet');
  // Changed while it waited: the room is for the size there is then.
  size = { cpu: 3, memoryMb: 6144 };
  ready();
  await building;
  assert.deepEqual(tart.sizes.get('minitart-build-linux'), { cpu: 3, memoryMb: 6144 });
});

test('image: what a build left that was ended by force is deleted', async () => {
  const tart = new FakeTart();
  for (const name of ['minitart-build-linux', 'minitart-check-linux', 'minitart-build-macos']) {
    tart.addImage(name);
  }
  await removeLeftBuild(tart, 'linux', 'minitart-base-linux');
  assert.deepEqual([...tart.vms.keys()], ['minitart-build-macos']);

  // Ended as the new one took the old one's place: the old one is the image again.
  tart.addImage('minitart-old-linux');
  const old = tart.vms.get('minitart-old-linux');
  tart.addImage('minitart-build-linux');
  await removeLeftBuild(tart, 'linux', 'minitart-base-linux');
  assert.deepEqual([...tart.vms.keys()].sort(), ['minitart-base-linux', 'minitart-build-macos']);
  assert.equal(tart.vms.get('minitart-base-linux'), old);

  // Ended after that: only the old one is left to delete.
  tart.addImage('minitart-old-linux');
  await removeLeftBuild(tart, 'linux', 'minitart-base-linux');
  assert.equal(tart.vms.get('minitart-base-linux'), old);
  assert.ok(!tart.vms.has('minitart-old-linux'));
});

test('image: a new one that cannot be put in place leaves the old one there', async () => {
  const tart = new FakeTart();
  const options = rebuild(tart);
  const old = tart.vms.get('minitart-base-linux');
  const rename = tart.rename.bind(tart);
  // Tart is gone as the new image is renamed, and for a moment after.
  let gone = 0;
  tart.rename = async (from, to) => {
    if (from === 'minitart-build-linux') gone = 3;
    if (gone-- > 0) throw new Error('spawn tart ENOENT');
    return rename(from, to);
  };
  await assert.rejects(buildImage(options), /ENOENT/);
  assert.equal(tart.vms.get('minitart-base-linux'), old);
  assert.equal(tart.vms.size, 2, 'the old image and the download');
});

test('image: a tag is asked of the registry on every build, and its size said before a download', async () => {
  const from = 'ghcr.io/cirruslabs/ubuntu:latest';
  const [old, newer] = [`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`];
  const tart = new FakeTart();
  const build = async (ref: string, latest: Answer) => {
    const said: string[] = [];
    tart.pulled.length = 0;
    await buildImage({
      tart,
      pool: 'linux',
      from: ref,
      name: 'minitart-base-linux',
      network: 'softnet',
      runner: parseRunnerRelease(release, 'linux'),
      published: async () => latest,
      print: () => {},
      step: (line) => said.push(line),
      sleep: async () => {},
    });
    return said.filter((line) => /ghcr\.io/.test(line));
  };

  // Nothing here yet, and a registry that does not say how much there is.
  assert.deepEqual(await build(from, null), [`Downloading ${from}`]);
  // One only a login can see: Tart has the login, and finds out.
  tart.digests.set(from, old);
  assert.deepEqual(await build(from, null), [`Looking for a newer ${from}`]);
  assert.deepEqual(tart.pulled, [from]);

  // The tag's download is here, and the tag has moved on.
  tart.digests.set(from, old);
  assert.deepEqual(await build(from, { digest: newer, bytes: 70_844_000_000 }), [
    `Downloading ${from}: 66 GB`,
  ]);
  assert.deepEqual(tart.pulled, [from], 'the download already here is not taken for the newest');

  // The version here is the newest.
  tart.digests.set(from, newer);
  assert.deepEqual(await build(from, { digest: newer, bytes: 2_960_000_000 }), []);
  assert.deepEqual(tart.pulled, []);

  // One version by its digest never changes, so the registry is not asked for it again.
  const pinned = `ghcr.io/cirruslabs/ubuntu@${old}`;
  await build(pinned, null);
  assert.deepEqual(tart.pulled, [pinned]);
  assert.deepEqual(await build(pinned, null), []);
  assert.deepEqual(tart.pulled, []);
});

test('image: with no registry, a build uses the download already here, and says so', async () => {
  const from = 'ghcr.io/cirruslabs/ubuntu:latest';
  const digest = `sha256:${'a'.repeat(64)}`;
  const tart = new FakeTart();
  tart.addImage('minitart-base-linux');
  const said: string[] = [];
  const options = {
    tart,
    pool: 'linux' as const,
    from,
    name: 'minitart-base-linux',
    network: 'softnet' as const,
    runner: parseRunnerRelease(release, 'linux'),
    published: async (): Promise<Answer> => 'unreachable',
    print: () => {},
    step: (line: string) => said.push(line),
    sleep: async () => {},
  };
  const offline = new Error('tart pull: offline');

  // Nothing to fall back on.
  tart.failNext('pull', offline);
  await assert.rejects(buildImage(options), /offline/);

  tart.addImage(from);
  tart.digests.set(from, digest);
  tart.failNext('pull', offline);
  await buildImage(options);
  assert.ok(
    said.includes(`No answer from ghcr.io: building from the ${from} already on this Mac`),
    said.join('\n'),
  );
  assert.equal(said.at(-1), 'minitart-base-linux is ready');

  // The registry answered and the download failed: no old image is built as if it were new.
  tart.failNext('pull', new Error('tart pull: no space left'));
  const answered = async () => ({ digest: `sha256:${'b'.repeat(64)}`, bytes: 1 });
  await assert.rejects(buildImage({ ...options, published: answered }), /no space left/);
  // So with one that says no version: a private image, or a tag that is gone.
  tart.failNext('pull', new Error('tart pull: not found'));
  await assert.rejects(buildImage({ ...options, published: async () => null }), /not found/);
  assert.ok(tart.vms.has('minitart-base-linux'), 'the image jobs use stays');
});

test('image: one of the owner’s own is used as it is, and one that is gone is said', async () => {
  const tart = new FakeTart();
  const options = {
    tart,
    pool: 'macos' as const,
    from: 'my-macos',
    name: 'minitart-base-macos',
    network: 'softnet' as const,
    runner: parseRunnerRelease(release, 'macos'),
    published: async () => assert.fail('no registry has an image of this Mac'),
    print: () => {},
    sleep: async () => {},
  };
  await assert.rejects(buildImage(options), /no image named my-macos on this Mac.*--from/);
  await assert.rejects(
    buildImage({ ...options, from: `ghcr.io/octo/image:27.2@sha256:${'a'.repeat(64)}` }),
    /not an image: it is host\/name:tag/,
  );
  tart.addImage('my-macos');
  await buildImage(options);
  assert.deepEqual(tart.pulled, []);
  assert.deepEqual([...tart.vms.keys()].sort(), ['minitart-base-macos', 'my-macos']);
});

test('image: a rebuild starts from the image the last build did, the first from the default', () => {
  const name = 'minitart-base-macos';
  const from = 'ghcr.io/cirruslabs/macos-tahoe-xcode:27.2';
  const start = (images: unknown, asked?: string) =>
    startingImage(asked, () => images, 'macos', name);
  assert.equal(start({ macos: { name, from } }), from);
  assert.equal(start({ macos: { name, from } }, 'my-macos'), 'my-macos');
  assert.throws(() => start(undefined, '--x'), /--from takes the name of an image/);
  // A file that cannot be read is not a Mac with no image: the default may not be what it had.
  const unreadable = () => JSON.parse('{ no');
  assert.throws(() => startingImage(undefined, unreadable, 'macos', name), /images\.json.*--from/);
  assert.equal(startingImage('my-macos', unreadable, 'macos', name), 'my-macos');
  // Another kind's, another image's, or nothing a build could be given.
  for (const images of [
    undefined,
    null,
    [],
    'x',
    { linux: { name, from } },
    { macos: { name: 'old', from } },
    { macos: { name, from: '--from; rm -rf ~' } },
  ]) {
    assert.equal(start(images), UPSTREAM.macos, JSON.stringify(images));
  }
});

test('image: what the finished image has is looked for and kept with it', async () => {
  const tart = new FakeTart();
  const exec = tart.exec.bind(tart);
  tart.exec = async (name, command, execOptions) => {
    if (command[2] === toolSearch()) {
      // A login shell may print anything first; only the marked lines are read.
      for (const line of ['Welcome to Ubuntu', 'minitart-tool gh', 'minitart-tool git']) {
        execOptions?.onLine?.(line);
      }
    }
    if (command[2] === aboutSearch('linux')) {
      execOptions?.onLine?.('minitart-about system Ubuntu 24.04');
    }
    return exec(name, command, execOptions);
  };
  const built: BuiltImage[] = [];
  const printed: string[] = [];
  await buildImage({
    tart,
    pool: 'linux',
    from: 'ghcr.io/cirruslabs/ubuntu:latest',
    name: 'minitart-base-linux',
    network: 'softnet',
    runner: parseRunnerRelease(release, 'linux'),
    published: async () => null,
    print: (line) => printed.push(line),
    record: (image) => built.push(image),
    sleep: async () => {},
  });
  assert.deepEqual(built[0]?.tools, ['git', 'gh']);
  assert.deepEqual(built[0]?.about, { system: 'Ubuntu 24.04' });
  assert.ok(printed.includes('The image has: git, gh'));

  // A search that could not run keeps the image, with no list rather than an empty one.
  tart.exec = async (name, command, execOptions) =>
    command[2] === toolSearch() ? 127 : exec(name, command, execOptions);
  await buildImage({
    tart,
    pool: 'linux',
    from: 'ghcr.io/cirruslabs/ubuntu:latest',
    name: 'minitart-base-linux',
    network: 'softnet',
    runner: parseRunnerRelease(release, 'linux'),
    published: async () => null,
    print: (line) => printed.push(line),
    record: (image) => built.push(image),
    sleep: async () => {},
  });
  assert.ok(tart.vms.has('minitart-base-linux'));
  assert.equal(built[1]?.runner, '2.338.2');
  assert.ok(!('tools' in (built[1] ?? {})));
  assert.ok(
    printed.some((line) => /Could not look for the image's tools \(exit code 127\)/.test(line)),
  );
});

test('image: the tool search reads only its own lines, in the order of TOOLS', () => {
  assert.deepEqual(
    foundTools(['minitart-tool node', 'node', 'minitart-tool git ', 'minitart-tool rm -rf', 'x']),
    ['git', 'node'],
  );
  assert.deepEqual(foundTools([]), []);
  // Every name is a plain word, so the search puts none of them through the shell as more.
  for (const tool of TOOLS) assert.match(tool, /^[a-z0-9]+$/);
  // A tool counts only if it runs: macOS's /usr/bin stand-ins are on the PATH and fail.
  assert.match(toolSearch(), /command -v "\$t" >\/dev\/null 2>&1 && "\$t" "\$v"/);
  assert.match(toolSearch(), /java\|xcodebuild\) v=-version/);
  assert.match(toolSearch(), /\ntrue$/);
});

test('image: images.json is untrusted, so only names from TOOLS reach the page', () => {
  const name = 'minitart-base-linux';
  const list = (tools: unknown) => recordedImage({ runner: '2.338.2', name, tools }, name).tools;
  assert.deepEqual(list(['git', 'curl', 'gh']), ['git', 'curl', 'gh']);
  // An empty list is an image with none of them, not one nobody looked in.
  assert.deepEqual(list([]), []);
  // No list: built before minitart looked, or the search failed.
  assert.equal(recordedImage({ runner: '2.338.2', name }, name).tools, null);
  // A record from before minitart kept the image's name is taken as this image's.
  assert.deepEqual(recordedImage({ tools: ['git'] }, name).tools, ['git']);
  // Refused whole, never cut down to what passes: nothing is coerced.
  assert.equal(list(['git', '<img src=x onerror=alert(1)>']), null);
  assert.equal(list(['git', 'rm -rf /']), null);
  assert.equal(list(['git', 7]), null);
  assert.equal(list(['git', 'git']), null);
  assert.equal(list('git, curl'), null);
  assert.equal(list({ 0: 'git', length: 1 }), null);
  const nothing = { tools: null, from: null, digest: null, builtAt: null, about: {} };
  // A record of another image says nothing of this one, not even what it was built from.
  assert.deepEqual(
    recordedImage({ name: 'old', tools: ['git'], from: 'ghcr.io/a/b:1' }, name),
    nothing,
  );
  for (const record of [null, undefined, 'git', 7, ['git']]) {
    assert.deepEqual(recordedImage(record, name), nothing);
  }
  // The demo shows lists a real build could have recorded.
  for (const pool of ['linux', 'macos'] as const) {
    const { latest, ...image } = DEMO_BUILT[pool];
    assert.ok(latest);
    const builtAt = new Date(image.builtAt ?? 0).toISOString();
    assert.deepEqual(recordedImage({ ...image, builtAt }, name), image);
  }
});

test('image: the versions an image has are what it said, and only what reads as one', async (t) => {
  // The guest's own programs, as a macOS image with Xcode answers.
  const bin = mkdtempSync(join(tmpdir(), 'minitart-guest-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const program = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const search = () =>
    execFileSync('/bin/sh', ['-c', aboutSearch('macos')], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: 'utf8',
    }).split('\n');
  program('sw_vers', 'echo 26.2');
  program('xcodebuild', "printf 'Xcode 27.2\\nBuild version 27C1\\n'");
  program(
    'xcrun',
    `printf '== Runtimes ==\\niOS 26.0 (26.0 - 23A1) - com.apple.x\\niOS 27.2 (27.2 - 24C1) - com.apple.y\\nwatchOS 27.2 (27.2 - 1) - z\\n'`,
  );
  const about = { system: 'macOS 26.2', xcode: 'Xcode 27.2', simulator: 'iOS 27.2' };
  assert.deepEqual(foundAbout(search()), about);
  // macOS with no Xcode: its stand-ins fail, and nothing is said of what is not there.
  program('xcodebuild', 'exit 1');
  program('xcrun', 'exit 1');
  assert.deepEqual(foundAbout(search()), { system: 'macOS 26.2' });

  assert.deepEqual(foundAbout(['minitart-about system Ubuntu 24.04', 'minitart-about x y']), {
    system: 'Ubuntu 24.04',
  });
  assert.deepEqual(foundAbout(['minitart-about xcode <b>27</b>', 'system macOS 1']), {});
  assert.deepEqual(recordedImage({ about: { ...about, system: '<b>' } }, 'x').about, {
    xcode: about.xcode,
    simulator: about.simulator,
  });
});

test('image: a newer version is told from the one an image was built from, asked once a day', async () => {
  const from = 'ghcr.io/octo/image:latest';
  const [old, newer] = [`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`];
  const none = recordedImage(null, 'x');
  const image = { ...none, from, digest: old };
  const tart = new FakeTart();
  let now = 0;
  let answer: Answer = 'unreachable';
  const asked: string[] = [];
  const updates = new ImageUpdates(
    tart,
    async (ref) => {
      asked.push(ref);
      return answer;
    },
    () => now,
  );
  const minute = 60_000;
  await updates.check([image]);
  assert.equal(updates.latest(image), null, 'no answer is not "up to date"');
  now += 59 * minute;
  await updates.check([image]);
  assert.equal(asked.length, 1);
  now += minute;
  answer = { digest: newer, bytes: 7 };
  await updates.check([image]);
  assert.deepEqual(updates.latest(image), { newer: true, bytes: 7 });
  now += 23 * 60 * minute;
  await updates.check([image]);
  assert.equal(asked.length, 2);
  // Rebuilt meanwhile: up to date at once, with nothing asked.
  assert.deepEqual(updates.latest({ ...image, digest: newer }), { newer: false, bytes: 7 });

  // Rebuilt from one newer still than the registry had: asked again at once, and until it
  // answers nothing is said.
  const newest = `sha256:${'c'.repeat(64)}`;
  const rebuilt = { ...image, digest: newest, builtAt: now };
  assert.equal(updates.latest(rebuilt), null);
  answer = { digest: newest, bytes: 8 };
  await updates.check([rebuilt]);
  assert.equal(asked.length, 3);
  assert.deepEqual(updates.latest(rebuilt), { newer: false, bytes: 8 });

  // A record with no version of its own: the download it was built from says it, unless a
  // later one has taken its place, as a build that then failed leaves it.
  const unsaid = { ...image, digest: null, builtAt: 1000 };
  tart.digests.set(from, old);
  tart.pulledAt.set(from, 2000);
  now += 25 * 60 * minute;
  await updates.check([unsaid]);
  assert.equal(updates.latest(unsaid), null);
  tart.pulledAt.set(from, 1500);
  const later = { ...unsaid, builtAt: 1800 };
  now += 25 * 60 * minute;
  await updates.check([later]);
  assert.deepEqual(updates.latest(later), { newer: true, bytes: 8 });

  // Built in the future, by a clock set back since: not asked for every minute.
  asked.length = 0;
  await updates.check([{ ...image, builtAt: now + 60 * minute }]);
  assert.equal(asked.length, 0);

  // One version for good, and an image of this Mac: no registry is asked.
  asked.length = 0;
  await updates.check([
    none,
    { ...none, from: 'my-macos' },
    { ...none, from: `ghcr.io/octo/image@${old}` },
  ]);
  assert.deepEqual(asked, []);
});

test('a label no runner has is a check to put right, one for each label', () => {
  const job = (label: string, name: string) => ({ label, name, repo: 'octo/app' });
  assert.deepEqual(labelChecks([]), []);
  const checks = labelChecks([
    job('minitart-macos-ios26', 'iOS 26'),
    job('Minitart-macOS-iOS26', 'iOS 26 again'),
    job('minitart-lunix', 'lint'),
  ]);
  assert.deepEqual(
    checks.map((check) => [check.ok, check.optional ?? false, check.fix]),
    [
      [false, false, 'runs-on: minitart-macos'],
      [false, false, 'runs-on: minitart-linux'],
    ],
  );
  assert.match(
    checks[0]?.detail ?? '',
    /^iOS 26 in octo\/app and 1 more wait for minitart-macos-ios26/,
  );
  assert.match(checks[1]?.detail ?? '', /^lint in octo\/app waits for minitart-lunix/);
});

test('image: what an image was built from reaches the page only as a plain image reference', () => {
  const from = (value: unknown) => recordedImage({ from: value }, 'minitart-base-macos').from;
  for (const good of [
    'ghcr.io/cirruslabs/macos-tahoe-xcode:latest',
    'ghcr.io/cirruslabs/ubuntu:latest',
    'my-macos',
    'My-macOS',
    `ghcr.io/octo/image@sha256:${'a'.repeat(64)}`,
  ]) {
    assert.equal(from(good), good);
  }
  for (const bad of [
    '',
    '--from',
    'ghcr.io/x; rm -rf ~',
    'ghcr.io/x $(id)',
    '<b>x</b>',
    'ghcr.io/x\nminitart',
    `ghcr.io/${'a'.repeat(200)}`,
    7,
    null,
  ]) {
    assert.equal(from(bad), null, String(bad));
  }
});

test("the image scripts stop on the first error, and only GitHub's layer installs the runner", () => {
  for (const pool of ['linux', 'macos']) {
    const base = read(`../images/${pool}.sh`);
    const github = read(`../images/github/${pool}.sh`);
    assert.match(base, /set -euo pipefail/);
    assert.match(github, /set -euo pipefail/);
    assert.doesNotMatch(base, /RUNNER_|actions-runner|\bgh\b/);
    assert.match(github, /\$RUNNER_SHA256 {2}runner\.tar\.gz/);
    assert.match(
      github,
      pool === 'linux' ? /apt-get .*install .* gh$/m : /brew install --quiet gh$/m,
    );
  }
  // pip, which GitHub's Ubuntu image has and Ubuntu's Python lacks without it.
  assert.match(read('../images/linux.sh'), /python3-pip/);
  // No upgrades in a job VM: they hold dpkg's lock as a job's own apt starts, and fail it.
  const linux = read('../images/linux.sh');
  assert.match(linux, /apt purge -y -qq unattended-upgrades/);
  assert.match(linux, /systemctl disable --now apt-daily\.timer apt-daily-upgrade\.timer/);
  // Stopped, not only masked: a run the timers started holds apt's lists lock.
  assert.match(linux, /systemctl mask --now apt-daily\.service apt-daily-upgrade\.service/);
  // All of it before the image's own apt, and the image upgraded instead.
  const at = (text: string) => linux.indexOf(text);
  assert.ok(at('systemctl mask --now') < at('apt update'));
  assert.ok(at('apt purge') < at('apt update'));
  assert.ok(
    at('apt update') < at('apt full-upgrade') && at('apt full-upgrade') < at('apt install'),
  );
  for (const script of [linux, read('../images/github/linux.sh')]) {
    const code = script
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    assert.doesNotMatch(code, /apt-get (?!-o DPkg::Lock::Timeout)/);
  }
});

test('the service is a LaunchAgent that restarts, with Homebrew on its PATH', () => {
  const xml = plist({
    node: '/opt/homebrew/bin/node',
    main: '/Users/me/minitart/src/main.ts',
    args: ['--port', '4141', '--label', 'mini & co'],
    log: '/Users/me/.minitart/logs/manager.log',
    path: '/opt/homebrew/bin:/usr/bin',
  });
  assert.match(xml, /<string>sh\.rovira\.minitart<\/string>/);
  assert.match(xml, /<string>start<\/string>\n {4}<string>--port<\/string>/);
  assert.match(xml, /<key>KeepAlive<\/key>\n {2}<true\/>/);
  assert.match(xml, /mini &amp; co/);
  // launchd waits a minute for minitart to delete its VMs before it kills it.
  assert.match(xml, /<key>ExitTimeOut<\/key>\n {2}<integer>60<\/integer>/);
  assert.ok(!xml.includes('MINITART_HOME'));
  const elsewhere = plist({ node: 'n', main: 'm', args: [], log: 'l', path: 'p', home: '/tmp/mt' });
  assert.match(elsewhere, /<key>MINITART_HOME<\/key>\n {4}<string>\/tmp\/mt<\/string>/);
  // Images kept elsewhere are looked for there by the service too.
  assert.deepEqual(
    foldersElsewhere(
      { MINITART_HOME: '/Users/me/.minitart', TART_HOME: '/Volumes/x' },
      '/Users/me',
    ),
    { tartHome: '/Volumes/x' },
  );
  assert.deepEqual(foldersElsewhere({}, '/Users/me'), {});
  // A shell that knows of no such folder starts the service again where it was: an upgrade, or
  // the menu bar app's Terminal. What the shell does say goes first.
  const env: NodeJS.ProcessEnv = { TART_HOME: '/Volumes/y' };
  keepFolders(
    plist({ node: 'n', main: 'm', args: [], log: 'l', path: 'p', home: '/a & b', tartHome: '/t' }),
    env,
  );
  assert.deepEqual(env, { MINITART_HOME: '/a & b', TART_HOME: '/Volumes/y' });
});

test('selftest: a program is named as its owner knows it, with nothing a terminal would obey', () => {
  const named = (column: string) =>
    wildcardListeners(`${column} 1234 owner 10u IPv4 0x1 0t0 TCP *:5000 (LISTEN)`)[0]?.command;
  assert.equal(named('AirPlay\\x20Receiver'), 'AirPlay Receiver');
  assert.equal(named('Caf\\xc3\\xa9\\x20\\xe2\\x98\\x95'), 'Café ☕');
  assert.equal(named('a\\x7f\\xc2\\x9b31m'), 'a??31m', 'a control character is not printed');
  // lsof writes a backslash as it is, so a name can hold what looks like an escape of its own:
  // these are none that lsof writes, and stay the text they are.
  assert.equal(named('a\\x1b[31m\\x41'), 'a\\x1b[31m\\x41');
  assert.equal(named('a\\xe2\\x80\\xaeb'), 'a?b', 'nor text that runs backwards');
  assert.equal(named('a\x1b[31m'), 'a?[31m', 'nor one lsof let through');
  // Only what lsof writes that way is read that way.
  assert.equal(named('a\\nb^[\\x2'), 'a\\nb^[\\x2');
});

test("selftest: what this Mac serves to every network is looked for at the VM's gateway", () => {
  const lsof = [
    'COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'ControlCe  1234 owner   10u  IPv4 0x1      0t0  TCP *:5000 (LISTEN)',
    'ControlCe  1234 owner   11u  IPv6 0x2      0t0  TCP *:7000 (LISTEN)',
    'node       2345 owner   20u  IPv4 0x3      0t0  TCP 127.0.0.1:4141 (LISTEN)',
    'rapportd   3456 owner    4u  IPv4 0x4      0t0  TCP *:49362 (LISTEN)',
  ].join('\n');
  const listening = wildcardListeners(lsof);
  assert.deepEqual(listening, [
    { port: 5000, command: 'ControlCe' },
    { port: 7000, command: 'ControlCe' },
    { port: 49362, command: 'rapportd' },
  ]);
  const gateway = probes({ addresses: [], gateway: null, listening }).filter(
    (probe) => 'gateway' in probe.target,
  );
  assert.ok(
    gateway.some((probe) => probe.what === "this Mac at the VM's gateway, port 49362 (rapportd)"),
  );
  assert.ok(gateway.some((probe) => probe.what === "this Mac at the VM's gateway, port 22"));
  assert.ok(gateway.every((probe) => probe.expect === 'closed'));
  // The firewall rule drops every port at the gateway but DNS (D21): only silence passes. A
  // refusal means the packet reached the Mac, so the rule is not loaded. A probe that could
  // not find the gateway, or got no clear answer from it, proves nothing.
  assert.deepEqual(
    ['open', 'refused', 'timeout', 'unreachable', 'nogateway', 'not run'].map((saw) =>
      passed('closed', saw),
    ),
    [false, false, true, false, false, false],
  );
  // DNS is let through by design: the gateway is not tried there.
  assert.ok(
    !probes({ addresses: [], gateway: null, listening: [{ port: 53, command: 'dnsd' }] }).some(
      (probe) => 'gateway' in probe.target && probe.target.gateway === 53,
    ),
  );
  assert.match(probeScript(gateway), /\[ -z "\$GW" \] && \{ echo "probe 0 nogateway"; exit; \}/);
  assert.deepEqual(
    ['open', 'refused', 'timeout', 'not run'].map((saw) => passed('blocked', saw)),
    [false, false, true, false],
  );
  assert.deepEqual(
    ['open', 'unreachable', 'not run'].map((saw) => passed('reachable', saw)),
    [true, false, false],
  );
});

test('doctor: the firewall that closes this Mac to its VMs is part of the setup', async () => {
  const check = async (firewall: { rules: string | null; daemon: boolean }) =>
    (
      await runChecks({
        network: 'softnet',
        settings,
        images: new Set(),
        hasApp: true,
        run: async () => null,
        softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
        firewall: () => firewall,
      })
    ).find((c) => c.id === 'firewall');
  const missing = await check({ rules: null, daemon: false });
  assert.equal(missing?.ok, false);
  assert.match(missing?.fix ?? '', /^sudo sh \/.*\/firewall\/install\.sh$/);
  assert.equal(
    (await check({ rules: `# ${FIREWALL_VERSION}.\npass in …`, daemon: true }))?.ok,
    true,
  );
  // Rules that will not come back after a restart, or that an update has replaced, do not count.
  assert.equal((await check({ rules: `# ${FIREWALL_VERSION}.`, daemon: false }))?.ok, false);
  assert.equal((await check({ rules: '# minitart firewall v0.', daemon: true }))?.ok, false);
});

/** What doctor makes of a file of rules, beside a Softnet of this version. */
const firewallChecks = (rules: string | null, softnet: string | null = '0.26.0', daemon = true) =>
  runChecks({
    network: 'softnet',
    settings,
    images: new Set(),
    hasApp: true,
    run: async (command) =>
      command === 'softnet' && softnet !== null ? `softnet ${softnet}\n` : null,
    tartInstalled: () => true,
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
    firewall: () => ({ rules, daemon }),
  });
const rulesOf = (version: number) =>
  `# minitart firewall v${version}. Written by firewall/install.sh; do not edit, run it again.\n`;

test('doctor: the first rules (v1) close the Mac too, so a newer rule is a note and stops nothing', async () => {
  const about = async (rules: string) => {
    const checks = await firewallChecks(rules);
    const firewall = checks.filter((c) => c.id.startsWith('firewall'));
    // A note does not make `doctor` fail.
    assert.ok(allPass(firewall));
    const [closed, ...notes] = firewall;
    return { closed, notes, blocked: blockedBy(checks, 'softnet') };
  };
  const v1 = await about(rulesOf(1));
  assert.deepEqual(v1.closed, {
    id: 'firewall',
    ok: true,
    title: 'Firewall',
    // Not "DNS only": those rules let DHCP in.
    detail: 'A VM reaches this Mac for DHCP and DNS only',
    fix: null,
  });
  assert.equal(v1.notes.length, 1);
  const [note] = v1.notes;
  assert.deepEqual([note?.ok, note?.optional], [false, true]);
  assert.equal(
    note?.detail,
    "A newer firewall rule is out: it lets a VM reach this Mac for DNS only. Your own VMs on macOS's shared network are expected to get no address behind it",
  );
  assert.match(note?.fix ?? '', /^sudo sh \/.*\/firewall\/install\.sh$/);
  assert.equal(v1.blocked, null);

  const v2 = await about(rulesOf(2));
  assert.deepEqual([v2.closed?.ok, v2.notes, v2.blocked], [true, [], null]);
  assert.equal(v2.closed?.detail, 'A VM reaches this Mac for DNS only');

  // A newer minitart's rules count, and what they let through is not known here.
  for (const version of [3, 20]) {
    const newer = await about(rulesOf(version));
    assert.deepEqual([newer.closed?.ok, newer.notes, newer.blocked], [true, [], null]);
    assert.doesNotMatch(newer.closed?.detail ?? '', /DNS/);
  }
});

test('doctor: rules that are missing, garbled, below v1 or not loaded at boot start no VM', async () => {
  const garbled = [
    '',
    'minitart firewall v2',
    '# minitart firewall v',
    '# minitart firewall v-1.',
    '# minitart firewall vv2.',
    '# minitart firewall v2',
    'pass in quick all\n# minitart firewall v2.',
    'pass in quick all # minitart firewall v1.',
  ];
  for (const rules of [null, rulesOf(0), ...garbled]) {
    const checks = await firewallChecks(rules);
    const [closed, ...notes] = checks.filter((c) => c.id.startsWith('firewall'));
    assert.deepEqual([closed?.ok, closed?.optional, notes], [false, undefined, []], `${rules}`);
    assert.ok(!allPass(checks.filter((c) => c.id === 'firewall')));
    assert.equal(firewallMissing({ rules, daemon: true }), 'minitart doctor --fix');
    assert.match(blockedBy(checks, 'softnet') ?? '', /^Firewall: .*Run: minitart doctor --fix$/);
  }
  for (const version of [1, 2, 3]) {
    assert.equal(firewallMissing({ rules: rulesOf(version), daemon: true }), null);
    assert.equal(firewallMissing({ rules: rulesOf(version), daemon: false }), 'minitart start');
    const checks = await firewallChecks(rulesOf(version), '0.26.0', false);
    assert.match(
      blockedBy(checks, 'softnet') ?? '',
      /\(Firewall\)\. Run in Terminal: minitart start$/,
    );
  }
});

test('doctor: v1 counts only beside a Softnet that answers DHCP itself', async () => {
  const checks = await firewallChecks(rulesOf(1), '0.23.0');
  const closed = checks.filter((c) => c.id.startsWith('firewall'));
  assert.deepEqual(
    closed.map((c) => [c.id, c.ok]),
    [['firewall', false]],
  );
  assert.match(blockedBy(checks, 'softnet') ?? '', /^Network: Softnet is older/);
  // One that did not say its version is taken as current, by this check as by the network's.
  assert.equal(blockedBy(await firewallChecks(rulesOf(1), null), 'softnet'), null);
  // On the shared network the Mac answers a VM's DHCP: the rule without it is not offered, nor
  // by a doctor that was given no flag, as `minitart upgrade` runs it, beside such a service.
  for (const on of [{ network: 'shared' }, { network: 'softnet', sharedService: true }] as const) {
    const shared = await runChecks({
      ...on,
      settings,
      images: new Set(),
      hasApp: true,
      run: async () => null,
      softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 501, mode: 0o100755 }),
      firewall: () => ({ rules: rulesOf(1), daemon: true }),
    });
    assert.equal(shared.find((c) => c.id === 'firewall')?.ok, true);
    assert.ok(!shared.some((c) => c.id === 'firewall-rules'));
    // It is only the note that goes: rules that do not count still start no VM on Softnet.
    for (const firewall of [
      { rules: null, daemon: true },
      { rules: rulesOf(0), daemon: true },
      { rules: rulesOf(1), daemon: false },
    ]) {
      const open = await runChecks({
        ...on,
        settings,
        images: new Set(),
        hasApp: true,
        run: async () => null,
        softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
        firewall: () => firewall,
      });
      assert.equal(open.find((c) => c.id === 'firewall')?.ok, false);
      assert.notEqual(blockedBy(open, 'softnet'), null);
    }
    // Softnet's permission is still put back after an upgrade there.
    if (on.network === 'softnet') {
      assert.equal(shared.find((c) => c.id === 'network')?.sudo?.length, 2);
    }
  }
});

test('doctor --fix installs the newer rule over v1, but never waits for a password nobody can type', async () => {
  const fix = async (typed: boolean, status: number) => {
    let version = 1;
    const ran: string[][] = [];
    const checks = await applyFixes(
      async () => fixable(await firewallChecks(rulesOf(version)), typed),
      (argv) => {
        ran.push(argv);
        if (status === 0) version = 2;
        return status;
      },
      () => {},
    );
    return { ran, firewall: checks.filter((c) => c.id.startsWith('firewall')) };
  };
  const done = await fix(true, 0);
  assert.equal(done.ran.length, 1);
  assert.deepEqual(done.ran[0]?.slice(0, 2), ['sudo', 'sh']);
  assert.match(done.ran[0]?.[2] ?? '', /\/firewall\/install\.sh$/);
  assert.deepEqual(
    done.firewall.map((c) => c.detail),
    ['A VM reaches this Mac for DNS only'],
  );
  // Refused the password: asked once, and still only a note.
  const refused = await fix(true, 1);
  assert.equal(refused.ran.length, 1);
  assert.ok(refused.firewall.every((c) => c.ok || c.optional));
  // A script, or an upgrade one runs: nothing is run, and the note still says the command.
  const alone = await fix(false, 0);
  assert.deepEqual(alone.ran, []);
  assert.match(alone.firewall[1]?.fix ?? '', /^sudo sh /);
  // What does stop VMs is still tried there, as before.
  const missing = fixable(await firewallChecks(null), false).find((c) => c.id === 'firewall');
  assert.equal(missing?.sudo?.length, 1);
});

test('the firewall script writes the version doctor looks for, and passes only DNS', () => {
  const script = read('../firewall/install.sh');
  assert.ok(script.includes(`echo "# ${FIREWALL_VERSION}.`));
  const rules = script
    .split('\n')
    .map((line) => /^\s*echo "((?:pass|block) .*)"$/.exec(line)?.[1])
    .filter((rule) => rule !== undefined);
  assert.deepEqual(rules, [
    'pass  out quick on bridge$n keep state',
    'pass  in quick on bridge$n proto { udp tcp } from any to (bridge$n) port 53',
    'block in quick on bridge$n from any to { (bridge$n), (bridge$n:broadcast), 255.255.255.255, 224.0.0.0/4, ff00::/8 }',
  ]);
  // Checked before anything is written, loaded before it is called installed, and nothing
  // but its own two files is touched.
  assert.ok(script.indexOf('pfctl -n') < script.indexOf('install -m 644'));
  assert.match(script, /if \[ "\$RULES" -eq 0 \]; then/);
  assert.ok(!/>\s*\/etc\/pf\.conf/.test(script));
});

test('a firewall script that stops halfway leaves nothing that passes for a rule', () => {
  // The real script, on folders of its own, with programs that only answer.
  const root = mkdtempSync(join(tmpdir(), 'minitart-firewall-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stub = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('id', 'echo 0');
  stub('launchctl', 'exit 0');
  stub('install', 'for last; do :; done; eval "from=\\${$(($# - 1))}"; cp "$from" "$last"');
  const script = read('../firewall/install.sh')
    .replaceAll('/sbin/pfctl', join(bin, 'pfctl'))
    .replace('ANCHOR=/etc/pf.anchors/minitart', `ANCHOR=${root}/anchor`)
    .replace(/DAEMON=\S+/, `DAEMON=${root}/daemon`);
  assert.ok(
    !/ \/(etc|Library)\//.test(script.replace(/^\s*#.*$/gm, '')),
    'only the folder is used',
  );
  const run = (pfctl: string) => {
    stub('pfctl', pfctl);
    const { status } = spawnSync('/bin/sh', ['-c', script], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    return { status, daemon: existsSync(join(root, 'daemon')) };
  };
  const works = 'case "$*" in *-sr*) echo "block in";; esac';
  assert.deepEqual(run(works), { status: 0, daemon: true });
  // Neither a load that fails nor one that loads nothing, on a Mac that had the rule before.
  assert.deepEqual(run('case "$*" in *-n*|-E) exit 0;; *) exit 1;; esac'), {
    status: 1,
    daemon: false,
  });
  assert.deepEqual(run(works).daemon, true);
  assert.deepEqual(run('exit 0'), { status: 1, daemon: false });
});

test('the service runs Node by a path that outlives a Homebrew upgrade', () => {
  const links: Record<string, string> = {
    '/opt/homebrew/Cellar/node/26.13.1/bin/node': '/opt/homebrew/Cellar/node/26.13.1/bin/node',
    '/opt/homebrew/bin/node': '/opt/homebrew/Cellar/node/26.13.1/bin/node',
    '/usr/local/bin/node': '/usr/local/lib/another/node',
  };
  const linkedDirs: Record<string, string> = {
    '/tmp/shell-123/bin': '/opt/homebrew/Cellar/node/26.13.1/bin',
  };
  const realpath = (path: string) => {
    if (path.endsWith('/node')) {
      const real = links[path] ?? (path.startsWith('/tmp/shell-123/bin') ? exec : undefined);
      if (real === undefined) throw new Error('ENOENT');
      return real;
    }
    return linkedDirs[path] ?? path;
  };
  const exec = '/opt/homebrew/Cellar/node/26.13.1/bin/node';
  const dirs = [
    '/opt/homebrew/Cellar/node/26.13.1/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
  ];
  assert.equal(stableNode(exec, dirs, realpath), '/opt/homebrew/bin/node');
  // No link to it anywhere: the real path is all there is.
  assert.equal(stableNode(exec, ['/usr/local/bin', '/usr/bin'], realpath), exec);
  assert.equal(stableNode('/gone/node', dirs, realpath), '/gone/node');
  // A folder that is itself a link, as a version manager makes per shell, is not lasting.
  assert.equal(stableNode(exec, ['/tmp/shell-123/bin'], realpath), exec);
  assert.equal(
    stableNode(exec, ['/tmp/shell-123/bin', '/opt/homebrew/bin'], realpath),
    '/opt/homebrew/bin/node',
  );
  // launchd needs a full path: an empty or relative PATH entry is never used.
  assert.equal(stableNode(exec, ['', '.', 'bin'], realpath), exec);
});

test('doctor: a fix that is only a command can be run for the owner, and a newer version is advice', async () => {
  const checks = await runChecks({
    network: 'softnet',
    settings,
    images: new Set(['minitart-base-linux', 'minitart-base-macos']),
    hasApp: true,
    run: async (command) =>
      command === 'tart' ? '2.42.0\n' : command === 'pmset' ? ' sleep 1\n' : null,
    softnet: () => ({
      path: '/opt/homebrew/Cellar/softnet/0.27.0/bin/softnet',
      uid: 501,
      mode: 0o100755,
    }),
    firewall: () => ({ rules: null, daemon: false }),
    versions: { running: '0.3.1', latest: '0.4.0' },
  });
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  assert.deepEqual(byId['network']?.sudo, [
    ['chown', 'root', '/opt/homebrew/Cellar/softnet/0.27.0/bin/softnet'],
    ['chmod', 'u+s', '/opt/homebrew/Cellar/softnet/0.27.0/bin/softnet'],
  ]);
  assert.equal(byId['firewall']?.sudo?.[0]?.[0], 'sh');
  assert.match(byId['firewall']?.sudo?.[0]?.[1] ?? '', /\/firewall\/install\.sh$/);
  assert.equal(byId['sleep']?.sudo, undefined, "the Mac's own setting is never changed");
  // Things only the owner can do are never run for them.
  assert.equal(byId['github']?.sudo, undefined);
  assert.deepEqual(
    [byId['version']?.ok, byId['version']?.optional, byId['version']?.fix],
    [false, true, 'minitart upgrade'],
  );

  const current = await runChecks({
    network: 'softnet',
    settings,
    images: new Set(),
    hasApp: true,
    run: async () => null,
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
    firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
    versions: { running: '0.4.0', latest: '0.4.0' },
  });
  assert.ok(!current.some((check) => check.id === 'version'));
  assert.ok(current.filter((check) => check.ok).every((check) => check.sudo === undefined));
});

test('doctor: a Softnet that a plain `brew upgrade` would replace is a note, and --fix pins it', async () => {
  const check = async (
    pinned: { pinned?: boolean },
    mode = 0o104755,
    version: string | null = null,
  ) =>
    (
      await runChecks({
        network: 'softnet',
        settings,
        images: new Set(),
        hasApp: true,
        run: async (command) => (command === 'softnet' ? version : null),
        softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode, ...pinned }),
        firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
      })
    ).find((one) => one.id === 'softnet-pin');
  const note = await check({ pinned: false });
  assert.deepEqual([note?.ok, note?.optional, note?.fix], [false, true, 'brew pin softnet']);
  assert.deepEqual(note?.commands, [{ argv: ['brew', 'pin', 'softnet'] }]);
  assert.equal(await check({ pinned: true }), undefined);
  assert.equal(
    await check({ pinned: false }, 0o104755, 'softnet 0.24.0'),
    undefined,
    'one that is too old is to be upgraded, which a pin would stop',
  );
  assert.equal(await check({}), undefined, 'one Homebrew did not install');

  // One `doctor --fix` puts right all that an unpinned upgrade undid: the permission and the pin.
  const mac = { setuid: false, pinned: false };
  const ran: string[] = [];
  const left = await applyFixes(
    () =>
      runChecks({
        network: 'softnet',
        settings,
        images: new Set(),
        hasApp: true,
        run: async () => null,
        softnet: () => ({
          path: '/opt/homebrew/bin/softnet',
          uid: 0,
          mode: mac.setuid ? 0o104755 : 0o100755,
          pinned: mac.pinned,
        }),
        firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
      }),
    (argv) => {
      ran.push(argv.join(' '));
      if (argv.includes('pin')) mac.pinned = true;
      if (argv.includes('chmod')) mac.setuid = true;
      return 0;
    },
    () => {},
  );
  assert.ok(ran.includes('brew pin softnet') && ran.some((line) => line.includes('chmod u+s')));
  assert.ok(!left.some((one) => one.id === 'softnet-pin'));
  assert.equal(left.find((one) => one.id === 'network')?.ok, true);

  // Homebrew's own record of the pin is what is read.
  const prefix = mkdtempSync(join(tmpdir(), 'minitart-pin-'));
  const softnet = `${prefix}/Cellar/softnet/0.26.0/bin/softnet`;
  assert.deepEqual(softnetPin(softnet), { pinned: false });
  mkdirSync(`${prefix}/var/homebrew/pinned`, { recursive: true });
  symlinkSync('../../../Cellar/softnet/0.26.0', `${prefix}/var/homebrew/pinned/softnet`);
  assert.deepEqual(softnetPin(softnet), { pinned: true });
  assert.deepEqual(softnetPin('/Users/me/bin/softnet'), {});
});

test('doctor --fix can install the tools that are missing, so forgetting one costs nothing', async () => {
  const checks = await runChecks({
    network: 'softnet',
    settings,
    images: null,
    hasApp: false,
    // Only minitart was installed: no Tart, no Softnet.
    run: async () => null,
    tartInstalled: () => false,
    softnet: () => null,
    firewall: () => ({ rules: null, daemon: false }),
  });
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  assert.deepEqual(
    byId['tart']?.commands?.map((command) => command.argv.join(' ')),
    [
      'brew trust --formula openai/tools/tart openai/tools/softnet',
      'brew install openai/tools/tart',
      'brew pin softnet',
    ],
  );
  assert.equal(byId['network']?.commands?.[1]?.argv.join(' '), 'brew install openai/tools/softnet');
  // Trusting and pinning may not exist on an older Homebrew; the install is what must work.
  assert.deepEqual(
    byId['tart']?.commands?.map((command) => command.mayFail ?? false),
    [true, false, true],
  );
  // Nothing is installed as root, and a missing Softnet has no permission to set yet.
  assert.equal(byId['network']?.sudo, undefined);
  assert.equal(byId['tart']?.sudo, undefined);

  const present = await runChecks({
    network: 'softnet',
    settings,
    images: null,
    hasApp: false,
    run: async (command) => (command === 'tart' ? '2.42.0\n' : null),
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 501, mode: 0o100755 }),
    firewall: () => ({ rules: null, daemon: false }),
  });
  assert.ok(
    present.every((check) => check.commands === undefined),
    'nothing to install',
  );
});

test('doctor --fix installs first, checks again, and only then asks for the password', async () => {
  // A Mac with only minitart on it. Installing Tart brings Softnet, as it does for real.
  const mac = { tart: false, softnet: false, setuid: false };
  const check = () =>
    runChecks({
      network: 'softnet',
      settings,
      images: null,
      hasApp: true,
      run: async (command) => (command === 'tart' && mac.tart ? '2.42.0\n' : null),
      tartInstalled: () => mac.tart,
      softnet: () =>
        mac.softnet
          ? {
              path: '/opt/homebrew/bin/softnet',
              uid: mac.setuid ? 0 : 501,
              mode: mac.setuid ? 0o104755 : 0o100755,
            }
          : null,
      firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
      freeDiskGb: 500,
    });
  const ran: string[] = [];
  const said: string[] = [];
  const checks = await applyFixes(
    check,
    (argv) => {
      ran.push(argv.join(' '));
      if (argv.join(' ') === 'brew install openai/tools/tart') mac.tart = mac.softnet = true;
      if (argv[0] === 'sudo' && argv[1] === 'chmod') mac.setuid = true;
      return 0;
    },
    (line) => said.push(line),
  );
  assert.deepEqual(ran, [
    'brew trust --formula openai/tools/tart openai/tools/softnet',
    'brew install openai/tools/tart',
    'brew pin softnet',
    // Softnet came with Tart, so it is not installed a second time: only its permission is set.
    'sudo chown root /opt/homebrew/bin/softnet',
    'sudo chmod u+s /opt/homebrew/bin/softnet',
  ]);
  assert.ok(checks.filter((c) => c.id === 'tart' || c.id === 'network').every((c) => c.ok));
  assert.ok(said.some((line) => line === 'Fixing Tart: Tart is not installed'));
  assert.ok(!said.some((line) => line.startsWith('Fixing Network: Softnet is not installed')));
});

test('doctor --fix speaks of a repair only where something is broken', async () => {
  // A Mac that works, with an older firewall rule that still closes it and Softnet not pinned;
  // then the same one with Softnet's permission lost.
  const said = async (mode: number) => {
    const lines: string[] = [];
    const check = () =>
      runChecks({
        network: 'softnet',
        settings,
        images: null,
        hasApp: true,
        run: async (command) =>
          command === 'tart' ? '2.43.0\n' : command === 'softnet' ? 'softnet 0.26.0\n' : null,
        softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode, pinned: false }),
        firewall: () => ({ rules: '# minitart firewall v1.', daemon: true }),
        freeDiskGb: 500,
      });
    await applyFixes(
      check,
      () => 0,
      (line) => lines.push(line),
    );
    return lines.filter((line) => !line.startsWith('  '));
  };
  const lines = await said(0o104755);
  assert.equal(lines.length, 2, 'the two pieces of advice that --fix can act on');
  assert.match(lines[0] ?? '', /^Pinning Softnet: Softnet is not pinned/);
  assert.match(lines[1] ?? '', /^Updating the firewall rule: A newer firewall rule is out/);
  assert.ok(
    (await said(0o100755)).includes(
      'Fixing Network: Softnet cannot run as root yet, so no VM can start',
    ),
  );
});

test('doctor --fix says when Homebrew is not there, stops that fix, and does not go round forever', async () => {
  const check = () =>
    runChecks({
      network: 'softnet',
      settings,
      images: null,
      hasApp: true,
      run: async () => null,
      tartInstalled: () => false,
      softnet: () => null,
      firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
      freeDiskGb: 500,
    });
  const ran: string[] = [];
  const said: string[] = [];
  const checks = await applyFixes(
    check,
    (argv) => {
      ran.push(argv.join(' '));
      return null;
    },
    (line) => said.push(line),
  );
  // Trusting may fail and be carried on from; an install that cannot run ends that fix,
  // before the pin. Each of the two missing tools is tried once.
  assert.deepEqual(ran, [
    'brew trust --formula openai/tools/tart openai/tools/softnet',
    'brew install openai/tools/tart',
    'brew trust --formula openai/tools/tart openai/tools/softnet',
    'brew install openai/tools/softnet',
  ]);
  assert.ok(said.includes('  brew was not found on this Mac'));
  assert.equal(checks.find((c) => c.id === 'tart')?.ok, false);
});

test('doctor: a Tart that is installed and does not answer is never reinstalled', async () => {
  const checks = await runChecks({
    network: 'softnet',
    settings,
    images: null,
    hasApp: true,
    run: async () => null,
    tartInstalled: () => true,
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
    firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
  });
  const tart = checks.find((c) => c.id === 'tart');
  assert.equal(tart?.ok, false);
  assert.equal(tart?.commands, undefined);
});

test('a Mac whose network is not closed starts no VM, and says which step is missing', async () => {
  const checks = (firewall: boolean, setuid: boolean) =>
    runChecks({
      network: 'softnet',
      settings,
      images: null,
      hasApp: false,
      run: async (command) => (command === 'tart' ? '2.42.0\n' : null),
      softnet: () => ({
        path: '/opt/homebrew/bin/softnet',
        uid: setuid ? 0 : 501,
        mode: setuid ? 0o104755 : 0o100755,
      }),
      firewall: () =>
        firewall
          ? { rules: `# ${FIREWALL_VERSION}.`, daemon: true }
          : { rules: null, daemon: false },
      freeDiskGb: 5,
    });
  // Softnet could run, and the firewall rule was never installed: the half-done setup.
  assert.equal(
    blockedBy(await checks(false, true), 'softnet'),
    'This Mac is not set up yet (Firewall). Run in Terminal: minitart start',
  );
  // With the rule there, the Mac was set up, and something broke since: a repair (D37).
  assert.match(
    blockedBy(await checks(true, false), 'softnet') ?? '',
    /^Network: Softnet cannot run as root.*Run: minitart doctor --fix$/,
  );
  const by = async (firewall: boolean, setuid: boolean) =>
    Object.fromEntries((await checks(firewall, setuid)).map((check) => [check.id, check.by]));
  const never = await by(false, false);
  assert.equal(never['network'], 'minitart start');
  assert.equal(never['firewall'], 'minitart start');
  assert.equal(never['image-linux'], 'minitart start');
  assert.equal(never['image-macos'], undefined, 'start does not download macOS');
  assert.equal(never['github'], undefined);
  const broke = await by(true, false);
  assert.equal(broke['network'], 'minitart doctor --fix');
  assert.equal(broke['image-linux'], undefined);
  // Everything else that doctor finds (no App, no image, a full disk) stops no VM by itself.
  assert.equal(blockedBy(await checks(true, true), 'softnet'), null);
  // The owner who asked for the unsafe network has said they know.
  assert.equal(blockedBy(await checks(false, false), 'shared'), null);
  // Not knowing is not the same as being closed.
  assert.match(blockedBy([], 'softnet') ?? '', /has not been checked yet/);
  // What `doctor --fix` cannot do is named by its own command.
  const old = await runChecks({
    network: 'softnet',
    settings,
    images: null,
    hasApp: false,
    run: async (command) => (command === 'softnet' ? 'softnet 0.24.0\n' : null),
    softnet: () => ({ path: '/opt/homebrew/bin/softnet', uid: 0, mode: 0o104755 }),
    firewall: () => ({ rules: `# ${FIREWALL_VERSION}.`, daemon: true }),
  });
  assert.match(
    blockedBy(old, 'softnet') ?? '',
    /Run: brew unpin softnet; brew upgrade openai\/tools\/softnet; brew pin softnet$/,
  );
});

test('doctor: a macOS image never built is a note, until a macOS job waits for it', async () => {
  const checks = async (over: Partial<DoctorInput> = {}, pool: Pool = 'macos') => {
    const all = await runChecks({
      network: 'softnet',
      settings,
      images: new Set(),
      hasApp: true,
      run: async () => null,
      softnet: () => null,
      firewall: () => ({ rules: null, daemon: false }),
      ...over,
    });
    return { all, image: all.find((check) => check.id === `image-${pool}`) };
  };
  const neverBuilt = new Set<Pool>(['linux', 'macos']);
  const { all, image } = await checks({ neverBuilt });
  assert.equal(image?.optional, true);
  assert.equal(image.fix, 'minitart image build macos');
  assert.match(image.detail, /only macOS jobs need it/);
  const queued = (kinds: Pool[]) =>
    withQueue(all, new Set(kinds)).find((check) => check.id === 'image-macos');
  assert.equal(queued(['linux'])?.optional, true);
  assert.equal(queued(['macos'])?.optional, false);
  assert.match(queued(['macos'])?.detail ?? '', /a macOS job waits for it/);

  // One that was built and is gone is a fault, and so is one nothing is known of.
  assert.equal((await checks({ neverBuilt: new Set(['linux']) })).image?.optional, undefined);
  assert.equal((await checks()).image?.optional, undefined);
  // So is one that the settings name and is not there: a name written wrong.
  const named = { ...settings, macos: { ...settings.macos, image: 'my-xcode' } };
  const wrong = (await checks({ neverBuilt, settings: named })).image;
  assert.equal(wrong?.optional, undefined);
  assert.match(wrong?.detail ?? '', /my-xcode has not been built/);
  // The Linux one is the setup's to build, unless Linux is turned off.
  assert.equal((await checks({ neverBuilt }, 'linux')).image?.optional, undefined);
  const macosOnly = { ...settings, linux: { ...settings.linux, max: 0 } };
  assert.equal((await checks({ neverBuilt, settings: macosOnly }, 'linux')).image?.ok, true);
});

test('images.json says which images were never built, and nothing when it is not a record', () => {
  assert.deepEqual([...recordless(undefined)], ['linux', 'macos']);
  assert.deepEqual([...recordless({ linux: {} })], ['macos']);
  assert.deepEqual([...recordless({ linux: {}, macos: {} })], []);
  for (const odd of [[], 5, 'x', null]) assert.deepEqual([...recordless(odd)], []);
});

test('memory to spare is what macOS can hand out without squeezing programs, read from vm_stat', () => {
  const stat = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                                  1022596.',
    'Pages active:                                1307417.',
    'Pages inactive:                              1292195.',
    'Pages speculative:                             13406.',
    'Pages throttled:                                   0.',
    'Pages wired down:                             196519.',
    'Pages purgeable:                               55670.',
    'File-backed pages:                            849897.',
    'Anonymous pages:                             1841180.',
  ].join('\n');
  // Free, files it can read again, and what was marked disposable. Not "inactive": much of
  // that is programs' own memory, which could only be freed by compressing or swapping it.
  assert.equal(availableMb(stat), Math.floor(((1022596 + 849897 + 55670) * 16384) / 1024 ** 2));
  assert.ok((availableMb(stat) ?? 0) < Math.floor(((1022596 + 1292195) * 16384) / 1024 ** 2));
  // Anything else is "not known", never a number made up.
  assert.equal(availableMb(''), null);
  assert.equal(availableMb(stat.replace('File-backed pages', 'Pages napping')), null);
  assert.equal(availableMb(stat.replace('16384 bytes', 'many bytes')), null);
});
