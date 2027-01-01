// Settings (D06). There is no config file to write by hand: the defaults come from the
// machine, a repo is served once the App is on it and the owner turned it on (D03), and what the owner
// changes in the dashboard is saved here.

import { provider, PROVIDERS } from './pricing.ts';

export type Pool = 'linux' | 'macos';
export const POOLS: readonly Pool[] = ['linux', 'macos'];

/** Apple's licence and its hypervisor both stop at two macOS VMs per Mac. */
export const MACOS_VM_LIMIT = 2;

/**
 * How many VM network interfaces the firewall rule covers (firewall/install.sh names
 * bridge100 to bridge131; a test holds the two to the same number). macOS gives each running
 * VM the lowest free one, so a VM is behind the rule as long as there are never more VMs at
 * once than this (D21).
 */
export const FIREWALL_INTERFACES = 32;

/**
 * Interfaces left for VMs the manager does not count: an image being built of each kind,
 * the one `selftest` boots, and one of the owner's own.
 */
export const SPARE_INTERFACES = 4;

/**
 * Linux VMs have no limit of their own. This is the most there can be with every VM still
 * behind the firewall rule; memory decides the rest.
 */
export const LINUX_VM_LIMIT = FIREWALL_INTERFACES - MACOS_VM_LIMIT - SPARE_INTERFACES;

/**
 * The smallest VM of each kind minitart sets. A macOS guest has a floor of its own: Tart
 * refuses to set a macOS VM below what its image's restore image requires (`cpuCountMin`
 * and `memorySizeMin` in the image's config), which is 2 CPUs and 4 GB for Cirrus Labs'
 * macOS images, the ones `minitart image build macos` starts from. A Linux guest has no such
 * floor; 2 GB is minitart's own, below which the runner and a job's tools have no room.
 */
export const VM_MINIMUM: Record<Pool, { cpu: number; memoryMb: number }> = {
  linux: { cpu: 1, memoryMb: 2048 },
  macos: { cpu: 2, memoryMb: 4096 },
};

/** How the Usage view prices the minutes run here, and what this Mac costs (D25). */
export interface CostSettings {
  /** The providers compared, in order, each with the runner its Linux and macOS jobs are priced at. */
  compare: { provider: string; linux: string; macos: string }[];
  /** What the Mac cost, in US dollars, and the months it is written off over. Null: not given. */
  macUsd: number | null;
  lifeMonths: number;
  /** The Mac's average draw in watts, and what a kWh costs in US dollars. Null: not given. */
  watts: number | null;
  kwhUsd: number | null;
}

export interface Machine {
  cpus: number;
  memoryBytes: number;
  /** Whether it has a battery of its own, as a laptop does. Absent when not known. */
  battery?: boolean;
}

/** A kind of VM: how many may exist at once, the image each is cloned from, and its size. */
export interface PoolSettings {
  /** 0 turns the kind off. */
  max: number;
  image: string;
  /** The CPUs and the memory, in MB, each VM of the kind is set to (`tart set`). */
  cpu: number;
  memoryMb: number;
}

export interface Settings {
  linux: PoolSettings;
  macos: PoolSettings;
  /** How often GitHub is asked for queued jobs. */
  pollSeconds: number;
  /** How long a booted VM waits for a job before it is deleted. */
  idleSeconds: number;
  /** Public repos are skipped unless this is on (D05). */
  allowPublicRepos: boolean;
  /**
   * The repos this Mac serves, as `owner/name` (D03). A repo is served only when the GitHub
   * App is installed on it and it is listed here: installing the App on a whole account
   * serves nothing by itself.
   */
  repos: string[];
  cost: CostSettings;
  /** How many days of the charts' minutes are kept; null keeps them all. */
  keepChartsDays: number | null;
  /** Keep this Mac awake for as long as minitart runs, or only while jobs do (D40). */
  keepAwake: boolean;
}

const GB = 1024 ** 3;

/**
 * Defaults that fit the machine, the same size for both kinds; the owner sizes each kind for
 * its jobs. Each VM gets a fifth of the memory, between 4 and 8 GB:
 * a VM ends up using what it is given (its guest fills spare memory with cached files), so
 * what it is given is what a job costs, and 8 GB is what a standard hosted runner has.
 *
 * As many VMs may run at once as fit in three quarters of the memory, with two CPUs' worth
 * of the Mac each at least: two macOS ones, which is Apple's limit, and the rest Linux.
 * Together they want about as many CPUs as the Mac has.
 */
/** What each kind's image is called, unless the settings name another. */
export const IMAGES: Record<Pool, string> = {
  linux: 'minitart-base-linux',
  macos: 'minitart-base-macos',
};

