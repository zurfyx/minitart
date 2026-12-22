// What this Mac's CPU, memory, network, disk and GPU are doing, for the dashboard (D23).
//
// A VM is one macOS process, `com.apple.Virtualization.VirtualMachine`, whatever its guest
// runs: its CPU time and resident memory are the VM's. The process is not a child of `tart`,
// so which VM it runs is read from the disk it has open (`lsof`), once per process.
//
// A macOS guest's GPU work is done for it by other processes, `ParavirtualizedGraphicsGPUTask`
// (D29): macOS starts them, not the VM, so they cannot be told apart by VM. They count as
// minitart's while every VM on the Mac is a job VM of minitart's.
//
// What the Mac writes to its disk is the internal disk's own count of bytes (D33). Not split by
// who: macOS counts a process's disk bytes only in proc_pid_rusage, which no command prints
// without root (`ps -o oublk` prints '-'; `iotop`, `fs_usage` and `taskinfo` need root).

import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { cpus, homedir } from 'node:os';
import { join } from 'node:path';
import { isJobVm, type VmUsage } from './manager.ts';

/** One point every ten seconds, for an hour. */
export const STEP_MS = 10_000;
export const POINTS = 360;
/** How often how busy the GPU is, is read: it changes from one moment to the next. */
export const GPU_EVERY_MS = 2000;
/** Measuring what Tart keeps on disk reads every file of it: not often. */
const DISK_EVERY_MS = 10 * 60_000;

const VM_PROCESS = /\/com\.apple\.Virtualization\.VirtualMachine$/;
/** What does a macOS guest's GPU work on the Mac's GPU (D29). */
const GPU_TASK = /\/com\.apple\.gpusw\.ParavirtualizedGraphicsGPUTask$/;

export interface ResourcePoint {
  at: number;
  /** Percent of the whole Mac: 100 is every core busy. */
  cpuVms: number;
  cpuOther: number;
  /** Megabytes in use: by minitart's job VMs, and by everything else. */
  memVms: number;
  memOther: number;
  /**
   * Bytes a second, down and up: minitart's VMs (their own network interfaces), and the
   * rest of the Mac (its network ports, less what the VMs sent and got through them).
   */
  netVmsDown: number;
  netVmsUp: number;
  netOtherDown: number;
  netOtherUp: number;
  /**
   * Megabytes in use on the disk VMs are on. Not split by who: a VM starts as a copy that
   * shares its blocks with its image, and macOS has no cheap way to say what one VM's own are.
   */
  diskUsed: number;
  /**
   * Percent of the GPU busy: by minitart's job VMs, and by everything else. Null when it
   * could not be read (D29).
   */
  gpuVms: number | null;
  gpuOther: number | null;
  /**
   * Bytes a second read from and written to the Mac's internal disk, by everything on it: not
   * split by who (D33). Null when they could not be read.
   */
  diskRead: number | null;
  diskWrite: number | null;
}

export interface DiskView {
  totalBytes: number;
  freeBytes: number;
  /**
   * What Tart keeps, by name. A clone shares its blocks with what it was cloned from until
   * either is written to, so these can add up to more than they take.
   */
  tart: { name: string; bytes: number }[];
  at: number;
}

export interface ResourcesView {
  stepMs: number;
  cores: number;
  memoryBytes: number;
  points: ResourcePoint[];
  disk: DiskView | null;
}

export interface VmProcess {
  pid: number;
  cpuSeconds: number;
  rssBytes: number;
}

/** CPU time as `ps` writes it: `[[dd-]hh:]mm:ss[.cc]`. */
export function cpuSeconds(time: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(time.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds)
  );
}

/** The VM processes in `ps -axo pid=,time=,rss=,comm=`. */
export function vmProcesses(ps: string): VmProcess[] {
  const found: VmProcess[] = [];
  for (const line of ps.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match || !VM_PROCESS.test(match[4] ?? '')) continue;
    const time = cpuSeconds(match[2] ?? '');
    if (time === null) continue;
    found.push({ pid: Number(match[1]), cpuSeconds: time, rssBytes: Number(match[3]) * 1024 });
  }
  return found;
}

/** The processes doing a macOS guest's GPU work, in the same `ps` lines (D29). */
export function gpuTasks(ps: string): Set<number> {
  const found = new Set<number>();
  for (const line of ps.split('\n')) {
    const match = /^\s*(\d+)\s+\S+\s+\d+\s+(.+?)\s*$/.exec(line);
    if (match && GPU_TASK.test(match[2] ?? '')) found.add(Number(match[1]));
  }
  return found;
}

