import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cpuSeconds,
  diskBytes,
  diskSince,
  duSizes,
  gpuBusy,
  gpuClients,
  gpuShare,
  gpuTasks,
  POINTS,
  Resources,
  STEP_MS,
  vmOfFiles,
  vmProcesses,
  type ResourcesDeps,
} from './resources.ts';

const VZ =
  '/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine';
const GB = 1024 ** 3;
const GPU_TASK =
  '/System/Library/Frameworks/ParavirtualizedGraphics.framework/Versions/A/XPCServices/com.apple.gpusw.ParavirtualizedGraphicsGPUTask.xpc/Contents/MacOS/com.apple.gpusw.ParavirtualizedGraphicsGPUTask';

/** What `ioreg -l -c IOAccelerator` writes, as on an M4: the GPU, then a client per queue owner. */
function ioreg(busy: number, clients: [id: string, pid: number, ...times: number[]][]): string {
  return [
    '+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X, id 0x1000007e5, registered, matched, active, busy 0 (11722 ms), retain 119>',
    '    {',
    `      "PerformanceStatistics" = {"Tiler Utilization %"=0,"Renderer Utilization %"=${busy},"Device Utilization %"=${busy},"In use system memory"=27013840896}`,
    '    }',
    '    ',
    ...clients.flatMap(([id, pid, ...times]) => [
      `  +-o AGXDeviceUserClient  <class AGXDeviceUserClient, id ${id}, !registered, !matched, active, busy 0, retain 5>`,
      '      {',
      `        "AppUsage" = (${times.map((time) => `{"API"="Metal","lastSubmittedTime"=1087219663469500,"accumulatedGPUTime"=${time}}`).join(',')})`,
      `        "IOUserClientCreator" = "pid ${pid}, some process"`,
      '      }',
      '      ',
    ]),
  ].join('\n');
}

/**
 * What `ioreg -r -d 2 -w 0 -l -c IOBlockStorageDevice` writes, as on an M4 Mac mini: each disk,
 * its properties, then its driver with the counts. Made-up serials and numbers.
 */
function disksIoreg(
  disks: { id: string; read: number; written: number; kind: 'ssd' | 'image' | 'usb' }[],
): string {
  return disks
    .flatMap(({ id, read, written, kind }) => {
      const device =
        kind === 'ssd'
          ? [
              `+-o NS_01@1  <class IOEmbeddedNVMeBlockDevice, id 0x${(BigInt(id) - 2n).toString(16)}, registered, matched, active, busy 0 (180 ms), retain 7>`,
              '  | {',
              '  |   "Logical Block Size" = 4096',
              '  |   "Device Characteristics" = {"Serial Number"="0000000000000000","Medium Type"="Solid State","Product Name"="APPLE SSD AP0512Z","Vendor Name"="","Product Revision Level"="100.0.1"}',
              '  |   "Protocol Characteristics" = {"Physical Interconnect"="Apple Fabric","Physical Interconnect Location"="Internal"}',
              '  |   "IOReportLegend" = ({"IOReportGroupName"="NVMe","IOReportChannels"=((6082504312848663127,6442450945,"Tier0 BW Scale Factor"))})',
              '  | }',
              '  | ',
            ]
          : kind === 'image'
            ? [
                `+-o IODiskImageBlockStorageDeviceInKernel  <class IODiskImageBlockStorageDeviceInKernel, id 0x${(BigInt(id) - 1n).toString(16)}, registered, matched, active, busy 0 (20 ms), retain 6>`,
                '  | {',
                '  |   "Protocol Characteristics" = {"Physical Interconnect"="Virtual Interface"}',
                '  |   "Device Characteristics" = {"Product Revision Level"="704","Product Name"="Disk Image","Vendor Name"="Apple"}',
                '  | }',
                '  | ',
              ]
            : [
                `+-o IOUSBMassStorageDriverNub  <class IOSCSIPeripheralDeviceType00, id 0x${(BigInt(id) - 1n).toString(16)}, registered, matched, active, busy 0 (40 ms), retain 9>`,
                '  | {',
                '  |   "Protocol Characteristics" = {"Physical Interconnect"="USB","Physical Interconnect Location"="External"}',
                '  | }',
                '  | ',
              ];
      return [
        ...device,
        `  +-o IOBlockStorageDriver  <class IOBlockStorageDriver, id ${id}, registered, matched, active, busy 0 (180 ms), retain 8>`,
        '      {',
        '        "IOClass" = "IOBlockStorageDriver"',
        `        "Statistics" = {"Operations (Write)"=81234,"Latency Time (Write)"=0,"Bytes (Read)"=${read},"Errors (Write)"=0,"Total Time (Read)"=912345678,"Latency Time (Read)"=0,"Retries (Read)"=0,"Errors (Read)"=0,"Total Time (Write)"=812345678,"Bytes (Write)"=${written},"Operations (Read)"=91234,"Retries (Write)"=0}`,
        '        "IOPersonalityPublisher" = "com.apple.iokit.IOStorageFamily"',
        '      }',
        '      ',
        '',
      ];
    })
    .join('\n');
}

