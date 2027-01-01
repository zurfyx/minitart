import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MINUTE_MS, SERIES, type MinuteQueue, type MinuteSample } from './samples.ts';
import { MemoryHistory, openHistory, SqliteHistory, type History } from './history.ts';
import type { DoneView, UnusedVm } from './manager.ts';

const MIN = 60_000;
const NOW = Date.parse('2026-11-19T15:00:00Z');

function job(n: number, endedMinutesAgo: number, extra: Partial<DoneView> = {}): DoneView {
  return {
    vm: `minitart-linux-${n.toString(16).padStart(6, '0')}`,
    repo: n % 2 ? 'octo/app' : 'octo/api',
    pool: 'linux',
    job: {
      id: 1000 + n,
      name: `job ${n}`,
      workflow: 'CI',
      url: `https://github.com/octo/app/actions/runs/1/job/${1000 + n}`,
    },
    conclusion: 'success',
    startedAt: NOW - (endedMinutesAgo + 5) * MIN,
    jobAt: NOW - (endedMinutesAgo + 4) * MIN,
    queuedAt: NOW - (endedMinutesAgo + 5) * MIN,
    endedAt: NOW - endedMinutesAgo * MIN,
    ...extra,
  };
}

// The same behaviour from both: the tests' and the demo's in memory, and the file.
for (const [kind, make] of [
  ['memory', () => new MemoryHistory()],
  ['sqlite', () => new SqliteHistory(':memory:')],
] as [string, () => History][]) {
  test(`${kind}: recent is the last hour, and at least the newest few, newest first`, () => {
    const history = make();
    for (let n = 1; n <= 30; n++) history.add(job(n, 200 - n * 5)); // ended 195 … 50 min ago
    // (15 of them, from 120 min ago, are within two hours)
    history.add(job(31, 10));
    history.add(job(32, 2));
    // Two in the last hour, so the newest 20.
    const recent = history.recent(NOW - 60 * MIN, 20);
    assert.equal(recent.length, 20);
    assert.deepEqual(
      recent.slice(0, 3).map((entry) => entry.job.name),
      ['job 32', 'job 31', 'job 30'],
    );
    // Everything of a busy hour, past the minimum.
    assert.equal(history.recent(NOW - 120 * MIN, 5).length, 17);
  });

  test(`${kind}: an entry comes back as it went in, with or without its times`, () => {
    const history = make();
    const full = job(1, 3);
    const old = job(2, 4, {
      conclusion: 'failure',
      job: { id: null, name: 'x', workflow: '', url: '' },
    });
    delete old.jobAt;
    delete old.queuedAt;
    history.add(full);
    history.add(old);
    assert.deepEqual(history.recent(0, 10), [full, old]);
    // The same job twice, as an import run again would add it, is one.
    history.add(full);
    assert.equal(history.recent(0, 10).length, 2);
    // A VM name that comes round again months later is another job, and both are kept.
    history.add({ ...full, endedAt: full.endedAt + 1, job: { ...full.job, id: 77 } });
    assert.equal(history.recent(0, 10).length, 3);
    assert.equal(history.repoOfJob(1001), 'octo/app');
    assert.equal(history.repoOfJob(77), 'octo/app');
  });

  test(`${kind}: today’s figures, and the median wait of those that say when they were queued`, () => {
    const history = make();
    history.add(job(1, 30, { queuedAt: NOW - 34 * MIN - 10_000 })); // its VM took it 10 s later
    history.add(job(2, 20, { conclusion: 'failure', queuedAt: NOW - 24 * MIN - 30_000 }));
    history.add(job(3, 10, { queuedAt: NOW - 14 * MIN - 50_000 }));
    const four = job(4, 5);
    delete four.queuedAt;
    history.add(four);
    history.add(job(5, 24 * 60)); // yesterday
    const six = job(6, 2, { conclusion: 'lost' });
    delete six.queuedAt;
    history.add(six);
    assert.deepEqual(history.today(NOW - 60 * MIN), {
      passed: 3,
      finished: 5,
      lost: 1,
      // Each repo with a job today, by name.
      repos: [
        { repo: 'octo/api', jobs: 3, failed: 1, lost: 1 },
        { repo: 'octo/app', jobs: 2, failed: 0, lost: 0 },
      ],
      medianWaitMs: 30_000,
    });
    assert.deepEqual(history.today(NOW), {
      passed: 0,
      finished: 0,
      lost: 0,
      repos: [],
      medianWaitMs: null,
    });
  });

  test(`${kind}: the charts' minutes, kept, gathered into steps, and pruned`, () => {
    const history = make();
    const minute = (at: number, cpu: number) => {
      const sample = { at } as MinuteSample;
      for (const series of SERIES) {
        sample[series] = cpu;
        sample[`${series}Max`] = cpu * 2;
      }
      return sample;
    };
    history.addSample(minute(0, 10));
    history.addSample(minute(MINUTE_MS, 30));
    history.addSample(minute(MINUTE_MS, 99)); // a minute already kept stays as it was
    history.addSample(minute(5 * MINUTE_MS, 50));
    assert.deepEqual(
      history.samples(0, 10 * MINUTE_MS).map((one) => [one.at, one.cpuVms, one.cpuVmsMax]),
      [
        [0, 10, 20],
        [MINUTE_MS, 30, 60],
        [5 * MINUTE_MS, 50, 100],
      ],
    );
    // Five minutes a step: the averages averaged, the peak kept.
    assert.deepEqual(
      history
        .samples(0, 10 * MINUTE_MS, 5 * MINUTE_MS)
        .map((one) => [one.at, one.cpuVms, one.netVmsUpMax]),
      [
        [0, 20, 60],
        [5 * MINUTE_MS, 50, 100],
      ],
    );
    // From a time with seconds in it, as the last hour is asked for: steps stay on the minute.
    assert.deepEqual(
      history.samples(MINUTE_MS - 23_456, 10 * MINUTE_MS).map((one) => one.at),
      [MINUTE_MS, 5 * MINUTE_MS],
    );
    assert.deepEqual([history.stats().samples, history.stats().samplesOldestAt], [3, 0]);
    assert.equal(history.pruneSamples(MINUTE_MS), 1);
    assert.equal(history.samples(0, 10 * MINUTE_MS).length, 2);
  });

  test(`${kind}: a GPU or disk writes not measured stay not measured, apart from minutes that measured them`, () => {
    const history = make();
    const minute = (at: number, gpu: number | null) => {
      const sample = { at } as MinuteSample;
      for (const series of SERIES) {
        const value = /^(gpu|diskRead|diskWrite)/.test(series) ? gpu : 10;
        sample[series] = value;
        sample[`${series}Max`] = value === null ? null : value * 2;
      }
      return sample;
    };
    history.addSample(minute(0, null));
    history.addSample(minute(MINUTE_MS, 30));
    history.addSample(minute(2 * MINUTE_MS, 0));
    history.addSample(minute(5 * MINUTE_MS, null));
    assert.deepEqual(
      history.samples(0, 10 * MINUTE_MS).map((one) => [one.gpuVms, one.gpuOtherMax, one.cpuVms]),
      [
        [null, null, 10],
        [30, 60, 10],
        [0, 0, 10],
        [null, null, 10],
      ],
    );
    // A step averages the minutes that measured it; one with none is not measured.
    assert.deepEqual(
      history.samples(0, 10 * MINUTE_MS, 5 * MINUTE_MS).map((one) => [one.gpuVms, one.gpuVmsMax]),
      [
        [15, 60],
        [null, null],
      ],
    );
    assert.deepEqual(
      history
        .samples(0, 10 * MINUTE_MS, 5 * MINUTE_MS)
        .map((one) => [one.diskWrite, one.diskWriteMax, one.diskRead, one.diskUsed]),
      [
        [15, 60, 15, 10],
        [null, null, null, 10],
      ],
    );
  });

  test(`${kind}: a disk writing gigabytes a second is kept to the byte a second`, () => {
    const history = make();
    const sample = { at: 0 } as MinuteSample;
    for (const series of SERIES) {
      sample[series] = 1;
      sample[`${series}Max`] = 1;
    }
    sample.diskWrite = 1_234_567_891;
    sample.diskWriteMax = 3_000_000_007;
    history.addSample(sample);
    const [kept] = history.samples(0, MINUTE_MS);
    assert.deepEqual([kept?.diskWrite, kept?.diskWriteMax], [1_234_567_891, 3_000_000_007]);
  });

  test(`${kind}: jobs are searched by name, workflow, repo or who ran them, whatever the case`, () => {
    const history = make();
    const named = (n: number, name: string, workflow: string, actor?: string) =>
      job(n, n, { job: { ...job(n, n).job, name, workflow, ...(actor ? { actor } : {}) } });
    history.add(named(1, 'build image', 'Release', 'mona')); // octo/app
    history.add(named(2, 'e2e (postgres)', 'CI', 'hubot')); // octo/api
    history.add(named(3, 'test 100%', 'CI')); // octo/app
    const found = (text: string, extra: { repo?: string } = {}) =>
      history.page({ offset: 0, limit: 10, text, ...extra }).jobs.map((one) => one.job.name);
    assert.deepEqual(found('IMAGE'), ['build image'], 'the name, whatever its case');
    assert.deepEqual(found('release'), ['build image'], 'the workflow');
    assert.deepEqual(found('api'), ['e2e (postgres)'], 'the repo');
    assert.deepEqual(found('hubot'), ['e2e (postgres)'], 'who ran it');
    assert.deepEqual(found('ci', { repo: 'octo/app' }), ['test 100%'], 'with the other filters');
    // A % or _ typed is that character: never a pattern.
    assert.deepEqual(found('100%'), ['test 100%']);
    assert.deepEqual(found('%'), ['test 100%']);
    assert.deepEqual(found('_'), []);
    // Beyond ASCII, whatever the case, the file as in memory.
    history.add(named(4, 'Café build', 'CI'));
    assert.deepEqual(found('CAFÉ'), ['Café build']);
    assert.deepEqual(found('café'), ['Café build']);
    assert.deepEqual(history.results({ text: 'ci' }), { success: 3 });
  });

  test(`${kind}: what one login ran, by the whole login, since a time`, () => {
    const history = make();
    const by = (n: number, endedMinutesAgo: number, actor: string, extra = {}) =>
      job(n, endedMinutesAgo, { job: { ...job(n, 0).job, actor }, ...extra });
    history.add(by(1, 300, 'mona'));
    // The same person: a login is one whatever its case, and its newest job says how it is written.
    history.add(by(2, 20, 'Mona'));
    // With no time its runner took it, its VM's time counts.
    history.add(by(3, 10, 'mona', { jobAt: undefined }));
    history.add(by(4, 5, 'monalisa'));
    history.add(job(6, 3));
    assert.deepEqual(history.ranBy('MONA', NOW - 60 * MIN), {
      login: 'mona',
      jobs: 2,
      ms: 4 * MIN + 5 * MIN,
      lastAt: NOW - 10 * MIN,
    });
    // One with nothing since then is still known.
    const none = { login: 'mona', jobs: 0, ms: 0, lastAt: NOW - 10 * MIN };
    assert.deepEqual(history.ranBy('mona', NOW), none);
    assert.equal(history.ranBy('hubot', 0), null);
    assert.equal(history.ranBy('', 0), null);
    // The Jobs view finds the same ones.
    const found = history.page({ offset: 0, limit: 10, by: 'mona', since: NOW - 60 * MIN });
    assert.deepEqual([found.total, found.jobs.map((one) => one.job.name)], [2, ['job 3', 'job 2']]);
    assert.deepEqual(history.results({ by: 'mona', text: 'job 1' }), { success: 1 });
  });

  test(`${kind}: how many jobs ended each way, of every repo or of one`, () => {
    const history = make();
    history.add(job(1, 30)); // octo/app
    history.add(job(2, 20, { conclusion: 'failure' })); // octo/api
    history.add(job(3, 10, { conclusion: 'lost' })); // octo/app
    history.add(job(5, 5)); // octo/app
    assert.deepEqual(history.results(), { success: 2, failure: 1, lost: 1 });
    assert.deepEqual(history.results({ repo: 'octo/app' }), { success: 2, lost: 1 });
    // Since a time: the jobs that ended 15 minutes ago or later.
    assert.deepEqual(history.results({ since: NOW - 15 * MIN }), { success: 1, lost: 1 });
    assert.deepEqual(history.results({ repo: 'octo/app', since: NOW - 15 * MIN }), {
      success: 1,
      lost: 1,
    });
    assert.deepEqual(history.results({ repo: 'octo/none' }), {});
    // A page of the same range has the same jobs.
    assert.equal(history.page({ offset: 0, limit: 10, since: NOW - 15 * MIN }).total, 2);
  });

  test(`${kind}: pages, newest first, of one repo or one result, with how many in all`, () => {
    const history = make();
    for (let n = 1; n <= 7; n++) {
      history.add(job(n, 100 - n, { conclusion: n % 3 === 0 ? 'failure' : 'success' }));
    }
    const first = history.page({ offset: 0, limit: 3 });
    assert.equal(first.total, 7);
    assert.deepEqual(
      first.jobs.map((entry) => entry.job.name),
      ['job 7', 'job 6', 'job 5'],
    );
    assert.deepEqual(
      history.page({ offset: 6, limit: 3 }).jobs.map((entry) => entry.job.name),
      ['job 1'],
    );
    assert.equal(history.page({ offset: 9, limit: 3 }).jobs.length, 0);
    const failed = history.page({ offset: 0, limit: 10, conclusion: 'failure' });
    assert.deepEqual(
      [failed.total, failed.jobs.map((entry) => entry.job.name)],
      [2, ['job 6', 'job 3']],
    );
    // Odd jobs are octo/app's.
    const app = history.page({ offset: 0, limit: 10, repo: 'octo/app', conclusion: 'failure' });
    assert.deepEqual(
      app.jobs.map((entry) => entry.job.name),
      ['job 3'],
    );
    assert.deepEqual(history.repos(), ['octo/api', 'octo/app']);
    const stats = history.stats();
    assert.equal(stats.entries, 7);
    assert.equal(stats.oldestAt, NOW - 99 * MIN);
  });

  test(`${kind}: each day's minutes by kind, each job rounded up as GitHub bills it`, () => {
    const history = make();
    const at = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime();
    const run = (n: number, pool: 'linux' | 'macos', day: number, hour: number, ms: number) =>
      history.add(
        job(n, 0, {
          pool,
          startedAt: at(day, hour) - ms - 30_000,
          jobAt: at(day, hour) - ms,
          endedAt: at(day, hour),
        }),
      );
    run(1, 'linux', 17, 10, 61_000); // 2 minutes
    run(2, 'linux', 17, 23, 1_000); // 1 minute
    run(3, 'macos', 17, 12, 120_000); // 2 minutes, exactly
    run(4, 'linux', 18, 1, 59_000); // 1 minute, the next day
    run(5, 'linux', 16, 9, 600_000); // before the range
    assert.deepEqual(
      history
        .usage(new Date(2026, 10, 17).getTime())
        .map((row) => [row.day, row.pool, row.jobs, row.minutes]),
      [
        ['2026-11-17', 'linux', 2, 3],
        ['2026-11-17', 'macos', 1, 2],
        ['2026-11-18', 'linux', 1, 1],
      ],
    );
    // The VMs' own time includes their 30 s of starting.
    assert.equal(history.usage(new Date(2026, 10, 17).getTime())[1]?.vmMinutes, 3);
  });

  test(`${kind}: only a job minitart ran has a repo, and pruning forgets it`, () => {
    const history = make();
    history.add(job(1, 400 * 24 * 60));
    history.add(job(2, 1));
    assert.equal(history.repoOfJob(1001), 'octo/app');
    assert.equal(history.repoOfJob(999), null);
    assert.equal(history.prune(NOW - 365 * 24 * 60 * MIN), 1);
    assert.equal(history.repoOfJob(1001), null);
    assert.equal(history.repoOfJob(1002), 'octo/api');
  });
}

