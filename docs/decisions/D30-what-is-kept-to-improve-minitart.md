# D30: What is kept to improve minitart, on the Mac only

Status: `DECIDED`

## Decision

Besides the jobs (D24) and the charts' minutes (D27), `~/.minitart/history.db` keeps what a
look back over how minitart is used needs, to find what to improve. minitart sends
none of it anywhere: it stays on the Mac, and is read with `sqlite3` or `GET /api/records`. An
agent the owner asks to read it is [D41](D41-an-agent-looks-over-the-records.md)'s subject.

<!-- vale Minitart.RunOn = NO -->
<!-- An inventory of columns, each item one long list of what is kept: a list in a sentence. -->

- **Each job's start-up and end.** Its VM's steps: cloned, booted, its runner registered and
  listening, the job taken (as before), the runner's command ending and its exit code (the
  runner's own, or Tart's when the VM was stopped under it), the VM deleted. The CPUs and
  memory its VM was given, its kind's size then (D22). When minitart's first poll saw the
  job queued, GitHub's run id and attempt, why the VM stopped (`exited` when minitart did
  not stop it: its runner exited, or the VM ended under it; `refused` when GitHub refused
  its runner as too old, exit 7 (D31); `failed`; or what minitart stopped it for: `idle`,
  `draining`, `shutdown`, `lingered`, `unreached`, `unwatched`, `lifetime`, `blocked`), its
  VM's most memory in use and CPU seconds as `src/resources.ts` measures them every ten
  seconds, and its image's runner version and build date, both from `images.json` as read
  when the VM was made (the version D31 knew of the image only when `images.json` has none,
  and then no date). Columns of the `jobs` table.
- **The VMs that ran no job**: those that failed to start, never reached GitHub, whose runner
  GitHub refused, or that no job came for. Their steps, size and runner version (for a refused
  one, the version GitHub refused), why, and the error in Tart's or GitHub's words, at most 200
  characters. The `unused_vms` table, kept a year.
- **Why jobs waited, a minute at a time**, in the charts' row of the minute: the most of
  minitart's jobs queued and VMs on their way and running at once, of each kind; the least
  memory the start check read, and how many rounds memory held a VM back (null when the
  check did not run: draining, a rate limit, GitHub failing); whether minitart
  was draining or the Mac's network was not closed; how many rounds read GitHub, failed, or
  waited for its rate limit; the slowest reading.
- **What minitart did**: started (its version), stopped (why: a signal, an upgrade,
  `replaced` when it ended for another version Homebrew installed (which, D36), an
  error nothing caught, `asked` when its owner's code stopped it without a signal (the
  demo), or `unknown` when the next start finds it never said), drains begun
  and ended (and who asked: the dashboard, the command line, an upgrade, or minitart itself,
  `replaced`), settings changed
  (which, by path such as `linux.memoryMb`, before and after), images built (kind, runner version, what from, and whether it
  worked). The `events` table, its detail as JSON, kept a year.

<!-- vale Minitart.RunOn = YES -->

Each is a whole number or a short word; one not known is null, never 0. A database from
before gains the columns and tables where it is, and its rows read as not known.

## Why

The owner improves minitart from how it is used: now and then, the data the Mac keeps is
looked over for what to change. The first such look could not say how long a VM took to
boot apart from its runner to connect, whether a wait was GitHub's or minitart's, why jobs
waited when they did, how often VMs failed to start, how much of their memory jobs used, or
what had changed around a bad day: none of it was kept, only shown live or written to the
log.

It stays on the Mac because it describes the owner's repos and work, and minitart holds a
credential to them: a copy elsewhere would be one more thing to protect.

It costs little, measured with the real tables: some 20 bytes a minute, about 11 MB a year
of minutes (the charts' alone are about 40 MB), and some 100 bytes a job, about 22 MB a year
at the busiest pace D24 counts on (600 jobs a day). The VMs with no job and the events are a
few rows a day.

## Consequences

- Never kept: the runner's single-use config, the App's key or tokens, anything a job prints
  (its log stays on GitHub, D10). The key and tokens never reach the manager, which records
  all of this (AGENTS.md); a test holds that the runner's config and a job's output are not
  in the file. An error kept with a VM is minitart's, Tart's or GitHub's words about
  starting it (cloning, booting, registering its runner), from before its runner ran.
- Times are milliseconds since 1970, as elsewhere in the file. Read a job's start-up with
  `sqlite3`:

  ```sh
  sqlite3 -json ~/.minitart/history.db "select vm, seen_at - queued_at as github_ms,
    booted_at - cloned_at as boot_ms, listening_at - registered_at as connect_ms,
    job_at - listening_at as take_ms from jobs order by ended_at desc limit 20"
  ```

- A VM's memory and CPU are those of its macOS process, which includes the guest's own use of
  the memory it was given; a Mac where `ps` could not be read keeps none. The demo makes them
  up as its charts do, and its reasons for waiting for the last week only.
- The pages are sent a job without what is kept only for analysis: `/api/state` and
  `/api/jobs` carry what they did before.
- Why jobs waited is kept only in minutes the charts kept: a minute whose points could not be
  read has neither. A round is the manager's poll (every few seconds).
- Who asked for a drain is what the request says, from a short list: the menu bar app does not
  say yet, and is kept as not known. An upgrade that finds minitart drained already makes the
  drain its own, so the restart after it is kept as the upgrade's. So is that of
  `minitart upgrade --now`, which drains without waiting.
- An image built by `minitart image build` is kept by that command, beside the running
  minitart; a build that cannot open the history says so and goes on.
- A restart while queued jobs wait sees them again at its first poll: their first-seen time is
  that one, and the events say minitart started then.
