# minitart

**Run GitHub Actions on the Mac you already own.** Push to GitHub, and your Mac runs the job in a
fresh Linux or macOS virtual machine that can't see your files. There's no per-minute bill, and when
the job ends, the machine is deleted.

minitart is free and open source. It needs an Apple silicon Mac that can stay on, and it's made for
private repos. [Is minitart for you?](docs/is-it-for-you.md) says what you get, and what people ask
first.

**[Try the demo](https://demo.minitart.dev)**

<picture>
  <source srcset="site/public/dashboard-dark.png" media="(prefers-color-scheme: dark)" />
  <img src="site/public/dashboard-light.png" alt="The minitart dashboard: what needs you, a timeline of the last hour's VMs, and the Mac's CPU, memory, network, disk and GPU" />
</picture>

## Why you'd want it

- **No minutes to count.** GitHub doesn't charge for jobs on your own machine today, so you can test
  every push.
- **You stop running the tests yourself.** Push, and get on with something else. The result shows up
  beside the commit.
- **Everyone on the repo gets the same check.** Collaborators don't need a Mac, or Xcode, or your setup.
- **Your coding agents already know how it works.** It's plain GitHub Actions. They can push, read the
  log and fix what failed, with no script of yours to explain.
- **Your Mac stays yours.** A job can't read your files or reach your home network, whoever wrote the
  code. [Security](docs/security.md) says exactly what that covers, and `minitart selftest` checks it
  from inside a VM.
- **Every job starts clean.** The last job's leftovers went with its machine.
- **You can see what's going on.** The dashboard shows what's running, what's waiting and why, on the
  Mac or on your phone. It keeps a year of jobs, the minutes they used and charts of the Mac, and
  opens a job's log while GitHub still has it.
- **You can go back any time.** Your workflows and secrets stay on GitHub. Change one label and the
  job runs there again.

minitart is TypeScript that Node runs as it is, with no build step and no runtime dependencies: the
code you read is the code that runs. Under it are Apple's hypervisor, [Tart](https://tart.run) and
GitHub's own runner.

## At a glance

|            |                                                                                                |
| ---------- | ---------------------------------------------------------------------------------------------- |
| Your Mac   | Apple silicon, macOS 26 or newer, logged in. minitart looks after one                          |
| macOS jobs | Up to 2 at once, which is Apple's limit. Xcode, and iOS, watchOS, tvOS and visionOS simulators |
| Linux jobs | Up to 26 at once, as many as the memory holds. Ubuntu on arm64, with Docker                    |
| Free disk  | About 30 GB for Linux jobs, and 100 GB more for macOS jobs                                     |
| VM start   | About 15 seconds for Linux and 36 for macOS until it has its job, on one Mac mini              |
| Mac is off | Jobs wait in GitHub's queue, which fails them after 24 hours                                   |
| Price      | Free, under the MIT licence                                                                    |

## Use it in a workflow

```yaml
jobs:
  test:
    runs-on: minitart-linux # or minitart-macos
```

To switch between your Mac and GitHub's runners without editing workflows:

```yaml
runs-on: ${{ vars.RUNNER_LINUX || 'ubuntu-latest' }}
```

Set the repository variable `RUNNER_LINUX` to `minitart-linux` to use the Mac. Delete it to
go back.

## Set it up

You need Homebrew, which brings Node.

### 1. Install and start

```bash
brew install zurfyx/tap/minitart
minitart start
```

On the first line, Homebrew asks whether to trust minitart's formula and whether to go on:
press `y`. The first `minitart start` lists what it changes on the Mac and asks before it changes
anything:

- it installs [Tart](https://tart.run) and Softnet, the network filter, from their own tap;
- it lets Softnet run as root;
- it adds a firewall rule that keeps VMs off the Mac's own services.

The last two need the Mac's password, once. Then it builds the image for Linux jobs, from
Ubuntu (a 3 GB download), and keeps minitart running in the background, from every login. A
step that fails is named, and `minitart start` again carries on from there.

**With a menu bar app.** `brew install zurfyx/tap/minitart zurfyx/tap/minitart-app` installs
minitart and a Mac app for it. Choose **Start minitart in Terminal** in its menu: it runs the
same `minitart start`.

It shows the jobs running and what waits, and says when minitart needs you.

<picture>
  <source srcset="site/public/menu-bar-dark.png" media="(prefers-color-scheme: dark)" />
  <img src="site/public/menu-bar.png" width="447" alt="minitart's menu bar app open: the mark with 6 on its screen, the headline, the jobs running with how long each has run, what waits, Open Dashboard, Drain, Settings and Quit" />
</picture>

### 2. Connect GitHub

The dashboard opens by itself, at <http://127.0.0.1:4141>. Click **Create the GitHub App**,
and on GitHub choose "Only select repositories" and pick yours. The App is yours alone. It asks for
Administration, because GitHub has no narrower permission for adding a runner to a repo.

Back in the dashboard, under **GitHub**, click **Serve** on each repo. Jobs with a minitart label
start running. A repo you have not turned on here is never served, and a public one is skipped
unless you allow it.

### 3. For macOS jobs

```bash
minitart image build macos   # with Xcode: downloads about 70 GB the first time
```

To see for yourself what a job can reach, run `minitart selftest`. [docs/setup.md](docs/setup.md)
has each step in full, and how to do the setup by hand.

### Keeping it up

To upgrade, `minitart upgrade`: it waits for running jobs, upgrades minitart, Tart and
Softnet together (and the menu bar app, if you have it), and asks for your password once
to put Softnet's permission back and install a newer firewall rule when there is one.
After a plain `brew upgrade`, minitart finishes its running jobs and restarts itself.

minitart keeps the Mac awake while it runs, so that it can take a job at any time. On a Mac with a
battery it does so only while jobs run. The dashboard's **Settings** change that, and the Mac's own
sleep setting stays as it is.

The Mac has to stay logged in. After a restart nothing runs until someone logs in, unless
automatic login is on, and that needs FileVault off. Which you prefer is yours to choose;
`doctor` tells you where you stand.

### What a job starts with

The Linux image is Ubuntu with a 50 GB disk, Docker, `build-essential` (gcc, g++, make), `git`, `curl`, `jq`,
Python with `pip`, and `gh`. The macOS image is Cirrus Labs' macOS 26 with Xcode and its
simulators, Homebrew, fastlane, Node, Ruby and `gh`. For macOS jobs without Xcode, their base
image is less than half the download:

```bash
minitart image build macos --from ghcr.io/cirruslabs/macos-tahoe-base:latest
```

That is far less than GitHub's hosted images, on purpose: an image has what GitHub's has and
no setup action provides ([D11](docs/decisions/D11-images-are-built-on-the-mac.md)). A job
that calls `node`, `go` or `cargo` on Linux installs it first, with `actions/setup-node` and
the like. Moving a repo from GitHub's runners:
[docs/moving-from-github.md](docs/moving-from-github.md).

The dashboard's **Settings** open with your images: what each has, and whether there is a newer
version. To update one, press **Update now** there, or run `minitart image build macos`. It starts
from the image you chose before, in its newest version.

Do that now and then for the OS's patches and new tools. minitart
[keeps GitHub's runner current](docs/setup.md#later) by itself.

### When jobs do not start

- **The dashboard says a VM failed to start.** Look in **Activity**, on the **Health**
  view: the warning for that VM ends with what Tart said. A third macOS VM is refused by
  macOS itself, and that includes a macOS VM of your own, or an image being built.
- **"Its runner never reached GitHub."** The VM booted and could not get out. A VPN on the
  Mac with a small MTU (an exit node, a corporate VPN) stalls TLS inside VMs.
- **Nothing happens at all.** `minitart doctor`.

## What it does not do

- **No x86.** Linux VMs are arm64. Jobs that need x86 stay on `ubuntu-latest`.
- **No caches between jobs.** Use `actions/cache`, or put what every job needs in the image.
- **No secrets from the Mac.** A job gets its secrets from GitHub, as on a hosted runner.

## Documentation

The same pages are at [minitart.dev/docs](https://minitart.dev/docs), which reads this section
for its sidebar.

### Using minitart

| Page                                                              | What it covers                                                         |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Is minitart for you?](docs/is-it-for-you.md)                     | What you get, what your Mac needs, and when something else is better   |
| [Setup](docs/setup.md)                                            | Setting a Mac up, step by step                                         |
| [The dashboard from another device](docs/tailnet.md)              | Opening the dashboard from your phone or laptop, over Tailscale        |
| [Moving a repo from GitHub's runners](docs/moving-from-github.md) | Naming the runner, the tools a step calls, caches, public repos        |
| [Upload to TestFlight](docs/testflight.md)                        | From a tag to a signed build on TestFlight, with one key               |
| [Security](docs/security.md)                                      | What a job can and cannot do, and what is not covered                  |
| [Command reference](docs/commands.md)                             | Every command and flag, made from the same source as `minitart --help` |

## Read more

How minitart is built, for whoever changes it:

- [Product](docs/product.md): what it is and what it promises
- [Architecture](docs/architecture.md): how it works, in one page
- [Decisions](docs/decisions/README.md): every consequential choice, with its reasons

## Licence

MIT. Tart and Softnet have their own licences (source-available; free for this use).
