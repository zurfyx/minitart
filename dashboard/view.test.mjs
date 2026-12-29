import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  dateTicks,
  headline,
  toDo,
  diskParts,
  imageView,
  lanes,
  peakWrites,
  perSecond,
  room,
  stats,
  timeTicks,
  writing,
} from './view.js';

const NOW = new Date(2026, 10, 19, 15, 0).getTime();
const MIN = 60_000;

function state(overrides = {}) {
  return {
    now: NOW,
    app: { slug: 'minitart', htmlUrl: 'https://github.com/apps/minitart' },
    repos: [{ fullName: 'octo/app', state: 'watching' }],
    vms: [],
    images: { linux: true, macos: true },
    queued: [],
    done: [],
    blocked: null,
    githubError: null,
    draining: false,
    settings: { linux: { max: 2 }, macos: { max: 1 } },
    today: { passed: 0, finished: 0, medianWaitMs: null },
    ...overrides,
  };
}

const vm = (status, extra = {}) => ({
  name: `minitart-linux-00000${status.length}`,
  repo: 'octo/app',
  pool: 'linux',
  status,
  createdAt: NOW - 5 * MIN,
  since: NOW - 4 * MIN,
  jobAt: status === 'running' ? NOW - 4 * MIN : null,
  job: status === 'running' ? { id: 1, name: 'test', workflow: 'CI', url: '' } : null,
  ...extra,
});
const queued = (note) => ({
  id: 9,
  repo: 'octo/app',
  name: 'e2e',
  pool: 'linux',
  note,
  createdAt: '',
});

test('the headline says what needs the owner, most important first', () => {
  const two = [vm('running'), vm('running', { name: 'minitart-linux-0000ff' })];
  const waiting = [queued('Every Linux slot is in use (2 of 2)')];
  // Each condition, alone and then beaten by the one above it.
  assert.deepEqual(headline(state()), { lead: 'Idle.', point: null });
  assert.deepEqual(headline(state({ vms: two })), { lead: '2 running.', point: null });
  assert.deepEqual(headline(state({ vms: two, queued: waiting })), {
    lead: '2 running.',
    point: '1 waiting: every Linux slot is in use (2 of 2).',
  });
  assert.equal(headline(state({ vms: two, queued: waiting, draining: true })).lead, 'Draining.');
  assert.equal(
    headline(state({ queued: waiting, githubError: 'Bad credentials' })).point,
    'Bad credentials',
  );
  assert.deepEqual(
    headline(
      state({ queued: waiting, githubError: 'x', blocked: 'The firewall rule is not installed' }),
    ),
    { lead: 'No job can start.', point: 'The firewall rule is not installed' },
  );
});

test('CPU is never the headline: a resource is named only as why a job waits', () => {
  const short = queued('This Mac has 3 GB of memory to spare and a macOS VM needs 8 GB');
  const said = headline(state({ vms: [vm('running')], queued: [short, { ...short, id: 10 }] }));
  assert.equal(
    said.point,
    '2 waiting: this Mac has 3 GB of memory to spare and a macOS VM needs 8 GB.',
  );
  for (const words of Object.values(headline(state({ vms: [vm('running')] })))) {
    assert.doesNotMatch(words ?? '', /CPU|%/);
  }
});