test('the JSON history of earlier versions is moved in once, and the file kept aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  writeFileSync(join(dir, 'history.json'), JSON.stringify([job(1, 50), job(2, 40)]));
  const warnings: string[] = [];
  const first = openHistory(dir, (text) => warnings.push(text));
  assert.equal(first.recent(0, 10).length, 2);
  first.add(job(3, 1));
  assert.ok((first.stats().bytes ?? 0) > 0, 'its size on disk, with its log');
  first.close();
  assert.deepEqual(
    readdirSync(dir)
      .filter((name) => !name.endsWith('-wal') && !name.endsWith('-shm'))
      .sort(),
    ['history.db', 'history.json.imported'],
  );
  assert.equal(statSync(join(dir, 'history.db')).mode & 0o777, 0o600, 'for the owner only');

  // Opened again: the same rows, nothing imported twice.
  const again = openHistory(dir, (text) => warnings.push(text));
  assert.deepEqual(
    again.recent(0, 10).map((entry) => entry.job.name),
    ['job 3', 'job 2', 'job 1'],
  );
  again.close();
  assert.deepEqual(warnings, []);
});

test('the charts’ minutes from before the GPU was read gain its columns, not measured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  // The table as minitart 0.1.21 to 0.1.36 made it.
  const old = new DatabaseSync(join(dir, 'history.db'));
  const columns = [
    'cpu_vms',
    'cpu_other',
    'mem_vms',
    'mem_other',
    'net_vms_down',
    'net_vms_up',
    'net_other_down',
    'net_other_up',
    'disk_used',
  ].flatMap((name) => [name, `${name}_max`]);
  old.exec(
    `CREATE TABLE samples (at INTEGER PRIMARY KEY, ${columns.map((name) => `${name} INTEGER NOT NULL`).join(', ')}) STRICT`,
  );
  old.exec(
    `INSERT INTO samples (at, ${columns.join(', ')}) VALUES (0${', 100'.repeat(columns.length)})`,
  );
  old.close();
  const history = openHistory(dir, () => {});
  const sample = { at: MINUTE_MS } as MinuteSample;
  for (const series of SERIES) {
    sample[series] = 20;
    sample[`${series}Max`] = 40;
  }
  history.addSample(sample);
  assert.deepEqual(
    history
      .samples(0, 10 * MINUTE_MS)
      .map((one) => [one.cpuVms, one.gpuVms, one.gpuOtherMax, one.diskWrite]),
    [
      [10, null, null, null],
      [20, 20, 40, 20],
    ],
  );
  history.close();
});