test('the disk’s counts are the internal disk’s, to the byte; disk images and USB disks are left out', () => {
  const counts = diskBytes(
    disksIoreg([
      { id: '0x100000a10', read: 3_210_987_654_321, written: 9_007_199_254_740_000, kind: 'ssd' },
      { id: '0x10000c0d2', read: 5_000_000, written: 0, kind: 'image' },
      { id: '0x10000d0e1', read: 7_000_000, written: 8_000_000, kind: 'usb' },
    ]),
  );
  assert.deepEqual(
    [...counts],
    [['0x100000a10', { read: 3_210_987_654_321, written: 9_007_199_254_740_000 }]],
  );
  // A disk whose name has spaces, as a disk's often does.
  const spaced = disksIoreg([{ id: '0x100000a10', read: 1, written: 2, kind: 'ssd' }])
    .replace('NS_01@1', 'APPLE SSD AP0512Z Disk@1')
    .replace('+-o IOBlockStorageDriver ', '+-o IOBlockStorageDriver of a Disk ');
  assert.deepEqual([...diskBytes(spaced)], [['0x100000a10', { read: 1, written: 2 }]]);
  assert.deepEqual(diskBytes('+-o IOService <class IOService, id 0x1>\n'), new Map(), 'no disk');
});

test('the disk’s bytes since the last counts: a disk new, or whose count went back, counts from its next', () => {
  const before = new Map([
    ['0xa', { read: 1_000, written: 5_000 }],
    ['0xb', { read: 9_000, written: 9_000 }],
  ]);
  assert.deepEqual(
    diskSince(
      before,
      new Map([
        ['0xa', { read: 1_500, written: 65_000 }],
        // Started again (a disk reattached): not a negative, and not counted.
        ['0xb', { read: 10, written: 20 }],
        // Not counted before.
        ['0xc', { read: 7e12, written: 7e12 }],
      ]),
    ),
    { read: 500, written: 60_000 },
  );
  // Nothing counted both times is not known, not nothing.
  assert.equal(diskSince(before, new Map([['0xb', { read: 0, written: 0 }]])), null);
  assert.equal(diskSince(new Map(), before), null);
  assert.deepEqual(diskSince(before, before), { read: 0, written: 0 }, 'idle is measured');
});

test('CPU time is read however ps writes it', () => {
  assert.equal(cpuSeconds('0:04.53'), 4.53);
  assert.equal(cpuSeconds('12:00.00'), 720);
  assert.equal(cpuSeconds('1:02:03.50'), 3723.5);
  assert.equal(cpuSeconds('2-01:00:00'), 2 * 86_400 + 3600);
  assert.equal(cpuSeconds('soon'), null);
});

test('only Virtualization processes are VMs, whatever else is running', () => {
  const ps = [
    `  301 0:01.00  48224 /opt/homebrew/Cellar/tart/2.42.0/libexec/tart.app/Contents/MacOS/tart`,
    `29418 0:27.81 1582368 ${VZ}`,
    `  512 1:00.00 900000 /Applications/Some App.app/Contents/MacOS/com.apple.Virtualization.VirtualMachine helper`,
    'garbage',
  ].join('\n');
  assert.deepEqual(vmProcesses(ps), [{ pid: 29418, cpuSeconds: 27.81, rssBytes: 1582368 * 1024 }]);
});

