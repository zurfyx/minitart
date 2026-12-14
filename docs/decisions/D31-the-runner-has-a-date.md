# D31: An image's runner has a date, and minitart says it

Status: `DECIDED`

## Decision

minitart works out when GitHub stops giving the runner each kind's VMs run jobs, and says it,
louder as the date comes. That runner is the image's, or the newer one minitart keeps on the
Mac and sends in (D32), which follows GitHub's releases within the hour; so the date is said
only when minitart cannot get the newest runner, and a rebuilt image is the fix:

- **The date is GitHub's own.** GitHub's runner deprecation API
  (`GET /repos/{repo}/actions/runners/deprecations/{version}`) answers when a version may no
  longer run jobs (`runtime_deprecates_at`) and no longer register
  (`registration_deprecates_at`). Each VM registers a runner of its own, so the earlier of the
  two is the date. minitart asks it with the App's installation token, of a repo the App is
  on (a served one first), once a day for each version in an image, an hour after a read that
  failed, and again after a runner is refused, at most once in ten minutes. While minitart
  starts, before it has read the repos, it says no date at all, and asks right after its
  first poll. Dates are said in UTC, as GitHub gives them.
- **Without GitHub, an estimate.** When the API cannot be read (no App yet, no repo, GitHub
  failing), the date is the day the first runner release newer than the image's was
  published, plus 30 days, and is said as "around" that day. Gone by, it says GitHub "may
  have stopped" giving the runner jobs, never that it did. The releases are read once a day,
  without the App.
- **Health has the date** from the moment there is one, as advice. From a week before it, and
  past it, it is something to fix: `doctor` fails, Health counts it, the menu bar asks for
  the owner, and the dashboard's headline names it, after "no job can start", "cannot read
  GitHub" and "not connected", and before everything else (D23). Each says the command:
  `minitart image build <kind>`.
- **A runner refused is said as such.** The runner in a VM is started with
  `ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1`, so that a runner GitHub refuses as
  too old exits with code 7 instead of 0. minitart takes that exit as "rebuild the image",
  not as a VM that failed: the activity list says it, the headline names it, the queue's jobs
  say why they wait, and the date is asked again.
- **Past GitHub's date, the queue explains itself.** A queued job of that kind says GitHub
  stopped giving its runner jobs, and the command; a VM no job came for says the same when it
  is removed. VMs are still started: a date GitHub has not yet enforced costs nothing, and a
  job a runner of that kind took past its date (one seen since minitart started, or among the
  jobs that ended lately) turns "gives no jobs" into "out of date". Only GitHub's own date or
  a refusal says jobs stopped; an estimate does not.
- **Only a kind that runs.** A kind that is turned off, or has no image, is not named.

Rebuilding stays the owner's command (D11).

## Why

GitHub enforces runner versions on self-hosted runners: "The runner must stay up to date by
installing each new runner release within 30 days of its publication", and "when a critical
security update is published, GitHub Actions will pause job queuing to the runner" until it
has the update (changelog, 2026-06-12, "Minimum version enforcement timeline for self-hosted
runners"; in full force since 2026-09-29). A runner that updates itself never notices. The
runner baked into an image never updates, since each VM is a fresh copy of the image.

When the date passed, nothing failed loudly: VMs booted, got no job and were deleted, again
and again, while jobs sat queued on GitHub, and `doctor` said only a quiet note that a newer
runner was out.

The API is exact where the estimate is not: GitHub's dates do not follow the 30-day rule to
the day (it gave 2.337.0 until 25 December 2026, nearly three months after 2.338.0), it says
"no date yet" for a runner GitHub has not set one for, and it is the only way to know of a
critical release, which no release note marks. The App already holds Administration, which
the API needs (read), and the answer is one request per version a day.

## Consequences

- The runner version is the kept one (D32) when it is newer, otherwise what
  `minitart image build` recorded in `images.json`. An image built otherwise, with nothing
  kept, has no date.
- A runner older than 2.333.0 does not know the exit code and exits 0 when refused; the date
  still says it.
- A date only estimated can be early (GitHub's dates come later than the 30 days, so far):
  from a week before it the headline says the runner is out of date, and that GitHub "may
  have stopped", while GitHub may still serve it. With an App and the API answering, that
  happens only when GitHub cannot be read.
- With an App installed on no repo, there is no repo to ask with, and no date is said.
- A critical release GitHub has not put in the API yet is found when a runner is refused, not
  before.
