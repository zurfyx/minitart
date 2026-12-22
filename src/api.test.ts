import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from './api.ts';
import { MemoryHistory } from './history.ts';
import { Manager } from './manager.ts';
import { defaultSettings } from './settings.ts';
import { FakeGitHub, FakeTart, SERVED } from './testing/fakes.ts';

const machine = { cpus: 15, memoryBytes: 64 * 1024 ** 3 };
const DAY = 24 * 60 * 60_000;

function setup(more: { restartsAs?: () => string | null } = {}) {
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

test("the state says what each kind's image has, reading images.json once for both", () => {
  const { manager } = setup();
  const asked: Record<string, string>[] = [];
  const api = createApi({
    manager,
    github: () => null,
    app: () => null,
    health: () => [],
    imageTools: (names) => {
      asked.push(names);
      return {
        linux: { list: ['git', 'docker'], from: 'ghcr.io/cirruslabs/ubuntu:latest' },
        macos: { list: null, from: null },
      };
    },
    machine,
    machineName: () => 'mac-mini.local',
  });
  const state = api.state() as { tools: unknown };
  assert.deepEqual(state.tools, {
    linux: { list: ['git', 'docker'], from: 'ghcr.io/cirruslabs/ubuntu:latest' },
    macos: { list: null, from: null },
  });
  assert.deepEqual(asked, [
    { linux: manager.settings.linux.image, macos: manager.settings.macos.image },
  ]);
});
