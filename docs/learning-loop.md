# The learning loop

An agent looks over what minitart keeps of its own work, finds what made jobs fail, wait or run
slowly, and brings the owner a fix or an answer. What the records could not show, it learns to
see. Why it is done, and why this seldom:
[D41](decisions/D41-an-agent-looks-over-the-records.md).

This page is all an agent needs to run it. Whoever runs it keeps it true.

```
 jobs run ──► history.db, minitart.log ──► the agent looks
    ▲                                            │
    │                        a fault? minitart's, the Mac's or the job's?
    │                                            │
 the owner upgrades                   a cause that was measured
    │                                            │
    └── the owner merges ◄── a pull request, or an answer with its numbers
              │
              └──► did it hold? ──► what could the records not show?
```

## Before it starts

It runs on the Mac that runs minitart, in the owner's account, with `sqlite3`, and with `gh`
signed in to read the served repos.

1. **Agree on how long.** Without an answer: a look a week for four weeks. The day after an
   upgrade with a fix of the loop's, only [that fix](#a-fix) is looked at.
2. **Open a scorecard**, `learning-loop/scorecard.md` in the agent's own folder, never in the
   repository. For each look: what it found, what the owner found first, what was no fault and why,
   and each pull request with its state. Whoever goes on with the loop needs nothing else.
3. **Have something wake it**, told where the scorecard is. Know what stops that timer, and tell
   the owner how to start it again.

To start it, this is enough:

> Run the learning loop on minitart for four weeks, as in `docs/learning-loop.md`.

## A look

From the last look until now: set `days` to that, and to 14 for the first. Everything here only
reads. In zsh or bash:

```sh
db() { sqlite3 -readonly -header -column ~/.minitart/history.db "$1"; }
days=7
since="(unixepoch() - $days * 86400) * 1000"
```

What the owner said comes first, before anything the records say. Then, in this order:

**1. What changed.** Upgrades, restarts and settings. A bad day often begins at one of them.

```sh
db "select datetime(at / 1000, 'unixepoch', 'localtime') as time, kind, detail
  from events where at > $since order by at"
```

**2. What was lost.** A job that is `lost`, or a VM that ran none, is the nearest thing to a fault
of minitart's own. Each one is explained.

```sh
db "select pool, conclusion, stop_reason, count(*) as jobs from jobs
  where ended_at > $since group by 1, 2, 3 order by 4 desc"
db "select datetime(ended_at / 1000, 'unixepoch', 'localtime') as time, vm, repo, job_name, job_id,
    stop_reason from jobs where conclusion = 'lost' and ended_at > $since"
db "select datetime(ended_at / 1000, 'unixepoch', 'localtime') as time, vm, stop_reason, error
  from unused_vms where ended_at > $since"
awk -v from="$(date -u -v-${days}d +%Y-%m-%dT%H:%M)" '$1 ~ /^20/ && $1 >= from' \
  "$(brew --prefix)/var/log/minitart.log" |
  grep -E ' WARN |stopped by something else' | grep -v ' WARN GitHub: '
```

The log is in UTC; the queries print the Mac's own time.

**3. What got slower.** The steps before a job starts, a day at a time.

```sh
db "select date(ended_at / 1000, 'unixepoch', 'localtime') as day, pool, count(*) as jobs,
    round(avg(booted_at - cloned_at) / 1000.0, 1) as boot_s,
    round(avg(listening_at - booted_at) / 1000.0, 1) as connect_s,
    round(avg(job_at - listening_at) / 1000.0, 1) as take_s,
    sum(job_at - queued_at > 600000) as waited_10_min
  from jobs where ended_at > $since group by 1, 2"
```

**4. Why jobs waited.** In minutes. `unexplained` has a job queued with no VM on its way, a VM of
its kind to spare, and none of the reasons kept with the minute: memory, a drain, the network not
closed, GitHub's rate limit. It is a lead, not a fault. Single minutes are mostly a job that came
late in its minute. For several in a row, look first for what the minute does not keep: a VM that
had failed to start (`unused_vms`), an image being built (`events`), a VM slow to be deleted, or
Tart not answering (the log). The counts are each minute's peaks over all repos, so a short wait
can also be hidden.

```sh
max() { plutil -extract "$1.max" raw ~/.minitart/settings.json; }
db "with m as (select *, coalesce(memory_held, 0) + coalesce(draining, 0) + coalesce(blocked, 0)
      + coalesce(backoff, 0) > 0 as known from samples where at > $since)
  select sum(queued_linux > 0) as linux_queued, sum(queued_macos > 0) as macos_queued,
    sum(queued_linux + queued_macos > 0 and memory_held > 0) as held_for_memory,
    sum(not known and queued_linux > starting_linux
      and running_linux + starting_linux < $(max linux)) as linux_unexplained,
    sum(not known and queued_macos > starting_macos
      and running_macos + starting_macos < $(max macos)) as macos_unexplained,
    sum(poll_failed > 0) as github_failed, sum(cpu_vms + cpu_other >= 850) as cpu_over_85,
    count(*) as minutes from m"
```

