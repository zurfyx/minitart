import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from './api.ts';
import { DEMO_BUILT } from './demo.ts';
import { MemoryHistory } from './history.ts';
import type { PeopleSource } from './people.ts';
import { Manager } from './manager.ts';
import { defaultSettings } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';

const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };
const DAY = 24 * 60 * 60_000;

function setup(more: { restartsAs?: () => string | null; people?: PeopleSource } = {}) {
  const now = Date.now();
  const history = new MemoryHistory();
  const manager = new Manager({
    github: () => new FakeGitHub(),
    tart: new FakeTart(),
    network: 'softnet',
    settings: { ...defaultSettings(machine), repos: SERVED },
    saveSettings: () => {},
    history,
  });
  const api = createApi({
    manager,
    github: () => null,
    app: () => null,
    health: () => [],
    history,
    machine,
    machineName: () => 'mac-mini.local',
    ...more,
  });
  return { now, history, manager, api };
}

test('/api/records: what D30 keeps, of a range of at most a week', async () => {
  const { now, history, api } = setup();
  history.add({
    vm: 'minitart-linux-00000a',
    repo: 'octo/app',
    pool: 'linux',
    job: { id: 1, name: 'test', workflow: 'CI', url: '' },
    conclusion: 'success',
    startedAt: now - 3 * 60_000,
    bootedAt: now - 170_000,
    runnerExit: 0,
    endedAt: now - 60_000,
  });
  history.addUnusedVm({
    vm: 'minitart-macos-00000b',
    repo: 'octo/app',
    pool: 'macos',
    startedAt: now - 5 * 60_000,
    stopReason: 'idle',
    endedAt: now - 2 * 60_000,
  });
  history.addEvent({ at: now - 30_000, kind: 'started', detail: { version: '1.2.3' } });
  history.addEvent({ at: now - 2 * DAY, kind: 'started', detail: { version: '1.2.2' } });
  const at = Math.floor((now - 120_000) / 60_000) * 60_000;
  history.addSample({ at } as never, {
    queuedLinux: 1,
    queuedMacos: 0,
    runningLinux: 0,
    runningMacos: 0,
    startingLinux: 1,
    startingMacos: 0,
    availableMb: 20_000,
    memoryHeld: 0,
    polls: 12,
    pollFailed: 0,
    pollMs: 300,
    backoff: 0,
    draining: 0,
    blocked: 0,
  });

  const reply = await api.get('/api/records', new URLSearchParams());
  assert.equal(reply?.status, 200);
  const body = (reply as { json: Record<string, unknown[]> }).json;
  // The last day when not asked.
  assert.equal(body['jobs']?.length, 1);
  assert.deepEqual((body['jobs']?.[0] as { runnerExit?: number }).runnerExit, 0);
  assert.equal(body['unusedVms']?.length, 1);
  assert.deepEqual(
    body['events']?.map((event) => (event as { detail: unknown }).detail),
    [{ version: '1.2.3' }],
  );
  assert.equal((body['minutes']?.[0] as { queuedLinux?: number }).queuedLinux, 1);

  const asked = await api.get(
    '/api/records',
    new URLSearchParams({ from: String(now - 3 * DAY), to: String(now - DAY) }),
  );
  assert.equal((asked as { json: { events: unknown[] } }).json.events.length, 1);

  // A week from `from`, when `to` is not given, however late `from` was worked out.
  const week = await api.get(
    '/api/records',
    new URLSearchParams({ from: String(now - 7 * DAY - 5000) }),
  );
  assert.equal(week?.status, 200);
  assert.equal((week as { json: { events: unknown[] } }).json.events.length, 2);

  for (const query of [
    { from: 'yesterday' },
    { from: '5', to: '5' },
    { to: '-1' },
    { from: '1.5' },
    { from: '0x10' },
    { from: ' 5' },
    { to: '1e12' },
    { from: String(now - 8 * DAY), to: String(now) },
  ]) {
    const refused = await api.get('/api/records', new URLSearchParams(query));
    assert.equal(refused?.status, 400, JSON.stringify(query));
  }
});