test('the charts’ minutes from before the disk’s writes were read gain their columns, not measured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  // A history as minitart made it with the GPU and D30 but before D33: it has no disk_write.
  const before = new SqliteHistory(join(dir, 'history.db'));
  before.close();
  const old = new DatabaseSync(join(dir, 'history.db'));
  for (const column of ['disk_read', 'disk_read_max', 'disk_write', 'disk_write_max']) {
    old.exec(`ALTER TABLE samples DROP COLUMN ${column}`);
  }
  const kept = (
    old.prepare('PRAGMA table_info(samples)').all() as { name: string; notnull: number }[]
  ).filter((column) => column.name !== 'at');
  old.exec(
    `INSERT INTO samples (at, ${kept.map((column) => column.name).join(', ')})
      VALUES (0${', 70'.repeat(kept.length)})`,
  );
  old.close();
  const history = openHistory(dir, () => {});
  const sample = { at: MINUTE_MS } as MinuteSample;
  for (const series of SERIES) {
    sample[series] = 20;
    sample[`${series}Max`] = 40;
  }
  history.addSample(sample);
  assert.deepEqual(
    history
      .samples(0, 10 * MINUTE_MS)
      .map((one) => [one.cpuVms, one.gpuVms, one.diskWrite, one.diskWriteMax, one.diskRead]),
    [
      [7, 7, null, null, null],
      [20, 20, 20, 40, 20],
    ],
  );
  history.close();
});