/**
 * How busy the GPU is now, in percent, from `ioreg -r -d 1 -w 0 -c IOAccelerator`: the
 * driver's "Device Utilization %", the busiest GPU's if there are more. Null when not there.
 */
export function gpuBusy(ioreg: string): number | null {
  let busiest: number | null = null;
  for (const match of ioreg.matchAll(/"Device Utilization %"=(\d+)/g)) {
    busiest = Math.max(busiest ?? 0, Math.min(100, Number(match[1])));
  }
  return busiest;
}

/**
 * The GPU time each client of the GPU has used so far, by the client's registry id, from
 * `ioreg -r -w 0 -l -c IOAccelerator`: the process that opened it, and the sum of its
 * queues' `accumulatedGPUTime`.
 */
export function gpuClients(ioreg: string): Map<string, { pid: number; time: number }> {
  const found = new Map<string, { pid: number; time: number }>();
  let id: string | null = null;
  let pid: number | null = null;
  let time = 0;
  const close = () => {
    if (id !== null && pid !== null) found.set(id, { pid, time });
    id = null;
    pid = null;
    time = 0;
  };
  for (const line of ioreg.split('\n')) {
    const entry = /\+-o \S+\s+<class [^,]+, id (0x[0-9a-f]+)/.exec(line);
    if (entry) {
      close();
      id = entry[1] ?? null;
      continue;
    }
    const creator = /"IOUserClientCreator" = "pid (\d+),/.exec(line);
    if (creator) pid = Number(creator[1]);
    if (line.includes('"AppUsage" = ')) {
      for (const used of line.matchAll(/"accumulatedGPUTime"=(\d+)/g)) time += Number(used[1]);
    }
  }
  close();
  return found;
}

/**
 * The share of the GPU time used since the last counts that `ours` used, from 0 to 1, or
 * null when no GPU time was counted. Registry ids only grow: a client with an id past every
 * one counted before was opened since, and all its time is since. One whose count went back
 * counts from its next point; one closed since is lost. Queues overlap, so the times are
 * compared with each other, never with the clock.
 */
export function gpuShare(
  before: ReadonlyMap<string, { pid: number; time: number }>,
  now: ReadonlyMap<string, { pid: number; time: number }>,
  ours: (pid: number) => boolean,
): number | null {
  let newest = -1n;
  for (const id of before.keys()) if (BigInt(id) > newest) newest = BigInt(id);
  let all = 0;
  let mine = 0;
  for (const [id, client] of now) {
    const last = before.get(id);
    let used: number;
    if (last) {
      if (last.pid !== client.pid || client.time < last.time) continue;
      used = client.time - last.time;
    } else if (BigInt(id) > newest) {
      used = client.time;
    } else {
      continue;
    }
    all += used;
    if (ours(client.pid)) mine += used;
  }
  return all > 0 ? mine / all : null;
}

/** The VM whose files a process has open, from `lsof -Fn -p <pid>`. */
export function vmOfFiles(lsof: string, tartHome: string): string | null {
  const prefix = `n${join(tartHome, 'vms')}/`;
  for (const line of lsof.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const name = line.slice(prefix.length).split('/')[0];
    if (name) return name;
  }
  return null;
}

/**
 * The bytes each network interface has received and sent, from `netstat -ibn`: its link row,
 * the one with `<Link#n>`, whose last columns are always `Ibytes Opkts Oerrs Obytes Coll`.
 */
export function interfaceBytes(netstat: string): Map<string, { in: number; out: number }> {
  const found = new Map<string, { in: number; out: number }>();
  for (const line of netstat.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !fields[2]?.startsWith('<Link#')) continue;
    const name = (fields[0] ?? '').replace(/\*$/, '');
    const inBytes = Number(fields.at(-5));
    const outBytes = Number(fields.at(-2));
    if (!name || !Number.isFinite(inBytes) || !Number.isFinite(outBytes)) continue;
    found.set(name, { in: inBytes, out: outBytes });
  }
  return found;
}

/** The interfaces Softnet gives job VMs, the ones the firewall rule names (D21). */
export const VM_INTERFACE = /^bridge1\d\d$/;
/** The Mac's own network ports: Ethernet, Wi-Fi, Thunderbolt. */
const PORT_INTERFACE = /^en\d+$/;