export function defaultSettings(machine: Machine): Settings {
  const totalGb = machine.memoryBytes / GB;
  const memoryGb = clamp(Math.floor(totalGb / 5), 4, 8);
  const byMemory = Math.floor((totalGb * 0.75) / memoryGb);
  const byCpu = Math.floor(machine.cpus / 2);
  const fit = Math.max(1, Math.min(byMemory, byCpu));
  const macos = Math.min(MACOS_VM_LIMIT, fit);
  const linux = clamp(fit - macos, 1, LINUX_VM_LIMIT);
  const size = {
    // CPU is shared, not set aside: wanting a little more than there is only slows things.
    cpu: Math.min(machine.cpus, clamp(Math.round(machine.cpus / (linux + macos)), 2, 8)),
    memoryMb: memoryGb * 1024,
  };
  return {
    linux: { max: linux, image: IMAGES.linux, ...size },
    macos: { max: macos, image: IMAGES.macos, ...size },
    pollSeconds: 5,
    idleSeconds: 180,
    allowPublicRepos: false,
    repos: [],
    keepChartsDays: null,
    // A laptop that never slept would run flat on its battery.
    keepAwake: machine.battery !== true,
    cost: {
      // Each provider at what a workflow gets by default there; the owner picks others.
      compare: PROVIDERS.map((one) => ({
        provider: one.id,
        linux: one.linux[0]?.id ?? '',
        macos: one.macos[0]?.id ?? '',
      })),
      macUsd: null,
      lifeMonths: 36,
      watts: null,
      kwhUsd: null,
    },
  };
}

export class SettingsError extends Error {}

/**
 * `base` with the fields of `patch` laid over it. `patch` is untrusted (a file on disk, a
 * request body): an unknown field or a value out of range throws.
 */
export function mergeSettings(
  base: Settings,
  patch: unknown,
  machine: Machine,
  /**
   * Set for the saved file: a provider or runner the price list no longer has is dropped or
   * reset to its default, since a price list that changes must not cost the owner their
   * settings. What the dashboard sends is checked strictly.
   */
  options: { saved?: boolean } = {},
): Settings {
  const saved = options.saved ?? false;
  // A file saved before each kind had its own size has one `vm` for both: it is read once
  // more, as each kind's size, until the next save writes the kinds out.
  const input = section(patch, 'settings', [...Object.keys(base), ...(saved ? ['vm'] : [])]);
  const maxMemoryMb = Math.floor(machine.memoryBytes / 1024 ** 2);
  const oneSize = input['vm'] === undefined ? {} : section(input['vm'], 'vm', ['cpu', 'memoryMb']);
  const shared = {
    cpu:
      oneSize['cpu'] === undefined
        ? undefined
        : integer(oneSize['cpu'], 'vm.cpu', VM_MINIMUM.linux.cpu, machine.cpus),
    memoryMb:
      oneSize['memoryMb'] === undefined
        ? undefined
        : integer(oneSize['memoryMb'], 'vm.memoryMb', VM_MINIMUM.linux.memoryMb, maxMemoryMb),
  };
  /** Whether macOS VMs were raised from a one size below their floor, as the file was read. */
  let raised = false;
  const pool = (name: Pool, limit: number): PoolSettings => {
    const value =
      input[name] === undefined
        ? {}
        : section(input[name], name, ['max', 'image', 'cpu', 'memoryMb']);
    const least = VM_MINIMUM[name];
    // The one size, where the kind does not name its own. A macOS VM below its guest's floor
    // was refused by Tart all along, so the floor is what it gets.
    const old = (field: 'cpu' | 'memoryMb') => {
      const one = shared[field];
      if (one === undefined || one >= least[field]) return one;
      if (field === 'memoryMb' && value['memoryMb'] === undefined) raised = true;
      return least[field];
    };
    return {
      max: integer(given(value['max'], base[name].max), `${name}.max`, 0, limit),
      image: image(value['image'], name),
      cpu: integer(
        given(value['cpu'], given(old('cpu'), base[name].cpu)),
        `${name}.cpu`,
        least.cpu,
        machine.cpus,
      ),
      memoryMb: integer(
        given(value['memoryMb'], given(old('memoryMb'), base[name].memoryMb)),
        `${name}.memoryMb`,
        least.memoryMb,
        maxMemoryMb,
      ),
    };
  };
  /** Only the file names another image: the page cannot choose what jobs run in (D38). */
  const image = (value: unknown, kind: Pool) => {
    const named = imageName(given(value, base[kind].image), `${kind}.image`);
    if (saved || named === base[kind].image) return named;
    throw new SettingsError(`${kind}.image is chosen on the Mac, in settings.json`);
  };
  const next: Settings = {
    linux: pool('linux', LINUX_VM_LIMIT),
    macos: pool('macos', MACOS_VM_LIMIT),
    pollSeconds: integer(given(input['pollSeconds'], base.pollSeconds), 'pollSeconds', 2, 300),
    idleSeconds: integer(given(input['idleSeconds'], base.idleSeconds), 'idleSeconds', 30, 3600),
    allowPublicRepos: boolean(
      given(input['allowPublicRepos'], base.allowPublicRepos),
      'allowPublicRepos',
    ),
    repos: repoNames(given(input['repos'], base.repos), 'repos'),
    keepChartsDays: (() => {
      const days = given(input['keepChartsDays'], base.keepChartsDays);
      return days === null ? null : integer(days, 'keepChartsDays', 1, 36_500);
    })(),
    keepAwake: boolean(given(input['keepAwake'], base.keepAwake), 'keepAwake'),
    cost: input['cost'] === undefined ? base.cost : costSettings(input['cost'], base.cost, saved),
  };
  // Each value can be in range while the whole is not: the VMs run at the same time.
  const needMb = () => POOLS.reduce((sum, kind) => sum + next[kind].max * next[kind].memoryMb, 0);
  // A file with one size that macOS VMs were raised from can fit the Mac only as it was. Those
  // VMs never ran at that size (Tart refused them), so there are fewer of them, not none of
  // the owner's settings.
  if (raised) {
    while (needMb() > maxMemoryMb && next.macos.max > 0) next.macos.max--;
  }
  if (needMb() > maxMemoryMb) {
    const kinds = POOLS.filter((kind) => next[kind].max > 0).map(
      (kind) =>
        `${next[kind].max} ${KIND[kind]} ${next[kind].max === 1 ? 'VM' : 'VMs'} of ${Math.round(next[kind].memoryMb / 1024)} GB`,
    );
    throw new SettingsError(`${kinds.join(' and ')} need more memory than this Mac has`);
  }
  return next;
}