test('the Jobs view is sent what it shows, not what is kept for analysis', async () => {
  const { now, history, api } = setup();
  history.add({
    vm: 'minitart-linux-00000a',
    repo: 'octo/app',
    pool: 'linux',
    job: { id: 1, name: 'test', workflow: 'CI', url: '' },
    conclusion: 'success',
    startedAt: now - 3 * 60_000,
    clonedAt: now - 170_000,
    runId: 7,
    endedAt: now - 60_000,
  });
  const reply = await api.get('/api/jobs', new URLSearchParams());
  const [sent] = (reply as { json: { jobs: Record<string, unknown>[] } }).json.jobs;
  assert.equal(sent?.['vm'], 'minitart-linux-00000a');
  assert.equal('clonedAt' in (sent ?? {}), false);
  assert.equal('runId' in (sent ?? {}), false);
});

test('the state says which version minitart is about to restart as, for the headline (D36)', () => {
  const said = (api: { state(): unknown }) => (api.state() as { restartsAs: unknown }).restartsAs;
  assert.equal(said(setup().api), null);
  assert.equal(said(setup({ restartsAs: () => '0.1.48' }).api), '0.1.48');
});

test('a drain says who asked for it, from a short list, or nothing', () => {
  const { history, manager, api } = setup();
  assert.equal(api.post('/api/drain', '{"draining":true,"by":"dashboard"}')?.status, 200);
  assert.equal(api.post('/api/drain', '{"draining":false}')?.status, 200);
  assert.equal(api.post('/api/drain', '{"draining":true,"by":"<b>me</b>"}')?.status, 400);
  assert.equal(api.post('/api/drain', '{"draining":true,"by":7}')?.status, 400);
  // minitart's own word for it (D36), and nobody else's.
  assert.equal(api.post('/api/drain', '{"draining":true,"by":"replaced"}')?.status, 400);
  assert.equal(api.post('/api/drain', 'null')?.status, 400);
  assert.equal(manager.snapshot().draining, false);
  assert.deepEqual(
    history.events(0, Infinity).map((event) => event.detail),
    [
      { draining: true, by: 'dashboard' },
      { draining: false, by: null },
    ],
  );
});

test("the state says what each kind's image is, reading images.json once for both", () => {
  const { manager } = setup();
  const asked: Record<string, string>[] = [];
  const api = createApi({
    manager,
    github: () => null,
    app: () => null,
    health: () => [],
    built: (names) => {
      asked.push(names);
      return DEMO_BUILT;
    },
    machine,
    machineName: () => 'mac-mini.local',
  });
  const state = api.state() as { built: unknown };
  assert.deepEqual(state.built, {
    linux: { ...DEMO_BUILT.linux, update: null },
    macos: { ...DEMO_BUILT.macos, update: null },
  });
  assert.deepEqual(asked, [
    { linux: manager.settings.linux.image, macos: manager.settings.macos.image },
  ]);
});

test('/api/people: who a login is, and what they ran here', async () => {
  const PHOTO = { type: 'image/png' as const, bytes: Uint8Array.of(1, 2, 3) };
  const looked: string[] = [];
  let arrived = false;
  const { now, history, api } = setup({
    people: {
      look: (login) => {
        looked.push(login);
        return arrived
          ? { person: { name: 'Mona Lisa', photo: true }, asking: null }
          : { person: null, asking: Promise.resolve().then(() => void (arrived = true)) };
      },
      photo: () => (arrived ? PHOTO : null),
    },
  });
  for (const [id, actor, endedAt] of [
    [1, 'mona', now - 60_000],
    [2, 'mona', now - 30 * DAY],
    [3, 'dependabot[bot]', now - 120_000],
  ] as const) {
    history.add({
      vm: `minitart-linux-00000${id}`,
      repo: 'octo/app',
      pool: 'linux',
      job: { id, name: 'test', workflow: 'CI', url: '', actor },
      conclusion: 'success',
      startedAt: endedAt - 120_000,
      endedAt,
    });
  }
  const ask = async (path: string, query = '') => {
    const reply = await api.get(path, new URLSearchParams(query));
    assert.ok(reply);
    return reply;
  };
  const card = async (login: string, query = '') => {
    const reply = await ask(`/api/people/${login}`, query);
    assert.ok('json' in reply, JSON.stringify(reply));
    return reply.json as Record<string, unknown>;
  };

  // At once, with what is known: GitHub is not waited for.
  const first = await card('mona');
  assert.deepEqual(
    [first['name'], first['photo'], first['asking'], first['jobs'], first['ms'], first['days']],
    [null, false, true, 1, 120_000, 7],
  );
  assert.equal(first['lastAt'], now - 60_000);
  // Asked to wait, with what GitHub said.
  arrived = false;
  const second = await card('mona', 'wait=1');
  assert.deepEqual([second['name'], second['photo'], second['asking']], ['Mona Lisa', true, false]);
  assert.deepEqual(await ask('/api/people/mona/photo'), {
    status: 200,
    type: 'image/png',
    bytes: PHOTO.bytes,
  });
  assert.equal((await card('dependabot%5Bbot%5D'))['login'], 'dependabot[bot]');

  // GitHub is never asked about someone who ran nothing here, or what is no login.
  looked.length = 0;
  for (const login of ['hubot', 'mon', '..%2Fx', '%', 'mona%20', '-mona']) {
    assert.equal((await ask(`/api/people/${login}`)).status, 404, login);
    assert.equal((await ask(`/api/people/${login}/photo`)).status, 404, login);
  }
  assert.deepEqual(looked, []);
});