test('which VM a process runs is the folder of the disk it has open', () => {
  const lsof = [
    'p29418',
    'n/System/Library/Frameworks/Virtualization.framework',
    'n/Users/me/.tart/vms/minitart-linux-0a1b2c/nvram.bin',
    'n/Users/me/.tart/vms/minitart-linux-0a1b2c/disk.img',
  ].join('\n');
  assert.equal(vmOfFiles(lsof, '/Users/me/.tart'), 'minitart-linux-0a1b2c');
  assert.equal(vmOfFiles('p1\nn/Users/me/Documents/x', '/Users/me/.tart'), null);
});

test('the GPU: how busy it is, and the time each client has used, by client', () => {
  assert.equal(gpuBusy(ioreg(64, [])), 64);
  assert.equal(gpuBusy('+-o IOService <class IOService, id 0x1>\n'), null, 'no GPU said');
  const clients = gpuClients(
    ioreg(0, [
      ['0x1000012fb', 420],
      ['0x1000012fc', 420, 14_398_042_699_250, 71_774_125, 0],
      ['0x100001563', 44675, 5_000],
    ]),
  );
  assert.deepEqual(
    [...clients],
    [
      ['0x1000012fb', { pid: 420, time: 0 }],
      ['0x1000012fc', { pid: 420, time: 14_398_042_699_250 + 71_774_125 }],
      ['0x100001563', { pid: 44675, time: 5_000 }],
    ],
  );
  assert.deepEqual(
    gpuTasks(`  7 0:01.00 1000 ${GPU_TASK}\n  8 0:01.00 1000 ${VZ}\n`),
    new Set([7]),
  );
});

test('a share of the GPU is of the time all its clients used since the last counts', () => {
  const before = new Map([
    ['0x10', { pid: 1, time: 100 }],
    ['0x20', { pid: 2, time: 100 }],
    ['0x30', { pid: 3, time: 100 }],
  ]);
  const now = new Map([
    ['0x10', { pid: 1, time: 400 }],
    ['0x20', { pid: 2, time: 500 }],
    // Opened since (its id is past every one before): all its time is since.
    ['0x31', { pid: 1, time: 600 }],
    // Not counted before but older than the newest: not known since when, so skipped.
    ['0x15', { pid: 2, time: 9_000 }],
  ]);
  // Of 300 + 400 + 600, pid 1 used 300 + 600.
  assert.equal(
    gpuShare(before, now, (pid) => pid === 1),
    900 / 1300,
  );
  // A client whose count went back, or whose id now belongs to another process, is skipped;
  // with no time counted at all, the share is not known.
  assert.equal(
    gpuShare(
      before,
      new Map([
        ['0x10', { pid: 1, time: 50 }],
        ['0x20', { pid: 9, time: 900 }],
      ]),
      () => true,
    ),
    null,
  );
});

test('du sizes are kilobytes, by path', () => {
  const sizes = duSizes('5023628\t/t/vms/minitart-base-linux\n80\t/t/cache\nnot a line\n');
  assert.equal(sizes.get('/t/vms/minitart-base-linux'), 5023628 * 1024);
  assert.equal(sizes.get('/t/cache'), 80 * 1024);
});