/**
 * Bytes down and up since the last counts, for the VMs and for the Mac's ports. An
 * interface not counted before (a VM just started), or whose count went back (made again),
 * counts from its next point.
 */
export function networkSince(
  before: ReadonlyMap<string, { in: number; out: number }>,
  now: ReadonlyMap<string, { in: number; out: number }>,
): { vmsDown: number; vmsUp: number; portsDown: number; portsUp: number } {
  const sum = { vmsDown: 0, vmsUp: 0, portsDown: 0, portsUp: 0 };
  for (const [name, count] of now) {
    const last = before.get(name);
    if (!last || count.in < last.in || count.out < last.out) continue;
    if (VM_INTERFACE.test(name)) {
      // What the Mac got from a VM is what the VM sent: its upload.
      sum.vmsUp += count.in - last.in;
      sum.vmsDown += count.out - last.out;
    } else if (PORT_INTERFACE.test(name)) {
      sum.portsDown += count.in - last.in;
      sum.portsUp += count.out - last.out;
    }
  }
  return sum;
}

/**
 * The bytes each internal disk has read and written since the Mac started, by its driver's
 * registry id, from `ioreg -r -d 2 -w 0 -l -c IOBlockStorageDevice`: each disk, then its
 * driver, whose "Statistics" are the counts `iostat` and Activity Monitor read, exact to the
 * byte. A disk is internal when its "Protocol Characteristics" say so; a disk image
 * (a "Virtual Interface") is left out, as what is written to it is written to a file on a
 * disk that is counted, and so is an external disk (D33).
 */
export function diskBytes(ioreg: string): Map<string, { read: number; written: number }> {
  const found = new Map<string, { read: number; written: number }>();
  let internal = false;
  let driver: string | null = null;
  for (const line of ioreg.split('\n')) {
    // A disk at the left edge, its driver under it.
    if (line.startsWith('+-o ')) {
      internal = false;
      driver = null;
      continue;
    }
    const entry = /^[\s|]*\+-o .*?<class [^,]+, id (0x[0-9a-f]+)/.exec(line);
    if (entry) {
      driver = entry[1] ?? null;
      continue;
    }
    if (/"Physical Interconnect Location"\s*=\s*"Internal"/.test(line)) internal = true;
    if (!internal || driver === null || !line.includes('"Statistics"')) continue;
    const read = /"Bytes \(Read\)"=(\d+)/.exec(line)?.[1];
    const written = /"Bytes \(Write\)"=(\d+)/.exec(line)?.[1];
    if (read === undefined || written === undefined) continue;
    found.set(driver, { read: Number(read), written: Number(written) });
  }
  return found;
}

/**
 * Bytes read and written since the last counts, of the disks counted both times. A disk not
 * counted before (attached since), or whose count went back (the counter started again),
 * counts from its next point. Null when no disk was counted both times: not known, not 0.
 */
export function diskSince(
  before: ReadonlyMap<string, { read: number; written: number }>,
  now: ReadonlyMap<string, { read: number; written: number }>,
): { read: number; written: number } | null {
  let counted = false;
  const sum = { read: 0, written: 0 };
  for (const [id, count] of now) {
    const last = before.get(id);
    if (!last || count.read < last.read || count.written < last.written) continue;
    counted = true;
    sum.read += count.read - last.read;
    sum.written += count.written - last.written;
  }
  return counted ? sum : null;
}

/** `du -sk` lines: kilobytes, a tab, the path. */
export function duSizes(du: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of du.split('\n')) {
    const match = /^(\d+)\t(.+)$/.exec(line);
    if (match?.[2] !== undefined) sizes.set(match[2], Number(match[1]) * 1024);
  }
  return sizes;
}