/** A field that is absent keeps its value. One that is present, even as null, is checked. */
function given(value: unknown, fallback: unknown): unknown {
  return value === undefined ? fallback : value;
}

/** An object with no field outside `known`: a misspelt setting is an error, not a no-op. */
function section(value: unknown, name: string, known: readonly string[]): Record<string, unknown> {
  const fields = record(value, name);
  for (const key of Object.keys(fields)) {
    if (!known.includes(key)) {
      throw new SettingsError(`Unknown setting: ${name === 'settings' ? key : `${name}.${key}`}`);
    }
  }
  return fields;
}

const KIND: Record<Pool, string> = { linux: 'Linux', macos: 'macOS' };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SettingsError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SettingsError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new SettingsError(`${name} must be true or false`);
  return value;
}

/** A Tart VM name. It is passed to `tart` as an argument, so it never starts with a dash. */
function imageName(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/.test(value)) {
    throw new SettingsError(`${name} must be a Tart image name`);
  }
  return value;
}

function costSettings(value: unknown, base: CostSettings, saved: boolean): CostSettings {
  const input = section(value, 'cost', ['compare', 'macUsd', 'lifeMonths', 'watts', 'kwhUsd']);
  return {
    compare: comparisons(given(input['compare'], base.compare), saved),
    macUsd: amount(given(input['macUsd'], base.macUsd), 'cost.macUsd', 100_000),
    lifeMonths: integer(given(input['lifeMonths'], base.lifeMonths), 'cost.lifeMonths', 1, 120),
    watts: amount(given(input['watts'], base.watts), 'cost.watts', 2000),
    kwhUsd: amount(given(input['kwhUsd'], base.kwhUsd), 'cost.kwhUsd', 10),
  };
}

/** Providers and runners that are in the price list, each provider once. */
function comparisons(value: unknown, saved: boolean): CostSettings['compare'] {
  if (!Array.isArray(value) || value.length > (saved ? 100 : PROVIDERS.length)) {
    throw new SettingsError('cost.compare must be a list of providers');
  }
  const seen = new Set<string>();
  return value.flatMap((entry, index) => {
    const fields = section(entry, `cost.compare[${index}]`, ['provider', 'linux', 'macos']);
    const known = provider(String(fields['provider']));
    if (!known || seen.has(known.id)) {
      // A provider since taken out of the price list is forgotten.
      if (saved) return [];
      throw new SettingsError(
        `cost.compare[${index}].provider is not a provider, or is listed twice`,
      );
    }
    seen.add(known.id);
    let linux = known.linux.find((runner) => runner.id === fields['linux']);
    let macos = known.macos.find((runner) => runner.id === fields['macos']);
    if ((!linux || !macos) && saved) {
      // A runner since renamed or taken out: the provider's default instead.
      linux ??= known.linux[0];
      macos ??= known.macos[0];
    }
    if (!linux || !macos) {
      throw new SettingsError(`cost.compare[${index}] names a runner ${known.name} does not have`);
    }
    return [{ provider: known.id, linux: linux.id, macos: macos.id }];
  });
}

/** A number from 0 to `max`, or null for not given. */
function amount(value: unknown, name: string, max: number): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new SettingsError(`${name} must be a number from 0 to ${max}, or empty`);
  }
  return value;
}

function repoNames(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new SettingsError(`${name} must be a list of repos`);
  }
  return value.map((repo) => {
    if (typeof repo !== 'string' || !/^[A-Za-z0-9_-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) {
      throw new SettingsError(`${name} holds something that is not owner/name`);
    }
    return repo;
  });
}
