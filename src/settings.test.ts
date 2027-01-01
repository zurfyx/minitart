import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  defaultSettings,
  FIREWALL_INTERFACES,
  LINUX_VM_LIMIT,
  MACOS_VM_LIMIT,
  mergeSettings,
  SettingsError,
  SPARE_INTERFACES,
  VM_MINIMUM,
} from './settings.ts';

const GB = 1024 ** 3;
const mini = { cpus: 15, memoryBytes: 64 * GB };

test('defaults fit the machine', () => {
  const big = defaultSettings(mini);
  // 64 GB: six 8 GB VMs fit in three quarters of it. Two are macOS, the rest Linux.
  assert.deepEqual([big.macos.max, big.linux.max], [2, 4]);
  // 8 GB each, however much the Mac has: a VM ends up using what it is given.
  assert.equal(big.linux.memoryMb, 8 * 1024);
  assert.equal(defaultSettings({ cpus: 24, memoryBytes: 512 * GB }).linux.memoryMb, 8 * 1024);
  // Six VMs on fifteen cores: 3 CPUs each, 18 in all.
  assert.equal(big.linux.cpu, 3);
  // Both kinds start the same size; the owner sizes each for its jobs.
  assert.deepEqual([big.macos.cpu, big.macos.memoryMb], [big.linux.cpu, big.linux.memoryMb]);
  assert.equal(big.allowPublicRepos, false);

  const small = defaultSettings({ cpus: 8, memoryBytes: 16 * GB });
  assert.deepEqual([small.linux.cpu, small.linux.memoryMb], [3, 4 * 1024]);
  assert.deepEqual([small.macos.cpu, small.macos.memoryMb], [3, 4 * 1024]);
  // Three 4 GB VMs fit in three quarters of 16 GB.
  assert.equal(small.macos.max + small.linux.max, 3);

  // Plenty of memory does not mean plenty of VMs: each needs two CPUs' worth of the Mac.
  const wide = defaultSettings({ cpus: 12, memoryBytes: 512 * GB });
  assert.equal(wide.macos.max + wide.linux.max, 6);

  // Whatever the machine: the VMs fit its memory together, and all of them busy want about
  // as many CPUs as it has, at most one and a half times as many. (A macOS VM needs two cores
  // of the Mac; every Mac that runs one has eight or more.)
  for (const cpus of [2, 4, 8, 10, 12, 15, 16, 24, 32, 64]) {
    for (const gb of [8, 16, 18, 24, 32, 36, 48, 64, 96, 128, 192, 512]) {
      const machine = { cpus, memoryBytes: gb * GB };
      const { linux, macos } = defaultSettings(machine);
      const vms = linux.max + macos.max;
      assert.ok(
        linux.max * linux.memoryMb + macos.max * macos.memoryMb <= gb * 1024,
        `memory on ${cpus} cores, ${gb} GB`,
      );
      for (const kind of [linux, macos]) {
        // Below four cores a VM cannot have fewer than all of them, so only its own size counts.
        assert.ok(kind.cpu <= cpus, `a VM's CPUs on ${cpus} cores`);
        if (cpus >= 4) {
          assert.ok(vms * kind.cpu <= cpus * 1.5, `CPUs on ${cpus} cores, ${gb} GB`);
        }
      }
      // Never below what a macOS guest needs, which Tart would refuse.
      assert.ok(macos.cpu >= VM_MINIMUM.macos.cpu && macos.memoryMb >= VM_MINIMUM.macos.memoryMb);
      assert.doesNotThrow(() => mergeSettings(defaultSettings(machine), {}, machine));
    }
  }
});