test('room: how many more VMs of each kind could start, by memory and by free slots', () => {
  // Two Linux slots and one macOS slot, all free.
  assert.equal(room(state({ room: { linux: 2, macos: 1 } })), 'Room for 2 Linux or 1 macOS');
  assert.equal(room(state({ room: { linux: 2, macos: 0 } })), 'Room for 2 Linux, no macOS');
  // A macOS image that is updated has one of the slots, once its download is done.
  const updated = (phase) =>
    room(
      state({
        room: { linux: 2, macos: 1 },
        vms: [vm('running', { pool: 'macos' })],
        settings: { linux: { max: 2 }, macos: { max: 2 } },
        built: { macos: { update: { phase, percent: null } } },
      }),
    );
  assert.equal(updated('downloading'), 'Room for 2 Linux or 1 macOS');
  assert.equal(updated('building'), 'Room for 2 Linux');
  // Not looked for yet: nothing is promised.
  assert.equal(room(state({ room: { linux: 2, macos: 1 }, images: null })), null);
  assert.equal(room(state({ room: { linux: 0, macos: 1 } })), 'Room for 1 macOS, no Linux');
  assert.equal(room(state({ room: { linux: 0, macos: 0 } })), 'No room for another VM');
  // The memory holds more than there are slots: the slots are the most.
  assert.equal(room(state({ room: { linux: 9, macos: 5 } })), 'Room for 2 Linux or 1 macOS');
  // A kind with no slot free is left out: memory is not what holds it back.
  const busy = [vm('running'), vm('waiting', { name: 'minitart-linux-0000ff' })];
  assert.equal(room(state({ vms: busy, room: { linux: 3, macos: 1 } })), 'Room for 1 macOS');
  assert.equal(room(state({ vms: busy, room: { linux: 3, macos: 0 } })), 'No room for another VM');
  const turnedOff = { linux: { max: 2 }, macos: { max: 0 } };
  assert.equal(
    room(state({ room: { linux: 1, macos: 3 }, settings: turnedOff })),
    'Room for 1 Linux',
  );
  // Every slot in use, or both kinds off: nothing to say about memory.
  const full = [...busy, { ...vm('running'), name: 'minitart-macos-000001', pool: 'macos' }];
  assert.equal(room(state({ vms: full, room: { linux: 3, macos: 1 } })), null);
  // A job a VM is on its way for takes its slot: one the next round starts, or one an idle
  // VM already waits for, counted once.
  const next = { ...queued(null), pool: 'macos' };
  assert.equal(room(state({ room: { linux: 2, macos: 1 }, queued: [next] })), 'Room for 2 Linux');
  // Counted once: a Linux VM with no job yet is the VM on its way for the Linux job queued.
  assert.equal(
    room(state({ room: { linux: 2, macos: 1 }, queued: [queued(null)], vms: [vm('waiting')] })),
    'Room for 1 Linux or 1 macOS',
  );
  // A job that waits for memory is not on its way.
  const short = { ...queued('This Mac has 3 GB of memory to spare'), pool: 'macos' };
  assert.equal(
    room(state({ room: { linux: 2, macos: 0 }, queued: [short] })),
    'Room for 2 Linux, no macOS',
  );
  // A kind with no image cannot start a VM; while none may start, nothing is said.
  const noMac = { linux: true, macos: false };
  assert.equal(room(state({ room: { linux: 2, macos: 1 }, images: noMac })), 'Room for 2 Linux');
  assert.equal(room(state({ room: { linux: 2, macos: 1 }, draining: true })), null);
  // A kind whose runner GitHub no longer gives jobs waits for a rebuild, not for memory.
  const refused = [{ pool: 'macos', past: true, why: 'GitHub refuses runner 2.337.0 as too old' }];
  assert.equal(
    room(state({ room: { linux: 2, macos: 1 }, outdated: refused })),
    'Room for 2 Linux',
  );
  const soon = [
    { pool: 'macos', past: false, why: 'GitHub stops giving runner 2.337.0 jobs on 24 Nov' },
  ];
  assert.equal(
    room(state({ room: { linux: 2, macos: 1 }, outdated: soon })),
    'Room for 2 Linux or 1 macOS',
  );
  assert.equal(room(state({ room: { linux: 2, macos: 1 }, blocked: 'Firewall' })), null);
  // Not known: macOS could not be asked, or an older minitart sent no figure.
  assert.equal(room(state({ room: null })), null);
  assert.equal(room(state()), null);
});

test('a job whose VM is on its way is starting, not waiting', () => {
  assert.deepEqual(headline(state({ vms: [vm('booting')], queued: [queued(null)] })), {
    lead: '1 starting.',
    point: null,
  });
});

test('idle says how many jobs ran today, as minitart counted them', () => {
  const today = (finished) => ({ passed: finished, finished, medianWaitMs: null });
  assert.deepEqual(headline(state({ today: today(1) })), { lead: 'Idle.', point: '1 job today.' });
  assert.deepEqual(headline(state({ today: today(640) })), {
    lead: 'Idle.',
    point: '640 jobs today.',
  });
});

