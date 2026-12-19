/**
 * demo.minitart.dev (D28): `demo/dist`, which scripts/build-demo.mjs writes. Its scripts and
 * styles are its own files, so the page may load nothing from anywhere else, be framed by no
 * one and send no referrer.
 */
import { SITE } from '../src/site.ts';
import { worker } from './worker.ts';

export default worker({
  home: `demo.${new URL(SITE).hostname}`,
  headers: {
    'Content-Security-Policy':
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  },
});
