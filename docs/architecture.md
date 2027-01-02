# Architecture

One Node process on the Mac. It asks GitHub what is queued, starts a VM for each job, and
deletes the VM when its job ends. A page served by the same process shows what it is doing.

```
            GitHub                                  this Mac
  ┌──────────────────────┐   HTTPS, outbound   ┌────────────────────────────────────────┐
  │ queued jobs          │◄────────────────────│ minitart (src/)                        │
  │ runner registrations │   every few seconds │   manager   poll, plan, start, delete  │
  │ job logs             │                     │   dashboard 127.0.0.1:4141             │
  └──────────▲───────────┘                     │        │ tart clone / run / exec / delete
             │                                 │   ┌────▼─────────┐  ┌──────────────┐   │
             │  HTTPS, outbound                │   │ VM: one job  │  │ VM: one job  │   │
             └─────────────────────────────────│───│ runner       │  │ runner       │   │
                                               │   └──────────────┘  └──────────────┘   │
                                               └────────────────────────────────────────┘
```

Nothing connects in. The manager and the runners only make outbound HTTPS requests, so the
Mac needs no open port, no public address and no tunnel
([D02](decisions/D02-the-manager-polls.md)).

The menu bar app (`app/`, [D26](decisions/D26-a-menu-bar-app.md)) is a second client of the
dashboard on this Mac: it reads `GET /api/state` every three seconds and sends
`POST /api/drain`, and when minitart does not answer it looks for its install and its
service. The fields it reads (`app/Sources/MinitartCore/State.swift`) are a contract: rename
or remove one only with the app.

## The life of a job

1. **Poll.** Every few seconds the manager lists, for each watched repo, the workflow runs
   that have not completed, and their jobs. Requests carry the last ETag, so an unchanged
   answer costs nothing against the rate limit.
2. **Route.** A queued job is minitart's if its `runs-on` names `minitart-linux` or
   `minitart-macos` ([D08](decisions/D08-two-labels.md)). Other jobs are ignored.
3. **Plan** (`src/schedule.ts`, pure). Oldest job first: a job is covered by a VM already
   starting or waiting for its repo; otherwise it gets a new VM if its kind has a free slot.
4. **Start.** If the Mac has the memory for one more VM of the job's kind right now
   ([D22](decisions/D22-a-vm-needs-its-memory-first.md)); otherwise the job waits.
   `tart clone` the kind's image (copy-on-write, under a second), set the kind's CPUs and
   memory,
   `tart run` it headless on the isolated network, and wait for the guest agent.
5. **Newest runner.** If the Mac keeps a runner newer than the image's, `tart exec` sends it
   in on standard input, in 8 MB pieces; the guest checks it against GitHub's checksum and
   unpacks it beside the image's. If that fails, the image's runner runs
   ([D32](decisions/D32-the-newest-runner-is-sent-in.md)).
6. **Register.** The manager asks GitHub for a just-in-time runner config for that repo: a
   runner that exists for one job, named after the VM.
7. **Run.** `tart exec` starts the runner in the guest: the one sent in, or the image's.
   The config goes in on standard input and reaches the runner through its environment,
   never as an argument. The runner takes one job, and its output is the VM's log. A runner GitHub refuses as too old exits with
   code 7, which minitart says as "rebuild the image", not as a VM that failed
   ([D31](decisions/D31-the-runner-has-a-date.md)).
8. **Delete.** When the runner exits, `tart stop`, `tart delete`. The job is added to the
   done list with GitHub's link to it.

A VM that no job comes for (the run was cancelled, another runner took it) is deleted after
three minutes: its runner registration is removed first, and the VM is stopped only once
GitHub has let go of it. A VM that does not boot, or whose runner has not reached GitHub
within three minutes, is deleted and the job gets another; a kind whose VMs keep failing
waits longer before each new try, up to five minutes. A VM still up five minutes after
GitHub called its job done is stopped. On start, the manager deletes any job VM left by an
earlier run: job VMs are named `minitart-<kind>-<6 hex>`, and nothing else is touched. That
is one of the two times it runs `tart list` (the other is after a VM could not be deleted):
on macOS 27 each listing leaks kernel memory, so the loop asks Tart about nothing it can
read from disk.

