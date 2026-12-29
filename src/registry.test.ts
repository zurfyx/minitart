import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Fetch } from './github/client.ts';
import { parseRef, published } from './registry.ts';

const MANIFEST = JSON.stringify({
  schemaVersion: 2,
  config: { size: 1000 },
  layers: [{ size: 2000 }, { size: 3000 }],
});
const DIGEST = `sha256:${createHash('sha256').update(MANIFEST).digest('hex')}`;

const CHALLENGE =
  'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:octo/image:pull"';

/** A registry that wants a token anyone may have, as GitHub's does. */
function registry(answers: { challenge?: string; token?: unknown; manifest?: string } = {}): {
  fetch: Fetch;
  asked: string[];
} {
  const asked: string[] = [];
  const fetch: Fetch = async (url, init) => {
    asked.push(url);
    if (!url.includes('/manifests/')) {
      return Response.json('token' in answers ? answers.token : { token: 't0' });
    }
    const { authorization } = init?.headers as Record<string, string>;
    if (authorization !== 'Bearer t0') {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': answers.challenge ?? CHALLENGE },
      });
    }
    return new Response(answers.manifest ?? MANIFEST);
  };
  return { fetch, asked };
}

test('registry: the version a tag stands for and its size, with the token anyone gets', async () => {
  const { fetch, asked } = registry();
  assert.deepEqual(await published('ghcr.io/octo/image:27.2', fetch), {
    digest: DIGEST,
    bytes: 6000,
  });
  assert.deepEqual(asked, [
    'https://ghcr.io/v2/octo/image/manifests/27.2',
    'https://ghcr.io/token?service=ghcr.io&scope=repository%3Aocto%2Fimage%3Apull',
    'https://ghcr.io/v2/octo/image/manifests/27.2',
  ]);
});

test('registry: anything but a whole answer is no answer', async () => {
  const ask = (answers: Parameters<typeof registry>[0]) =>
    published('ghcr.io/octo/image:latest', registry(answers).fetch);
  assert.equal(await ask({ token: { token: 7 } }), null);
  assert.equal(await ask({ token: null }), null);
  // A login wanted, or a token to be asked for in the clear.
  assert.equal(await ask({ challenge: 'Basic realm="https://ghcr.io"' }), null);
  assert.equal(await ask({ challenge: 'Bearer realm="http://ghcr.io/token"' }), null);
  assert.equal(await ask({ challenge: 'Bearer realm="not a url"' }), null);
  for (const manifest of [
    'not json',
    'null',
    '{}',
    '{"layers":"many"}',
    '{"layers":[{"size":1}]}',
    '{"config":{"size":1},"layers":[{"size":"2000"}]}',
    '{"config":{"size":1},"layers":[{"size":-1}]}',
    '{"config":{"size":1},"layers":[null]}',
  ]) {
    assert.equal(await ask({ manifest }), null, manifest);
  }
  const offline = async (): Promise<Response> => {
    throw new TypeError('fetch failed');
  };
  assert.equal(await published('ghcr.io/octo/image:latest', offline), 'unreachable');
  const broken = async () => new Response('', { status: 503 });
  assert.equal(await published('ghcr.io/octo/image:latest', broken), 'unreachable');
  // The registry answered and the host that gives its tokens did not.
  const half: Fetch = async (url, init) =>
    url.includes('/token') ? offline() : registry().fetch(url, init);
  assert.equal(await published('ghcr.io/octo/image:latest', half), 'unreachable');
  // Lost halfway through the manifest.
  const cut: Fetch = async (url, init) => {
    const response = await registry().fetch(url, init);
    if (!url.includes('/manifests/') || !response.ok) return response;
    return new Response(
      new ReadableStream({
        start(body) {
          body.enqueue(new TextEncoder().encode(MANIFEST.slice(0, 20)));
          body.error(new TypeError('terminated'));
        },
      }),
    );
  };
  assert.equal(await published('ghcr.io/octo/image:latest', cut), 'unreachable');
  const missing = async () => new Response('', { status: 404 });
  assert.equal(await published('ghcr.io/octo/image:latest', missing), null);
});

test("registry: an image of this Mac's own is not a registry's", async () => {
  assert.equal(parseRef('my-macos'), null);
  const { fetch, asked } = registry();
  assert.equal(await published('my-macos', fetch), null);
  assert.deepEqual(asked, []);

  // Docker Hub answers at another host than its images are named by.
  await published('docker.io/octo/image', fetch);
  assert.match(asked[0] ?? '', /^https:\/\/registry-1\.docker\.io\/v2\/octo\/image\//);

  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal(parseRef(`ghcr.io/octo/image:27.2@${digest}`), null);
  const name = { host: 'ghcr.io', repository: 'octo/image' };
  assert.deepEqual(parseRef('ghcr.io/octo/image'), { ...name, tag: 'latest', digest: null });
  assert.deepEqual(parseRef('ghcr.io/octo/image:27.2'), { ...name, tag: '27.2', digest: null });
  assert.deepEqual(parseRef(`ghcr.io/octo/image@${digest}`), { ...name, tag: 'latest', digest });
});
