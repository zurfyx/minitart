// What the dashboard says, worked out from the state alone: no page, no clock of its own.
// Kept apart from drawing so that it can be tested (view.test.mjs).

const POOL = { linux: 'Linux', macos: 'macOS' };

/** How long something took, or has gone on. */
export function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** How long ago something was. */
export function ago(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function lowerFirst(text) {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The one sentence at the top: what needs the owner, most important first (docs/design.md).
 * Nothing can start; a runner GitHub stops giving jobs; jobs wait, and why; all is flowing;
 * idle. A resource is named only as
 * the reason a job waits. `{ lead, point }`: `point` is the part to look at, if any.
 */
export function headline(state) {
  if (state.blocked) return { lead: 'No job can start.', point: state.blocked };
  if (state.githubError) return { lead: 'minitart cannot read GitHub.', point: state.githubError };
  if (!state.app && state.repos.length === 0) {
    return { lead: 'Not connected to GitHub yet.', point: 'Create the GitHub App below.' };
  }
  // A runner GitHub stops giving jobs within a week, or already has (D31). An older
  // minitart sends no `outdated`.
  const outdated = state.outdated ?? [];
  if (outdated.length) {
    const first = outdated[0];
    const kinds = outdated.filter((kind) => kind.past === first.past);
    const names = kinds.map((kind) => POOL[kind.pool]).join(' and ');
    const runners = kinds.length === 1 ? 'runner' : 'runners';
    return {
      lead: first.past
        ? `GitHub gives the ${names} ${runners} no jobs.`
        : `The ${names} ${runners} ${kinds.length === 1 ? 'is' : 'are'} out of date.`,
      // Each reason once: two images built together say the same.
      point: `${[...new Set(kinds.map((kind) => kind.why))].join('; ')}. Run: ${kinds.map((kind) => `minitart image build ${kind.pool}`).join(' and ')}`,
    };
  }
  const running = state.vms.filter((vm) => vm.status === 'running').length;
  if (state.draining && state.restartsAs) {
    // Homebrew put another minitart in place of this one, which ends for it (D36).
    return {
      lead: 'Draining.',
      point: running
        ? `${running} running ${running === 1 ? 'job finishes' : 'jobs finish'}, then minitart restarts as ${state.restartsAs}.`
        : `minitart is about to restart as ${state.restartsAs}.`,
    };
  }
  if (state.draining) {
    return {
      lead: 'Draining.',
      point: running
        ? `${running} running ${running === 1 ? 'job finishes' : 'jobs finish'}; no new one starts.`
        : 'Nothing is running: it is safe to restart.',
    };
  }
  const stuck = state.queued.filter((job) => job.note);
  if (stuck.length) {
    // The reason most of them share speaks for all.
    const reasons = new Map();
    for (const job of stuck) reasons.set(job.note, (reasons.get(job.note) ?? 0) + 1);
    const reason = [...reasons].sort((a, b) => b[1] - a[1])[0][0];
    return {
      lead: running ? `${running} running.` : 'Nothing running.',
      point: `${stuck.length} waiting: ${lowerFirst(reason).replace(/\.$/, '')}.`,
    };
  }
  // A queued job with nothing against it has a VM on its way: the job and the VM are one.
  const coming = state.queued.length;
  if (running || coming) {
    const parts = [];
    if (running) parts.push(`${running} running`);
    if (coming) parts.push(`${coming} starting`);
    return { lead: `${parts.join(', ')}.`, point: null };
  }
  // Counted by minitart, by the Mac's clock: the page is sent only the newest jobs.
  const today = state.today.finished;
  return {
    lead: 'Idle.',
    point: today ? `${today} ${today === 1 ? 'job' : 'jobs'} today.` : null,
  };
}

/** How many of the checks need the owner: a note does not. */
export function toDo(state) {
  return state.health.filter((check) => !check.ok && !check.optional).length;
}

/** The figures beside the headline. */
export function stats(state) {
  const running = state.vms.filter((vm) => vm.status === 'running');
  return {
    running: running.length,
    linux: running.filter((vm) => vm.pool === 'linux').length,
    macos: running.filter((vm) => vm.pool === 'macos').length,
    queued: state.queued.length,
    // Every job that ended today, and the ones the Mac lost (their VM ended first): what
    // minitart did, not how the code fared. An older minitart sends no `lost`.
    today: state.today.finished,
    lost: state.today.lost ?? 0,
    medianWaitMs: state.today.medianWaitMs,
  };
}

/**
 * How many more VMs of each kind could start now, for the memory tile: as many as the memory
 * to spare holds at the kind's size (D22), and no more than the kind's free slots. "Room for
 * 2 Linux or 1 macOS": the kinds share the memory, so it is one or the other. A kind with no
 * slot free (no image, or a runner GitHub no longer gives jobs) is left out, since memory is
 * not what holds it back, and with none free there is nothing to say. `null` too while no VM
 * may start (blocked, draining), and when the memory is not known (macOS could not be asked,
 * or a minitart from before it was sent).
 */
export function room(state) {
  // While no VM may start at all, memory is not what decides.
  if (!state.room || state.blocked || state.draining) return null;
  const counts = [];
  for (const pool of ['linux', 'macos']) {
    const vms = state.vms.filter((vm) => vm.pool === pool);
    // A queued job with nothing against it has a VM on its way: one that has no job yet, or
    // one the next round starts, which takes a slot as good as one running.
    const coming = state.queued.filter((job) => job.pool === pool && !job.note).length;
    const idle = vms.filter((vm) => vm.job === null && vm.status !== 'stopping').length;
    const used = vms.length + Math.max(0, coming - idle);
    // A kind with no image to clone, or whose runner GitHub no longer gives jobs, has no slot
    // to start a useful VM in: rebuilding is what it waits for, not memory.
    const stopped = (state.outdated ?? []).some((kind) => kind.pool === pool && kind.past);
    // A macOS image that is updated has one of the two VMs macOS allows (D38).
    const update = pool === 'macos' ? state.built?.macos?.update?.phase : undefined;
    const max = Math.min(
      state.settings[pool].max,
      update && update !== 'downloading' ? 1 : Number.POSITIVE_INFINITY,
    );
    const free = !state.images?.[pool] || stopped ? 0 : max - used;
    if (free > 0) counts.push([POOL[pool], Math.min(free, state.room[pool])]);
  }
  if (counts.length === 0) return null;
  if (counts.every(([, count]) => count === 0)) return 'No room for another VM';
  const some = counts.filter(([, count]) => count > 0).map(([kind, count]) => `${count} ${kind}`);
  const none = counts.filter(([, count]) => count === 0).map(([kind]) => `, no ${kind}`);
  return `Room for ${some.join(' or ')}${none.join('')}`;
}

/** What a reference is to a build: the image of a registry it names, and which version. */
function source(from) {
  const at = from.indexOf('@');
  if (at !== -1) return { name: from.slice(0, at), tag: null, digest: from.slice(at + 1) };
  if (!from.includes('/')) return { name: from, tag: null, digest: null };
  const [, name, tag] = /^(.*?)(?::([^:/]+))?$/.exec(from) ?? [];
  return { name, tag: tag ?? 'latest', digest: null };
}

/** What an image is known by in a tile's one line: the first of these its build found. */
const KNOWN = { docker: 'Docker', python3: 'Python', gcc: 'gcc', gh: 'gh', node: 'Node' };

/** Where an image's update is: in a word or two for its tile, and in its dialog. */
function updating({ phase, percent }) {
  if (phase === 'downloading' && typeof percent === 'number') {
    return { short: `Updating, ${percent}%`, text: `Downloading, ${percent}%`, percent };
  }
  const text = {
    downloading: 'Looking for what to download',
    waiting: 'Waiting for room for its VM',
    building: 'Installing in a VM of its own',
    checking: 'Checking that a job can start from it',
  }[phase];
  return { short: 'Updating', text: text ?? 'Updating', percent: null };
}

/**
 * A kind's image, for Images in Settings: what it is, whether its registry has a newer version,
 * and the command that updates it. `status` is a key of app.js's states and its word. What
 * the build did not record is left out, never guessed. `null` from a minitart that sends none.
 */
export function imageView(state, pool) {
  const image = state.built?.[pool];
  if (!image) return null;
  const { from, latest, about } = image;
  const tools = image.tools ?? [];
  const missing = state.images?.[pool] === false;
  const mac = pool === 'macos';
  const xcode = about.xcode ?? (tools.includes('xcodebuild') ? 'Xcode' : null);
  const { name, tag, digest } = from === null ? {} : source(from);
  const own = from !== null && tag === null && digest === null;
  const newer = !missing && latest?.newer === true;
  const update = image.update ?? null;
  const running = update?.phase ? updating(update) : null;
  const status = running
    ? ['updating', running.short]
    : update?.failed
      ? ['updateFailed']
      : missing
        ? ['unbuilt']
        : newer
          ? ['newer']
          : own
            ? ['own']
            : digest
              ? ['pinned', 'Pinned to one version']
              : tag && tag !== 'latest'
                ? ['pinned', `Pinned to ${tag}`]
                : latest
                  ? ['current']
                  : null;
  return {
    pool,
    label: `minitart-${pool}`,
    missing,
    title: missing
      ? POOL[pool]
      : mac
        ? (xcode ?? about.system ?? 'macOS')
        : (about.system ?? 'Linux'),
    has: missing
      ? []
      : mac
        ? [
            xcode ? about.system : null,
            about.simulator ? `${about.simulator} simulator` : null,
          ].filter(Boolean)
        : Object.keys(KNOWN)
            .filter((tool) => tools.includes(tool))
            .slice(0, 3)
            .map((tool) => KNOWN[tool]),
    status,
    update: running ?? (update?.failed ? { failed: update.failed } : null),
    newer,
    bytes: newer ? latest.bytes : null,
    own,
    fixed: digest !== null && digest !== undefined,
    from,
    // An Xcode of Cirrus Labs' is chosen by its image's tag.
    xcode:
      mac && name && /^ghcr\.io\/cirruslabs\/macos-[a-z-]+-xcode$/.test(name)
        ? {
            image: name,
            // Cirrus Labs' tag for Xcode 27.0 is `27`.
            version:
              tag && tag !== 'latest'
                ? tag
                : (about.xcode?.slice(6).replace(/^(\d+)\.0$/, '$1') ?? null),
            stays: tag !== 'latest',
          }
        : null,
    tools:
      image.tools === null
        ? 'Not recorded: the next build records them'
        : tools.length
          ? tools.join(', ')
          : 'None of the tools minitart looks for',
    builtAt: image.builtAt,
    command: `minitart image build ${pool}`,
  };
}

/**
 * The disk as one bar: each kind's image, what minitart keeps, everything else, and what is
 * free. The downloads the images were built from are not a part of it: they share their space
 * with the images, so counting both would show more than is there.
 */
export function diskParts(disk, names, keptBytes) {
  const size = (name) => disk.tart.find((entry) => entry.name === name)?.bytes ?? 0;
  const used = disk.totalBytes - disk.freeBytes;
  const parts = [
    { name: 'macOS image', value: size(names.macos), color: 'macos' },
    { name: 'Linux image', value: size(names.linux), color: 'linux' },
    { name: 'History and logs', value: keptBytes, color: 'kept' },
  ];
  const known = parts.reduce((sum, part) => sum + part.value, 0);
  return [
    ...parts,
    { name: 'Everything else', value: Math.max(0, used - known), color: 'other' },
    { name: 'Free', value: disk.freeBytes, color: 'free' },
  ].filter((part) => part.value > 0);
}

/**
 * The timeline's lanes: one per slot of each kind, macOS first, and as many more as VMs
 * that overlapped need (the limit was higher then). Each VM of the window goes in the first
 * lane of its kind that was free when it was cloned.
 */
export function lanes(state, from) {
  const items = [
    ...state.done
      .filter((job) => job.endedAt > from)
      .map((job) => ({
        key: job.vm,
        pool: job.pool,
        repo: job.repo,
        name: job.job.name,
        workflow: job.job.workflow,
        actor: job.job.actor ?? null,
        startAt: job.startedAt,
        // An entry older than 0.1.8 does not say when its job began: all of it was the job.
        jobAt: job.jobAt ?? job.startedAt,
        endAt: job.endedAt,
        state: job.conclusion,
        log: job.job.id !== null ? { kind: 'job', id: job.job.id } : { kind: 'vm', name: job.vm },
      })),
    ...state.vms.map((vm) => ({
      key: vm.name,
      pool: vm.pool,
      repo: vm.repo,
      name: vm.job?.name ?? null,
      workflow: vm.job?.workflow ?? '',
      actor: vm.job?.actor ?? null,
      startAt: vm.createdAt,
      jobAt: vm.jobAt,
      endAt: null,
      state: vm.status,
      log: { kind: 'vm', name: vm.name },
    })),
  ].sort((a, b) => a.startAt - b.startAt);

  const result = [];
  for (const pool of ['macos', 'linux']) {
    const rows = [];
    const ends = [];
    for (const item of items.filter((one) => one.pool === pool)) {
      let index = ends.findIndex((end) => end !== null && end <= item.startAt);
      if (index < 0) {
        index = rows.length;
        rows.push([]);
        ends.push(null);
      }
      rows[index].push(item);
      ends[index] = item.endAt;
    }
    const count = Math.max(state.settings[pool].max, rows.length);
    for (let index = 0; index < count; index++) {
      result.push({ name: `${POOL[pool]} ${index + 1}`, pool, items: rows[index] ?? [] });
    }
  }
  return result;
}

/** Labels along a time axis of `minutes`: every 15, or every 30 where they would crowd. */
export function timeTicks(minutes, width) {
  const step = width < 440 ? 30 : 15;
  const ticks = [];
  for (let ago = minutes; ago >= 0; ago -= step) {
    ticks.push({ ago, label: ago === 0 ? 'now' : `${ago} min ago` });
  }
  return ticks;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** The gaps a dated axis can have between its ticks, smallest first. */
const DATE_STEPS = [
  { ms: HOUR_MS, unit: 'hour', every: 1 },
  { ms: 3 * HOUR_MS, unit: 'hour', every: 3 },
  { ms: 6 * HOUR_MS, unit: 'hour', every: 6 },
  { ms: 12 * HOUR_MS, unit: 'hour', every: 12 },
  { ms: DAY_MS, unit: 'day', every: 1 },
  { ms: 2 * DAY_MS, unit: 'day', every: 2 },
  { ms: 7 * DAY_MS, unit: 'day', every: 7 },
  { ms: 14 * DAY_MS, unit: 'day', every: 14 },
  { ms: 31 * DAY_MS, unit: 'month', every: 1 },
  { ms: 92 * DAY_MS, unit: 'month', every: 3 },
  { ms: 183 * DAY_MS, unit: 'month', every: 6 },
  { ms: 366 * DAY_MS, unit: 'month', every: 12 },
];

/**
 * Ticks for a time axis from `from` to `to`, by the calendar of the page: whole hours, days
 * or months, as many as `width` has room for. Each is `{ at, label }`.
 */
export function dateTicks(from, to, width) {
  // A label is at most "Nov 22" or "08:00 AM" wide: one every 70 pixels leaves room.
  const most = Math.max(2, Math.floor(width / 70));
  const step = DATE_STEPS.find((one) => (to - from) / one.ms <= most) ?? DATE_STEPS.at(-1);
  const first = new Date(from);
  if (step.unit === 'hour') {
    first.setMinutes(0, 0, 0);
    first.setHours(Math.ceil(first.getHours() / step.every) * step.every);
  } else {
    first.setHours(0, 0, 0, 0);
    // Months by the calendar's quarters and halves: Jan, Apr, Jul, Oct.
    if (step.unit === 'month') {
      first.setDate(1);
      first.setMonth(Math.ceil(first.getMonth() / step.every) * step.every);
    }
  }
  const ticks = [];
  for (const at = new Date(first); at.getTime() <= to;) {
    if (at.getTime() >= from) {
      const label =
        step.unit === 'hour'
          ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : step.unit === 'day'
            ? at.toLocaleDateString([], { day: 'numeric', month: 'short' })
            : at.toLocaleDateString([], {
                month: 'short',
                // The year where it begins, and on the first so there is always one.
                ...(at.getMonth() === 0 || ticks.length === 0 ? { year: 'numeric' } : {}),
              });
      ticks.push({ at: at.getTime(), label });
    }
    if (step.unit === 'hour') at.setHours(at.getHours() + step.every);
    else if (step.unit === 'day') {
      // Midnight again: where clocks change at midnight, a day can begin at 1:00.
      at.setDate(at.getDate() + step.every);
      at.setHours(0, 0, 0, 0);
    } else at.setMonth(at.getMonth() + step.every);
  }
  return ticks;
}

export const GB = 1024 ** 3;

/**
 * Bytes a second to or from a disk, in decimal units as Activity Monitor writes them: KB/s
 * under a megabyte, a decimal under ten.
 */
export function perSecond(bytes) {
  // Under half a kilobyte reads as none; a unit is picked by the figure as it is rounded, so
  // 999.6 KB/s is 1.0 MB/s, not 1000 KB/s.
  if (!(bytes >= 500)) return '0 MB/s';
  if (Math.round(bytes / 1e3) < 1000) return `${Math.round(bytes / 1e3)} KB/s`;
  const [value, unit] = bytes >= 999.5e6 ? [bytes / 1e9, 'GB/s'] : [bytes / 1e6, 'MB/s'];
  return `${value >= 9.95 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/** What the Mac writes to its disk now, for the disk tile (D33): the whole Mac's, not split. */
export function writing(bytes) {
  return typeof bytes === 'number' ? `writing ${perSecond(bytes)}` : 'writes not measured';
}

/**
 * The disk writes chart's heading: the most written in any minute of the range, of the steps
 * that measured it. Empty when none did: the chart says not measured.
 */
export function peakWrites(samples) {
  const peaks = samples.map((one) => one.diskWriteMax).filter((value) => typeof value === 'number');
  return peaks.length ? `peak ${perSecond(Math.max(...peaks))} by the whole Mac` : '';
}