test('a history from before authors were kept gains the column, and keeps its jobs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  // The table as minitart 0.1.10 to 0.1.13 made it.
  const old = new DatabaseSync(join(dir, 'history.db'));
  old.exec(`CREATE TABLE jobs (
    id INTEGER PRIMARY KEY, vm TEXT NOT NULL, repo TEXT NOT NULL, pool TEXT NOT NULL,
    job_id INTEGER, job_name TEXT NOT NULL, workflow TEXT NOT NULL, url TEXT NOT NULL,
    conclusion TEXT NOT NULL, started_at INTEGER NOT NULL, job_at INTEGER, queued_at INTEGER,
    ended_at INTEGER NOT NULL, UNIQUE (vm, ended_at)) STRICT`);
  old.exec(`INSERT INTO jobs (vm, repo, pool, job_id, job_name, workflow, url, conclusion, started_at, ended_at)
    VALUES ('minitart-linux-000001', 'octo/app', 'linux', 1, 'old', 'CI', '', 'success', 1, 2)`);
  old.close();
  const history = openHistory(dir, () => {});
  history.add(job(5, 1, { job: { id: 5, name: 'new', workflow: 'CI', url: '', actor: 'mona' } }));
  const [newer, older] = history.recent(0, 10);
  assert.equal(newer?.job.actor, 'mona');
  assert.equal(older?.job.name, 'old');
  assert.equal(older?.job.actor, undefined, 'not known for a job from before');
  // And it can be searched, as a job recorded since.
  assert.deepEqual(
    history.page({ offset: 0, limit: 10, text: 'OLD' }).jobs.map((one) => one.job.name),
    ['old'],
  );
  history.close();
});