test('Linux VMs are limited by what the firewall rule covers, and by nothing else', () => {
  // The rule names a fixed list of interfaces, and a VM beyond it would not be behind it.
  const script = readFileSync(new URL('../firewall/install.sh', import.meta.url), 'utf8');
  const first = Number(/^\s*n=(\d+)$/m.exec(script)?.[1]);
  const last = Number(/while \[ "\$n" -le (\d+) \]/.exec(script)?.[1]);
  // macOS names a VM's interface bridge100 and up: the rules must name those, and in a row.
  assert.equal(first, 100);
  const rules = script.split('\n').filter((line) => /^\s*echo "(pass|block) /.test(line));
  assert.ok(rules.length > 0);
  for (const rule of rules) assert.match(rule, / on bridge\$n /, rule);
  assert.equal(last - first + 1, FIREWALL_INTERFACES, 'the script and the limit agree');
  // Written out, so that changing one number without the others fails here: 32 interfaces
  // hold 2 macOS VMs, 26 Linux ones, and 4 that minitart does not count.
  assert.deepEqual(
    [FIREWALL_INTERFACES, MACOS_VM_LIMIT, LINUX_VM_LIMIT, SPARE_INTERFACES],
    [32, 2, 26, 4],
  );

  const huge = { cpus: 64, memoryBytes: 512 * GB };
  const base = defaultSettings(huge);
  assert.equal(mergeSettings(base, { linux: { max: 26, memoryMb: 4096 } }, huge).linux.max, 26);
  assert.throws(
    () => mergeSettings(base, { linux: { max: 27, memoryMb: 4096 } }, huge),
    SettingsError,
  );
});

test('a patch changes only what it names', () => {
  const base = defaultSettings(mini);
  const next = mergeSettings(base, { linux: { max: 3 }, repos: ['octo/app'] }, mini);
  assert.equal(next.linux.max, 3);
  assert.equal(next.linux.image, base.linux.image);
  assert.deepEqual(next.repos, ['octo/app']);
  assert.deepEqual(next.macos, base.macos);
});

test('the charts are kept forever unless a number of days is set, and can go back to forever', () => {
  const base = defaultSettings(mini);
  assert.equal(base.keepChartsDays, null);
  const year = mergeSettings(base, { keepChartsDays: 365 }, mini);
  assert.equal(year.keepChartsDays, 365);
  assert.equal(mergeSettings(year, {}, mini).keepChartsDays, 365, 'kept when not named');
  assert.equal(mergeSettings(year, { keepChartsDays: null }, mini).keepChartsDays, null);
});

test('more than two macOS VMs is refused', () => {
  const base = defaultSettings(mini);
  assert.throws(() => mergeSettings(base, { macos: { max: 3 } }, mini), SettingsError);
});

test('untrusted input is refused, not coerced', () => {
  const base = defaultSettings(mini);
  const bad: unknown[] = [
    null,
    [],
    { nope: 1 },
    { linux: { max: '2' } },
    { linux: { max: 1.5 } },
    { linux: { image: '--dir=/Users' } },
    { linux: { cpu: 64 } },
    { linux: { memoryMb: 1 } },
    { macos: { cpu: '4' } },
    { macos: { memoryMb: 8192.5 } },
    { macos: { memory: 8192 } },
    // The one size of before is read from the saved file only: the dashboard names a kind.
    { vm: { cpu: 4 } },
    { pollSeconds: 0 },
    { allowPublicRepos: 'yes' },
    { repos: ['not a repo'] },
    { repos: ['octo/app; touch x'] },
    { repos: ['octo/app/../other'] },
    { repos: 'octo/app' },
    { pausedRepos: [] },
    { keepChartsDays: 0 },
    { keepChartsDays: 7.5 },
    { keepChartsDays: '30' },
    { keepAwake: 'no' },
    { keepAwake: null },
  ];
  for (const patch of bad) {
    assert.throws(() => mergeSettings(base, patch, mini), SettingsError, JSON.stringify(patch));
  }
});

test('this Mac is kept awake unless turned off, and a file from before says nothing of it', () => {
  const base = defaultSettings(mini);
  assert.equal(base.keepAwake, true);
  assert.equal(mergeSettings(base, { pollSeconds: 9 }, mini, { saved: true }).keepAwake, true);
  // On its battery, a laptop that never slept would run flat.
  const laptop = defaultSettings({ ...mini, battery: true });
  assert.equal(laptop.keepAwake, false);
  assert.equal(mergeSettings(laptop, { pollSeconds: 9 }, mini, { saved: true }).keepAwake, false);
  assert.equal(mergeSettings(laptop, { keepAwake: true }, mini, { saved: true }).keepAwake, true);
  const off = mergeSettings(base, { keepAwake: false }, mini);
  assert.equal(off.keepAwake, false);
  assert.equal(mergeSettings(off, {}, mini).keepAwake, false, 'kept when not named');
});

test('cost: every provider compared at its defaults, and only known providers and runners', () => {
  const machine = { cpus: 15, memoryBytes: 64 * GB };
  const base = defaultSettings(machine);
  assert.deepEqual(base.cost.compare[0], {
    provider: 'github',
    linux: 'linux-2-x64',
    macos: 'macos',
  });
  assert.deepEqual(
    [base.cost.macUsd, base.cost.lifeMonths, base.cost.watts, base.cost.kwhUsd],
    [null, 36, null, null],
  );
  const priced = mergeSettings(
    base,
    { cost: { macUsd: 1999.5, watts: 22.5, kwhUsd: 0.31 } },
    machine,
  );
  assert.deepEqual(
    [priced.cost.macUsd, priced.cost.watts, priced.cost.kwhUsd, priced.cost.compare.length],
    [1999.5, 22.5, 0.31, base.cost.compare.length],
    'a part changes, the rest stays',
  );
  assert.equal(
    mergeSettings(priced, { cost: { macUsd: null } }, machine).cost.macUsd,
    null,
    'emptied',
  );
  const one = mergeSettings(
    base,
    { cost: { compare: [{ provider: 'depot', linux: 'linux-4-arm', macos: 'macos-8' }] } },
    machine,
  );
  assert.deepEqual(one.cost.compare, [
    { provider: 'depot', linux: 'linux-4-arm', macos: 'macos-8' },
  ]);
  for (const bad of [
    { compare: [{ provider: 'nobody', linux: 'linux-2-x64', macos: 'macos' }] },
    { compare: [{ provider: 'github', linux: 'linux-2-x64', macos: 'macos-6' }] },
    {
      compare: [
        { provider: 'github', linux: 'linux-2-x64', macos: 'macos' },
        { provider: 'github', linux: 'linux-2-arm', macos: 'macos' },
      ],
    },
    { compare: [{ provider: 'github', linux: 'linux-2-x64', macos: 'macos', extra: 1 }] },
    { macUsd: -1 },
    { watts: '20' },
    { lifeMonths: 0 },
    { kwhUsd: Number.POSITIVE_INFINITY },
    { currency: 'EUR' },
  ]) {
    assert.throws(
      () => mergeSettings(base, { cost: bad }, machine),
      SettingsError,
      JSON.stringify(bad),
    );
  }
});

test('cost: a saved file naming providers or runners since gone keeps everything else', () => {
  const machine = { cpus: 15, memoryBytes: 64 * GB };
  const base = defaultSettings(machine);
  const saved = {
    repos: ['octo/app'],
    cost: {
      macUsd: 1999,
      compare: [
        { provider: 'gone-provider', linux: 'x', macos: 'y' },
        { provider: 'github', linux: 'linux-2-renamed', macos: 'macos' },
        { provider: 'github', linux: 'linux-2-x64', macos: 'macos' },
      ],
    },
  };
  const loaded = mergeSettings(base, saved, machine, { saved: true });
  assert.deepEqual(loaded.repos, ['octo/app'], 'the repos served are kept');
  assert.equal(loaded.cost.macUsd, 1999);
  assert.deepEqual(loaded.cost.compare, [
    { provider: 'github', linux: 'linux-2-x64', macos: 'macos' },
  ]);
  // What the dashboard sends is still held to the list.
  assert.throws(() => mergeSettings(base, saved, machine), SettingsError);
});

test('each kind has its own size, checked against its own floor', () => {
  const base = defaultSettings(mini);
  const sized = mergeSettings(
    base,
    { linux: { cpu: 4, memoryMb: 6 * 1024 }, macos: { memoryMb: 12 * 1024 } },
    mini,
  );
  assert.deepEqual([sized.linux.cpu, sized.linux.memoryMb], [4, 6 * 1024]);
  assert.deepEqual(
    [sized.macos.cpu, sized.macos.memoryMb],
    [base.macos.cpu, 12 * 1024],
    'a field not named keeps its value',
  );
  assert.deepEqual([sized.linux.max, sized.linux.image], [base.linux.max, base.linux.image]);

  // A Linux VM can be as small as minitart lets one be; a macOS VM no smaller than its guest
  // needs, which Tart would refuse at every start.
  assert.equal(mergeSettings(base, { linux: { cpu: 1, memoryMb: 2048 } }, mini).linux.cpu, 1);
  const smallest = mergeSettings(base, { macos: { cpu: 2, memoryMb: 4096 } }, mini).macos;
  assert.deepEqual([smallest.cpu, smallest.memoryMb], [2, 4096]);
  for (const patch of [
    { macos: { cpu: 1 } },
    { macos: { memoryMb: 4095 } },
    { linux: { cpu: 0 } },
    { linux: { memoryMb: 2047 } },
    { linux: { cpu: 16 } },
    { macos: { cpu: 16 } },
  ]) {
    assert.throws(() => mergeSettings(base, patch, mini), SettingsError, JSON.stringify(patch));
  }

  // Together they fit the Mac, each kind at its own size: 4 × 8 + 2 × 16 is all of 64 GB.
  assert.doesNotThrow(() =>
    mergeSettings(
      base,
      { linux: { max: 4, memoryMb: 8 * 1024 }, macos: { max: 2, memoryMb: 16 * 1024 } },
      mini,
    ),
  );
  assert.throws(
    () =>
      mergeSettings(
        base,
        { linux: { max: 4, memoryMb: 8 * 1024 }, macos: { max: 2, memoryMb: 17 * 1024 } },
        mini,
      ),
    /4 Linux VMs of 8 GB and 2 macOS VMs of 17 GB need more memory than this Mac has/,
  );
  // A kind turned off needs none.
  assert.doesNotThrow(() =>
    mergeSettings(base, { linux: { max: 0, memoryMb: 60 * 1024 }, macos: { max: 1 } }, mini),
  );
});

test('a file saved with one size for every VM gives both kinds that size', () => {
  const base = defaultSettings(mini);
  // As minitart wrote it before each kind had its own size.
  const before = {
    linux: { max: 4, image: 'minitart-base-linux' },
    macos: { max: 2, image: 'minitart-base-macos' },
    vm: { cpu: 4, memoryMb: 8192 },
    repos: ['octo/app'],
  };
  const loaded = mergeSettings(base, before, mini, { saved: true });
  assert.deepEqual(loaded.linux, { max: 4, image: 'minitart-base-linux', cpu: 4, memoryMb: 8192 });
  assert.deepEqual(loaded.macos, { max: 2, image: 'minitart-base-macos', cpu: 4, memoryMb: 8192 });
  assert.deepEqual(loaded.repos, ['octo/app'], 'nothing else is lost');
  assert.ok(!('vm' in loaded), 'the next save writes the kinds out');
  // Written back and read again, it is the same.
  assert.deepEqual(
    mergeSettings(base, JSON.parse(JSON.stringify(loaded)), mini, { saved: true }),
    loaded,
  );

  // A kind that names its own size keeps it.
  const mixed = mergeSettings(
    base,
    { ...before, macos: { max: 2, image: 'minitart-base-macos', memoryMb: 12_288 } },
    mini,
    { saved: true },
  );
  assert.deepEqual([mixed.macos.cpu, mixed.macos.memoryMb], [4, 12_288]);
  assert.equal(mixed.linux.memoryMb, 8192);

  // A size below a macOS guest's floor never ran one (Tart refused it): macOS gets the floor,
  // Linux what was saved, and the rest of the file is kept.
  const tiny = mergeSettings(base, { ...before, vm: { cpu: 1, memoryMb: 2048 } }, mini, {
    saved: true,
  });
  assert.deepEqual([tiny.linux.cpu, tiny.linux.memoryMb], [1, 2048]);
  assert.deepEqual([tiny.macos.cpu, tiny.macos.memoryMb], [2, 4096]);
  assert.deepEqual(tiny.repos, ['octo/app']);

  // A file that fit the Mac only with macOS VMs below their floor: fewer of them, at the
  // floor, and nothing else lost. 6 × 2 GB and 2 × 2 GB were all of 16 GB.
  const small = { cpus: 8, memoryBytes: 16 * GB };
  const tight = mergeSettings(
    defaultSettings(small),
    { ...before, linux: { max: 6, image: 'minitart-base-linux' }, vm: { cpu: 2, memoryMb: 2048 } },
    small,
    { saved: true },
  );
  assert.deepEqual([tight.linux.max, tight.linux.memoryMb], [6, 2048]);
  assert.deepEqual([tight.macos.max, tight.macos.memoryMb], [1, 4096]);
  assert.deepEqual(tight.repos, ['octo/app']);
  // What the dashboard sends is not lowered for it.
  assert.throws(
    () => mergeSettings(tight, { macos: { max: 2 } }, small),
    /need more memory than this Mac has/,
  );

  // A one size out of range is still refused, by its own name.
  assert.throws(
    () => mergeSettings(base, { vm: { memoryMb: 1 } }, mini, { saved: true }),
    /vm\.memoryMb must be/,
  );
  assert.throws(
    () => mergeSettings(base, { vm: { memory: 8192 } }, mini, { saved: true }),
    SettingsError,
  );
});
