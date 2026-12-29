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

/** A registry image, `host/name:tag` or `host/name@sha256:…`; null for one on this Mac. */
export function parseRef(ref: string): ImageRef | null {
  const slash = ref.indexOf('/');
  if (slash <= 0) return null;
  const host = ref.slice(0, slash);
  const [rest = '', digest = null] = ref.slice(slash + 1).split('@');
  const colon = rest.indexOf(':');
  const repository = colon === -1 ? rest : rest.slice(0, colon);
  const tag = colon === -1 ? 'latest' : rest.slice(colon + 1);
  if (repository === '' || tag === '' || (digest !== null && !DIGEST.test(digest))) return null;
  return { host, repository, tag, digest };
}

/** What the registry has under this reference now, or null when it does not say. */
export async function published(ref: string, fetchImpl: Fetch = fetch): Promise<Published | null> {
  const image = parseRef(ref);
  if (image === null) return null;
  try {
    const url = `https://${image.host}/v2/${image.repository}/manifests/${image.digest ?? image.tag}`;
    const ask = (token: string | null) =>
      fetchImpl(url, {
        headers: {
          accept: 'application/vnd.oci.image.manifest.v1+json',
          'user-agent': 'minitart',
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    let response = await ask(null);
    if (response.status === 401) {
      const token = await anyonesToken(response.headers.get('www-authenticate'), fetchImpl);
      if (token === null) return null;
      response = await ask(token);
    }
    if (!response.ok) return null;
    const body = await response.text();
    return read(body);
  } catch {
    return null;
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
  const response = await fetchImpl(url.href, {
    headers: { 'user-agent': 'minitart' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const answer = (await response.json()) as { token?: unknown; access_token?: unknown };
  const token = answer.token ?? answer.access_token;
  return typeof token === 'string' && token !== '' ? token : null;
}