export interface ResourcesDeps {
  cores: number;
  memoryBytes: number;
  /** Runs a command and resolves with what it printed, or null when it failed. */
  run: (command: string, args: string[]) => Promise<string | null>;
  /** Busy and total CPU time of every core so far, in any unit. */
  cpuTimes: () => { busy: number; total: number };
  /** What macOS has to spare, in megabytes (memory.ts), or null when not known. */
  availableMb: () => number | null;
  /** The images VMs are cloned from: their size is minitart's on disk. */
  images: () => string[];
  tartHome: string;
  now: () => number;
  statfs: (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;
}

export class Resources {
  readonly #deps: ResourcesDeps;
  readonly #points: ResourcePoint[] = [];
  /** Which VM each VM process runs: a name, or '' for one that is not a job VM. */
  readonly #names = new Map<number, string>();
  #last: {
    at: number;
    cpu: { busy: number; total: number };
    vms: Map<number, number>;
    net: { at: number; bytes: Map<string, { in: number; out: number }> };
    /** The internal disks' counts, or null until they are first read. */
    disks: { at: number; bytes: Map<string, { read: number; written: number }> } | null;
  } | null = null;
  #disk: DiskView | null = null;
  #diskUsed = 0;
  #sampling = false;
  /** How busy the GPU was at each reading since the last point. */
  #gpuReadings: number[] = [];
  #readingGpu = false;
  /** The GPU's clients as last counted, or null when not read. */
  #gpuClients: Map<string, { pid: number; time: number }> | null = null;
  /** Each job VM's most memory and its CPU time so far, by name, until it is asked for (D30). */
  readonly #usage = new Map<string, { peakBytes: number; cpuSeconds: number; at: number }>();

  constructor(deps: ResourcesDeps) {
    this.#deps = deps;
  }

  /** Points kept from before a restart, oldest first: the chart starts from them. */
  seed(points: readonly ResourcePoint[]): void {
    const first = this.#points[0]?.at ?? Infinity;
    this.#points.unshift(...points.filter((point) => point.at < first));
    this.#trim();
  }

  /** An hour back from the newest point, and never more points than that hour holds. */
  #trim(): void {
    const newest = this.#points.at(-1)?.at;
    if (newest === undefined) return;
    const from = newest - POINTS * STEP_MS;
    const old = this.#points.findIndex((point) => point.at > from);
    if (old > 0) this.#points.splice(0, old);
    if (this.#points.length > POINTS) this.#points.splice(0, this.#points.length - POINTS);
  }