When Homebrew installs another version under the running one, the manager drains, and minitart
ends once no VM is left; Homebrew's service starts the new version
([D36](decisions/D36-replaced-while-it-runs.md)).

When the manager stops, it deletes every VM. A job that was running fails on GitHub as
"runner lost" and can be re-run. minitart records a job as lost, not failed, whenever its VM
ended before its runner said how the job ended.

## What is kept to improve minitart

minitart is improved from how it is used, so `history.db` keeps more than the pages show
([D30](decisions/D30-what-is-kept-to-improve-minitart.md)), on the Mac only:

- with each job, the steps of its VM (cloned, booted, runner registered and listening, job
  taken, runner exited and its code, deleted), the size its VM was given, when minitart
  first saw the job queued, its run id and attempt, why its VM stopped, its VM's peak memory
  and CPU seconds, and its image's runner version and build date;
- the VMs that ran no job (failed to start, never reached GitHub, its runner refused as too
  old, no job came), with why, and their size and runner version;
- in each minute's row of the charts, why jobs waited: how many were queued and how many VMs
  started and ran, of each kind, the memory the start check read and how often it held a VM
  back, draining, and how GitHub's readings went;
- an event when minitart starts and stops, a drain begins or ends, the settings change, or an
  image is built.

The manager records each as it happens: the VM's steps in its lifecycle and in the runner's
output, the minute's counts on every round, the events where they are decided.
`GET /api/records` returns them, a week at most at a time. No secret and nothing a job prints
is kept. [The learning loop](learning-loop.md) is how an agent looks them over.

## Parts