test('stats: running counts VMs with a job; today’s figures are minitart’s own', () => {
  const figures = stats(
    state({
      vms: [vm('running'), vm('booting')],
      today: { passed: 3, finished: 5, lost: 1, medianWaitMs: 30_000 },
    }),
  );
  assert.deepEqual(figures, {
    running: 1,
    linux: 1,
    macos: 0,
    queued: 0,
    today: 5,
    lost: 1,
    medianWaitMs: 30_000,
  });
  // An older minitart sends no `lost`: every job counts as run.
  const older = stats(state({ today: { passed: 3, finished: 4, medianWaitMs: null } }));
  assert.deepEqual([older.today, older.lost], [4, 0]);
});

test('lanes: one per slot, a VM in the first lane of its kind free when it was cloned', () => {
  const entry = (vmName, pool, start, end) => ({
    vm: vmName,
    repo: 'octo/app',
    pool,
    job: { id: null, name: vmName, workflow: 'CI', url: '' },
    conclusion: 'success',
    startedAt: NOW - start * MIN,
    jobAt: NOW - (start - 1) * MIN,
    endedAt: NOW - end * MIN,
  });
  const result = lanes(
    state({
      done: [
        entry('a', 'linux', 50, 40),
        entry('b', 'linux', 45, 30),
        entry('c', 'linux', 35, 20), // a's lane is free again
        entry('old', 'linux', 90, 70), // ended before the window
        // An entry from before 0.1.8 says nothing of when its job began.
        { ...entry('m', 'macos', 30, 10), jobAt: undefined },
      ],
      vms: [vm('running', { name: 'live' })],
    }),
    NOW - 60 * MIN,
  );
  assert.deepEqual(
    result.map((lane) => [lane.name, lane.items.map((item) => item.key)]),
    [
      ['macOS 1', ['m']],
      ['Linux 1', ['a', 'c', 'live']],
      ['Linux 2', ['b']],
    ],
  );
  assert.equal(result[0].items[0].jobAt, result[0].items[0].startAt);
});

test('lanes: more than the slots now, when more VMs ran at once under an older limit', () => {
  const at = (name) => ({ ...vm('running'), name, createdAt: NOW - MIN });
  const result = lanes(state({ vms: [at('a'), at('b'), at('c')] }), NOW - 60 * MIN);
  assert.deepEqual(
    result.map((lane) => lane.name),
    ['macOS 1', 'Linux 1', 'Linux 2', 'Linux 3'],
  );
});

test('time labels thin out on a narrow chart', () => {
  assert.deepEqual(
    timeTicks(60, 800).map((tick) => tick.ago),
    [60, 45, 30, 15, 0],
  );
  assert.deepEqual(
    timeTicks(60, 300).map((tick) => tick.label),
    ['60 min ago', '30 min ago', 'now'],
  );
});

// The menu bar app says the same sentence (D26): both are held to these cases.
test('the headline, as the dashboard and the menu bar app both say it', async () => {
  const { readFile } = await import('node:fs/promises');
  const { URL } = await import('node:url');
  const cases = JSON.parse(
    await readFile(new URL('../test/headline-cases.json', import.meta.url), 'utf8'),
  );
  for (const one of cases) {
    assert.deepEqual(headline({ now: NOW, done: [], ...one.state }), one.headline, one.case);
    if (one.toDo !== undefined) assert.equal(toDo(one.state), one.toDo, one.case);
  }
});

