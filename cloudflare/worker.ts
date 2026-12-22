/**
 * The Worker in front of minitart's website and its demo (D15, D28). Each is a folder of
 * static files served as Workers assets; this script runs first on every request, so a
 * request to another of its addresses (the site's www and minitart.rovira.sh, the demo's
 * demo.minitart.rovira.sh) is redirected to its one address, keeping the path and the query,
 * and every answer carries the host's headers.
 */

/** What one of the two hosts serves: its one address, and the headers its answers carry. */
export interface Host {
  /** A host name, such as `minitart.dev`. */
  home: string;
  /** Besides HSTS, which every answer from either host carries. */
  headers?: Record<string, string>;
}

/** Workers assets, as the `assets` binding in the host's wrangler config. */
export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** On every answer from either host: HTTPS only, for two years, as browsers are told. */
const HSTS = { 'Strict-Transport-Security': 'max-age=63072000' };

/**
 * Where a request for `url` is sent instead, or undefined when it is answered here. The site
 * has one address: a request for any other host goes there, over HTTPS, with its path and
 * query. Except a branch's Preview (`*.workers.dev`), where a change is looked at before it is
 * out. `wrangler dev` hands the script its first route's name, `home`, so it needs no
 * exception. The Worker answers only on its config's routes and custom domains in production,
 * so every one of them but `home` redirects, with no second list.
 *
 * `home` over plain HTTP is answered too: `.dev` is on browsers' HSTS preload list, so they
 * never ask for it, and every answer tells others to use HTTPS (HSTS).
 */
export function redirectFor(url: URL, home: string): string | undefined {
  // `minitart.dev.`, with the root's dot, is another address of the site; a Preview's name
  // with the dot is still the Preview.
  const host = url.hostname;
  if (host === home || host.replace(/\.$/, '').endsWith('.workers.dev')) return undefined;
  return `https://${home}${url.pathname}${url.search}`;
}

/** The Worker for one host. */
export function worker(host: Host) {
  const headers = Object.entries({ ...HSTS, ...(host.headers ?? {}) });
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const location = redirectFor(new URL(request.url), host.home);
      // 308: permanent, and the method is kept.
      if (location) {
        return new Response(null, {
          status: 308,
          headers: [...headers, ['Location', location]],
        });
      }
      const asset = await env.ASSETS.fetch(request);
      const answer = new Response(asset.body, asset);
      for (const [name, value] of headers) answer.headers.set(name, value);
      return answer;
    },
  };
}
