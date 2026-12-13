import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  day,
  deadlineClause,
  estimatedDeadline,
  GRACE_MS,
  newestRelease,
  parseDeprecation,
  parseReleases,
  RunnerDeadlines,
  type Release,
} from './runner-deadline.ts';

const DAY = 24 * 60 * 60_000;
const at = (iso: string) => Date.parse(iso);

/** As GitHub lists them: newest first, a prerelease among them. */
const LISTED = [
  { tag_name: 'v2.339.0', published_at: '2026-12-10T10:41:57Z', prerelease: false, draft: false },
  { tag_name: 'v2.338.2', published_at: '2026-10-26T14:45:12Z', prerelease: false, draft: false },
  { tag_name: 'v2.338.1', published_at: '2026-10-22T14:14:46Z', prerelease: true, draft: false },
  { tag_name: 'v2.338.0', published_at: '2026-10-06T13:55:11Z', prerelease: false, draft: false },
  { tag_name: 'v2.337.0', published_at: '2026-08-26T14:33:29Z', prerelease: false, draft: false },
  { tag_name: 'v9.9.9', published_at: '2026-12-11T00:00:00Z', prerelease: false, draft: true },
  { tag_name: 'not-a-version', published_at: '2026-12-11T00:00:00Z' },
];

test('the releases are the published ones: no prerelease, no draft, nothing unreadable', () => {
  const releases = parseReleases(LISTED);
  assert.deepEqual(
    releases.map((release) => release.version),
    ['2.339.0', '2.338.2', '2.338.0', '2.337.0'],
  );
  assert.equal(newestRelease(releases), '2.339.0');
  assert.equal(newestRelease([]), null);
  assert.throws(() => parseReleases({ message: 'Not Found' }));
});

test('estimated: 30 days after the first release newer than the image was published', () => {
  const releases = parseReleases(LISTED);
  assert.equal(GRACE_MS, 30 * DAY);
  // 2.338.0 came first after 2.337.0, not the newest: GitHub counts from the first update.
  assert.equal(estimatedDeadline('2.337.0', releases), at('2026-10-06T13:55:11Z') + 30 * DAY);
  assert.equal(estimatedDeadline('2.338.2', releases), at('2026-12-10T10:41:57Z') + 30 * DAY);
  // A prerelease newer than the image does not start the 30 days.
  assert.equal(estimatedDeadline('2.338.0', releases), at('2026-10-26T14:45:12Z') + 30 * DAY);
  // An image as new as every release, or newer, has no date.
  assert.equal(estimatedDeadline('2.339.0', releases), null);
  assert.equal(estimatedDeadline('2.340.0', releases), null);
  // Listed out of order, the earliest published still counts.
  const shuffled: Release[] = [
    { version: '2.338.0', publishedAt: at('2026-10-06T00:00:00Z') },
    { version: '2.339.0', publishedAt: at('2026-09-01T00:00:00Z') },
  ];
  assert.equal(estimatedDeadline('2.337.0', shuffled), at('2026-09-01T00:00:00Z') + 30 * DAY);
});

test("GitHub's date is the earlier of its two, and none when it has set none", () => {
  assert.equal(
    parseDeprecation({
      runner_version: '2.337.0',
      registration_deprecates_at: null,
      runtime_deprecates_at: '2026-12-25T15:32:22Z',
    }),
    at('2026-12-25T15:32:22Z'),
  );
  // Every VM registers a runner of its own: a version that may no longer register gets no job.
  assert.equal(
    parseDeprecation({
      registration_deprecates_at: '2026-09-29T00:00:00Z',
      runtime_deprecates_at: '2027-01-23T17:10:35Z',
    }),
    at('2026-09-29T00:00:00Z'),
  );
  assert.equal(
    parseDeprecation({ registration_deprecates_at: null, runtime_deprecates_at: null }),
    null,
  );
  // An answer not understood is not a "never".
  assert.throws(() => parseDeprecation({ runtime_deprecates_at: 'soon' }));
  assert.throws(() => parseDeprecation({ runtime_deprecates_at: 12 }));
});

function deadlines(options: { releases?: () => Promise<Release[]> } = {}) {
  let now = at('2026-12-13T12:00:00Z');
  let listed = 0;
  const dates = new RunnerDeadlines({
    releases:
      options.releases ??
      (async () => {
        listed++;
        return parseReleases(LISTED);
      }),
    now: () => now,
  });
  return {
    dates,
    listed: () => listed,
    advance: (ms: number) => (now += ms),
  };
}