test('a dated axis: whole hours for a day, days for a week, months for a year', () => {
  const at = (y, m, d, h = 0) => new Date(y, m, d, h).getTime();
  const day = dateTicks(at(2026, 10, 21, 8, 10), at(2026, 10, 22, 8, 10), 900);
  assert.ok(
    day.every((tick) => new Date(tick.at).getMinutes() === 0),
    'on the hour',
  );
  assert.ok(day.length >= 4 && day.length <= 10);
  const week = dateTicks(at(2026, 10, 15), at(2026, 10, 22), 900);
  assert.ok(
    week.every((tick) => new Date(tick.at).getHours() === 0),
    'at midnight',
  );
  const year = dateTicks(at(2025, 10, 22), at(2026, 10, 22), 900);
  assert.ok(
    year.every((tick) => new Date(tick.at).getDate() === 1),
    'on the first of a month',
  );
  assert.ok(year.every((tick) => tick.at >= at(2025, 10, 22) && tick.at <= at(2026, 10, 22)));
  // A narrow year: quarters of the calendar, and a year on the first so one always shows.
  const narrow = dateTicks(at(2026, 1, 3), at(2027, 1, 3), 400);
  assert.deepEqual(
    narrow.map((tick) => new Date(tick.at).getMonth()),
    [3, 6, 9, 0],
  );
  assert.match(narrow[0].label, /2026/);
  assert.match(narrow[3].label, /2027/);
});

const XCODE = 'ghcr.io/cirruslabs/macos-tahoe-xcode';

/** The macOS image's view, of a state with these differences. */
function macImage(built, more = {}) {
  const image = {
    tools: ['git', 'gh', 'xcodebuild'],
    from: `${XCODE}:latest`,
    digest: null,
    builtAt: 0,
    about: { system: 'macOS 26.2', xcode: 'Xcode 27.2', simulator: 'iOS 27.2' },
    latest: { newer: false, bytes: 7 },
    ...built,
  };
  return imageView(
    state({ images: { linux: true, macos: true }, built: { macos: image }, ...more }),
    'macos',
  );
}

test('an image: what it is, and whether there is a newer version', () => {
  const image = macImage({});
  assert.equal(image.label, 'minitart-macos');
  assert.equal(image.title, 'Xcode 27.2');
  assert.deepEqual(image.has, ['macOS 26.2', 'iOS 27.2 simulator']);
  assert.deepEqual(image.status, ['current']);
  assert.equal(image.command, 'minitart image build macos');
  assert.deepEqual(image.xcode, { image: XCODE, version: '27.2', stays: false });

  const major = macImage({ about: { xcode: 'Xcode 27.0' } });
  assert.deepEqual([major.title, major.xcode.version], ['Xcode 27.0', '27']);

  // Its update: where it is, on the tile and in the dialog, before anything else it could say.
  const doing = (update) => macImage({ latest: { newer: true, bytes: 7 }, update });
  const downloading = doing({ phase: 'downloading', percent: 42 });
  assert.deepEqual(downloading.status, ['updating', 'Updating, 42%']);
  assert.deepEqual(downloading.update.percent, 42);
  assert.deepEqual(doing({ phase: 'checking', percent: null }).status, ['updating', 'Updating']);
  assert.equal(doing({ phase: 'downloading', percent: null }).update.percent, null);
  assert.deepEqual(doing({ failed: 'no space left' }).status, ['updateFailed']);
  assert.deepEqual(doing({ failed: 'no space left' }).update, { failed: 'no space left' });
  assert.equal(doing(null).update, null);

  const newer = macImage({ latest: { newer: true, bytes: 7 } });
  assert.deepEqual([newer.status, newer.bytes], [['newer'], 7]);
  // The registry was not asked yet, or gave no answer: not "up to date".
  assert.equal(macImage({ latest: null }).status, null);

  assert.deepEqual(macImage({ from: `${XCODE}:27.1` }).status, ['pinned', 'Pinned to 27.1']);
  assert.deepEqual(macImage({ from: `${XCODE}:27.1` }).xcode, {
    image: XCODE,
    version: '27.1',
    stays: true,
  });
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.deepEqual(macImage({ from: `${XCODE}@${digest}` }).status, [
    'pinned',
    'Pinned to one version',
  ]);
  const own = macImage({ from: 'my-macos' });
  assert.deepEqual([own.status, own.xcode, own.own], [['own'], null, true]);
});

