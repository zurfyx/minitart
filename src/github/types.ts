// What the manager needs from GitHub, and nothing else. The real client (client.ts) and the
// fake used by the tests and the demo (testing/fakes.ts) both implement `GitHub`.

export interface Repo {
  /** `owner/name`. */
  fullName: string;
  private: boolean;
}

export type JobStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'pending';

export interface Job {
  id: number;
  runId: number;
  /** Which attempt of its run: 2 and on for a run run again. Null when GitHub did not say. */
  runAttempt: number | null;
  repo: string;
  name: string;
  workflow: string;
  /** The job's `runs-on`. */
  labels: string[];
  status: JobStatus;
  conclusion: string | null;
  /**
   * Who the job runs for: the login that triggered its run (who re-ran it, for a run run
   * again), or null when GitHub did not say.
   */
  actor: string | null;
  /** The runner that took the job. minitart names a runner after its VM. */
  runnerName: string | null;
  url: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

/** What a GitHub profile says of someone, checked: see `parseProfile` in people.ts. */
export interface Profile {
  name: string | null;
  /** Where their picture is, on GitHub's own host for them. */
  avatar: string | null;
}

export interface GitHub {
  /** The repos the App is installed on. Which of them are served is the owner's list (D03). */
  repos(): Promise<Repo[]>;
  /** Ids of the workflow runs that have not completed. */
  activeRuns(repo: string): Promise<number[]>;
  jobs(repo: string, runId: number): Promise<Job[]>;
  /** A runner that exists for one job: its id, and the secret that starts it. */
  registerRunner(
    repo: string,
    name: string,
    labels: string[],
  ): Promise<{ runnerId: number; jitConfig: string }>;
  removeRunner(repo: string, runnerId: number): Promise<void>;
  /** The log of a finished job. */
  jobLog(repo: string, jobId: number): Promise<string>;
  /**
   * When GitHub stops giving a runner version jobs, asked of one repo the App is on, or
   * `null` when GitHub has set no date (runner-deadline.ts).
   */
  runnerDeprecation(repo: string, version: string): Promise<number | null>;
  /** Who a login is, by their public profile, asked with the token of one repo the App is on. */
  profile(repo: string, login: string): Promise<Profile>;
}

export class GitHubError extends Error {
  readonly status: number;
  /** When the rate limit resets, if that is why the request failed. */
  readonly retryAt: number | null;

  constructor(status: number, message: string, retryAt: number | null = null) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}