/** A Mac of 10 cores and 64 GB whose clock, CPU counters and processes the test moves. */
function mac() {
  const world = {
    now: 1_000_000,
    busy: 0,
    total: 0,
    available: (40 * 1024) as number | null,
    processes: new Map<number, { name: string; seconds: number; rss: number }>(),
    lsofCalls: 0,
    failPs: false,
    du: '' as string | null,
    statfsPaths: [] as string[],
    /** Each interface's bytes received and sent, as `netstat -ibn` counts them. */
    net: new Map<string, { in: number; out: number }>([['en0', { in: 0, out: 0 }]]),
    /** How busy the GPU is, and its clients' GPU time; null: no GPU to read. */
    gpu: null as null | { busy: number; clients: Map<string, { pid: number; time: number }> },
    /** The processes doing guests' GPU work. */
    gpuTasks: new Set<number>(),
    /** The internal disk's bytes read and written so far; null: ioreg could not read them. */
    disk: null as null | { read: number; written: number },
    /** How long reading the disk's counts takes, in milliseconds: the clock moves on meanwhile. */
    diskMs: 0,
  };
  const deps: ResourcesDeps = {
    cores: 10,
    memoryBytes: 64 * GB,
    tartHome: '/t',
    now: () => world.now,
    cpuTimes: () => ({ busy: world.busy, total: world.total }),
    availableMb: () => world.available,
    images: () => ['minitart-base-linux', 'minitart-base-macos'],
    statfs: async (path) => {
      world.statfsPaths.push(path);
      if (path !== '/System/Volumes/Data') throw new Error('no such volume');
      return { bsize: 4096, blocks: (1000 * GB) / 4096, bavail: (700 * GB) / 4096 };
    },
    run: async (command, args) => {
      if (command === 'ps') {
        if (world.failPs) return null;
        return [
          ...[...world.processes].map(
            ([pid, p]) => `${pid} 0:${p.seconds.toFixed(2)} ${p.rss / 1024} ${VZ}`,
          ),
          ...[...world.gpuTasks].map((pid) => `${pid} 0:00.50 9000 ${GPU_TASK}`),
        ].join('\n');
      }
      if (command === 'ioreg' && args.includes('IOBlockStorageDevice')) {
        world.now += world.diskMs;
        if (!world.disk) return null;
        return disksIoreg([{ id: '0x100000a10', ...world.disk, kind: 'ssd' }]);
      }
      if (command === 'ioreg') {
        const gpu = world.gpu;
        if (!gpu) return null;
        return ioreg(
          gpu.busy,
          [...gpu.clients].map(([id, client]) => [id, client.pid, client.time]),
        );
      }
      if (command === 'lsof') {
        world.lsofCalls++;
        const vm = world.processes.get(Number(args.at(-1)));
        return vm ? `p1\nn/t/vms/${vm.name}/disk.img\n` : null;
      }
      if (command === 'netstat') {
        const header = 'Name  Mtu Network  Address  Ipkts Ierrs  Ibytes  Opkts Oerrs  Obytes  Coll';
        const rows = [...world.net].map(([name, bytes]) =>
          // A port has a hardware address; a VM's bridge does too; loopback has none.
          name === 'lo0'
            ? `${name} 16384 <Link#1> 10 0 ${bytes.in} 10 0 ${bytes.out} 0`
            : `${name} 1500 <Link#4> 36:aa:bb:cc:dd:ee 10 0 ${bytes.in} 10 0 ${bytes.out} 0`,
        );
        return [header, ...rows, 'en0 1500 192.168.1 192.168.1.5 10 - 99 10 - 99 -'].join('\n');
      }
      if (command === 'du') {
        // As `du` does: a path that is not there fails the call.
        const line = world.du?.split('\n').find((one) => one.endsWith(`\t${args.at(-1)}`));
        return line === undefined ? null : `${line}\n`;
      }
      return null;
    },
  };
  return { world, resources: new Resources(deps) };
}

test('a point splits CPU and memory between minitart’s job VMs and everything else', async () => {
  const { world, resources } = mac();
  world.processes.set(7, { name: 'minitart-linux-0a1b2c', seconds: 10, rss: 6 * GB });
  // The owner's own VM, or an image being built: the Mac's, not minitart's jobs'.
  world.processes.set(8, { name: 'my-vm', seconds: 10, rss: 2 * GB });
  await resources.sample();
  assert.equal(resources.view().points.length, 0, 'the first sample only sets the start');

  // Ten seconds on: half the Mac busy, of which the job VM used 2 cores' worth.
  world.now += STEP_MS;
  world.busy += 50;
  world.total += 100;
  world.processes.get(7)!.seconds += 20;
  world.processes.get(8)!.seconds += 10;
  await resources.sample();
  const [point] = resources.view().points;
  assert.deepEqual(point, {
    at: world.now,
    cpuVms: 20,
    cpuOther: 30,
    memVms: 6 * 1024,
    // 64 GB, less the 40 GB macOS has to spare, less the job VM's 6.
    memOther: 18 * 1024,
    netVmsDown: 0,
    netVmsUp: 0,
    netOtherDown: 0,
    netOtherUp: 0,
    // 1000 GB less the 700 GB free, in megabytes.
    diskUsed: 300 * 1024,
    // This Mac's GPU could not be read: not measured, not idle.
    gpuVms: null,
    gpuOther: null,
    // Nor its disk's counts.
    diskRead: null,
    diskWrite: null,
  });
  assert.equal(world.lsofCalls, 2, 'each process is asked about once');
});

