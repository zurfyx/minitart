// The dashboard. It draws what /api/events sends and posts settings back; it holds no state
// of its own beyond which log is open. Everything from GitHub (job, workflow and repo names)
// is text someone else wrote, so it only ever reaches the page as text nodes.

import { areaChart, columns, h, meter, sparkline, timeline } from './charts.js';
import {
  compareProviders,
  dayLabel,
  daysCounted,
  everyDay,
  macCost,
  MONTH_DAYS,
  perMonth,
  totals,
  usd,
} from './cost.js';
import {
  diskParts,
  GB,
  headline,
  imageView,
  toDo,
  lanes,
  peakWrites,
  perSecond,
  room,
  stats,
  writing,
} from './view.js';
import { imageParts, imageTiles, otherParts } from './images.js';
import { findRepos, findViews, marked } from './find.js';

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const POOL = { linux: 'Linux', macos: 'macOS' };

/** A state is a glyph and a word, in the state's colour: never the colour alone. */
const STATES = {
  cloning: ['busy', '◌', 'Starting'],
  booting: ['busy', '◌', 'Booting'],
  waiting: ['muted', '○', 'Waiting for its job'],
  running: ['busy', '●', 'Running'],
  stopping: ['muted', '◌', 'Stopping'],
  queued: ['muted', '○', 'Queued'],
  success: ['ok', '✓', 'Passed'],
  failure: ['bad', '✕', 'Failed'],
  cancelled: ['muted', '–', 'Cancelled'],
  lost: ['bad', '✕', 'Lost'],
  watching: ['ok', '●', 'Watching'],
  off: ['muted', '○', 'Not served'],
  public: ['warn', '!', 'Public, skipped'],
  ok: ['ok', '✓', 'OK'],
  fix: ['warn', '!', 'To fix'],
  note: ['muted', '○', 'Note'],
  newer: ['busy', '↑', 'Newer version'],
  current: ['muted', '✓', 'Up to date'],
  pinned: ['muted', '·', 'Pinned'],
  own: ['muted', '·', 'Your own image'],
  unbuilt: ['muted', '○', 'Not built'],
  updating: ['busy', '◌', 'Updating'],
  updateFailed: ['warn', '!', 'Not updated'],
};

function status(key, word) {
  // `key` can be a word from GitHub (a job's conclusion): only the table's own entries count.
  const [tone, glyph, label] = Object.hasOwn(STATES, key) ? STATES[key] : ['muted', '·', key];
  return h(
    'span',
    { class: `status ${tone}` },
    h('span', { 'aria-hidden': 'true' }, glyph),
    ` ${word ?? label}`,
  );
}

