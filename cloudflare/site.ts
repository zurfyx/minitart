/** minitart.dev (D15): `site/`, served as it is. */
import { SITE } from '../src/site.ts';
import { worker } from './worker.ts';

export default worker({ home: new URL(SITE).hostname });