test('network: the VMs on their own interfaces, the rest of the Mac on its ports', async () => {
  const { world, resources } = mac();
  world.net.set('bridge100', { in: 0, out: 0 });
  world.net.set('lo0', { in: 0, out: 0 });
  await resources.sample();
  world.now += STEP_MS;
  world.busy += 10;
  world.total += 100;
  // In ten seconds: the VM got 50 MB and sent 2 MB; the Mac's port carried those and 1 MB
  // down and 0.5 MB up of its own. Loopback is nobody's network.
  world.net.set('bridge100', { in: 2_000_000, out: 50_000_000 });
  world.net.set('en0', { in: 51_000_000, out: 2_500_000 });
  world.net.set('lo0', { in: 9e9, out: 9e9 });
  // A VM started in between counts from its next point.
  world.net.set('bridge101', { in: 7e9, out: 7e9 });
  await resources.sample();
  const point = resources.view().points.at(-1);
  assert.deepEqual(
    [point?.netVmsDown, point?.netVmsUp, point?.netOtherDown, point?.netOtherUp],
    [5_000_000, 200_000, 100_000, 50_000],
  );
});

test('a VM first seen now counts from its next point, and one that is gone is forgotten', async () => {
  const { world, resources } = mac();
  await resources.sample();
  world.now += STEP_MS;
  world.busy += 10;
  world.total += 100;
  world.processes.set(7, { name: 'minitart-macos-0a1b2c', seconds: 500, rss: GB });
  await resources.sample();
  assert.equal(resources.view().points[0]?.cpuVms, 0, 'its CPU time so far is not this point’s');

  world.processes.delete(7);
  world.now += STEP_MS;
  world.busy += 10;
  world.total += 100;
  await resources.sample();
  assert.equal(resources.view().points[1]?.memVms, 0);
});

test('an hour of points is kept, and no more', async () => {
  const { world, resources } = mac();
  for (let i = 0; i <= POINTS + 5; i++) {
    world.now += STEP_MS;
    world.busy += 1;
    world.total += 10;
    await resources.sample();
  }
  const points = resources.view().points;
  assert.equal(points.length, POINTS);
  assert.equal(points.at(-1)?.at, world.now);
});

test('disk: the data volume, and what Tart keeps of each image and of its downloads', async () => {
  const { world, resources } = mac();
  world.du = `5000000\t/t/vms/minitart-base-linux\n80000000\t/t/vms/minitart-base-macos\n100\t/t/cache\n`;
  await resources.sample();
  const disk = resources.view().disk;
  assert.equal(world.statfsPaths[0], '/System/Volumes/Data', 'not the sealed system volume');
  assert.equal(disk?.totalBytes, 1000 * GB);
  assert.equal(disk?.freeBytes, 700 * GB);
  assert.deepEqual(
    disk?.tart.map((entry) => [entry.name, entry.bytes / 1024]),
    [
      ['minitart-base-linux', 5000000],
      ['minitart-base-macos', 80000000],
      ['Downloaded images', 100],
    ],
  );
  // Measured again only after ten minutes.
  world.du = null;
  world.now += STEP_MS;
  await resources.sample();
  assert.equal(resources.view().disk?.tart.length, 3);
});