**5. What a busy Mac does to a job.** The same job, by how much of the Mac's CPU was in use while
it ran, from the minute it began in.

```sh
db "with ran as (select repo, job_name, conclusion, (ended_at - job_at) / 60000.0 as minutes,
      (select avg(cpu_vms + cpu_other) / 10 from samples
        where at between job_at - 60000 and ended_at) as cpu
    from jobs where ended_at > $since and job_at is not null
      and conclusion in ('success', 'failure'))
  select repo, job_name,
    case when cpu < 50 then 'under 50' when cpu < 85 then '50 to 85' else 'over 85' end as mac_cpu,
    count(*) as jobs, sum(conclusion = 'failure') as failed, round(avg(minutes), 1) as minutes
  from ran where cpu is not null group by 1, 2, 3 having jobs >= 10 order by 1, 2, 3"
```

**6. Which step failed.** GitHub knows, and minitart keeps the id to ask with.

```sh
failed=$(mktemp)
sqlite3 -readonly ~/.minitart/history.db "select repo || '/actions/jobs/' || job_id from jobs
    where conclusion = 'failure' and job_id is not null and ended_at > $since" |
  xargs -P 6 -I {} gh api "repos/{}" --jq \
    '[.name, (first(.steps[] | select(.conclusion == "failure") | .name) // "none"),
      .head_branch, .url[23:]] | @tsv' > "$failed"
cut -f 1,2 "$failed" | sort | uniq -c | sort -rn
```

`$failed` has each job's branch and its path. `gh api --allow-escape-sequences <path>/logs` is the
log of one.

## Whose fault is it?

- **The job's own.** A test that fails on a calm Mac too, or on one branch only, is that repo's.
  Tell the owner; it is not mended here.
- **The Mac's.** Several VMs that end within seconds have one cause outside them: a logout, a
  crash (`last`, `/Library/Logs/DiagnosticReports`), or another program that stopped them.
- **Another tool's.** macOS VMs started by hand count towards macOS's limit of two.
- **GitHub's.** A reading that failed and worked at the next round is nothing.
- **Minitart's** is what is left.

Before a number is believed:

- **Two things together are not a cause.** Read the logs of the jobs that failed. A step that ran
  into its time limit while its tests still passed was slow; one that printed nothing hung.
- **The same failure several times on one branch is one failure.**
- **A few jobs prove nothing.** Give the count beside every percentage, and look back further.
- **`peak_mem_mb` is not what a VM holds.** It is the resident size, which has files macOS can
  drop. `footprint <pid>` of the VM's process leaves them out.

## A fix

First ask who has it already: open pull requests, the decision register, and the owner's other
chats. Then, as for any change, `AGENTS.md`: the cause, a test seen to fail without the fix, one
pull request per problem.

- **The owner merges everything** ([D12](decisions/D12-pr-workflow.md)). The loop has no exception.
- **How VMs start is changed on numbers only.** First show from the records what the change would
  have done: how many jobs it would have helped, and how many it would have made wait.
- **A fix outside minitart** (a workflow's time limit, a test) is a recommendation to the owner.
- **The Mac is at work.** The loop starts no VM, drains nothing and changes no setting without
  asking. Heavy work goes one after another.

The day after the upgrade that has a fix, run the query that showed the problem again: gone, still
there, or too few jobs to say. One that is still there is open again.

## What it could not see

For each fault the owner found first, ask why the loop did not.

- **Nothing kept it.** Ask first whether GitHub or macOS can still be asked. If not, propose what
  to keep, within what [D30](decisions/D30-what-is-kept-to-improve-minitart.md) allows.
- **It was there, and overlooked.** Change a step above.
- **No record could tell.** The dashboard and the menu bar app keep nothing of how they look or
  are used. Once a month, and after a change to either, look at them with `pnpm demo`.

## The summary

After each look, short enough for a phone: what was found and how sure it is, what is open, what
needs the owner, each with a recommendation, and what was not checked. A look that found nothing
says so in a line.

**This repository is public.** Names of private repos, jobs, branches and people stay out of it,
and so do their logs: in a page, a pull request or an issue, say how many and how often.

## Keeping this page

When a look taught something about how to look, rewrite the step it changes, in a pull request of
its own. What was found stays in the scorecard.