| File                                                                         | What it is                                                                                                                               |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                                                                | The command line: `start`, `doctor`, `upgrade`, `drain`, `resume`, `image build`, `selftest`, `service install` and `uninstall`          |
| `src/manager.ts`                                                             | The loop above, and the state the dashboard shows                                                                                        |
| `src/schedule.ts`                                                            | Which jobs are minitart's, and which VMs to start (pure)                                                                                 |
| `src/tart.ts`                                                                | The `tart` command line, and the flags that isolate a VM                                                                                 |
| `src/github/`                                                                | The REST client, and the GitHub App: its JWT, tokens and manifest; `meter.ts` counts the requests for the GitHub view                    |
| `src/server.ts`                                                              | The dashboard's HTTP server: who may ask, and the files                                                                                  |
| `src/api.ts`                                                                 | What the dashboard's API answers, apart from HTTP, for the server and the demo (D28)                                                     |
| `src/tailnet.ts`                                                             | The tailnet names Tailscale forwards to the dashboard                                                                                    |
| `src/settings.ts`                                                            | Defaults from the machine; validation of what the dashboard saves                                                                        |
| `src/doctor.ts`                                                              | Is this Mac set up the way the security model assumes, and the commands that make it so                                                  |
| `src/first-start.ts`                                                         | `minitart start` typed in a terminal: the setup, one question, and the hand-over to the service (D37)                                    |
| `src/awake.ts`                                                               | Keeps the Mac awake while minitart runs, or only for jobs and image builds (D40)                                                         |
| `src/one-at-a-time.ts`                                                       | One run of the checks at a time, and one more when they are asked for meanwhile                                                          |
| `src/memory.ts`                                                              | What macOS has to spare for a new VM                                                                                                     |
| `src/mac-name.ts`                                                            | The name the Mac's owner gave it, for the dashboard                                                                                      |
| `src/selftest.ts`                                                            | Boots a VM and checks what it can reach                                                                                                  |
| `src/image.ts`                                                               | Builds the image job VMs are cloned from: the base (`images/*.sh`), GitHub's part (`images/github/*.sh`), and what it has                |
| `src/registry.ts`                                                            | What a registry has of an image, asked without downloading it: which version a tag stands for, and its size (D11)                        |
| `src/image-updates.ts`                                                       | Asks the registry once a day whether the image each kind's was built from has a newer version (D11)                                      |
| `src/image-builds.ts`                                                        | An image updated from the dashboard: where it is, its turn among the jobs' VMs, and stopping it (D38)                                    |
| `src/people.ts`                                                              | Who a login is on GitHub, for the card over a name: asked about once a day, checked, kept in memory (D39)                                |
| `src/runner-store.ts`                                                        | Keeps the newest runner on the Mac, checked, and sends it into VMs whose image is older (D32)                                            |
| `src/service.ts`                                                             | Installs the LaunchAgent                                                                                                                 |
| `src/upgrade.ts`                                                             | `minitart upgrade`: drain, upgrade (the menu bar app too, when installed), put right, restart                                            |
| `src/replaced.ts`                                                            | Another version installed under the one that runs: drain, then end for the service to start it (D36)                                     |
| `src/version.ts`                                                             | The version a release wrote, or `0.0.0-dev` for a checkout                                                                               |
| `src/site.ts`                                                                | The website's address (D15), for the usage text, the App's manifest and the demo's banner                                                |
| `src/testing/`                                                               | A GitHub and a Tart in memory, for the tests and `--demo`                                                                                |
| `firewall/`                                                                  | The pf rule that lets a VM reach the Mac for DNS only                                                                                    |
| `src/resources.ts`                                                           | CPU, memory, network, disk (its space, and what the Mac reads and writes, D33) and GPU over the last hour, for the charts                |
| `src/samples.ts`                                                             | Each minute of the charts, its average and peak, kept in `history.db` (D27)                                                              |
| `src/history-view.ts`                                                        | The History view's range: steps that fit it, VMs up in each (D27)                                                                        |
| `src/pricing.ts`                                                             | Other providers' list prices, with their sources and the date read                                                                       |
| `src/history.ts`                                                             | The jobs that ran, a year of them, in SQLite                                                                                             |
| `src/home.ts`                                                                | `~/.minitart`: its files, kept to the owner, and old VM logs pruned                                                                      |
| `src/demo.ts`, `src/demo-people.ts`                                          | The made-up jobs and VMs of `--demo`                                                                                                     |
| `src/demo-browser.ts`, `src/demo-page.ts`, `scripts/build-demo.mjs`, `demo/` | The demo at demo.minitart.dev: the dashboard and the made-up Mac, run in the browser (D28)                                               |
| `app/`                                                                       | The menu bar app: a Swift package, built by `scripts/app.sh` (D26)                                                                       |
| `dashboard/`                                                                 | The page: plain HTML, CSS and seven scripts (`app.js`, `view.js`, `images.js`, `charts.js`, `cost.js`, `find.js`, `people.js`), no build |
| `test/headline-cases.json`                                                   | The headline cases the dashboard and the menu bar app are both held to                                                                   |
| `Formula/`, `Casks/`, `scripts/release*.mjs`, `scripts/update-tap.sh`        | The formula's and the app cask's templates, and the release tooling                                                                      |
| `scripts/pr-checklist.mjs`                                                   | The pr-checklist job ([D13](decisions/D13-a-pull-request-shows-its-work.md))                                                             |
| `scripts/write-version.mjs`, `.github/workflows/live-site.yml`               | The commit each build is made from, at `/version.txt`; after a push to main, a check that both hosts serve it                            |
| `.github/workflows/`                                                         | `ci.yml`, `pr.yml`, `release.yml`, `release-app.yml`, `live-site.yml`                                                                    |
| `site/`                                                                      | minitart.dev: the landing page, and README.md and the published docs as its docs, built by Astro (D35)                                   |
| `src/cli.ts`, `scripts/cli-reference.mjs`                                    | The commands and flags, made into `--help` and `docs/commands.md`; `scripts/cli.test.mjs` holds the docs to them                         |
| `.vale/`, `.agents/skills/`, `scripts/docs-*.mjs`                            | The docs' prose rules, the skills an agent reads before docs or CLI work, and `pnpm docs:check`                                          |
| `cloudflare/`                                                                | The Workers that serve minitart.dev and demo.minitart.dev, their configs and Workers Builds commands (D15, D28)                          |
| `scripts/cloudflare.test.mjs`, `scripts/analytics.test.mjs`                  | The Workers' redirects and headers; the analytics tag on the site and nowhere else (D34)                                                 |