test('an image not built yet leaves out only itself', async () => {
  const { world, resources } = mac();
  world.du = `5000000\t/t/vms/minitart-base-linux\n100\t/t/cache\n`;
  await resources.sample();
  assert.deepEqual(
    resources.view().disk?.tart.map((entry) => entry.name),
    ['minitart-base-linux', 'Downloaded images'],
  );
});

test('a ps that fails adds no point and forgets no VM', async () => {
  const { world, resources } = mac();
  world.processes.set(7, { name: 'minitart-linux-0a1b2c', seconds: 10, rss: GB });
  await resources.sample();
  world.now += STEP_MS;
  world.total += 100;
  world.failPs = true;
  await resources.sample();
  assert.equal(resources.view().points.length, 0);
  world.failPs = false;
  world.now += STEP_MS;
  world.busy += 50;
  world.total += 100;
  world.processes.get(7)!.seconds += 20;
  await resources.sample();
  assert.equal(resources.view().points[0]?.cpuVms, 10, 'its CPU counts from before the failure');
  assert.equal(world.lsofCalls, 1, 'and it was not asked about again');
});

test('memory not known from macOS is not made up', async () => {
  const { world, resources } = mac();
  world.available = null;
  await resources.sample();
  world.now += STEP_MS;
  world.total += 100;
  await resources.sample();
  assert.equal(resources.view().points[0]?.memOther, 0);
});

/** Ten seconds on, the Mac's CPU a little busy. */
function tick(world: ReturnType<typeof mac>['world']) {
  world.now += STEP_MS;
  world.busy += 10;
  world.total += 100;
}

test('the GPU: busy as the average of its readings, minitart’s share by GPU time', async () => {
  const { world, resources } = mac();
  world.processes.set(7, { name: 'minitart-macos-0a1b2c', seconds: 10, rss: GB });
  world.gpuTasks.add(70);
  world.gpu = {
    busy: 0,
    clients: new Map([
      ['0xa', { pid: 70, time: 0 }],
      ['0xb', { pid: 420, time: 0 }],
    ]),
  };
  await resources.sample();

  // Readings between points, then the point's own: 40, 80, 60 make 60. The guest's task used
  // three times the time the window server did.
  world.gpu.busy = 40;
  await resources.readGpu();
  world.gpu.busy = 80;
  await resources.readGpu();
  world.gpu.busy = 60;
  world.gpu.clients.set('0xa', { pid: 70, time: 3_000 });
  world.gpu.clients.set('0xb', { pid: 420, time: 1_000 });
  tick(world);
  await resources.sample();
  const point = resources.view().points.at(-1);
  assert.deepEqual([point?.gpuVms, point?.gpuOther], [45, 15]);

  // A VM that is not minitart's running beside it: whose the guest's GPU work is cannot be
  // told, so none of it is minitart's.
  world.processes.set(8, { name: 'my-vm', seconds: 10, rss: GB });
  world.gpu.clients.set('0xa', { pid: 70, time: 6_000 });
  tick(world);
  await resources.sample();
  const shared = resources.view().points.at(-1);
  assert.deepEqual([shared?.gpuVms, shared?.gpuOther], [0, 60]);
});

test('a GPU that cannot be read, or whose share cannot be told, is not measured', async () => {
  const { world, resources } = mac();
  await resources.sample();
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.gpuVms, null);
  assert.equal(resources.view().points.at(-1)?.gpuOther, null);
  // Readable now: its first counts are where the next point's are counted from.
  world.gpu = { busy: 30, clients: new Map([['0xa', { pid: 420, time: 0 }]]) };
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.gpuVms, null);
  world.gpu.clients.set('0xa', { pid: 420, time: 500 });
  tick(world);
  await resources.sample();
  assert.deepEqual(
    [resources.view().points.at(-1)?.gpuVms, resources.view().points.at(-1)?.gpuOther],
    [0, 30],
  );
  // Busy, but no client's time moved: the split is not known, so neither is the point.
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.gpuOther, null);
  // Idle, and no time moved: nobody's, and measured.
  world.gpu.busy = 0;
  tick(world);
  await resources.sample();
  assert.deepEqual(
    [resources.view().points.at(-1)?.gpuVms, resources.view().points.at(-1)?.gpuOther],
    [0, 0],
  );
});