test('an image: what its build did not record is left out, never guessed', () => {
  const old = macImage({ about: {}, latest: null });
  assert.equal(old.title, 'Xcode');
  assert.deepEqual(old.has, []);
  assert.equal(old.xcode.version, null);
  const bare = macImage({ about: {}, tools: null, from: null, latest: null });
  assert.equal(bare.title, 'macOS');
  assert.equal(bare.tools, 'Not recorded: the next build records them');
  assert.equal(macImage({ tools: [] }).tools, 'None of the tools minitart looks for');
  // A minitart that sends none.
  assert.equal(imageView(state({}), 'macos'), null);

  const missing = macImage({}, { images: { linux: true, macos: false } });
  assert.deepEqual([missing.status, missing.title, missing.has], [['unbuilt'], 'macOS', []]);
});

test('the disk as one bar: its parts add up, and the downloads are not counted beside the images', () => {
  const disk = {
    totalBytes: 1000,
    freeBytes: 600,
    tart: [
      { name: 'base-linux', bytes: 10 },
      { name: 'base-macos', bytes: 80 },
      { name: 'Downloaded images', bytes: 90 },
    ],
  };
  const parts = diskParts(disk, { linux: 'base-linux', macos: 'base-macos' }, 5);
  assert.deepEqual(
    parts.map((part) => [part.name, part.value]),
    [
      ['macOS image', 80],
      ['Linux image', 10],
      ['History and logs', 5],
      ['Everything else', 305],
      ['Free', 600],
    ],
  );
  // No macOS image, and nothing kept: no empty parts.
  const less = diskParts({ ...disk, tart: disk.tart.slice(0, 1) }, { linux: 'base-linux' }, 0);
  assert.deepEqual(
    less.map((part) => part.name),
    ['Linux image', 'Everything else', 'Free'],
  );
});

test('what the page is sent reaches it as text: no script of the dashboard writes HTML', () => {
  // An image's words come from images.json, which is untrusted: they are passed through as
  // strings, and put on the page only as text nodes (replaceChildren, textContent).
  const xss = '<img src=x onerror=alert(1)>';
  assert.equal(macImage({ tools: [xss] }).tools, xss);
  const scripts = readdirSync(import.meta.dirname).filter((file) => file.endsWith('.js'));
  assert.ok(scripts.includes('app.js'));
  for (const file of scripts) {
    const code = readFileSync(join(import.meta.dirname, file), 'utf8');
    // Every way a page has to read a string as HTML, `setHTMLUnsafe` and `setHTML` among them.
    assert.doesNotMatch(
      code,
      /(inner|outer|set|insertAdjacent|parse)HTML|document\.write|DOMParser|createContextualFragment|srcdoc/,
      file,
    );
  }
});

test('the disk’s writes in decimal units, as Activity Monitor writes them, a decimal under ten', () => {
  assert.equal(perSecond(0), '0 MB/s');
  assert.equal(perSecond(null), '0 MB/s');
  assert.equal(perSecond(640_400), '640 KB/s');
  assert.equal(perSecond(4_250_000), '4.3 MB/s');
  assert.equal(perSecond(120_400_000), '120 MB/s');
  assert.equal(perSecond(2_480_000_000), '2.5 GB/s');
  // The unit by the figure as rounded: never 1000 of one, nor 10.0.
  assert.equal(perSecond(999_600), '1.0 MB/s');
  assert.equal(perSecond(9_960_000), '10 MB/s');
  assert.equal(perSecond(999_600_000), '1.0 GB/s');
  assert.equal(perSecond(400), '0 MB/s', 'under half a kilobyte is none, said one way');
});

test('the disk tile says what the Mac writes now, or that it is not measured, never 0 (D33)', () => {
  assert.equal(writing(120_000_000), 'writing 120 MB/s');
  assert.equal(writing(0), 'writing 0 MB/s');
  assert.equal(writing(null), 'writes not measured');
  assert.equal(writing(undefined), 'writes not measured', 'a point from before minitart read it');
});

test('History’s disk writes heading: the peak of the steps that measured it, the whole Mac’s', () => {
  assert.equal(
    peakWrites([
      { diskWriteMax: null },
      { diskWriteMax: 80_000_000 },
      { diskWriteMax: 233_000_000 },
      {},
    ]),
    'peak 233 MB/s by the whole Mac',
  );
  assert.equal(peakWrites([{ diskWriteMax: null }, {}]), '', 'none measured: the chart says so');
});