minitart has no build step and no runtime dependency: Node runs the TypeScript files as they are
([D07](decisions/D07-typescript-run-as-it-is.md)).

## GitHub

minitart is a GitHub App that the owner creates from the dashboard with one click (the App
manifest flow) and installs on the repos of their choice. A repo is served when the App is
installed on it and the owner has turned it on in the dashboard
([D03](decisions/D03-a-github-app-is-the-allowlist.md)).

| Permission                     | Why                                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| Administration: read and write | Register and remove a repo's self-hosted runners, and ask when a runner version stops getting jobs |
| Actions: read                  | List workflow runs and jobs; read job logs                                                         |
| Metadata: read                 | Required by GitHub for every App                                                                   |

The App subscribes to no events and its webhook is inactive.

| Request                                                    | When                                                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /app/installations`, `GET /installation/repositories` | Once a minute: what the App can see                                                                                                                                |
| `POST /app/installations/{id}/access_tokens`               | When a token nears its hour                                                                                                                                        |
| `GET /repos/{repo}/actions/runs?status={status}`           | Every poll, per watched repo, once for each status of a run that has not completed                                                                                 |
| `GET /repos/{repo}/actions/runs`                           | Every poll, per watched repo: the newest 100, for a run the lists by status miss                                                                                   |
| `GET /repos/{repo}/actions/runs/{id}/jobs`                 | Every poll, per active run                                                                                                                                         |
| `GET /repos/{repo}/actions/runs/{id}`                      | Once per run not seen in the lists: who triggered it                                                                                                               |
| `POST /repos/{repo}/actions/runners/generate-jitconfig`    | Once per VM                                                                                                                                                        |
| `DELETE /repos/{repo}/actions/runners/{id}`                | For a VM that got no job                                                                                                                                           |
| `GET /repos/{repo}/actions/jobs/{id}/logs`                 | When a log is opened                                                                                                                                               |
| `GET /repos/{repo}/actions/runners/deprecations/{version}` | Once a day per runner version in an image, of one repo: when it stops getting jobs. An hour after a failed read; after a refused runner, at most every ten minutes |
| `GET /users/{login}`                                       | When a card is opened over a name, about once a day for each: their name, and where their picture is (D39)                                                         |
| `GET https://avatars.githubusercontent.com/…`              | With that, their picture, asked for without a token                                                                                                                |

## On disk

`~/.minitart/`, readable by the owner only:

| File            | What                                                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.json`      | The App's id and private key. The one secret.                                                                                                       |
| `settings.json` | The repos that are served, and what the owner changed in the dashboard                                                                              |
| `images.json`   | The runner version each image was built with, from what, when, the image's name, which of the tools minitart looks for it has, and its versions     |
| `runners/`      | The newest runner release of each kind, when newer than its image's, named by version and checksum (D32)                                            |
| `history.db`    | Every job that ran, a year of them (D24), the charts' minutes, kept forever by default (D27), and what is kept to improve minitart (D30), in SQLite |
| `logs/`         | The manager's log and each VM's output                                                                                                              |

Everything else is rebuilt from GitHub and Tart on start.

## The dashboard

`http://127.0.0.1:4141`, served by the manager ([D10](decisions/D10-the-dashboard.md)).