test('someone reading the database in a terminal does not stop a job being recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  const history = openHistory(dir, () => {});
  history.add(job(1, 5));
  // A reader in the middle of a long read, as `sqlite3` or a backup would be.
  const reader = new DatabaseSync(join(dir, 'history.db'));
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM jobs').get();
  history.add(job(2, 1));
  assert.equal(history.recent(0, 10).length, 2);
  reader.exec('COMMIT');
  reader.close();
  history.close();
});

test('a file that is not a database throws, for minitart to start without it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  writeFileSync(
    join(dir, 'history.db'),
    'this is not a database, and is long enough to be read as one',
  );
  assert.throws(() => openHistory(dir, () => {}), /not a database/);
});

test('an earlier history.json.imported is never written over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  writeFileSync(join(dir, 'history.json.imported'), '[]');
  writeFileSync(join(dir, 'history.json'), JSON.stringify([job(1, 5)]));
  openHistory(dir, () => {}).close();
  const names = readdirSync(dir);
  assert.ok(names.includes('history.json.imported'));
  assert.ok(
    names.some((name) => /^history\.json\.imported-\d+$/.test(name)),
    names.join(),
  );
});

test('a JSON history that cannot be read is said, and left where it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  writeFileSync(join(dir, 'history.json'), '{ not json');
  const warnings: string[] = [];
  const history = openHistory(dir, (text) => warnings.push(text));
  assert.equal(history.recent(0, 10).length, 0);
  history.close();
  assert.match(warnings[0] ?? '', /Could not move history\.json/);
  assert.ok(readdirSync(dir).includes('history.json'));
});

