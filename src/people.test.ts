import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Fetch } from './github/client.ts';
import { GitHubError } from './github/types.ts';
import { isLogin, parseProfile, People, photoType } from './people.ts';
import { FakeGitHub } from './testing/fakes.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
const AVATAR = 'https://avatars.githubusercontent.com/u/1?v=4';

/** People on a made-up GitHub, a clock that is moved by hand, and what was asked for pictures. */
function setup(answer: () => Response | Promise<Response> = () => new Response(PNG)) {
  const github = new FakeGitHub();
  let now = Date.UTC(2027, 0, 1);
  const pictures: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: Fetch = async (url, init) => {
    pictures.push({ url, init });
    return answer();
  };
  const people = new People({
    github: () => github,
    repo: () => 'octo/app',
    fetch,
    now: () => now,
  });
  /** Looks, and looks again once GitHub has answered. */
  const settled = async (login: string) => {
    await people.look(login).asking;
    return people.look(login);
  };
  return { github, people, pictures, settled, pass: (ms: number) => (now += ms) };
}

test('a login is one GitHub would give, a bot’s included', () => {
  for (const login of ['mona', 'Mona-Lisa', 'm', 'mona_octo', 'dependabot[bot]']) {
    assert.ok(isLogin(login), login);
  }
  for (const login of [
    '',
    '-mona',
    '_mona',
    'mo/na',
    '../x',
    'mona[bot]x',
    'a'.repeat(40),
    'mona?x=1',
  ]) {
    assert.ok(!isLogin(login), login);
  }
});

test('a profile is checked, never coerced', () => {
  const none = { name: null, avatar: null };
  assert.deepEqual(parseProfile({ name: ' Mona Lisa ', avatar_url: AVATAR }), {
    name: 'Mona Lisa',
    avatar: 'https://avatars.githubusercontent.com/u/1?v=4&s=80',
  });
  assert.deepEqual(parseProfile({ name: null, avatar_url: null }), none);
  assert.deepEqual(parseProfile({ name: 7, avatar_url: ['x'] }), none);
  for (const body of [null, 'text', 3, []]) assert.deepEqual(parseProfile(body), none);
  assert.equal(parseProfile({ name: '   ' }).name, null);
  assert.equal(parseProfile({ name: 'x'.repeat(256) }).name, null);
  // A name that turns the text after it around is not shown.
  assert.equal(parseProfile({ name: 'mona\u202Egnp' }).name, null);
  assert.equal(parseProfile({ name: 'mona\nlisa' }).name, null);
  assert.equal(parseProfile({ name: '👩‍💻 Zoë' }).name, '👩‍💻 Zoë');
});

test('a picture comes from GitHub’s own host, over https, and nowhere else', () => {
  for (const avatar_url of [
    'http://avatars.githubusercontent.com/u/1',
    'https://avatars.githubusercontent.com.example.org/u/1',
    'https://example.org/u/1',
    'https://avatars.githubusercontent.com:8443/u/1',
    'https://mona:secret@avatars.githubusercontent.com/u/1',
    'https://127.0.0.1/u/1',
    'file:///etc/passwd',
    'not an address',
  ]) {
    assert.equal(parseProfile({ avatar_url }).avatar, null, avatar_url);
  }
});