test("GitHub's own date wins over the estimate, a critical release's too", async () => {
  const { dates } = deadlines();
  // A critical release: GitHub stops 2.338.2 long before 30 days after 2.339.0.
  const asked: string[] = [];
  await dates.refresh(['2.338.2', '2.338.2'], async (version) => {
    asked.push(version);
    return at('2026-12-12T00:00:00Z');
  });
  assert.deepEqual(asked, ['2.338.2'], 'each version once');
  assert.deepEqual(dates.deadline('2.338.2'), {
    version: '2.338.2',
    at: at('2026-12-12T00:00:00Z'),
    exact: true,
  });
  assert.equal(dates.latest, '2.339.0');
});

test('GitHub saying no date is no date, though a newer runner is out', async () => {
  const { dates } = deadlines();
  await dates.refresh(['2.338.2'], async () => null);
  assert.deepEqual(dates.deadline('2.338.2'), { version: '2.338.2', at: null, exact: true });
});

test('when GitHub cannot be asked, or fails, the date is estimated from the releases', async () => {
  const { dates } = deadlines();
  await dates.refresh(['2.337.0'], null);
  assert.deepEqual(dates.deadline('2.337.0'), {
    version: '2.337.0',
    at: at('2026-10-06T13:55:11Z') + 30 * DAY,
    exact: false,
  });
  await dates.refresh(['2.337.0'], async () => {
    throw new Error('GET failed (403)');
  });
  assert.equal(dates.deadline('2.337.0').exact, false);
  // An image newer than every release has nothing to estimate.
  assert.equal(dates.deadline('2.339.0').at, null);
});

test('with neither GitHub nor the releases readable, there is no date', async () => {
  const { dates } = deadlines({
    releases: async () => {
      throw new Error('offline');
    },
  });
  await dates.refresh(['2.337.0'], async () => {
    throw new Error('offline');
  });
  assert.deepEqual(dates.deadline('2.337.0'), { version: '2.337.0', at: null, exact: false });
  assert.equal(dates.latest, null);
});

test('what is read is kept: a day for an answer, an hour after a failure, at once on a refusal', async () => {
  const { dates, listed, advance } = deadlines();
  let calls = 0;
  let fail = false;
  const ask = async () => {
    calls++;
    if (fail) throw new Error('GitHub failed');
    return at('2026-12-25T15:32:22Z');
  };
  await dates.refresh(['2.337.0'], ask);
  // Every minute's check asks nothing new.
  for (let minute = 0; minute < 60; minute++) {
    advance(60_000);
    await dates.refresh(['2.337.0'], ask);
  }
  assert.deepEqual([calls, listed()], [1, 1]);

  // A day on, both are read again; a failure keeps GitHub's last answer.
  advance(DAY);
  fail = true;
  await dates.refresh(['2.337.0'], ask);
  assert.deepEqual([calls, listed()], [2, 2]);
  assert.equal(dates.deadline('2.337.0').at, at('2026-12-25T15:32:22Z'));
  assert.equal(dates.deadline('2.337.0').exact, true);
  advance(30 * 60_000);
  await dates.refresh(['2.337.0'], ask);
  assert.equal(calls, 2, 'not again within the hour');
  advance(31 * 60_000);
  fail = false;
  await dates.refresh(['2.337.0'], ask);
  assert.equal(calls, 3);

  // A runner refused: asked again on the next refresh, and only once in ten minutes.
  advance(60_000);
  dates.recheck();
  await dates.refresh(['2.337.0'], ask);
  assert.equal(calls, 4);
  advance(60_000);
  dates.recheck();
  await dates.refresh(['2.337.0'], ask);
  assert.equal(calls, 4);
});

test('a date is said as the owner reads it, with "around" for an estimate', () => {
  const now = at('2026-12-13T12:00:00Z');
  assert.equal(day(at('2026-12-25T12:00:00Z'), now), '25 Dec');
  assert.equal(day(at('2027-01-09T12:00:00Z'), now), '9 Jan 2027');
  assert.equal(
    deadlineClause({ version: '2.337.0', at: at('2026-12-25T12:00:00Z'), exact: true }, now),
    'GitHub stops giving runner 2.337.0 jobs on 25 Dec',
  );
  assert.equal(
    deadlineClause({ version: '2.337.0', at: at('2026-12-01T12:00:00Z'), exact: false }, now),
    'GitHub stopped giving runner 2.337.0 jobs around 1 Dec',
  );
});