/** A job with everything D30 keeps of it; zeros where a zero means something. */
function recorded(n: number, endedMinutesAgo: number): DoneView {
  const base = job(n, endedMinutesAgo);
  return {
    ...base,
    seenAt: base.startedAt - 2000,
    runId: 7001,
    runAttempt: 2,
    clonedAt: base.startedAt + 400,
    bootedAt: base.startedAt + 15_000,
    registeredAt: base.startedAt + 15_600,
    listeningAt: base.startedAt + 18_000,
    runnerEndedAt: base.endedAt - 3000,
    // A runner that exited well: 0, which must not read as unknown.
    runnerExit: 0,
    deletedAt: base.endedAt - 900,
    stopReason: 'exited',
    peakMemMb: 4321,
    cpuSeconds: 0,
    imageRunner: '2.338.2',
    imageBuiltAt: NOW - 6 * 24 * 60 * MIN,
  };
}

const QUEUE: MinuteQueue = {
  queuedLinux: 3,
  queuedMacos: 0,
  runningLinux: 2,
  runningMacos: 1,
  startingLinux: 1,
  startingMacos: 0,
  availableMb: 6144,
  memoryHeld: 4,
  polls: 12,
  pollFailed: 0,
  pollMs: 412,
  backoff: 0,
  draining: 0,
  blocked: 0,
};

function minute(at: number): MinuteSample {
  const sample = { at } as MinuteSample;
  for (const series of SERIES) {
    sample[series] = 10;
    sample[`${series}Max`] = 20;
  }
  return sample;
}