test(
  '/api/people: GitHub slow to answer does not hold the page’s connection',
  { timeout: 5000 },
  async (t) => {
    const { now, history, api } = setup({
      people: {
        look: () => ({ person: null, asking: new Promise(() => {}) }),
        photo: () => null,
      },
    });
    history.add(ranBy('mona', 1, now));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const waiting = api.get('/api/people/mona', new URLSearchParams('wait=1'));
    t.mock.timers.tick(3000);
    const reply = await waiting;
    assert.ok(reply && 'json' in reply);
    const card = reply.json as Record<string, unknown>;
    assert.deepEqual([card['jobs'], card['name'], card['asking']], [1, null, false]);
  },
);

test('/api/jobs: by: finds the jobs of one login, as many as their card says', async () => {
  const { now, history, api } = setup();
  history.add(ranBy('mona', 1, now - 1000, 'test'));
  history.add(ranBy('mona', 2, now - 2000, 'e2e (postgres)'));
  history.add(ranBy('monalisa', 3, now - 3000, 'test'));
  history.add(ranBy('hubot', 4, now - 4000, 'ask mona'));
  history.add(ranBy('dependabot[bot]', 5, now - 5000, 'test'));
  const ids = async (q: string) => {
    const reply = await api.get('/api/jobs', new URLSearchParams({ q }));
    assert.ok(reply && 'json' in reply, q);
    const page = reply.json as { total: number; jobs: { job: { id: number } }[] };
    const { results } = reply.json as { results: Record<string, number> };
    assert.equal(results['success'] ?? 0, page.total, 'the counts are of the same jobs');
    return page.jobs.map((one) => one.job.id);
  };
  assert.deepEqual(await ids('mona'), [1, 2, 3, 4], 'a word is found anywhere');
  assert.deepEqual(await ids('by:mona'), [1, 2]);
  assert.deepEqual(await ids('by:Mona'), [1, 2], 'GitHub takes a login in any case');
  assert.deepEqual(await ids('by:dependabot[bot]'), [5]);
  // Beside other words, before or after them, which are still found as they are typed.
  assert.deepEqual(await ids('by:mona e2e (post'), [2]);
  assert.deepEqual(await ids('test by:mona'), [1]);
  assert.deepEqual(await ids('e2e by:mona (post'), [2], 'between two words');
  assert.deepEqual(await ids('by:mon'), []);
  // What is no login is words like any other.
  assert.deepEqual(await ids('by:'), []);
  assert.deepEqual(await ids('standby:mona'), []);

  const card = await api.get('/api/people/MONA', new URLSearchParams());
  assert.ok(card && 'json' in card);
  const { login, jobs } = card.json as { login: string; jobs: number };
  assert.deepEqual([login, jobs], ['mona', 2], 'the login as GitHub writes it');
});

/** A job that `actor` ran and that ended at `endedAt`. */
function ranBy(actor: string, id: number, endedAt: number, name = 'test') {
  return {
    vm: `minitart-linux-00000${id}`,
    repo: 'octo/app',
    pool: 'linux' as const,
    job: { id, name, workflow: 'CI', url: '', actor },
    conclusion: 'success',
    startedAt: endedAt - 60_000,
    endedAt,
  };
}