function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function ago(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** A time that keeps counting between updates: `tick` rewrites every one each second. */
function clock(since) {
  return h('time', { class: 'num', 'data-since': String(since) }, duration(Date.now() - since));
}

function jobName(job, fallback) {
  const name = job?.name ?? fallback;
  // Only ever a link to GitHub, whatever the URL says.
  return job?.url?.startsWith('https://github.com/')
    ? h('a', { href: job.url, target: '_blank', rel: 'noreferrer' }, name)
    : h('span', {}, name);
}

function row(...cells) {
  return h('div', { class: 'row' }, ...cells);
}

/** A job's name, and under it where it comes from and why it waits, if it does. */
function jobCell(name, repo, workflow, pool, note, actor) {
  return h(
    'span',
    { class: 'main' },
    name,
    h(
      'span',
      { class: 'meta' },
      [repo, workflow, POOL[pool]].filter(Boolean).join(' · '),
      actor ? [' · by ', author(actor)] : null,
    ),
    note ? h('span', { class: 'note' }, note) : null,
  );
}

/** Who a job runs for: a link to them on GitHub, when the name is one GitHub would give. */
function author(login) {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(login)
    ? h(
        'a',
        {
          class: 'author',
          // A bot's page is its app's; a person's is their own.
          href: login.endsWith('[bot]')
            ? `https://github.com/apps/${login.slice(0, -'[bot]'.length)}`
            : `https://github.com/${login}`,
          target: '_blank',
          rel: 'noreferrer',
        },
        login,
      )
    : h('span', { class: 'author' }, login);
}

/** An empty state where a chart was: it is not drawn back over it when the page resizes. */
function emptyChart(id, text) {
  const root = $(id);
  root.redraw = null;
  root.replaceChildren(empty(text));
}

function empty(text) {
  return h('p', { class: 'empty' }, text);
}

const HOUR = 60 * 60_000;

/** The glyph a finished VM's bar ends in: the same as its state's. */
const GLYPHS = Object.fromEntries(
  ['success', 'failure', 'cancelled', 'lost'].map((key) => [key, [STATES[key][0], STATES[key][1]]]),
);

let state = null;
/**
 * Keeps what minitart says of itself, for drawing. Not from another version than before:
 * minitart restarted, and this page is the old one's, so it is loaded again (D36).
 */
function take(next) {
  if (state && state.version !== next.version) {
    location.reload();
    return false;
  }
  state = next;
  return true;
}
/** The newest finished job last drawn, to notice one more. */
let lastDone = '';
/** The last hour of CPU, memory and disk, read apart from the state (/api/resources). */
let resources = null;
/** The log on screen: a VM's own output, or a finished job's log from GitHub. */
let openLog = null;
let logTimer = null;

function render() {
  if (!state) return;
  const { vms, queued, done, repos, settings, health } = state;

  $('machine').textContent =
    `${state.machine.name} · ${state.machine.cpus} cores · ${Math.round(state.machine.memoryBytes / GB)} GB`;

  $('machine-name').textContent = state.machine.name;
  $('setup').hidden = state.app !== null || state.repos.length > 0;
  drawCounts();
  drawGitHubApp();
  drawGitHubFigures();
  $('drain').textContent = state.draining ? 'Resume' : 'Drain';

  const said = headline(state);
  // The headline says the most important thing; whatever else needs the owner is said here.
  const words = `${said.lead} ${said.point ?? ''}`.toLowerCase();
  const alerts = [];
  if (state.network === 'shared') {
    alerts.push('Started with --unsafe-shared-network: jobs can reach your LAN.');
  }
  if (state.blocked && !words.includes(state.blocked.toLowerCase())) {
    alerts.push(`No VM is started until this is put right. ${state.blocked}`);
  }
  if (state.githubError && !words.includes(state.githubError.toLowerCase())) {
    alerts.push(`GitHub: ${state.githubError}`);
  }
  if (state.draining && said.lead !== 'Draining.') {
    alerts.push('Draining: the jobs that are running finish, and no new one starts.');
  }
  // A runner GitHub stops giving jobs that the headline did not name (D31).
  for (const kind of state.outdated ?? []) {
    if (!words.includes(kind.why.toLowerCase())) {
      alerts.push(`${kind.why}. Run: minitart image build ${kind.pool}`);
    }
  }
  if (state.shortOfMemory && !words.includes(state.shortOfMemory.toLowerCase())) {
    alerts.push(`${state.shortOfMemory}: jobs wait until there is room.`);
  }
  $('alerts').replaceChildren(
    ...alerts.map((text) => h('p', { class: 'alert' }, status('fix', text))),
  );

  $('headline').replaceChildren(
    said.lead,
    said.point ? ' ' : '',
    said.point ? h('em', {}, said.point) : '',
  );
  const figures = stats(state);
  $('stat-running').replaceChildren(
    String(figures.running),
    figures.running ? h('small', {}, ` · ${figures.linux} Linux, ${figures.macos} macOS`) : '',
  );
  $('stat-queued').textContent = String(figures.queued);
  $('stat-today').replaceChildren(
    String(figures.today),
    figures.lost ? h('small', {}, ` · ${figures.lost} lost`) : '',
  );
  $('stat-wait').replaceChildren(
    figures.medianWaitMs === null ? '–' : duration(figures.medianWaitMs),
  );
  $('memory-room').textContent = room(state) ?? '';
  labelTile($('tile-memory'));

  drawTimeline();

  const jobs = [
    ...vms.map((vm) =>
      row(
        status(vm.status),
        jobCell(
          jobName(vm.job, vm.status === 'running' ? 'A job' : `For ${vm.repo}`),
          vm.repo,
          vm.job?.workflow,
          vm.pool,
          null,
          vm.job?.actor,
        ),
        clock(vm.jobAt ?? vm.createdAt),
        logButton({ kind: 'vm', name: vm.name, title: vm.name }),
      ),
    ),
    ...queued.map((job) =>
      row(
        status('queued'),
        jobCell(jobName(job), job.repo, job.workflow, job.pool, job.note, job.actor),
        clock(Date.parse(job.createdAt)),
      ),
    ),
    ...done.slice(0, 10).map((job) =>
      row(
        status(job.conclusion),
        jobCell(jobName(job.job), job.repo, job.job.workflow, job.pool, null, job.job.actor),
        // How long it took, as a running job shows how long it has run, and when it ended.
        h(
          'span',
          { class: 'took' },
          h('span', { class: 'num' }, duration(job.endedAt - (job.jobAt ?? job.startedAt))),
          h('span', { class: 'ended num' }, ago(state.now - job.endedAt)),
        ),
        job.job.id !== null
          ? logButton({ kind: 'job', id: job.job.id, title: `${job.job.name} · ${job.repo}` })
          : logButton({ kind: 'vm', name: job.vm, title: job.vm }),
      ),
    ),
  ];
  $('now-jobs').replaceChildren(...(jobs.length ? jobs : [empty('No job has run yet.')]));
  drawReposToday();
  // The Usage view's numbers can come before the state it also needs: drawn once both are in.
  if (costData && !costDrawn && route().view === 'usage') drawCost();

  // A job that ends shows on the first page of the Jobs view, if that is what is open.
  const newest = done[0]?.vm ?? '';
  if (newest !== lastDone) {
    lastDone = newest;
    const open = route();
    if (open.view === 'jobs' && open.page === 1) void loadJobs();
    if (open.view === 'jobs' || open.view === 'health') void loadStorage();
    if (open.view === 'usage') void loadCost();
  }

  $('repos').replaceChildren(
    ...(repos.length
      ? repos.map((repo) =>
          row(
            status(repo.state),
            h(
              'span',
              { class: 'main' },
              repo.fullName,
              repo.error ? h('span', { class: 'note' }, status('fix', repo.error)) : null,
            ),
            repo.state !== 'public'
              ? h(
                  'button',
                  { type: 'button', class: 'quiet', onclick: () => toggleServed(repo) },
                  repo.state === 'watching' ? 'Stop serving' : 'Serve',
                )
              : null,
          ),
        )
      : [empty(state.app ? 'The GitHub App is not installed on any repo yet.' : 'No repos yet.')]),
  );
  const help = $('repos-help');
  help.replaceChildren();
  if (state.app) {
    help.append(
      'A repo is served when the GitHub App is installed on it and it is turned on here. ',
      h(
        'a',
        { href: `${state.app.htmlUrl}/installations/new`, target: '_blank', rel: 'noreferrer' },
        'Add or remove repos on GitHub',
      ),
      '.',
    );
  }

  $('checks').replaceChildren(
    ...(health.length ? [] : [empty('No checks have run yet.')]),
    ...health.map((check) =>
      row(
        status(check.ok ? 'ok' : check.optional ? 'note' : 'fix', check.title),
        h(
          'span',
          { class: 'main' },
          check.detail,
          check.fix ? h('code', { class: 'fix' }, check.by ?? check.fix) : null,
        ),
      ),
    ),
  );

  drawImages();

  for (const cores of document.querySelectorAll('#settings-form .cores')) {
    cores.textContent = `this Mac’s ${state.machine.cpus}`;
  }
  // Never overwrite a field while it is being typed in, nor a change not yet saved.
  const form = $('settings-form');
  if (!form.contains(document.activeElement) && !form.dataset.dirty) fillSettings(settings);

  $('activity').replaceChildren(
    ...(state.log.length
      ? state.log
          .slice(-40)
          .reverse()
          .map((line) =>
            row(
              h('time', { class: 'muted num' }, new Date(line.at).toLocaleTimeString()),
              h('span', { class: line.level === 'warn' ? 'main warn-text' : 'main' }, line.text),
            ),
          )
      : [empty('Nothing has happened yet.')]),
  );
}

/**
 * Beside a view's name in the rail, what is worth a glance: the jobs running, the repos
 * served or that GitHub has trouble, the checks to put right.
 */
function drawCounts() {
  const running = state.vms.filter((vm) => vm.status === 'running').length;
  $('count-now').textContent = running ? `${running} running` : '';
  const troubled = state.githubError || state.repos.some((repo) => repo.error);
  const served = state.repos.filter((repo) => repo.state === 'watching').length;
  const github = $('count-github');
  github.textContent = troubled
    ? '! trouble'
    : served
      ? `${served} ${served === 1 ? 'repo' : 'repos'}`
      : '';
  github.classList.toggle('warn', Boolean(troubled));
  const undone = toDo(state);
  const health = $('count-health');
  health.textContent = undone ? `! ${undone} to do` : '';
  health.classList.toggle('warn', undone > 0);
  // The rail is behind the menu on a phone: the button says there is something in it.
  $('menu').classList.toggle('todo', undone > 0 || Boolean(troubled));
  $('menu-name').textContent = undone > 0 || troubled ? 'Views, something to do' : 'Views';
}

/** The focus given back after a live update: it leaves the page where it was scrolled to. */
const STAY = { preventScroll: true };

/** The image the dialog is open for: its label, `other`, or null. */
let openImage = null;
/** What the tiles and the dialog last showed: neither is drawn again for the same. */
let imagesShown = '';
let imageShown = '';
/** What was picked in the dialog, while it is open. */
let imageChoice = {};

function drawImages() {
  const disk = resources?.disk ?? null;
  const size = (image) => {
    const found = disk?.tart.find((entry) => entry.name === state.settings[image.pool].image);
    return found && !image.missing ? bytes(found.bytes) : null;
  };
  const images = ['macos', 'linux'].map((pool) => imageView(state, pool)).filter(Boolean);
  $('images-section').hidden = images.length === 0;
  const shown = JSON.stringify(images.map((image) => [image, size(image)]));
  if (shown !== imagesShown) {
    imagesShown = shown;
    // The tile the keyboard is on keeps the focus through a change.
    const at = [...$('images').children].indexOf(document.activeElement);
    $('images').replaceChildren(...imageTiles(images, { status, size, open: showImage }));
    if (at !== -1) /** @type {HTMLElement} */ ($('images').children[at])?.focus(STAY);
    // Health's storage names the images too, and may have been drawn before they were known.
    drawStorage();
  }
  if (openImage === null) return;
  const image = images.find((one) => one.label === openImage) ?? null;
  const said = {
    size: image && size(image),
    download: image?.bytes ? bytes(image.bytes) : null,
    free: disk ? bytes(disk.freeBytes) : null,
    choice: imageChoice,
    ask: (update) => image && void askImage(image.pool, update),
  };
  // The free space is written as it was when the dialog opened: it changes all the time.
  const now = JSON.stringify([openImage, image, said.size, said.download]);
  if (now === imageShown) return;
  imageShown = now;
  $('image-title').textContent = image?.label ?? 'Use another image';
  $('image-status').replaceChildren(image?.status ? status(...image.status) : '');
  // What was unfolded, and where the keyboard is, stay through a change.
  const parts = $('image-parts');
  const within = (what) => [...parts.querySelectorAll(what)];
  const unfolded = within('details').map((one) => /** @type {HTMLDetailsElement} */ (one).open);
  const focused = within('button, summary').indexOf(document.activeElement);
  parts.replaceChildren(...(image ? imageParts(image, said) : otherParts()));
  within('details').forEach((one, index) => one.toggleAttribute('open', unfolded[index] === true));
  if (focused !== -1) /** @type {HTMLElement} */ (within('button, summary')[focused])?.focus(STAY);
}

const imageDialog = /** @type {HTMLDialogElement} */ ($('image-dialog'));
function showImage(label) {
  openImage = label;
  imageShown = '';
  imageChoice = {};
  $('image-parts').replaceChildren();
  drawImages();
  imageDialog.showModal();
  imageDialog.scrollTop = 0;
}

/**
 * How minitart reads GitHub: how often, when it last did and how long it took, the requests
 * of the last hour (those answered "not modified" are free), and the rate limit left.
 */
function drawGitHubFigures() {
  const { poll, githubUsage: usage, githubWaitUntil: waitUntil, settings } = state;
  // Until there is an App, nothing is asked of GitHub.
  $('github-figures').hidden = !state.app;
  const time = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const took = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
  $('gh-every').textContent = `${settings.pollSeconds}s`;
  $('gh-last').replaceChildren(...(poll ? [clock(poll.at), ' ago'] : ['–']));
  $('gh-took').replaceChildren(
    waitUntil
      ? status('fix', `GitHub said to wait: until ${time(waitUntil)}`)
      : !poll
        ? 'Not yet'
        : !poll.ok
          ? status('fix', 'It failed')
          : poll.failed
            ? status('fix', `${poll.failed} of ${poll.repos} repos failed`)
            : `took ${took(poll.ms)}`,
  );
  // The last hour, or since minitart started if that is less.
  $('gh-requests-title').textContent =
    usage && usage.since > Date.now() - 59 * 60_000
      ? `Requests since ${time(usage.since)}`
      : 'Requests, the last hour';
  $('gh-requests').textContent = usage ? usage.requests.toLocaleString() : '–';
  $('gh-unchanged').textContent = usage
    ? [
        `${usage.notModified.toLocaleString()} unchanged, not counted`,
        ...(usage.failed ? [`${usage.failed.toLocaleString()} failed`] : []),
      ].join(' · ')
    : '';
  const rate = usage?.rateLimit ?? null;
  $('gh-rate').textContent = rate ? rate.remaining.toLocaleString() : '–';
  // Under a tenth left, it is worth a look: jobs stop being seen when it runs out.
  $('gh-rate').classList.toggle('warn', Boolean(rate && rate.remaining < rate.limit / 10));
  $('gh-reset').textContent = rate
    ? `of ${rate.limit.toLocaleString()}${rate.resetAt ? ` · resets ${new Date(rate.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`
    : 'Not reported yet';
  $('gh-rate-bar').replaceChildren(
    ...(rate
      ? [
          meter(
            [
              { value: rate.limit - rate.remaining, color: 'other' },
              { value: rate.remaining, color: 'free' },
            ].filter((part) => part.value > 0),
            `${(rate.limit - rate.remaining).toLocaleString()} of ${rate.limit.toLocaleString()} used`,
          ),
        ]
      : []),
  );
}

/** The GitHub view's App: which one minitart talks to GitHub as, and how it is doing. */
function drawGitHubApp() {
  const app = state.app;
  if (!app) {
    $('github-app').replaceChildren(
      empty($('setup').hidden ? 'No GitHub App.' : 'No GitHub App yet: create it above.'),
    );
    return;
  }
  const link = (href, text) =>
    h('a', { class: 'aside', href, target: '_blank', rel: 'noreferrer' }, text);
  $('github-app').replaceChildren(
    row(
      state.githubError ? status('fix', 'Trouble') : status('ok', 'Connected'),
      h(
        'span',
        { class: 'main' },
        h('span', {}, app.slug),
        h(
          'span',
          { class: 'meta' },
          state.githubError ??
            `Installed on ${state.repos.length} ${state.repos.length === 1 ? 'repo' : 'repos'}`,
        ),
      ),
      link(app.htmlUrl, 'Open on GitHub ↗'),
    ),
  );
}

/**
 * Each repo with a job today, the busiest first: how many of its jobs ended today, how many
 * failed or were lost, and how many run now. A row opens the repo's jobs of today.
 */
function drawReposToday() {
  // GitHub ignores case in names: one row a repo, under GitHub's own spelling when known.
  const today = new Map((state.today.repos ?? []).map((one) => [one.repo.toLowerCase(), one]));
  const spelled = new Map();
  for (const name of [
    ...state.settings.repos,
    ...(state.today.repos ?? []).map((one) => one.repo),
    ...state.vms.map((vm) => vm.repo),
  ]) {
    spelled.set(name.toLowerCase(), name);
  }
  const running = (key) =>
    state.vms.filter((vm) => vm.repo.toLowerCase() === key && vm.status === 'running').length;
  // A repo is here once it has a job today, ended or running; most jobs first.
  const jobs = (key) => (today.get(key)?.jobs ?? 0) + running(key);
  const names = [...spelled.keys()]
    .filter((key) => jobs(key) > 0)
    .sort((a, b) => jobs(b) - jobs(a) || a.localeCompare(b));
  $('repos-today').replaceChildren(
    ...(names.length
      ? names.map((key) => {
          const name = spelled.get(key);
          const counts = today.get(key);
          const now = running(key);
          const facts = counts
            ? [
                `${counts.jobs} ${counts.jobs === 1 ? 'job' : 'jobs'}`,
                ...(counts.failed ? [`${counts.failed} failed`] : []),
                ...(counts.lost ? [`${counts.lost} lost`] : []),
              ].join(' · ')
            : 'Its first job is running';
          return row(
            h(
              'span',
              { class: 'main' },
              h('a', { href: jobsHash({ page: 1, repo: name, result: '', jobDays: 1 }) }, name),
              h('span', { class: 'meta' }, facts),
            ),
            h('span', { class: 'muted num' }, now ? `${now} running` : ''),
          );
        })
      : [empty(state.settings.repos.length ? 'No jobs yet today.' : 'No repo is served yet.')]),
  );
}

/** Whether the pointer or the keyboard is on `root`: then it is not redrawn under them. */
function inUse(root) {
  return root.matches(':hover') || root.contains(document.activeElement);
}

let timelineDrawn = '';
let timelineAt = 0;

function drawTimeline() {
  const root = $('timeline');
  const to = state.now;
  const from = to - HOUR;
  const laneList = lanes(state, from);
  // Redrawn when a VM comes, goes or takes its job, and every ten seconds as time moves.
  const drawn = JSON.stringify(
    laneList.map((lane) => lane.items.map((item) => [item.key, item.state, item.jobAt])),
  );
  if (drawn === timelineDrawn && to - timelineAt < 10_000) return;
  if (inUse(root)) return;
  timelineDrawn = drawn;
  timelineAt = to;
  timeline(root, {
    lanes: laneList,
    from,
    to,
    glyphs: GLYPHS,
    describe: (item) => [
      `${item.repo}${item.workflow ? ` · ${item.workflow}` : ''}${item.actor ? ` · by ${item.actor}` : ''}`,
      item.name ?? (item.jobAt === null ? 'Waiting for its job' : 'A job'),
      `Starting: ${duration((item.jobAt ?? item.endAt ?? to) - item.startAt)}`,
      ...(item.jobAt !== null ? [`Job: ${duration((item.endAt ?? to) - item.jobAt)}`] : []),
      STATES[item.state]?.[2] ?? item.state,
    ],
    onPick: (item) => showLog({ ...item.log, title: `${item.name ?? item.key} · ${item.repo}` }),
  });
}

/** Megabits a second from bytes a second, as the network chart writes them. */
function mbps(bytes) {
  const value = (bytes * 8) / 1e6;
  return `${value >= 10 || value === 0 ? Math.round(value) : value.toFixed(1)} Mbit/s`;
}

/** A round top for a chart of `peak`: 1, 2 or 5 times a power of ten. */
function niceMax(peak) {
  if (!(peak > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(peak));
  return [1, 2, 5, 10].map((one) => one * power).find((one) => one >= peak) ?? 10 * power;
}

/** A disk chart's scale: the values' range with room around it, in round gigabytes. */
function diskRange(values, totalMb) {
  const known = values.filter((value) => value > 0);
  if (!known.length) return { min: 0, max: totalMb, ticks: [0, totalMb / 2, totalMb] };
  const low = Math.min(...known);
  const high = Math.max(...known);
  const pad = Math.max(8 * 1024, (high - low) * 0.5);
  const step = 4 * 1024;
  const min = Math.max(0, Math.floor((low - pad) / step) * step);
  const max = Math.min(totalMb, Math.ceil((high + pad) / step) * step);
  return { min, max, ticks: [min, (min + max) / 2, max] };
}

/** Gigabytes from megabytes, as the charts write them. */
function gb(mb) {
  const value = mb / 1024;
  return `${value >= 10 || value === 0 ? Math.round(value) : value.toFixed(1)} GB`;
}

/**
 * Fills a tile of This Mac's hour (D23): its figure now, what it is out of or minitart's
 * share, a line more where the tile has one (the disk's writes), and a sparkline of the hour.
 * The tile is a link to History, where its chart is.
 */
function tile(id, { value, of, sub, share, more, spark, label }) {
  const root = $(`tile-${id}`);
  // The space outside what it is out of, which may wrap under: a line does not start with it.
  root
    .querySelector('.tile-value')
    .replaceChildren(value, ...(of ? [' ', h('small', {}, of.trim())] : []));
  root
    .querySelector('.tile-sub')
    .replaceChildren(...(share ? [h('span', { class: 'swatch vm' })] : []), sub);
  const moreBox = root.querySelector('.tile-more');
  if (moreBox) moreBox.textContent = more ?? '';
  root.dataset.label = label;
  labelTile(root);
  const box = root.querySelector('.tile-spark');
  if (spark) sparkline(box, spark);
  else box.replaceChildren();
}

/** A tile's name for a screen reader: its figures, the room the memory leaves, where it goes. */
function labelTile(root) {
  const roomText = root.querySelector('.tile-room')?.textContent;
  const label = root.dataset.label ?? root.querySelector('.tile-name').firstChild.textContent;
  root.setAttribute('aria-label', `${label}${roomText ? `. ${roomText}` : ''}. Opens History.`);
}

function drawResources() {
  if (!resources) return;
  const points = resources.points;
  const times = points.map((point) => point.at);
  // The hour up to the newest point, as the timeline shows it, however few points there are.
  const to = points.at(-1)?.at ?? Date.now();
  // A gap is three minutes with no point: the hour kept from before a restart is a point a
  // minute, the live one a point every ten seconds.
  const span = { from: to - HOUR, to, times, gapMs: 3 * 60_000 };
  const last = points.at(-1);
  // A line needs two points: until then, the figures alone.
  const enough = points.length > 1;
  const pair = (vms, other) => [
    { values: points.map(other), color: 'other' },
    { values: points.map(vms), color: 'vm' },
  ];
  const percent = (value) => `${Math.round(value)}%`;

  const cpu = last ? last.cpuVms + last.cpuOther : null;
  tile('cpu', {
    value: cpu === null ? '–' : percent(cpu),
    sub: last ? `minitart ${percent(last.cpuVms)}` : 'Not measured yet',
    share: Boolean(last),
    label: last ? `CPU ${percent(cpu)}, minitart ${percent(last.cpuVms)}` : 'CPU, not measured yet',
    spark: enough && {
      ...span,
      series: pair(
        (point) => point.cpuVms,
        (point) => point.cpuOther,
      ),
      max: 100,
    },
  });

  const memoryGb = Math.round(resources.memoryBytes / GB);
  const memory = last ? last.memVms + last.memOther : null;
  tile('memory', {
    value: memory === null ? '–' : gb(memory),
    of: ` of ${memoryGb} GB`,
    sub: last ? `minitart ${gb(last.memVms)}` : 'Not measured yet',
    share: Boolean(last),
    label: last
      ? `Memory ${gb(memory)} of ${memoryGb} GB, minitart ${gb(last.memVms)}`
      : 'Memory, not measured yet',
    spark: enough && {
      ...span,
      series: pair(
        (point) => point.memVms,
        (point) => point.memOther,
      ),
      max: memoryGb * 1024,
    },
  });

  // Down, by who: what a job fetches is what CI waits on. Up is under it.
  const down = (point) => (point.netVmsDown ?? 0) + (point.netOtherDown ?? 0);
  const up = (point) => (point.netVmsUp ?? 0) + (point.netOtherUp ?? 0);
  const netTop = niceMax((Math.max(0, ...points.map(down)) * 8) / 1e6) * (1e6 / 8);
  tile('network', {
    value: last ? mbps(down(last)) : '–',
    of: ' down',
    sub: last ? `${mbps(up(last))} up` : 'Not measured yet',
    label: last
      ? `Network ${mbps(down(last))} down, ${mbps(up(last))} up`
      : 'Network, not measured yet',
    spark: enough && {
      ...span,
      series: pair(
        (point) => point.netVmsDown ?? 0,
        (point) => point.netOtherDown ?? 0,
      ),
      max: netTop,
    },
  });

  // Space in use on the disk VMs are on: not split by who, since a VM shares its image's
  // blocks until it writes. The VMs show as rises while they run and drops when deleted. Under
  // it, what the whole Mac writes to its disk now, not split either (D33); the line stays the
  // space's, the tile's figure, and the writes have their chart in History.
  const diskTotalMb = resources.disk ? resources.disk.totalBytes / 1024 ** 2 : null;
  const diskKnown = diskTotalMb && last?.diskUsed > 0;
  const used = points.map((point) => point.diskUsed ?? 0);
  const writes = last ? writing(last.diskWrite) : '';
  tile('disk', {
    value: diskKnown ? gb(diskTotalMb - last.diskUsed) : '–',
    of: diskKnown ? ' free' : '',
    sub: diskKnown ? `of ${gb(diskTotalMb)}` : 'Not measured yet',
    more: writes,
    label: diskKnown
      ? `Disk ${gb(diskTotalMb - last.diskUsed)} free of ${gb(diskTotalMb)}, ${writes}`
      : `Disk, not measured yet${writes ? `, ${writes}` : ''}`,
    spark: enough &&
      diskKnown && {
        ...span,
        series: [{ values: used, color: 'whole', whole: true }],
        // The hour's range, not the whole disk: a VM's few gigabytes would not show on a terabyte.
        ...diskRange(used, diskTotalMb),
      },
  });

  // How busy the GPU is: a macOS guest draws on it; a Linux one cannot use it (D29). Null
  // where it was not measured: a gap, never a zero.
  const gpuKnown = typeof last?.gpuVms === 'number';
  const gpu = gpuKnown ? last.gpuVms + last.gpuOther : null;
  tile('gpu', {
    value: gpuKnown ? percent(gpu) : '–',
    sub: gpuKnown ? `minitart ${percent(last.gpuVms)}` : 'Not measured',
    share: gpuKnown,
    label: gpuKnown ? `GPU ${percent(gpu)}, minitart ${percent(last.gpuVms)}` : 'GPU, not measured',
    spark: enough &&
      points.some((point) => typeof point.gpuVms === 'number') && {
        ...span,
        series: [
          { values: points.map((point) => point.gpuOther ?? null), color: 'other' },
          { values: points.map((point) => point.gpuVms ?? null), color: 'vm' },
        ],
        max: 100,
      },
  });

  drawStorage();
}

async function loadResources() {
  try {
    const response = await fetch('/api/resources');
    if (!response.ok) return;
    resources = await response.json();
    drawResources();
    if (state) drawImages();
  } catch {
    // The state's own connection says when minitart cannot be reached.
  }
}

function logButton(target) {
  return h('button', { type: 'button', class: 'quiet', onclick: () => showLog(target) }, 'Log');
}

async function loadLog() {
  if (!openLog) return;
  const target = openLog;
  const url = target.kind === 'vm' ? `/api/vms/${target.name}/log` : `/api/jobs/${target.id}/log`;
  const pre = $('log');
  try {
    const response = await fetch(url);
    const text = await response.text();
    if (openLog !== target) return;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
    pre.textContent = response.ok
      ? text || 'Nothing printed yet.'
      : `Could not read the log: ${text}`;
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  } catch {
    if (openLog === target) pre.textContent = 'Could not reach minitart.';
  }
}

function showLog(target) {
  openLog = target;
  $('log-title').textContent = `Log · ${target.title}`;
  $('log').textContent = 'Loading…';
  if (!logDialog.open) logDialog.showModal();
  clearInterval(logTimer);
  // A VM's log grows while it runs; a finished job's log does not.
  if (target.kind === 'vm') logTimer = setInterval(loadLog, 2000);
  void loadLog().then(() => {
    $('log').scrollTop = $('log').scrollHeight;
  });
}

const logDialog = /** @type {HTMLDialogElement} */ ($('log-dialog'));
$('log-close').addEventListener('click', () => logDialog.close());
$('image-close').addEventListener('click', () => imageDialog.close());
// Closed by its button, by Escape, or by a click outside it: one that starts and ends on
// the backdrop, so that selecting the log's text and letting go outside it closes nothing.
const outside = (dialog, event) => {
  const box = dialog.getBoundingClientRect();
  return (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  );
};
for (const dialog of [logDialog, imageDialog]) {
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = outside(dialog, event);
  });
  dialog.addEventListener('click', (event) => {
    if (pressedOutside && outside(dialog, event)) dialog.close();
    pressedOutside = false;
  });
}
imageDialog.addEventListener('close', () => {
  // The tile it was opened from may have been drawn again since: the browser has lost it then.
  const at = document.activeElement;
  if (at === document.body || imageDialog.contains(at)) {
    const tile = [...$('images').children].find(
      (one) => /** @type {HTMLElement} */ (one).dataset.image === openImage,
    );
    /** @type {HTMLElement | undefined} */ (tile)?.focus();
  }
  openImage = null;
});
logDialog.addEventListener('close', () => {
  openLog = null;
  clearInterval(logTimer);
});

async function saveSettings(patch) {
  const response = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error(await response.text());
  if (take(await response.json())) render();
  return state;
}

/** Begins the update of a kind's image, or stops it (D38). */
async function askImage(pool, update) {
  const response = await fetch('/api/image', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pool, update }),
  });
  if (!response.ok) return alert(await response.text());
  if (take(await response.json())) render();
}

async function setDraining(draining) {
  const response = await fetch('/api/drain', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ draining, by: 'dashboard' }),
  });
  if (!response.ok) return alert(await response.text());
  if (take(await response.json())) render();
}

function toggleServed(repo) {
  // Names ignore case on GitHub, so the list is matched that way too.
  const name = repo.fullName.toLowerCase();
  const served = new Set(state.settings.repos.filter((listed) => listed.toLowerCase() !== name));
  if (repo.state !== 'watching') served.add(repo.fullName);
  saveSettings({ repos: [...served].sort() }).catch((error) => alert(error.message));
}

const settingsForm = /** @type {HTMLFormElement} */ ($('settings-form'));
const saveButton = settingsForm.querySelector('button[type="submit"]');
/** The settings the form was last filled with: what a change is a change from. */
let filled = null;

/**
 * What the form changes, and only that, from what it was filled with: a save never undoes a
 * change made in another window since, and a value typed back is no change.
 */
function settingsChange() {
  if (!filled) return {};
  const value = (name) => Number(settingsForm.elements[name].value);
  const patch = {};
  for (const pool of ['linux', 'macos']) {
    const kind = {};
    if (value(pool) !== filled[pool].max) kind.max = value(pool);
    if (value(`${pool}Cpu`) !== filled[pool].cpu) kind.cpu = value(`${pool}Cpu`);
    // In whole GB: a size saved in MB that is not one shows rounded, and is no change.
    const gb = value(`${pool}Memory`);
    if (gb !== Math.round(filled[pool].memoryMb / 1024)) kind.memoryMb = gb * 1024;
    if (Object.keys(kind).length > 0) patch[pool] = kind;
  }
  if (value('poll') !== filled.pollSeconds) patch.pollSeconds = value('poll');
  if (value('idle') !== filled.idleSeconds) patch.idleSeconds = value('idle');
  const allowPublic = settingsForm.elements.public.checked;
  if (allowPublic !== filled.allowPublicRepos) patch.allowPublicRepos = allowPublic;
  const keep = settingsForm.elements.keepCharts.value;
  const keepDays = keep === '' ? null : Number(keep);
  if (keepDays !== filled.keepChartsDays) patch.keepChartsDays = keepDays;
  return patch;
}

/** Fills the Settings form with `settings`, which is then what a change is a change from. */
function fillSettings(settings) {
  const form = settingsForm;
  filled = settings;
  for (const pool of ['linux', 'macos']) {
    form.elements[pool].value = settings[pool].max;
    form.elements[`${pool}Cpu`].value = settings[pool].cpu;
    form.elements[`${pool}Cpu`].max = state.machine.cpus;
    form.elements[`${pool}Memory`].value = Math.round(settings[pool].memoryMb / 1024);
  }
  form.elements.poll.value = settings.pollSeconds;
  form.elements.idle.value = settings.idleSeconds;
  form.elements.public.checked = settings.allowPublicRepos;
  const keep = form.elements.keepCharts;
  const days = settings.keepChartsDays === null ? '' : String(settings.keepChartsDays);
  // A number of days set in the file by hand is shown as it is.
  if (![...keep.options].some((option) => option.value === days)) {
    keep.append(h('option', { value: days }, `${days} days`));
  }
  keep.value = days;
}

/** Save is offered while the form holds a change; the form is refilled once it holds none. */
function editing() {
  const changed = Object.keys(settingsChange()).length > 0;
  if (changed) settingsForm.dataset.dirty = 'yes';
  else delete settingsForm.dataset.dirty;
  saveButton.disabled = !changed;
}

settingsForm.addEventListener('input', () => {
  editing();
  $('settings-note').textContent = '';
});
settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const patch = settingsChange();
  if (Object.keys(patch).length === 0) return editing();
  // One save at a time; a second click waits for the first.
  saveButton.disabled = true;
  $('settings-note').textContent = 'Saving…';
  saveSettings(patch).then(
    (saved) => {
      // What was saved is what the form now shows, so it is no change any more.
      // The form shows what is saved now, others' changes since included.
      fillSettings(saved.settings);
      editing();
      $('settings-note').textContent = 'Saved. New VMs use it.';
    },
    (error) => {
      saveButton.disabled = false;
      $('settings-note').textContent = error.message;
    },
  );
});

// Creating the GitHub App: ask minitart for the manifest, then post it to GitHub as a form,
// which is how GitHub's manifest flow takes it.
$('create-app').addEventListener('submit', async (event) => {
  const form = /** @type {HTMLFormElement} */ (event.currentTarget);
  if (form.dataset.ready) return;
  event.preventDefault();
  const response = await fetch('/setup/manifest');
  if (!response.ok) return alert(await response.text());
  const { action, manifest } = await response.json();
  form.action = action;
  form.elements.manifest.value = manifest;
  form.dataset.ready = 'yes';
  form.submit();
});

$('drain').addEventListener('click', () => {
  if (state) void setDraining(!state.draining);
});

// Views: Now, Jobs, History and Usage, and the Mac's GitHub, Health and Settings, one at a
// time, named in the address so that a link, the back button and an installed app's reload
// all land where they were.

const VIEWS = ['now', 'jobs', 'history', 'usage', 'github', 'health', 'settings'];

/** The History view's ranges, in days. */
const HISTORY_RANGES = [1, 7, 30, 90, 365];

/** The Jobs view's ranges, in days: today, and back from it. */
const JOB_RANGES = [1, 7, 30, 90];

/** The view and, for Jobs, the page and filters, from `#jobs?page=2&repo=octo/app`. */
function route() {
  const [name, query = ''] = location.hash.replace(/^#/, '').split('?');
  // `#mac` was This Mac, before it became three views: its checks are Health's now.
  const view = name === 'mac' ? 'health' : VIEWS.includes(name) ? name : 'now';
  const params = new URLSearchParams(query);
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
  const days = Number(params.get('days'));
  return {
    view,
    page,
    repo: params.get('repo') ?? '',
    // The Jobs view's search: a job's name, workflow, repo or who ran it.
    q: (params.get('q') ?? '').slice(0, 100),
    result: params.get('result') ?? '',
    days: RANGES.includes(days) ? days : 30,
    // The Jobs view's range: a few days back, or every job kept.
    jobDays: JOB_RANGES.includes(days) ? days : 0,
    // The History view's: a day by default, and where it ends, now unless stepped back.
    historyDays: HISTORY_RANGES.includes(days) ? days : 1,
    historyEnd: Number.parseInt(params.get('end') ?? '', 10) || null,
  };
}

function jobsHash({ page, repo, result, jobDays, q = '' }) {
  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  if (repo) params.set('repo', repo);
  if (result) params.set('result', result);
  if (jobDays) params.set('days', String(jobDays));
  if (page > 1) params.set('page', String(page));
  const query = params.toString();
  return `#jobs${query ? `?${query}` : ''}`;
}

function showView() {
  const { view } = route();
  for (const main of document.querySelectorAll('main[data-view]')) {
    main.hidden = main.dataset.view !== view;
  }
  for (const link of document.querySelectorAll('nav.views a')) {
    if (link.dataset.view === view) {
      link.setAttribute('aria-current', 'page');
      $('view-name').textContent = link.querySelector('span').textContent;
    } else link.removeAttribute('aria-current');
  }
  glide();
  closeMenu();
  if (view === 'jobs') void loadJobs();
  // Jobs says what the history takes, and Health lists it.
  if (view === 'jobs' || view === 'health') void loadStorage();
  if (view === 'usage') void loadCost();
  if (view === 'history') void loadHistory();
  // Charts drawn while hidden have no width: draw them again now that they show.
  if (view === 'now') {
    timelineDrawn = '';
    if (state) drawTimeline();
    drawResources();
  }
}

/**
 * Moves the wash that marks the open view to its link. It slides there, but not the first
 * time, when there is nowhere to slide from, nor while the rail is hidden.
 */
function glide() {
  const wash = document.querySelector('.glide');
  const open = document.querySelector("nav.views a[aria-current='page']");
  if (!wash || !open || !open.offsetHeight) return;
  wash.style.height = `${open.offsetHeight}px`;
  wash.style.transform = `translateY(${open.offsetTop}px)`;
  requestAnimationFrame(() => wash.classList.add('moves'));
}
new ResizeObserver(() => glide()).observe(document.querySelector('nav.views'));

/** A phone's menu: the rail, slid in over the page. */
function openMenu() {
  document.body.classList.add('menu-open');
  $('scrim').hidden = false;
  $('menu').setAttribute('aria-expanded', 'true');
  // Only the menu can be reached while it is open, as with a dialog.
  document.querySelector('.page').inert = true;
  glide();
  document.querySelector("nav.views a[aria-current='page']")?.focus();
}

/** Closes the menu; `refocus` puts the keyboard back on the button that opened it. */
function closeMenu(refocus = false) {
  if (!document.body.classList.contains('menu-open')) return;
  document.body.classList.remove('menu-open');
  $('scrim').hidden = true;
  $('menu').setAttribute('aria-expanded', 'false');
  document.querySelector('.page').inert = false;
  // After the link's own navigation, which moves the focus to its target.
  if (refocus) setTimeout(() => $('menu').focus());
}

$('menu').addEventListener('click', openMenu);
$('scrim').addEventListener('click', () => closeMenu());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMenu(true);
});
// A view picked from the menu closes it, the view already open too, which changes no address.
for (const link of document.querySelectorAll('nav.views a')) {
  link.addEventListener('click', () => closeMenu(true));
}
// The installed app's toolbar row has a line once the page scrolls under it: the window
// scrolls, or with Chrome's title bar hidden, the page on its own.
const scrolled = () =>
  document.body.classList.toggle(
    'scrolled',
    scrollY > 0 || document.querySelector('.page').scrollTop > 0,
  );
addEventListener('scroll', scrolled, { passive: true });
document.querySelector('.page').addEventListener('scroll', scrolled, { passive: true });
// A window that grows past a phone's, a phone turned on its side, has the rail: no menu.
matchMedia('(max-width: 700px)').addEventListener('change', (event) => {
  if (!event.matches) closeMenu();
});

/** The History view's range on screen, and what was last asked for. */
let historyData = null;
let historyAsked = '';

async function loadHistory() {
  const { historyDays, historyEnd } = route();
  const params = new URLSearchParams({ days: String(historyDays) });
  if (historyEnd) params.set('end', String(historyEnd));
  const asked = params.toString();
  historyAsked = asked;
  // Another range ends where this one does, so a step back stays back.
  for (const link of document.querySelectorAll('#history-range a')) {
    link.href = historyHash(Number(link.dataset.days), historyEnd);
    if (Number(link.dataset.days) === historyDays) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  try {
    const response = await fetch(`/api/history?${asked}`);
    const body = response.ok ? await response.json() : null;
    if (historyAsked !== asked) return;
    if (!body) {
      emptyChart('history-vms', 'Could not read the history.');
      return;
    }
    historyData = body;
    drawHistory();
  } catch {
    if (historyAsked === asked) emptyChart('history-vms', 'Could not reach minitart.');
  }
}

function historyHash(days, end) {
  const params = new URLSearchParams({ days: String(days) });
  if (end) params.set('end', String(end));
  return `#history?${params}`;
}

function drawHistory() {
  const data = historyData;
  if (!data) return;
  // A step with nothing kept is left as a gap, not drawn across.
  const span = {
    from: data.from,
    to: data.to,
    dates: data.stepMs >= 24 * 60 * 60_000 ? 'days' : true,
    gapMs: data.stepMs * 1.5,
  };
  const day = (at, withYear) =>
    new Date(at).toLocaleString([], {
      day: 'numeric',
      month: 'short',
      ...(withYear ? { year: 'numeric' } : {}),
      hour: '2-digit',
      minute: '2-digit',
    });
  const minutes = Math.round(data.stepMs / 60_000);
  const date = (at) =>
    new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  // A point a day runs from a midnight to the day before the last one's.
  $('history-span').textContent =
    minutes >= 1440
      ? `${date(data.from)} to ${date(data.to - 1)} · a point a day`
      : `${day(data.from, true)} to ${day(data.to)} · a point every ${minutes >= 60 ? `${minutes / 60} h` : `${minutes} min`}`;

  // Earlier, as far back as anything is kept; later, up to now.
  const length = data.days * 24 * 60 * 60_000;
  const earlier = data.oldestAt !== null && data.from > data.oldestAt;
  // The last step holds now, so a range ending at it or after is the latest.
  const atNow = data.to >= Date.now();
  $('history-pager').replaceChildren(
    earlier
      ? h('a', { href: historyHash(data.days, data.from) }, '← Earlier')
      : h('span', { class: 'muted' }, '← Earlier'),
    atNow
      ? h('span')
      : h(
          'a',
          {
            href: historyHash(data.days, data.to + length >= Date.now() ? null : data.to + length),
          },
          'Later →',
        ),
  );

  // VMs up, by kind, from the jobs kept.
  const vmTimes = data.vms.map((step) => step.at);
  const busiest = Math.max(0, ...data.vms.map((step) => step.most));
  $('history-vms-peak').textContent = busiest ? `busiest: ${busiest} at once` : '';
  // Drawn as each step's average, so its top is the highest average, not the most at once.
  const vmTop = Math.max(1, Math.ceil(Math.max(0, ...data.vms.map((s) => s.linux + s.macos))));
  if (!data.vms.length) emptyChart('history-vms', 'Nothing kept for this range yet.');
  else
    areaChart($('history-vms'), {
      ...span,
      times: vmTimes,
      series: [
        {
          name: 'Linux',
          values: data.vms.map((step) => step.linux),
          peaks: data.vms.map((step) => step.linuxMost),
          color: 'linux',
        },
        {
          name: 'macOS',
          values: data.vms.map((step) => step.macos),
          peaks: data.vms.map((step) => step.macosMost),
          color: 'macos',
        },
      ],
      max: vmTop,
      ticks: [0, vmTop / 2, vmTop],
      format: (value) => (Number.isInteger(value) ? String(value) : value.toFixed(1)),
      height: 160,
      label: `VMs up from ${day(data.from)} to ${day(data.to)}`,
    });

  const samples = data.samples;
  const times = samples.map((one) => one.at);
  const none = !samples.length;
  const chart = (id, options) => {
    if (none) {
      emptyChart(id, 'Nothing kept for this range yet.');
      return;
    }
    areaChart($(id), { ...span, times, height: 150, ...options });
  };
  const pair = (vms, other) => [
    {
      name: 'Everything else',
      values: samples.map((one) => one[other]),
      peaks: samples.map((one) => one[`${other}Max`]),
      color: 'other',
    },
    {
      name: 'minitart VMs',
      values: samples.map((one) => one[vms]),
      peaks: samples.map((one) => one[`${vms}Max`]),
      color: 'vm',
    },
  ];
  const peakOf = (key) => Math.max(0, ...samples.map((one) => one[`${key}Max`]));
  $('history-cpu-now').textContent = none ? '' : `peak ${Math.round(peakOf('cpuVms'))}% by the VMs`;
  chart('history-cpu', {
    series: pair('cpuVms', 'cpuOther'),
    max: 100,
    ticks: [0, 50, 100],
    format: (value) => `${Math.round(value)}%`,
    label: 'CPU over the range',
  });
  const memoryGb = data.memoryBytes ? Math.round(data.memoryBytes / GB) : null;
  $('history-memory-now').textContent = none
    ? ''
    : `peak ${gb(peakOf('memVms'))} by the VMs${memoryGb ? `, of ${memoryGb} GB` : ''}`;
  chart('history-memory', {
    series: pair('memVms', 'memOther'),
    max: (memoryGb ?? 64) * 1024,
    ticks: [0, ((memoryGb ?? 64) / 2) * 1024, (memoryGb ?? 64) * 1024],
    format: gb,
    label: 'Memory over the range',
  });
  const netTop =
    niceMax((Math.max(0, ...samples.map((one) => one.netVmsDown + one.netOtherDown)) * 8) / 1e6) *
    (1e6 / 8);
  $('history-network-now').textContent = none
    ? ''
    : `peak ${mbps(peakOf('netVmsDown'))} down by the VMs`;
  chart('history-network', {
    series: pair('netVmsDown', 'netOtherDown'),
    max: netTop,
    ticks: [0, netTop / 2, netTop],
    format: mbps,
    label: 'Network down over the range',
  });
  const diskTotalMb = data.diskBytes ? data.diskBytes / 1024 ** 2 : null;
  $('history-disk-now').textContent =
    none || !diskTotalMb ? '' : `most in use ${gb(peakOf('diskUsed'))}, of ${gb(diskTotalMb)}`;
  const used = samples.map((one) => one.diskUsed);
  if (!diskTotalMb || !used.some((value) => value > 0)) {
    emptyChart('history-disk', 'Not measured for this range.');
  } else {
    chart('history-disk', {
      series: [
        {
          name: 'In use',
          values: used,
          peaks: samples.map((one) => one.diskUsedMax),
          color: 'whole',
        },
      ],
      ...diskRange(used, diskTotalMb),
      format: gb,
      label: 'Disk in use over the range',
    });
  }

  // What the whole Mac wrote to its disk, only where it was measured: minutes from before
  // minitart read it are a gap, never a 0 (D33). Its own chart: bytes a second are not space.
  const writeSamples = samples.filter((one) => typeof one.diskWrite === 'number');
  $('history-writes-now').textContent = peakWrites(samples);
  if (!writeSamples.length) {
    emptyChart('history-writes', 'Not measured for this range.');
  } else {
    // At least a megabyte a second: an idle range has a scale that reads.
    const writeTop = niceMax(Math.max(1e6, ...writeSamples.map((one) => one.diskWrite)));
    areaChart($('history-writes'), {
      ...span,
      times: writeSamples.map((one) => one.at),
      height: 150,
      series: [
        {
          name: 'Written',
          values: writeSamples.map((one) => one.diskWrite),
          peaks: writeSamples.map((one) => one.diskWriteMax),
          color: 'whole',
        },
      ],
      max: writeTop,
      ticks: [0, writeTop / 2, writeTop],
      format: perSecond,
      label: 'Disk writes over the range',
    });
  }

  // The GPU only where it was measured: minutes from before minitart read it are a gap (D29).
  const gpuSamples = samples.filter((one) => typeof one.gpuVms === 'number');
  $('history-gpu-now').textContent = gpuSamples.length
    ? `peak ${Math.round(Math.max(0, ...gpuSamples.map((one) => one.gpuVmsMax ?? 0)))}% by the VMs`
    : '';
  if (!gpuSamples.length) {
    emptyChart('history-gpu', 'Not measured for this range.');
  } else {
    areaChart($('history-gpu'), {
      ...span,
      times: gpuSamples.map((one) => one.at),
      height: 150,
      series: [
        {
          name: 'Everything else',
          values: gpuSamples.map((one) => one.gpuOther),
          peaks: gpuSamples.map((one) => one.gpuOtherMax),
          color: 'other',
        },
        {
          name: 'minitart VMs',
          values: gpuSamples.map((one) => one.gpuVms),
          peaks: gpuSamples.map((one) => one.gpuVmsMax),
          color: 'vm',
        },
      ],
      max: 100,
      ticks: [0, 50, 100],
      format: (value) => `${Math.round(value)}%`,
      label: 'GPU over the range',
    });
  }
}

/** The page of the Jobs view on screen, and what was last asked for. */
let jobPage = null;
let jobsAsked = '';

async function loadJobs() {
  const wanted = route();
  const params = new URLSearchParams({ page: String(wanted.page) });
  if (wanted.repo) params.set('repo', wanted.repo);
  if (wanted.result) params.set('result', wanted.result);
  if (wanted.jobDays) params.set('days', String(wanted.jobDays));
  if (wanted.q.trim()) params.set('q', wanted.q.trim());
  const asked = params.toString();
  jobsAsked = asked;
  try {
    const response = await fetch(`/api/jobs?${asked}`);
    // Each await is a moment for a newer ask to start: only the newest is drawn.
    const body = response.ok ? await response.json() : await response.text();
    if (jobsAsked !== asked) return;
    if (!response.ok) {
      $('job-rows').replaceChildren(empty(`Could not read the jobs: ${body}`));
      return;
    }
    // A page past the end (an old link, or jobs gone a year on) becomes the last one.
    if (body.total > 0 && wanted.page > body.pages) {
      location.replace(jobsHash({ ...wanted, page: body.pages }));
      return;
    }
    jobPage = body;
    drawJobs(wanted);
  } catch {
    if (jobsAsked === asked) $('job-rows').replaceChildren(empty('Could not reach minitart.'));
  }
}

function dateTime(at) {
  return new Date(at).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function drawJobs(wanted) {
  const form = /** @type {HTMLFormElement} */ ($('job-filters'));
  const repoSelect = /** @type {HTMLSelectElement} */ (form.elements.namedItem('repo'));
  repoSelect.replaceChildren(
    h('option', { value: '' }, 'Every repo'),
    ...jobPage.repos.map((name) => h('option', { value: name }, name)),
  );
  // A repo asked for that has no job kept yet is still shown as the one picked.
  if (wanted.repo && !jobPage.repos.includes(wanted.repo)) {
    repoSelect.append(h('option', { value: wanted.repo }, wanted.repo));
  }
  repoSelect.value = wanted.repo;
  // Not while it is being typed in: the address follows the field, not the other way.
  const search = /** @type {HTMLInputElement} */ (form.elements.namedItem('q'));
  // While it is typed in, it holds what was typed; but an address it did not write (Back, a
  // link) is what it shows.
  if (document.activeElement !== search || wanted.q !== searchWrote) search.value = wanted.q;
  const resultSelect = /** @type {HTMLSelectElement} */ (form.elements.namedItem('result'));
  // Each result with how many of the repo's jobs ended that way, whichever result is shown.
  const counts = jobPage.results ?? {};
  for (const option of resultSelect.options) {
    option.dataset['label'] ??= option.text;
    const n = option.value
      ? (counts[option.value] ?? 0)
      : Object.values(counts).reduce((sum, one) => sum + one, 0);
    option.text = `${option.dataset['label']} · ${n.toLocaleString()}`;
  }
  resultSelect.value = wanted.result;
  /** @type {HTMLSelectElement} */ (form.elements.namedItem('days')).value = wanted.jobDays
    ? String(wanted.jobDays)
    : '';
  const first = (jobPage.page - 1) * jobPage.per + 1;
  const last = Math.min(jobPage.total, jobPage.page * jobPage.per);
  $('jobs-count').textContent =
    jobPage.total === 0 ? '' : `${first}–${last} of ${jobPage.total.toLocaleString()}`;

  $('job-rows').replaceChildren(
    ...(jobPage.jobs.length
      ? jobPage.jobs.map((job) => {
          const waited =
            job.jobAt !== undefined && job.queuedAt !== undefined
              ? `waited ${duration(job.jobAt - job.queuedAt)}`
              : null;
          const took = `took ${duration(job.endedAt - (job.jobAt ?? job.startedAt))}`;
          return row(
            status(job.conclusion),
            jobCell(jobName(job.job), job.repo, job.job.workflow, job.pool, null, job.job.actor),
            h('span', { class: 'muted num times' }, [waited, took].filter(Boolean).join(' · ')),
            h(
              'time',
              { class: 'muted num', datetime: new Date(job.endedAt).toISOString() },
              dateTime(job.endedAt),
            ),
            job.job.id !== null
              ? logButton({ kind: 'job', id: job.job.id, title: `${job.job.name} · ${job.repo}` })
              : logButton({ kind: 'vm', name: job.vm, title: job.vm }),
          );
        })
      : [
          empty(
            wanted.repo || wanted.result || wanted.jobDays || wanted.q
              ? 'No job matches.'
              : 'No job has run yet.',
          ),
        ]),
  );

  const link = (page, text, rel) =>
    page < 1 || page > jobPage.pages
      ? h('span', { class: 'muted' }, text)
      : h('a', { href: jobsHash({ ...wanted, page }), rel }, text);
  $('pager').replaceChildren(
    ...(jobPage.pages > 1
      ? [
          link(jobPage.page - 1, '← Newer', 'prev'),
          h(
            'span',
            { class: 'muted num' },
            `Page ${jobPage.page} of ${jobPage.pages.toLocaleString()}`,
          ),
          link(jobPage.page + 1, 'Older →', 'next'),
        ]
      : []),
  );
}

/** The Jobs view's address for what its filters hold now. */
function filtersHash(form) {
  const value = (name) => /** @type {HTMLInputElement} */ (form.elements.namedItem(name)).value;
  return jobsHash({
    page: 1,
    repo: value('repo'),
    result: value('result'),
    jobDays: Number(value('days')) || 0,
    q: value('q'),
  });
}

$('job-filters').addEventListener('change', (event) => {
  // The search writes the address as it is typed; its change, when it loses the focus (as
  // the view is left), must not write it again.
  if (event.target.name === 'q' || route().view !== 'jobs') return;
  location.hash = filtersHash(event.currentTarget);
});
// The search, as it is typed: a moment after the last key, and in place, so each letter is
// not a step back. Not once the Jobs view has been left meanwhile.
let typing = null;
/** What the search last wrote to the address. */
let searchWrote = '';
$('job-filters').addEventListener('input', (event) => {
  if (event.target.name !== 'q') return;
  clearTimeout(typing);
  const form = event.currentTarget;
  typing = setTimeout(() => {
    if (route().view !== 'jobs') return;
    searchWrote = event.target.value.trim();
    location.replace(filtersHash(form));
  }, 250);
});
$('job-filters').addEventListener('submit', (event) => event.preventDefault());

/** The history's and the logs' size, from /api/storage. */
let storage = null;

async function loadStorage() {
  try {
    const response = await fetch('/api/storage');
    if (!response.ok) return;
    storage = await response.json();
    drawStorage();
  } catch {
    // The state's own connection says when minitart cannot be reached.
  }
}

/** Bytes as the page writes them: KB under a megabyte, MB under a gigabyte, then GB. */
function bytes(value) {
  if (value === 0) return 'none';
  if (value < 1024 ** 2) return `${Math.max(1, Math.round(value / 1024))} KB`;
  if (value < GB) return `${(value / 1024 ** 2).toFixed(value < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(value / GB).toFixed(value < 10 * GB ? 1 : 0)} GB`;
}

/** The charts' minutes kept, and for how long. */
function chartsKept(history) {
  const minutes = history.samples ?? 0;
  const since = history.samplesOldestAt
    ? ` since ${new Date(history.samplesOldestAt).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`
    : '';
  const days = state?.settings.keepChartsDays ?? null;
  return `${minutes.toLocaleString()} ${minutes === 1 ? 'minute' : 'minutes'} of charts${since}, kept ${days === null ? 'forever' : `${days} days`}`;
}

function drawStorage() {
  const history = storage?.history ?? null;
  const since = history?.oldestAt
    ? ` since ${new Date(history.oldestAt).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`
    : '';
  const count = history
    ? `${history.entries.toLocaleString()} ${history.entries === 1 ? 'job' : 'jobs'}${since}`
    : '';
  $('history-summary').textContent = history
    ? `${count}${history.bytes === null ? '' : ` · ${bytes(history.bytes)} on disk`} · each kept ${storage.keepDays} days`
    : '';

  const disk = resources?.disk ?? null;
  $('storage-free').textContent = disk
    ? `${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)}`
    : '';
  const kept =
    (history?.bytes ?? 0) +
    (storage?.logs?.bytes ?? 0) +
    (storage?.own ?? []).reduce((sum, log) => sum + log.bytes, 0);
  const { linux, macos } = state?.settings ?? {};
  const parts =
    disk && linux && macos ? diskParts(disk, { linux: linux.image, macos: macos.image }, kept) : [];
  $('storage-disk').replaceChildren(
    ...(parts.length
      ? [
          meter(parts, parts.map((part) => `${part.name} ${bytes(part.value)}`).join(', ')),
          h(
            'p',
            { class: 'legend' },
            parts.map((part) =>
              h(
                'span',
                { class: 'legend-item' },
                h('span', { class: `swatch ${part.color}`, 'aria-hidden': 'true' }),
                `${part.name} `,
                h('b', { class: 'num' }, bytes(part.value)),
              ),
            ),
          ),
        ]
      : []),
  );
  const line = (name, detail, size) =>
    row(
      h('span', { class: 'main' }, name, h('span', { class: 'meta' }, detail)),
      h('span', { class: 'num' }, size),
    );
  const lines = [];
  if (history) {
    lines.push(
      line(
        'History',
        `${count}, each kept ${storage.keepDays} days; ${chartsKept(history)} · ~/.minitart/history.db`,
        history.bytes === null ? 'in memory' : bytes(history.bytes),
      ),
    );
  }
  if (storage?.logs) {
    lines.push(
      line(
        'VM logs',
        storage.logs.files
          ? `The newest ${storage.logs.files} VMs’ output, of at most ${storage.logs.kept} · ~/.minitart/logs`
          : `None yet: the output of the newest ${storage.logs.kept} VMs · ~/.minitart/logs`,
        bytes(storage.logs.bytes),
      ),
    );
  }
  for (const log of storage?.own ?? []) {
    lines.push(
      line(
        'minitart’s own log',
        `What the Activity list shows, as it happened, kept whole · ${log.path.replace(/^\/Users\/[^/]+/, '~')}`,
        bytes(log.bytes),
      ),
    );
  }
  // The images first: they are what takes the space.
  lines.unshift(
    // macOS before Linux, as in Settings; the downloads after.
    ...(disk?.tart ?? [])
      .toSorted((a, b) => b.name.localeCompare(a.name))
      .map((entry) => {
        const pool = ['macos', 'linux'].find((one) => state?.settings[one].image === entry.name);
        const image = pool ? imageView(state, pool) : null;
        return line(
          pool ? `${POOL[pool]} image` : entry.name,
          pool
            ? [image?.title, `what ${POOL[pool]} jobs start from`].filter(Boolean).join(' · ')
            : 'What the images were built from · ~/.tart/cache',
          bytes(entry.bytes),
        );
      }),
  );
  $('storage').replaceChildren(...(lines.length ? lines : [empty('Not measured yet.')]));
}

// The Usage view (D25): the minutes run here, and for reference what they are listed at
// elsewhere, and what this Mac costs.

const RANGES = [7, 30, 90, 365];
/** The days, usage and prices on screen, and what was last asked for. */
let costData = null;
/** Whether the view has been drawn with the state it needs: until then, the state draws it. */
let costDrawn = false;
/** Changes to the providers compared, saved one after another so none undoes another. */
let costSaving = Promise.resolve();
let costAsked = '';

async function loadCost() {
  const { days } = route();
  const asked = String(days);
  costAsked = asked;
  try {
    const response = await fetch(`/api/usage?days=${days}`);
    const body = response.ok ? await response.json() : null;
    if (costAsked !== asked || body === null) return;
    costData = body;
    drawCost();
  } catch {
    // The state's own connection says when minitart cannot be reached.
  }
}

function drawCost() {
  if (!costData || !state) return;
  costDrawn = true;
  const { days, dates, usage, oldestDay, prices } = costData;
  const cost = state.settings.cost;
  for (const link of document.querySelectorAll('#cost-range a')) {
    if (Number(link.dataset.days) === days) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const counted = daysCounted(dates, oldestDay);
  const sum = totals(usage);
  const minutes = sum.linux.minutes + sum.macos.minutes;
  $('cost-summary').textContent =
    counted < days
      ? `The last ${days} days; minitart has its history for ${counted} of them, and a month is worked out from those.`
      : `The last ${days} days.`;
  $('cost-minutes').textContent = minutes.toLocaleString();
  $('cost-split').textContent =
    `${sum.linux.minutes.toLocaleString()} Linux · ${sum.macos.minutes.toLocaleString()} macOS`;
  $('cost-jobs').textContent = (sum.linux.jobs + sum.macos.jobs).toLocaleString();
  const vmHours = (sum.linux.vmMinutes + sum.macos.vmMinutes) / 60;
  $('cost-vm').replaceChildren(
    vmHours < 10 ? vmHours.toFixed(1) : Math.round(vmHours).toLocaleString(),
    h('small', {}, ' h'),
  );

  // The providers shown are the ones in `compare`, each at the runners picked for it.
  const entryOf = (provider) => cost.compare.find((entry) => entry.provider === provider.id);
  const shown = prices.providers.filter((provider) => entryOf(provider));
  const rows = compareProviders(sum, prices.providers, cost.compare);
  const ownMonth = macCost(cost, MONTH_DAYS);
  $('cost-own').textContent = ownMonth.usd === null ? '–' : usd(ownMonth.usd);
  $('cost-own-split').textContent =
    ownMonth.usd === null
      ? 'Its price and power, below'
      : [
          ownMonth.mac === null ? null : `${usd(ownMonth.mac)} the Mac`,
          ownMonth.power === null ? null : `${usd(ownMonth.power)} power`,
        ]
          .filter(Boolean)
          .join(' · ');

  if (!inUse($('minutes-chart'))) {
    columns($('minutes-chart'), {
      days: everyDay(usage, dates).map((day) => ({
        label: dayLabel(day.day),
        values: { linux: day.linux, macos: day.macos },
      })),
      series: [
        { key: 'linux', name: 'Linux', color: 'linux' },
        { key: 'macos', name: 'macOS', color: 'macos' },
      ],
      format: (value) => `${Math.round(value).toLocaleString()} min`,
      height: 180,
      label: `Minutes run a day over the last ${days} days`,
    });
  }

  // Drawn again after each change: the menu that had the keyboard gets it back.
  const focused = /** @type {HTMLElement | null} */ (document.activeElement)?.dataset?.key;
  /** Saves the runners picked, one change after another, each from what is saved. */
  const saveCompare = (change) => {
    // Whatever goes wrong is said, the page goes back to what is saved, and the next change
    // is still saved.
    costSaving = costSaving
      .then(() => saveSettings({ cost: { compare: change(state.settings.cost.compare) } }))
      .then(drawCost, (error) => {
        alert(error.message);
        drawCost();
      })
      .catch((error) => alert(error.message));
  };

  // The Providers menu: a box each, in the price list's order. Unticked, a provider is not in
  // the table or its notes.
  $('provider-count').textContent = `${shown.length} of ${prices.providers.length}`;
  $('provider-list').replaceChildren(
    ...prices.providers.map((provider) => {
      const box = h('input', {
        type: 'checkbox',
        checked: Boolean(entryOf(provider)),
        'data-key': `show ${provider.id}`,
      });
      // What the box shows is what is asked for, whatever was saved before.
      box.addEventListener('change', () => {
        const wanted = box.checked;
        saveCompare((current) => {
          const others = current.filter((entry) => entry.provider !== provider.id);
          const kept = current.find((entry) => entry.provider === provider.id);
          if (!wanted) return others;
          return [
            ...others,
            kept ?? {
              provider: provider.id,
              linux: provider.linux[0].id,
              macos: provider.macos[0].id,
            },
          ];
        });
      });
      return h('label', {}, box, provider.name);
    }),
  );

  $('compare').replaceChildren(
    ...(shown.length ? [] : [empty('No provider is shown. Pick some under Providers.')]),
    ...shown.map((provider) => {
      const on = entryOf(provider);
      const row = rows.find((one) => one.provider.id === provider.id);
      const runner = (kind) => {
        const select = h(
          'select',
          {
            'aria-label': `${provider.name} runner for ${POOL[kind]} jobs`,
            'data-key': `runner ${provider.id} ${kind}`,
          },
          ...provider[kind].map((one) =>
            h(
              'option',
              { value: one.id, selected: on[kind] === one.id },
              `${one.name} · $${one.usd}/min`,
            ),
          ),
        );
        select.addEventListener('change', () =>
          saveCompare((current) =>
            current.map((entry) =>
              entry.provider === provider.id ? { ...entry, [kind]: select.value } : entry,
            ),
          ),
        );
        return select;
      };
      const monthly = row ? perMonth(row.usd, counted) : null;
      return h(
        'div',
        { class: 'row' },
        h(
          'span',
          { class: 'provider' },
          h('a', { href: provider.source, target: '_blank', rel: 'noreferrer' }, provider.name),
        ),
        h('span', { class: 'runners' }, runner('linux'), runner('macos')),
        h(
          'span',
          { class: 'num price' },
          row ? h('b', {}, usd(row.usd)) : null,
          row
            ? h(
                'span',
                { class: 'meta' },
                `${usd(row.linuxUsd)} Linux · ${usd(row.macosUsd)} macOS`,
              )
            : null,
        ),
        h(
          'span',
          { class: 'num price' },
          row ? h('b', {}, `${usd(monthly)} a month`) : null,
          row ? h('span', { class: 'meta' }, 'at this range’s pace') : null,
        ),
      );
    }),
  );
  if (focused) {
    for (const element of document.querySelectorAll(
      '#compare [data-key], #provider-list [data-key]',
    )) {
      if (/** @type {HTMLElement} */ (element).dataset.key === focused) {
        /** @type {HTMLElement} */ (element).focus();
      }
    }
  }
  $('compare-notes').replaceChildren(
    ...(shown.length
      ? [
          h(
            'p',
            {},
            `For reference only: what each provider lists for these minutes, as published on ${prices.checked}. ` +
              'Not a quote. Free minutes, plans and discounts are not counted, and runners differ in speed, ' +
              'so the same job can take more or fewer minutes elsewhere. Each job is counted from when its ' +
              'runner took it, rounded up to a whole minute.',
          ),
          ...shown.map((provider) => h('p', {}, h('b', {}, `${provider.name}: `), provider.note)),
        ]
      : []),
  );

  const form = /** @type {HTMLFormElement} */ ($('own'));
  if (!form.contains(document.activeElement) && !form.dataset.dirty) {
    for (const name of ['macUsd', 'lifeMonths', 'watts', 'kwhUsd']) {
      form.elements.namedItem(name).value = cost[name] === null ? '' : String(cost[name]);
    }
  }
}

// The Providers menu closes as a menu does: Escape, or a click anywhere else.
const providerMenu = /** @type {HTMLDetailsElement} */ ($('provider-menu'));
document.addEventListener('click', (event) => {
  if (providerMenu.open && !providerMenu.contains(/** @type {Node} */ (event.target))) {
    providerMenu.open = false;
  }
});
providerMenu.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && providerMenu.open) {
    providerMenu.open = false;
    providerMenu.querySelector('summary')?.focus();
  }
});
// And when the keyboard leaves it.
providerMenu.addEventListener('focusout', (event) => {
  const next = /** @type {Node | null} */ (event.relatedTarget);
  if (providerMenu.open && next && !providerMenu.contains(next)) providerMenu.open = false;
});

const ownForm = /** @type {HTMLFormElement} */ ($('own'));
ownForm.addEventListener('input', () => {
  ownForm.dataset.dirty = 'yes';
  $('own-note').textContent = '';
});
ownForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = (name) => {
    const text = ownForm.elements.namedItem(name).value.trim();
    return text === '' ? null : Number(text);
  };
  const patch = {
    macUsd: value('macUsd'),
    lifeMonths: value('lifeMonths') ?? 36,
    watts: value('watts'),
    kwhUsd: value('kwhUsd'),
  };
  saveSettings({ cost: patch }).then(
    () => {
      delete ownForm.dataset.dirty;
      $('own-note').textContent = 'Saved.';
      drawCost();
    },
    (error) => {
      $('own-note').textContent = error.message;
    },
  );
});

window.addEventListener('hashchange', showView);

function tick() {
  for (const time of document.querySelectorAll('time[data-since]')) {
    time.textContent = duration(Date.now() - Number(time.dataset.since));
  }
}
setInterval(tick, 1000);

// The search (⌘K, docs/design.md): the views and repos found here (find.js), and the jobs
// asked of the server, from the whole history. One at a time is picked: the keys move it,
// Enter opens it, and so does a click.

const finder = /** @type {HTMLDialogElement} */ ($('find'));
const findInput = /** @type {HTMLInputElement} */ ($('find-input'));
const onMac = /Mac|iPhone|iPad/.test(navigator.platform);
for (const key of document.querySelectorAll('.find-key')) key.textContent = onMac ? '⌘K' : 'Ctrl K';
for (const id of ['find-open', 'find-row', 'find-icon']) {
  $(id).setAttribute('aria-keyshortcuts', onMac ? 'Meta+K' : 'Control+K');
}

/** What is offered, in order, each with what opening it does; and which is picked. */
let found = [];
let picked = 0;
/** The jobs the server found for a search, the newest few, and how many in all. */
let foundJobs = { q: '', jobs: [], total: 0, failed: false };
/** The search the list was last drawn for: while it is the same, the pick stays put. */
let drawnFor = null;
let findTimer = null;
const MOST_JOBS = 5;

function openFind() {
  closeMenu();
  if (finder.open) {
    findInput.select();
    return;
  }
  findInput.value = '';
  foundJobs = { q: '', jobs: [], total: 0, failed: false };
  drawnFor = null;
  drawFound();
  finder.showModal();
  findInput.focus();
}

/** Closes the search, then does what was picked, if anything: over a log, the log goes too. */
function closeFind(then) {
  if (finder.open) finder.close();
  if (then) for (const dialog of [logDialog, imageDialog]) if (dialog.open) dialog.close();
  then?.();
}

/** A name, the part that matches the search in bold. */
function hit(text, query) {
  return marked(text, query).map((part) => (part.hit ? h('mark', {}, part.text) : part.text));
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function drawFound() {
  const query = findInput.value;
  const q = query.trim();
  const was = drawnFor === q ? found[picked]?.key : undefined;
  drawnFor = q;
  found = [];
  const option = (key, lead, name, sub, meta, run) => {
    const index = found.length;
    const element = h(
      'div',
      {
        class: 'find-item',
        role: 'option',
        id: `find-${index}`,
        onclick: () => closeFind(run),
      },
      lead,
      h('span', { class: 'find-name' }, name, sub ? h('span', { class: 'find-sub' }, sub) : ''),
      meta ? h('span', { class: 'find-meta' }, meta) : '',
    );
    // The pointer picks what it is over, as the keys do; only when it moves, so a list drawn
    // under a still pointer does not take the pick from the keys.
    element.addEventListener('pointermove', () => pick(index, false));
    found.push({ key, element, run });
    return element;
  };
  const group = (title, items) =>
    items.length
      ? [
          h(
            'div',
            { role: 'group', 'aria-label': title },
            h('p', { class: 'find-group', 'aria-hidden': 'true' }, title),
            ...items,
          ),
        ]
      : [];

  const repoNames = [
    ...(state?.repos ?? []).map((repo) => repo.fullName),
    ...(state?.today.repos ?? []).map((one) => one.repo),
  ];
  const repos = findRepos(repoNames, q).map((name) =>
    option(`repo ${name}`, icon('github'), hit(name, q), '', 'Its jobs', () => {
      location.hash = jobsHash({ page: 1, repo: name, result: '', jobDays: 0 });
    }),
  );

  const jobs =
    q && foundJobs.q === q
      ? foundJobs.jobs.map((job) => {
          // A conclusion is GitHub's word: only the table's own entries are looked up.
          const [tone, glyph, word] = Object.hasOwn(STATES, job.conclusion)
            ? STATES[job.conclusion]
            : ['muted', '·', job.conclusion];
          return option(
            `job ${job.vm} ${job.endedAt}`,
            h(
              'span',
              { class: `find-glyph status ${tone}` },
              h('span', { 'aria-hidden': 'true' }, glyph),
              h('span', { class: 'sr-only' }, `${word}: `),
            ),
            hit(job.job.name, q),
            [' ', ...hit(job.repo, q), ` · ${job.job.workflow}`],
            dateTime(job.endedAt),
            () =>
              showLog(
                job.job.id !== null
                  ? { kind: 'job', id: job.job.id, title: `${job.job.name} · ${job.repo}` }
                  : { kind: 'vm', name: job.vm, title: job.vm },
              ),
          );
        })
      : [];
  if (q && foundJobs.q === q && foundJobs.total > foundJobs.jobs.length) {
    jobs.push(
      option(
        'every',
        icon('jobs'),
        `Every job matching “${q}”`,
        '',
        foundJobs.total.toLocaleString(),
        () => {
          location.hash = jobsHash({ page: 1, repo: '', result: '', jobDays: 0, q });
        },
      ),
    );
  }

  const views = findViews(q).map((one) =>
    option(`view ${one.view}`, icon(one.view), hit(one.name, q), [' ', one.about], '', () => {
      location.hash = `#${one.view}`;
    }),
  );

  const searching = q && foundJobs.q !== q;
  const failed = q && foundJobs.q === q && foundJobs.failed;
  const groups = [
    ...group('Repos', repos),
    ...(failed ? [empty('Could not search the jobs.')] : group('Jobs', jobs)),
    ...group('Views', views),
  ];
  $('find-list').replaceChildren(
    ...(groups.length
      ? groups
      : [empty(searching ? 'Looking through the jobs…' : `Nothing matches “${q}”.`)]),
  );
  // Said once the jobs are in, for a screen reader: how many, or that there are none.
  if (!searching) {
    $('find-status').textContent = [
      found.length ? `${found.length} found` : q && !failed ? `Nothing matches “${q}”` : '',
      failed ? 'Could not search the jobs' : '',
    ]
      .filter(Boolean)
      .join('. ');
  }
  // What was picked stays picked while the search is the same: the jobs come in after.
  const keep = was === undefined ? -1 : found.findIndex((one) => one.key === was);
  pick(keep < 0 ? 0 : keep);
}

/** Picks the `index`th offered: marked, read out, and scrolled to if `scroll`. */
function pick(index, scroll = true) {
  if (!found.length) {
    findInput.removeAttribute('aria-activedescendant');
    return;
  }
  picked = (index + found.length) % found.length;
  found.forEach((one, i) => one.element.setAttribute('aria-selected', String(i === picked)));
  const element = found[picked].element;
  findInput.setAttribute('aria-activedescendant', element.id);
  if (scroll) element.scrollIntoView({ block: 'nearest' });
}

findInput.addEventListener('input', () => {
  drawFound();
  // The jobs, a moment after the last key: only the newest search is drawn.
  clearTimeout(findTimer);
  const q = findInput.value.trim().slice(0, 100);
  if (!q) return;
  findTimer = setTimeout(async () => {
    const fail = () => {
      if (findInput.value.trim() !== q) return;
      foundJobs = { q, jobs: [], total: 0, failed: true };
      drawFound();
    };
    try {
      const params = new URLSearchParams({ page: '1', per: String(MOST_JOBS), q });
      const response = await fetch(`/api/jobs?${params}`);
      if (!response.ok) return fail();
      const body = await response.json();
      if (findInput.value.trim() !== q) return;
      foundJobs = { q, jobs: body.jobs, total: body.total, failed: false };
      drawFound();
    } catch {
      // Not reachable: the views and repos are still offered, and it says so of the jobs.
      fail();
    }
  }, 150);
});

findInput.addEventListener('keydown', (event) => {
  // A key that finishes a word in an input method is the method's, not the search's.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    // Closes at once: the field's own Escape would only empty it.
    event.preventDefault();
    closeFind();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    pick(picked + (event.key === 'ArrowDown' ? 1 : -1));
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const one = found[picked];
    if (one) closeFind(one.run);
  }
});

// A click on the page around it closes it: one that starts and ends there, so that
// selecting the search's text and letting go outside closes nothing. As the log does.
let findPressedOutside = false;
const outsideFind = (event) => {
  const box = finder.getBoundingClientRect();
  return (
    event.clientX < box.left ||
    event.clientX > box.right ||
    event.clientY < box.top ||
    event.clientY > box.bottom
  );
};
finder.addEventListener('pointerdown', (event) => {
  findPressedOutside = outsideFind(event);
});
finder.addEventListener('click', (event) => {
  if (findPressedOutside && outsideFind(event)) closeFind();
  findPressedOutside = false;
});
$('find-cancel').addEventListener('click', () => closeFind());
$('find-open').addEventListener('click', openFind);
$('find-icon').addEventListener('click', openFind);
$('find-row').addEventListener('click', openFind);

// With Chrome's title bar hidden, Chrome paints the corners behind the window's buttons and
// its own in the app's theme colour. While a dialog dims the page, they are dimmed with it:
// the page's colour under the dialog's backdrop, worked out from the styles, as no colour is
// named here (docs/design.md).
const themeColors = [...document.querySelectorAll('meta[name="theme-color"]')].map((meta) => ({
  meta,
  content: meta.getAttribute('content'),
}));
function dimTitlebar() {
  // Only a dialog that leaves the dimmed page in sight: the search on a phone fills the window.
  const open = [finder, logDialog, imageDialog].filter(
    (dialog) => dialog.open && dialog.getBoundingClientRect().width < innerWidth - 1,
  );
  if (!open.length || !matchMedia('(display-mode: window-controls-overlay)').matches) {
    for (const one of themeColors) one.meta.setAttribute('content', one.content);
    return;
  }
  // The page's colour, and each open dialog's backdrop over it in turn, painted on a pixel
  // and read back: whatever form the styles give the colours in.
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!pixel) return;
  pixel.fillStyle = getComputedStyle(document.documentElement).backgroundColor;
  pixel.fillRect(0, 0, 1, 1);
  for (const dialog of open) {
    pixel.fillStyle = getComputedStyle(dialog, '::backdrop').backgroundColor;
    pixel.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
  for (const one of themeColors) one.meta.setAttribute('content', `rgb(${r}, ${g}, ${b})`);
}
for (const dialog of [finder, logDialog, imageDialog]) {
  new MutationObserver(dimTitlebar).observe(dialog, {
    attributes: true,
    attributeFilter: ['open'],
  });
}

// Back and forward, in the installed app's row: the views are in the address, so these are
// the history's. Where the browser says there is nowhere to go, the button is greyed.
// Greyed by aria-disabled, not disabled: a button the keyboard is on stays where it is.
const goable = (id) => $(id).getAttribute('aria-disabled') !== 'true';
$('go-back').addEventListener('click', () => goable('go-back') && history.back());
$('go-forward').addEventListener('click', () => goable('go-forward') && history.forward());
function drawArrows() {
  const nav = /** @type {any} */ (globalThis).navigation;
  if (!nav || !('canGoBack' in nav)) return;
  $('go-back').setAttribute('aria-disabled', String(!nav.canGoBack));
  $('go-forward').setAttribute('aria-disabled', String(!nav.canGoForward));
}
/** @type {any} */ (globalThis).navigation?.addEventListener('currententrychange', drawArrows);
drawArrows();
document.addEventListener('keydown', (event) => {
  // K where it is on the keyboard, whatever the layout types there; ⌘K and not ⌘⇧K.
  const k = event.code === 'KeyK' || event.key.toLowerCase() === 'k';
  if (!k || event.shiftKey || event.altKey || !(onMac ? event.metaKey : event.ctrlKey)) return;
  event.preventDefault();
  if (finder.open) closeFind();
  else openFind();
});

function connect() {
  // In the rail, and in a phone's bar.
  const live = (key, word) => {
    for (const place of document.querySelectorAll('.live'))
      place.replaceChildren(status(key, word));
  };
  const events = new EventSource('/api/events');
  events.onmessage = (event) => {
    if (!take(JSON.parse(event.data))) return;
    live('watching', 'Live');
    render();
  };
  events.onerror = () => {
    // EventSource reconnects by itself; say so meanwhile.
    live('fix', 'Reconnecting');
  };
}
connect();
showView();
void loadResources();
setInterval(() => void loadResources(), 10_000);
