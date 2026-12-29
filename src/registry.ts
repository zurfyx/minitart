// What a registry says of an image, asked without downloading it: which version a tag stands
// for now, and how much there is to download. It is asked as anyone may ask. An image only a
// login can see gets no answer here, and Tart, which has the login, downloads it all the same.

import { createHash } from 'node:crypto';
import type { Fetch } from './github/client.ts';

export interface Published {
  /** `sha256:…`: the version the tag stands for. */
  digest: string;
  /** The size of the whole download. */
  bytes: number;
}

export interface ImageRef {
  host: string;
  repository: string;
  tag: string;
  /** Set when the reference names one version, which never changes. */
  digest: string | null;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TIMEOUT_MS = 15_000;

/** What a registry said when asked: nothing at all, or something that tells no version. */
export type Answer = Published | 'unreachable' | null;

/** A registry image, `host/name:tag` or `host/name@sha256:…`; null for anything else. */
export function parseRef(ref: string): ImageRef | null {
  const slash = ref.indexOf('/');
  if (slash <= 0) return null;
  const host = ref.slice(0, slash);
  const [rest = '', digest = null] = ref.slice(slash + 1).split('@');
  const colon = rest.indexOf(':');
  // Tart takes a tag or a digest, not both.
  if (digest !== null && colon !== -1) return null;
  const repository = colon === -1 ? rest : rest.slice(0, colon);
  const tag = colon === -1 ? 'latest' : rest.slice(colon + 1);
  if (repository === '' || tag === '' || (digest !== null && !DIGEST.test(digest))) return null;
  return { host, repository, tag, digest };
}

/**
 * What the registry has under this reference now. `unreachable` is a registry that did not
 * answer; null is one that did, and said no version: the image is private, or not there.
 */
export async function published(ref: string, fetchImpl: Fetch = fetch): Promise<Answer> {
  const image = parseRef(ref);
  if (image === null) return null;
  let down = false;
  const send: Fetch = async (to, init) => {
    try {
      const response = await fetchImpl(to, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      // Read whole here: a connection lost halfway is no answer either.
      const text = await response.text();
      down = response.status >= 500;
      return new Response(text, { status: response.status, headers: response.headers });
    } catch (error) {
      down = true;
      throw error;
    }
  };
  try {
    // Docker Hub's images are named by a host that is its website, as Tart knows too.
    const host = image.host === 'docker.io' ? 'registry-1.docker.io' : image.host;
    const url = `https://${host}/v2/${image.repository}/manifests/${image.digest ?? image.tag}`;
    const ask = (token: string | null) =>
      send(url, {
        headers: {
          accept: 'application/vnd.oci.image.manifest.v1+json',
          'user-agent': 'minitart',
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
      });
    let response = await ask(null);
    if (response.status === 401) {
      const token = await anyonesToken(response.headers.get('www-authenticate'), send);
      if (token === null) return down ? 'unreachable' : null;
      response = await ask(token);
    }
    if (!response.ok) return down ? 'unreachable' : null;
    return read(await response.text());
  } catch {
    return down ? 'unreachable' : null;
  }
}

/** A manifest's own checksum is its digest, so it is worked out, not taken on trust. */
function read(body: string): Published | null {
  const manifest = JSON.parse(body) as { layers?: unknown; config?: { size?: unknown } };
  if (!Array.isArray(manifest.layers)) return null;
  let bytes = 0;
  for (const part of [manifest.config, ...(manifest.layers as { size?: unknown }[])]) {
    const size = part?.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
    bytes += size;
  }
  return { digest: `sha256:${createHash('sha256').update(body).digest('hex')}`, bytes };
}

/** The token a registry gives to anyone who asks to read a public image. */
async function anyonesToken(challenge: string | null, fetchImpl: Fetch): Promise<string | null> {
  if (challenge === null || !/^Bearer /i.test(challenge)) return null;
  const field = (name: string) => new RegExp(`[ ,]${name}="([^"]*)"`).exec(challenge)?.[1];
  const realm = field('realm');
  if (realm === undefined) return null;
  const url = new URL(realm);
  if (url.protocol !== 'https:') return null;
  for (const name of ['service', 'scope']) {
    const value = field(name);
    if (value !== undefined) url.searchParams.set(name, value);
  }
  const response = await fetchImpl(url.href, { headers: { 'user-agent': 'minitart' } });
  if (!response.ok) return null;
  const answer = (await response.json()) as { token?: unknown; access_token?: unknown };
  const token = answer.token ?? answer.access_token;
  return typeof token === 'string' && token !== '' ? token : null;
}
