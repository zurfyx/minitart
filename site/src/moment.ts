// The moment every picture of the landing page shows: the demo (`pnpm demo`), photographed on a
// desktop and on a phone, light and dark, at once, with 5 jobs running and 2 waiting. The menu
// bar's menu is drawn from the same moment, and the page follows the first of its jobs. Retake
// the pictures together, and then write here what they show; landing.css has where the followed
// job is on each (.ring, .tag).

export interface Job {
  name: string;
  repo: string;
  /** How long it had run, as the menu bar app writes it. */
  elapsed: string;
}

export const JOBS: Job[] = [
  { name: 'test (iOS 26)', repo: 'octo/app', elapsed: '4m 21s' },
  { name: 'archive and upload', repo: 'octo/app', elapsed: '4m 21s' },
  { name: 'build image', repo: 'octo/api', elapsed: '2m 50s' },
  { name: 'e2e (postgres)', repo: 'octo/api', elapsed: '1m 57s' },
  { name: 'static', repo: 'octo/site', elapsed: '21s' },
];

/** The job the page follows: the first of the dashboard's Jobs list. */
export const FOLLOWED = JOBS[0]!;
/** The VM it ran in. */
export const VM = 'minitart-macos-496330';

export const WAITING = '2 waiting: every macOS slot is in use (2 of 2)';
export const HEADLINE = `${JOBS.length} running. ${WAITING}.`;
/** The headline in the pictures' alt text. */
export const HEADLINE_ALT = `${JOBS.length} jobs running, 2 waiting for a macOS slot`;