test('a picture is what its bytes say, never what its sender says', () => {
  const ascii = (text: string) => new TextEncoder().encode(text);
  assert.equal(photoType(PNG), 'image/png');
  assert.equal(photoType(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
  assert.equal(photoType(ascii('GIF89a…')), 'image/gif');
  assert.equal(photoType(ascii('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(photoType(ascii('<svg xmlns="http://www.w3.org/2000/svg">')), null);
  assert.equal(photoType(ascii('<!doctype html>')), null);
  assert.equal(photoType(ascii('RIFF\0\0\0\0WAVE')), null);
  assert.equal(photoType(new Uint8Array()), null);
});

test('GitHub is asked once, answered from memory for a day, then asked again', async () => {
  const { github, people, pictures, settled, pass } = setup();
  github.profiles.set('mona', { name: 'Mona Lisa', avatar: AVATAR });
  const first = people.look('mona');
  assert.equal(first.person, null, 'not known yet, and not waited for');
  // Two who look at the same moment are one request.
  assert.equal(people.look('mona').asking, first.asking);
  await first.asking;
  assert.deepEqual(people.look('mona'), {
    person: { name: 'Mona Lisa', photo: true },
    asking: null,
  });
  assert.equal(people.photo('mona')?.type, 'image/png');
  assert.deepEqual(people.photo('mona')?.bytes, PNG);

  pass(23 * HOUR);
  await settled('mona');
  assert.deepEqual(github.profilesAsked, ['mona']);
  assert.equal(pictures.length, 1);

  // A day on, what was known is still shown while GitHub is asked.
  pass(2 * HOUR);
  github.profiles.set('mona', { name: 'Mona', avatar: null });
  const again = people.look('mona');
  assert.equal(again.person?.name, 'Mona Lisa');
  await again.asking;
  assert.deepEqual(people.look('mona').person, { name: 'Mona', photo: false });
  assert.equal(people.photo('mona'), null);
});

test('the picture is asked for without the App’s token, and follows no redirect', async () => {
  const { github, pictures, settled } = setup();
  github.profiles.set('mona', { name: null, avatar: AVATAR });
  await settled('mona');
  const headers = new Headers(pictures[0]?.init?.headers);
  assert.equal(headers.get('authorization'), null);
  assert.equal(pictures[0]?.init?.redirect, 'error');
});

test('a failure is remembered for an hour, and keeps what was known', async () => {
  const { github, people, settled, pass } = setup();
  github.failure = new Error('GitHub is down');
  assert.deepEqual(await settled('mona'), { person: null, asking: null });
  await settled('mona');
  assert.equal(github.profilesAsked.length, 1, 'not asked again on every look');
  github.failure = null;
  github.profiles.set('mona', { name: 'Mona Lisa', avatar: AVATAR });
  pass(61 * MINUTE);
  assert.equal((await settled('mona')).person?.name, 'Mona Lisa');

  pass(25 * HOUR);
  github.failure = new Error('GitHub is down');
  assert.deepEqual((await settled('mona')).person, { name: 'Mona Lisa', photo: true });
  assert.ok(people.photo('mona'));
});

test('a login GitHub no longer has is not asked about again that day', async () => {
  const { github, settled, pass } = setup();
  github.failure = new GitHubError(404, 'Not Found');
  await settled('mona');
  pass(5 * HOUR);
  assert.deepEqual(await settled('mona'), { person: null, asking: null });
  assert.equal(github.profilesAsked.length, 1);
});

test('a picture that fails, is no picture or is too big leaves the name', async () => {
  const answers: (() => Response | Promise<Response>)[] = [
    () => new Response('no', { status: 500 }),
    () => Promise.reject(new TypeError('redirected')),
    () => new Response('<svg/>', { headers: { 'content-type': 'image/png' } }),
    () => new Response(Uint8Array.from([...PNG, ...new Uint8Array(41 * 1024)])),
    // One that says it is small and is not.
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(PNG);
            for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(16 * 1024));
            controller.close();
          },
        }),
        { headers: { 'content-length': '11' } },
      ),
  ];
  for (const answer of answers) {
    const { github, people, settled, pass, pictures } = setup(answer);
    github.profiles.set('mona', { name: 'Mona Lisa', avatar: AVATAR });
    assert.deepEqual((await settled('mona')).person, { name: 'Mona Lisa', photo: false });
    assert.equal(people.photo('mona'), null);
    // Tried again after an hour, not a day.
    pass(61 * MINUTE);
    await settled('mona');
    assert.equal(pictures.length, 2);
  }
});

test('two hundred people are kept, and the oldest make room', async () => {
  const { github, people, settled } = setup();
  for (let n = 0; n < 201; n++) {
    github.profiles.set(`mona-${n}`, { name: null, avatar: AVATAR });
    await settled(`mona-${n}`);
  }
  assert.equal(people.photo('mona-0'), null);
  assert.ok(people.photo('mona-1'));
  assert.ok(people.photo('mona-200'));
});

test(
  'a GitHub that never answers is given up on, and does not keep the others out',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { github, people } = setup();
    github.profile = () => new Promise(() => {});
    const looks = ['mona', 'hubot', 'octo', 'cat'].map((login) => people.look(login).asking);
    assert.equal(people.look('tux').asking, null, 'all four places are taken');
    t.mock.timers.tick(10_000);
    await Promise.all(looks);
    assert.deepEqual(people.look('mona'), { person: null, asking: null });
    assert.notEqual(people.look('tux').asking, null);
  },
);

test('few are asked about at once, and nobody without a GitHub App', async () => {
  const { github, people } = setup();
  let let_go = () => {};
  const held = new Promise<void>((resolve) => (let_go = resolve));
  github.profile = async (_repo, login) => {
    github.profilesAsked.push(login);
    await held;
    return { name: null, avatar: null };
  };
  const looks = Array.from({ length: 20 }, (_, n) => people.look(`mona-${n}`));
  assert.equal(looks.filter((one) => one.asking !== null).length, 4);
  let_go();
  await Promise.all(looks.map((one) => one.asking));
  assert.notEqual(people.look('mona-19').asking, null, 'asked about once there is room');

  const without = new People({ github: () => null, repo: () => null });
  assert.deepEqual(without.look('mona'), { person: null, asking: null });
});