for (const [kind, make] of [
  ['memory', () => new MemoryHistory()],
  ['sqlite', () => new SqliteHistory(':memory:')],
] as [string, () => History][]) {
  test(`${kind}: what D30 keeps of a job comes back as it went in, its zeros as zeros`, () => {
    const history = make();
    const full = recorded(1, 3);
    const plain = job(2, 2);
    history.add(full);
    history.add(plain);
    assert.deepEqual(history.recent(0, 10), [plain, full]);
    assert.deepEqual(history.ended(NOW - 4 * MIN, NOW - 2 * MIN), [full], 'from, and before to');
    const [back] = history.ended(NOW - 4 * MIN, NOW - 2 * MIN);
    assert.equal(back?.runnerExit, 0);
    assert.equal(back?.cpuSeconds, 0);
    // A job from before has none of it: absent, not 0.
    const [old] = history.ended(NOW - 2 * MIN, NOW);
    assert.equal(old?.runnerExit, undefined);
    assert.equal('cpuSeconds' in (old ?? {}), false);
  });

  test(`${kind}: the VMs that ran no job are kept, with why, and pruned with the jobs`, () => {
    const history = make();
    const idle: UnusedVm = {
      vm: 'minitart-linux-00000a',
      repo: 'octo/app',
      pool: 'linux',
      startedAt: NOW - 10 * MIN,
      clonedAt: NOW - 10 * MIN + 400,
      bootedAt: NOW - 10 * MIN + 14_000,
      registeredAt: NOW - 10 * MIN + 14_500,
      listeningAt: NOW - 10 * MIN + 17_000,
      runnerEndedAt: NOW - 6 * MIN,
      runnerExit: 0,
      deletedAt: NOW - 6 * MIN + 500,
      stopReason: 'idle',
      endedAt: NOW - 6 * MIN + 900,
    };
    const failed: UnusedVm = {
      vm: 'minitart-macos-00000b',
      repo: 'octo/api',
      pool: 'macos',
      startedAt: NOW - 5 * MIN,
      stopReason: 'failed',
      error: 'the VM did not come up in time',
      endedAt: NOW - 2 * MIN,
    };
    history.addUnusedVm(failed);
    history.addUnusedVm(idle);
    history.addUnusedVm(idle);
    assert.deepEqual(history.unusedVms(0, NOW), [idle, failed], 'oldest first, each once');
    assert.deepEqual(history.unusedVms(NOW - 3 * MIN, NOW), [failed]);
    assert.equal(history.prune(NOW - 4 * MIN), 1);
    assert.deepEqual(history.unusedVms(0, NOW), [failed]);
  });

  test(`${kind}: events are kept with their detail, the newest of a kind found`, () => {
    const history = make();
    assert.equal(history.lastEvent(['started']), null);
    history.addEvent({ at: NOW - 3 * MIN, kind: 'started', detail: { version: '1.2.3' } });
    history.addEvent({
      at: NOW - 2 * MIN,
      kind: 'settings',
      detail: { changed: { 'linux.memoryMb': [8192, 6144] } },
    });
    history.addEvent({ at: NOW - MIN, kind: 'drain', detail: { draining: true, by: null } });
    assert.deepEqual(
      history.events(0, NOW).map((event) => event.kind),
      ['started', 'settings', 'drain'],
    );
    assert.deepEqual(history.events(NOW - 2 * MIN, NOW - MIN), [
      {
        at: NOW - 2 * MIN,
        kind: 'settings',
        detail: { changed: { 'linux.memoryMb': [8192, 6144] } },
      },
    ]);
    assert.deepEqual(history.lastEvent(['started', 'stopped'])?.detail, { version: '1.2.3' });
    assert.equal(history.lastEvent(['drain', 'settings'])?.kind, 'drain');
    assert.equal(history.prune(NOW - 90_000), 2);
    assert.deepEqual(
      history.events(0, NOW).map((event) => event.kind),
      ['drain'],
    );
  });

  test(`${kind}: why jobs waited is kept with the minute, unknown as null, never 0`, () => {
    const history = make();
    history.addSample(minute(0), QUEUE);
    history.addSample(minute(MINUTE_MS));
    // A minute kept already is left as it was, its reasons too.
    history.addSample(minute(0), { ...QUEUE, queuedLinux: 99 });
    const [known, unknown] = history.queueMinutes(0, 10 * MINUTE_MS);
    assert.deepEqual(known, { at: 0, ...QUEUE });
    assert.equal(known?.queuedMacos, 0);
    assert.equal(unknown?.at, MINUTE_MS);
    assert.ok(
      Object.entries(unknown ?? {}).every(([key, value]) => key === 'at' || value === null),
      JSON.stringify(unknown),
    );
    assert.equal(history.stats().samplesNewestAt, MINUTE_MS);
    assert.equal(history.pruneSamples(MINUTE_MS), 1);
    assert.deepEqual(
      history.queueMinutes(0, 10 * MINUTE_MS).map((one) => one.at),
      [MINUTE_MS],
    );
  });
}