- `GET /api/state`, and `GET /api/events` (server-sent events): running, queued, done,
  repos, health, activity, the version minitart is draining to restart as (`restartsAs`, D36),
  how many more VMs of each kind the memory to spare holds
  (`room`, null when macOS could not be asked), which kinds have an image (`images`, null until
  minitart has looked), and what each image is (`built`): its tools, versions and what it was
  built from, as `images.json` records them, and whether the registry has a newer version (D11),
  and where its update is (D38).
- `GET /api/resources`: the last hour of CPU, memory, network, disk (its space, and the bytes a
  second the whole Mac reads and writes, D33) and GPU, a point every ten seconds
  (a point a minute from before a restart),
  and the disk (`src/resources.ts`, [D23](decisions/D23-what-the-dashboard-leads-with.md)).
  Each minute of points is kept too (`src/samples.ts`,
  [D27](decisions/D27-the-charts-are-kept.md)). Apart
  from the state, which is sent on every change.
- `GET /api/vms/{name}/log`: what a VM printed, from memory while it runs and from
  `~/.minitart/logs` after it ends (the newest 50 VMs). `GET /api/jobs/{id}/log`: a finished
  job's log, fetched from GitHub, for jobs minitart ran.
- `GET /api/jobs?page=&repo=&result=&days=&q=&per=`: the history, 50 jobs a page (or `per`,
  fewer, without the counts: the search's few), newest first,
  of one repo, one result, the last few days and a search of their names, workflows, repos
  and who ran them if asked (`by:mona` is that login's alone), with how many ended each way
  ([D24](decisions/D24-a-year-of-history-in-sqlite.md)).
- `GET /api/people/{login}?wait=`: the card over a name: who a login is, what they ran in the last
  seven days and when their last job ended, for who has a job in the history. It answers at once,
  and says with `asking` that GitHub is being asked; with `wait=1`, it answers after GitHub has, or
  after three seconds.
  `GET /api/people/{login}/photo`: their picture
  ([D39](decisions/D39-a-card-over-a-name.md)).
- `GET /api/usage?days=`: each day's minutes by kind, and the price list
  ([D25](decisions/D25-usage-and-list-prices.md)).
- `GET /api/history?days=&end=`: the History view's range: the charts' minutes in steps that
  fit it, and the VMs up in each step (`src/history-view.ts`,
  [D27](decisions/D27-the-charts-are-kept.md)).
- `GET /api/records?from=&to=`: what is kept to improve minitart, of up to a week (the last
  day when not asked, a week from `from` when only it is): the jobs that ended, the VMs that ran no job, the events, and why jobs
  waited each minute ([D30](decisions/D30-what-is-kept-to-improve-minitart.md)).
- `GET /api/storage`: what the history, the VM logs and minitart's own log take, and how
  long jobs are kept.
- `POST /api/settings`: which repos are served, each kind's VM count and size, timings, and the Usage
  view's choices: the providers and runners compared, and what this Mac costs.
- `POST /api/image`: update a kind's image, or stop that: `{ pool, update }`, and never what to
  build from ([D38](decisions/D38-an-image-is-updated-from-the-dashboard.md)).
- `POST /api/drain`: start no new jobs and let the running ones finish, or resume. It may say
  who asks (`dashboard`, `app`, `cli`, `upgrade`), which is kept with the drain.
- `GET /setup/manifest`, `GET /setup/callback`: creating the GitHub App.
- `GET /manifest.webmanifest` and the icons: what makes the page an app a browser can
  install. There is no service worker: the page is live from minitart or nothing, and one
  could keep serving an old page after an upgrade.

The page's files are read once, when minitart starts, so a page and its API are of one version.

It listens on `127.0.0.1` and answers only connections from the Mac itself. To be on the
owner's tailnet, Tailscale Serve forwards a tailnet name to that port, and minitart answers
to the names `tailscale serve status` says are forwarded there
([D20](decisions/D20-the-dashboard-on-a-tailnet.md), `src/tailnet.ts`).
