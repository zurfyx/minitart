# D41: An agent looks over the records, once a week, and the owner merges

Status: `DECIDED`

## Decision

- **An agent looks over what D30 keeps** once a week, by
  [`docs/learning-loop.md`](../learning-loop.md). After an upgrade it only looks whether its own fix
  held. The page is the whole procedure, so that any
  agent can run it.
- **It merges nothing.** [D12](D12-pr-workflow.md) holds as it does for every change.
- **The loop needs nothing added to minitart.** It reads `history.db`, minitart's log and GitHub, with
  `sqlite3`, `grep` and `gh`.
- **Why a job failed is asked of GitHub, not kept.** The records have the job's id, and GitHub
  has the step that failed and the log.
- **What the agent reads goes to the company that runs its model**, unless the model runs on the
  Mac: names of repos, jobs and people, and the logs it opens. minitart itself still sends the
  records nowhere (D30). The owner accepts this by starting the loop, timer and all. minitart
  never starts it.

## Why

D30 keeps the records for this, and a look by hand came only now and then. A first look over two
weeks and 9,379 jobs showed what there is to find. None of the eight jobs lost was traced to
minitart, so a look every few hours, as an app in daily use may need, would find nothing most
times. What it did find was how a busy Mac slows a job, which takes days of jobs to see.

## What was looked into

- **Keeping the failed step with each job.** Asked afterwards, GitHub named it for all 279 jobs
  that failed in those two weeks, in half a minute. A column would repeat that. It would also bring
  a job's own text into the file: a step without a name is called by its command, with the
  workflow's expressions filled in, and D30 keeps nothing of the kind.
- **Starting no VM while the Mac's CPU is busy**, as [D22](D22-a-vm-needs-its-memory-first.md)
  does for memory. Not done. Over two weeks the CPU was at 85% or more in 7.5% of the minutes, in
  530 spells of two minutes at the median. The job it slowed most ran for 20 minutes and more. A
  check at the start sees the minute it starts in, not the twenty that follow. Of nine kinds of
  job looked at over a month, two failed clearly more often on a busy Mac. One was slowed until it
  met its own time limit. In the other, one test that measures movement on the screen was most of
  the failures on a busy Mac. Both are mended where they are, not by a longer queue.
- **Pictures of the dashboard**, taken as it is used. Left out: it changes seldom, and
  `pnpm demo` shows every state of it.

## Consequences

- GitHub's memory is the limit: a job's log is gone after the days its repo keeps it, and the
  records outlive it. A weekly look is well inside that.
- The loop needs `gh` with the owner's sign-in. minitart's own App key is not used for it.
- What a look finds about the owner's repos stays with the agent that looked. This repository is
  public.