test('a history from before D30 gains its columns and tables; its rows know none of it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  // The tables as minitart 0.1.37 made them.
  const old = new DatabaseSync(join(dir, 'history.db'));
  old.exec(`CREATE TABLE jobs (
    id INTEGER PRIMARY KEY, vm TEXT NOT NULL, repo TEXT NOT NULL, pool TEXT NOT NULL,
    job_id INTEGER, job_name TEXT NOT NULL, workflow TEXT NOT NULL, url TEXT NOT NULL,
    actor TEXT, conclusion TEXT NOT NULL, started_at INTEGER NOT NULL, job_at INTEGER,
    queued_at INTEGER, ended_at INTEGER NOT NULL, search TEXT, UNIQUE (vm, ended_at)) STRICT`);
  old.exec(`INSERT INTO jobs (vm, repo, pool, job_id, job_name, workflow, url, conclusion, started_at, job_at, ended_at, search)
    VALUES ('minitart-linux-000001', 'octo/app', 'linux', 1, 'old', 'CI', '', 'success', 1, 2, 3, 'old')`);
  const columns = SERIES.map((series) =>
    series.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
  ).flatMap((name) => [name, `${name}_max`]);
  old.exec(
    `CREATE TABLE samples (at INTEGER PRIMARY KEY, ${columns.map((name) => `${name} INTEGER`).join(', ')}) STRICT`,
  );
  old.exec(
    `INSERT INTO samples (at, ${columns.join(', ')}) VALUES (0${', 100'.repeat(columns.length)})`,
  );
  old.close();

  const history = openHistory(dir, () => {});
  history.add(recorded(5, 1));
  history.addSample(minute(MINUTE_MS), QUEUE);
  history.addEvent({ at: 5, kind: 'started', detail: { version: '1.2.3' } });
  history.addUnusedVm({
    vm: 'minitart-linux-000002',
    repo: 'octo/app',
    pool: 'linux',
    startedAt: 4,
    stopReason: 'idle',
    endedAt: 5,
  });
  const [older, newer] = history.ended(0, NOW + 1);
  assert.deepEqual(older, {
    vm: 'minitart-linux-000001',
    repo: 'octo/app',
    pool: 'linux',
    job: { id: 1, name: 'old', workflow: 'CI', url: '' },
    conclusion: 'success',
    startedAt: 1,
    jobAt: 2,
    endedAt: 3,
  });
  assert.deepEqual(newer, recorded(5, 1));
  const [oldMinute, newMinute] = history.queueMinutes(0, 10 * MINUTE_MS);
  assert.equal(oldMinute?.queuedLinux, null, 'a minute from before: not known');
  assert.equal(oldMinute?.availableMb, null);
  assert.deepEqual(newMinute, { at: MINUTE_MS, ...QUEUE });
  assert.equal(history.events(0, 10).length, 1);
  assert.equal(history.unusedVms(0, 10).length, 1);
  history.close();

  // Opened again, nothing is added twice and nothing is lost.
  const again = openHistory(dir, () => {});
  assert.equal(again.ended(0, NOW + 1).length, 2);
  again.close();
});

test('an unused_vms table from before it kept sizes and runners gains them; its rows know none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'minitart-history-'));
  // The table as the first build of D30 made it.
  const old = new DatabaseSync(join(dir, 'history.db'));
  old.exec(`CREATE TABLE unused_vms (
    id INTEGER PRIMARY KEY, vm TEXT NOT NULL, repo TEXT NOT NULL, pool TEXT NOT NULL,
    started_at INTEGER NOT NULL, cloned_at INTEGER, booted_at INTEGER, registered_at INTEGER,
    listening_at INTEGER, runner_ended_at INTEGER, runner_exit INTEGER, deleted_at INTEGER,
    stop_reason TEXT, error TEXT, ended_at INTEGER NOT NULL, UNIQUE (vm, ended_at)) STRICT`);
  old.exec(`INSERT INTO unused_vms (vm, repo, pool, started_at, stop_reason, ended_at)
    VALUES ('minitart-linux-000001', 'octo/app', 'linux', 1, 'idle', 2)`);
  old.close();
  const history = openHistory(dir, () => {});
  history.addUnusedVm({
    vm: 'minitart-linux-000002',
    repo: 'octo/app',
    pool: 'linux',
    startedAt: 3,
    vmCpu: 4,
    vmMemoryMb: 8192,
    imageRunner: '2.337.0',
    stopReason: 'refused',
    endedAt: 4,
  });
  const [before, after] = history.unusedVms(0, 10);
  assert.equal(before?.vmCpu, undefined);
  assert.equal(before?.imageRunner, undefined);
  assert.deepEqual([after?.vmCpu, after?.vmMemoryMb, after?.imageRunner], [4, 8192, '2.337.0']);
  history.close();
});