test('the disk: bytes a second over the time between its counts, the whole Mac’s (D33)', async () => {
  const { world, resources } = mac();
  world.disk = { read: 4e12, written: 3e12 };
  await resources.sample();
  // Ten seconds on: 200 MB written and 50 MB read.
  world.disk = { read: 4e12 + 50e6, written: 3e12 + 200e6 };
  tick(world);
  await resources.sample();
  const point = resources.view().points.at(-1);
  assert.deepEqual([point?.diskRead, point?.diskWrite], [5_000_000, 20_000_000]);
  // Nothing written is measured as nothing.
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, 0);
  // Counts read late (a slow ioreg) are a rate over the time between them, not between points:
  // 300 MB in fifteen seconds.
  world.disk = { read: 4e12 + 50e6, written: 3e12 + 500e6 };
  world.diskMs = 5000;
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, 20_000_000);
});

test('a disk that cannot be read is not measured, never 0, and the next point counts from the last counts', async () => {
  const { world, resources } = mac();
  // The first point is not taken, and its counts failed: the next has nothing to count from.
  await resources.sample();
  world.disk = { read: 1e9, written: 1e9 };
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, null, 'the first counts');
  // ioreg failing now: not measured, and the counts before kept.
  world.disk = null;
  tick(world);
  await resources.sample();
  assert.deepEqual(
    [resources.view().points.at(-1)?.diskRead, resources.view().points.at(-1)?.diskWrite],
    [null, null],
  );
  // Read again: 300 MB over the twenty seconds since the last counts.
  world.disk = { read: 1e9, written: 1e9 + 300e6 };
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, 15_000_000);
  // The counter started again (the Mac's disk counts, after a reset): not known for a point.
  world.disk = { read: 10, written: 10 };
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, null);
  world.disk = { read: 10, written: 10 + 10e6 };
  tick(world);
  await resources.sample();
  assert.equal(resources.view().points.at(-1)?.diskWrite, 1_000_000);
});

test('readings of the GPU wait for the next point, a minute of them at most', async () => {
  const { world, resources } = mac();
  world.gpu = { busy: 50, clients: new Map([['0xa', { pid: 420, time: 0 }]]) };
  await resources.sample();
  // ps failing: no points, while the readings go on.
  world.failPs = true;
  for (let i = 0; i < 40; i++) {
    world.gpu.busy = i < 10 ? 0 : 100;
    await resources.readGpu();
  }
  world.failPs = false;
  world.gpu.clients.set('0xa', { pid: 420, time: 500 });
  tick(world);
  await resources.sample();
  // The last 30 readings, all 100, and the point's own.
  assert.equal(resources.view().points.at(-1)?.gpuOther, 100);
});

test('each job VM’s most memory and its CPU time are kept until asked for, once (D30)', async () => {
  const { world, resources } = mac();
  world.processes.set(7, { name: 'minitart-linux-0a1b2c', seconds: 12, rss: 2 * GB });
  world.processes.set(8, { name: 'my-vm', seconds: 99, rss: 9 * GB });
  await resources.sample();
  world.now += STEP_MS;
  world.processes.get(7)!.seconds = 40.4;
  world.processes.get(7)!.rss = 5 * GB;
  await resources.sample();
  world.now += STEP_MS;
  world.processes.get(7)!.seconds = 61.6;
  world.processes.get(7)!.rss = 3 * GB;
  await resources.sample();
  world.processes.delete(7);
  // Its peak, not its last; its CPU time from its start, however late it was first seen.
  assert.deepEqual(resources.vmUsage('minitart-linux-0a1b2c'), {
    peakMemMb: 5 * 1024,
    cpuSeconds: 62,
  });
  assert.equal(resources.vmUsage('minitart-linux-0a1b2c'), null, 'asked once, then forgotten');
  assert.equal(resources.vmUsage('my-vm'), null, 'the owner’s own VM is not a job’s');
  assert.equal(resources.vmUsage('minitart-macos-ffffff'), null, 'never measured is not 0');
});
