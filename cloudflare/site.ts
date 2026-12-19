/** minitart.dev (D15, D35): the site Astro builds from `site/` into `site/dist`. */
import { SITE } from '../src/site.ts';
import { worker } from './worker.ts';

export default worker({ home: new URL(SITE).hostname });