  view(): ResourcesView {
    return {
      stepMs: STEP_MS,
      cores: this.#deps.cores,
      memoryBytes: this.#deps.memoryBytes,
      points: [...this.#points],
      disk: this.#disk,
    };
  }

  /**
   * What a job VM's process used, as last measured: its most memory in use, and its CPU time
   * from its start. Forgotten once asked for, as the VM is gone by then; null when not measured.
   */
  vmUsage(name: string): VmUsage | null {
    const usage = this.#usage.get(name);
    this.#usage.delete(name);
    return usage
      ? {
          peakMemMb: Math.round(usage.peakBytes / 1024 ** 2),
          cpuSeconds: Math.round(usage.cpuSeconds),
        }
      : null;
  }

  /** Reads how busy the GPU is now, for the next point's average: every GPU_EVERY_MS. */
  async readGpu(): Promise<void> {
    // One at a time: an ioreg that hangs is not joined by another every two seconds.
    if (this.#readingGpu) return;
    this.#readingGpu = true;
    let ioreg: string | null;
    try {
      ioreg = await this.#deps.run('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator']);
    } finally {
      this.#readingGpu = false;
    }
    const busy = ioreg === null ? null : gpuBusy(ioreg);
    if (busy !== null) this.#gpuReadings.push(busy);
    // Points not taken for a while (ps failing) leave no more than a minute of readings.
    if (this.#gpuReadings.length > 30) this.#gpuReadings.shift();
  }

  /** Takes one point; the first only sets where CPU time is counted from. */
  async sample(): Promise<void> {
    if (this.#sampling) return;
    this.#sampling = true;
    try {
      await this.#sample();
      if (this.#disk === null || this.#deps.now() - this.#disk.at >= DISK_EVERY_MS) {
        await this.#sampleDisk();
      }
    } finally {
      this.#sampling = false;
    }
  }

  async #sample(): Promise<void> {
    const at = this.#deps.now();
    const cpu = this.#deps.cpuTimes();
    const ps = await this.#deps.run('ps', ['-axo', 'pid=,time=,rss=,comm=']);
    // Not knowing the VMs is not the same as there being none: no point, and nothing forgotten.
    if (ps === null) return;
    const processes = vmProcesses(ps);
    const alive = new Set(processes.map((vm) => vm.pid));
    for (const pid of this.#names.keys()) if (!alive.has(pid)) this.#names.delete(pid);
    for (const vm of processes) {
      if (this.#names.has(vm.pid)) continue;
      const files = await this.#deps.run('lsof', ['-Fn', '-p', String(vm.pid)]);
      const name = files === null ? null : vmOfFiles(files, this.#deps.tartHome);
      // Not known yet (lsof failed) is asked again next time; not a job VM is remembered.
      if (name !== null) this.#names.set(vm.pid, isJobVm(name) ? name : '');
    }
    const jobVms = processes.filter((vm) => this.#names.get(vm.pid));
    for (const vm of jobVms) {
      const name = this.#names.get(vm.pid) ?? '';
      const usage = this.#usage.get(name);
      this.#usage.set(name, {
        peakBytes: Math.max(usage?.peakBytes ?? 0, vm.rssBytes),
        // The process's own CPU time is all the VM's: from its start, whenever it was first seen.
        cpuSeconds: vm.cpuSeconds,
        at,
      });
    }
    // A VM nobody asked about (it was not minitart's manager's) is forgotten after an hour.
    for (const [name, usage] of this.#usage)
      if (at - usage.at > 60 * 60_000) this.#usage.delete(name);
    // A guest's GPU work is minitart's only when every VM on the Mac is a job VM: which VM a
    // GPU task works for cannot be read (D29).
    const tasks = gpuTasks(ps);
    const allOurs = processes.length > 0 && processes.every((vm) => this.#names.get(vm.pid));
    const gpu = await this.#gpu((pid) => allOurs && tasks.has(pid));
    // The byte counts carry their own time: asking lsof about a new VM can take a while.
    const netstat = await this.#deps.run('netstat', ['-ibn']);
    const last = this.#last;
    // The disks' own counts: one ioreg, as cheap as the GPU's (D33).
    const disksRead = await this.#deps.run('ioreg', [
      '-r',
      '-d',
      '2',
      '-w',
      '0',
      '-l',
      '-c',
      'IOBlockStorageDevice',
    ]);
    const disksNow =
      disksRead === null ? null : { at: this.#deps.now(), bytes: diskBytes(disksRead) };
    const net =
      netstat === null
        ? (last?.net ?? { at, bytes: new Map() })
        : { at: this.#deps.now(), bytes: interfaceBytes(netstat) };
    this.#last = {
      at,
      cpu,
      vms: new Map(jobVms.map((vm) => [vm.pid, vm.cpuSeconds])),
      net,
      // Counts not read now are no reason to forget the last: the next point counts from them.
      disks: disksNow ?? last?.disks ?? null,
    };
    if (last === null || cpu.total <= last.cpu.total || at <= last.at) return;

    const total = (100 * (cpu.busy - last.cpu.busy)) / (cpu.total - last.cpu.total);
    // A VM first seen now has no time to count from: it counts from its next point.
    let vmSeconds = 0;
    for (const vm of jobVms) {
      const before = last.vms.get(vm.pid);
      if (before !== undefined) vmSeconds += Math.max(0, vm.cpuSeconds - before);
    }
    const cpuVms = Math.min(100, (100 * vmSeconds) / (((at - last.at) / 1000) * this.#deps.cores));
    const memVms = jobVms.reduce((sum, vm) => sum + vm.rssBytes, 0) / 1024 ** 2;
    const available = this.#deps.availableMb();
    const used = available === null ? null : this.#deps.memoryBytes / 1024 ** 2 - available;
    // What the VMs sent and got also crossed the Mac's ports: the rest is the Mac's own.
    const moved = networkSince(last.net.bytes, net.bytes);
    const seconds = (net.at - last.net.at) / 1000;
    // Counts not read again (netstat failed) are no traffic to share out: the point says 0.
    const rate = (bytes: number) => (seconds > 0 ? Math.round(Math.max(0, bytes) / seconds) : 0);
    // The disks' are not known when not read now: a null, never a 0.
    const disks = disksNow && last.disks ? diskSince(last.disks.bytes, disksNow.bytes) : null;
    const diskSeconds = disksNow && last.disks ? (disksNow.at - last.disks.at) / 1000 : 0;
    const diskRate = (bytes: number | undefined) =>
      bytes === undefined || diskSeconds <= 0 ? null : Math.round(bytes / diskSeconds);
    this.#points.push({
      at,
      cpuVms: round(cpuVms),
      cpuOther: round(Math.max(0, total - cpuVms)),
      memVms: Math.round(memVms),
      memOther: used === null ? 0 : Math.round(Math.max(0, used - memVms)),
      netVmsDown: rate(moved.vmsDown),
      netVmsUp: rate(moved.vmsUp),
      netOtherDown: rate(moved.portsDown - moved.vmsDown),
      netOtherUp: rate(moved.portsUp - moved.vmsUp),
      diskUsed: await this.#diskUsedMb(),
      gpuVms: gpu === null ? null : round(gpu.vms),
      gpuOther: gpu === null ? null : round(gpu.other),
      diskRead: diskRate(disks?.read),
      diskWrite: diskRate(disks?.written),
    });
    this.#trim();
  }

  /**
   * How busy the GPU was since the last point, the average of its readings, and the share of
   * it `ours` used. Null when it could not be read.
   */
  async #gpu(ours: (pid: number) => boolean): Promise<{ vms: number; other: number } | null> {
    const ioreg = await this.#deps.run('ioreg', ['-r', '-w', '0', '-l', '-c', 'IOAccelerator']);
    const clients = ioreg === null ? null : gpuClients(ioreg);
    const now = ioreg === null ? null : gpuBusy(ioreg);
    if (now !== null) this.#gpuReadings.push(now);
    const readings = this.#gpuReadings;
    this.#gpuReadings = [];
    const before = this.#gpuClients;
    // Counts not read now are no reason to forget the last: the next point counts from them.
    if (clients !== null) this.#gpuClients = clients;
    if (!readings.length || before === null || clients === null) return null;
    const busy = readings.reduce((sum, one) => sum + one, 0) / readings.length;
    const share = gpuShare(before, clients, ours);
    // An idle GPU is nobody's; a busy one whose time no client counted cannot be split, and
    // a split that is not known is not measured, rather than put on the rest of the Mac.
    if (share === null) return busy === 0 ? { vms: 0, other: 0 } : null;
    return { vms: busy * share, other: busy * (1 - share) };
  }

  /** The data volume's space in use, in megabytes; the last known when it cannot be read. */
  async #diskUsedMb(): Promise<number> {
    try {
      const volume = await this.#volume();
      this.#diskUsed = Math.round(((volume.blocks - volume.bavail) * volume.bsize) / 1024 ** 2);
    } catch {
      // Kept as it was: a point that says the disk emptied would be wrong.
    }
    return this.#diskUsed;
  }

  #volume(): Promise<{ bsize: number; blocks: number; bavail: number }> {
    // `/` is the sealed system volume; what fills up is the data volume beside it.
    return this.#deps.statfs('/System/Volumes/Data').catch(() => this.#deps.statfs('/'));
  }

  async #sampleDisk(): Promise<void> {
    let volume;
    try {
      volume = await this.#volume();
    } catch {
      return;
    }
    const images = this.#deps.images().filter((name) => /^[A-Za-z0-9][\w.-]*$/.test(name));
    const paths = [
      ...images.map((name) => join(this.#deps.tartHome, 'vms', name)),
      join(this.#deps.tartHome, 'cache'),
    ];
    // One at a time: `du` fails on the lot when one of them is missing (an image not built).
    const sizes = new Map<string, number>();
    for (const path of paths) {
      const du = await this.#deps.run('du', ['-sk', path]);
      for (const [where, bytes] of du === null ? [] : duSizes(du)) sizes.set(where, bytes);
    }
    const tart = [
      ...images.map((name) => ({ name, bytes: sizes.get(join(this.#deps.tartHome, 'vms', name)) })),
      { name: 'Downloaded images', bytes: sizes.get(join(this.#deps.tartHome, 'cache')) },
    ].filter((entry): entry is { name: string; bytes: number } => entry.bytes !== undefined);
    this.#disk = {
      totalBytes: volume.blocks * volume.bsize,
      freeBytes: volume.bavail * volume.bsize,
      tart,
      at: this.#deps.now(),
    };
  }
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** All cores' busy and total time so far, from Node. */
export function cpuTimes(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const core of cpus()) {
    const { user, nice, sys, idle, irq } = core.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + irq + idle;
  }
  return { busy, total };
}

export function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? null : stdout),
    );
  });
}

export function liveResources(options: {
  cores: number;
  memoryBytes: number;
  availableMb: () => number | null;
  images: () => string[];
}): Resources {
  return new Resources({
    ...options,
    run,
    cpuTimes,
    tartHome: process.env['TART_HOME'] ?? join(homedir(), '.tart'),
    now: Date.now,
    statfs: (path) => statfs(path),
  });
}
