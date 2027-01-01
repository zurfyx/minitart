# minitart

**GitHub Actions runners on your own Mac mini.** minitart runs every job in a fresh virtual
machine and deletes it when the job ends. A job reaches the internet and nothing of yours:
not your files, not your keychain, not your home network.

It is a very small manager, with a dashboard, on top of three things other people maintain:
Apple's hypervisor, [Tart](https://tart.run) and GitHub's own runner. It works best on one
Mac with a handful of active private repos. See [the security model](docs/security.md) for
how it keeps your Mac and your network out of a job's reach.

**[Try the demo](https://demo.minitart.dev)**

<picture>
  <source srcset="site/public/dashboard-dark.png" media="(prefers-color-scheme: dark)" />
  <img src="site/public/dashboard-light.png" alt="The minitart dashboard: what needs you, a timeline of the last hour's VMs, and the Mac's CPU, memory, network, disk and GPU" />
</picture>

## What you get

- **macOS and Linux jobs on the same Mac.** Up to two macOS VMs (Apple's limit) and up to 26
  Linux VMs, as many as the memory holds. Linux VMs have Docker.
- **A clean machine for every job.** A VM is cloned in under a second, runs one job, and is
  deleted.
- **A network that is an allowlist.** A VM can send to public internet addresses and nowhere
  else. Your router, your NAS and your tailnet are out of reach without being listed.
- **You choose the repos twice.** minitart is a GitHub App you create in one click and
  install on repos; a repo is served once you also turn it on in the dashboard. Installing
  the App on your whole account by mistake serves nothing. Public repos are skipped unless
  you turn them on.
- **Nothing to configure by hand.** No file to write. VM counts and sizes start from what
  the Mac can hold and change in the dashboard, Linux and macOS each sized for its jobs. It
  saves them as plain JSON you can back up.
- **A dashboard**: one line that says what needs you, a timeline of the last hour's VMs, the
  Mac's CPU, memory, network, disk and GPU, and every job of the past year, with its log while GitHub
  keeps it. On the Mac itself, or on your Tailscale tailnet if you want it there, and as an
  app in the Dock or on a phone. A History view goes back over the Mac's CPU, memory,
  network, disk, what it writes to its disk, and GPU as far as they are kept, and a Usage view counts the minutes run, with
  other providers' list prices beside them for reference.
- **In the menu bar, if you want it.** `brew install zurfyx/tap/minitart zurfyx/tap/minitart-app`
  adds a menu bar app that shows whether minitart is busy or needs you, and installs minitart
  with it.
- **Small enough to read.** TypeScript that Node runs as it is; no build, no runtime
  dependencies.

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

You need an Apple silicon Mac on macOS 26 or newer, and Homebrew, which brings Node (from a
checkout you need Node 24 or newer).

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

The app's mark says how things are: a prompt when idle, the number of jobs running, an
exclamation mark when minitart needs you, and a pause sign while it drains. Its menu says what
the dashboard's headline says, lists the jobs running, opens the dashboard, drains and
resumes, and offers to start minitart, finish the setup or upgrade it when one is due. It
opens at login; its Settings menu turns that off.

<picture>
  <source srcset="site/public/menu-bar-dark.png" media="(prefers-color-scheme: dark)" />
  <img src="site/public/menu-bar.png" width="447" alt="minitart's menu bar app open: the mark with 6 on its screen, the headline, the jobs running with how long each has run, what waits, Open Dashboard, Drain, Settings and Quit" />
</picture>

### 2. Connect GitHub

The dashboard opens by itself, at <http://127.0.0.1:4141>. Click **Create the GitHub App**,
and on GitHub choose "Only select repositories" and pick yours. Back in the dashboard, under
**GitHub**, click **Serve** on each. Jobs with a minitart label start running.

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
Python with `pip`, and `gh`. The macOS image is Cirrus Labs' macOS 26 with Xcode and its iOS
simulator, Homebrew, fastlane, Node, Ruby and `gh`. For macOS jobs without Xcode, their base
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

GitHub stops accepting old runner versions a few weeks after a new one is out. minitart keeps
the newest runner on the Mac and sends it into VMs whose image is older
([D32](docs/decisions/D32-the-newest-runner-is-sent-in.md)), so that needs nothing from you.
Rebuild an image now and then for the OS's patches and new tools.

### When jobs do not start

- **The dashboard says a VM failed to start.** Look in **Activity**, on the **Health**
  view: the warning for that VM ends with what Tart said. A third macOS VM is refused by
  macOS itself, and that includes a macOS VM of your own, or an image being built.
- **"Its runner never reached GitHub."** The VM booted and could not get out. A VPN on the
  Mac with a small MTU (an exit node, a corporate VPN) stalls TLS inside VMs.
- **Nothing happens at all.** `minitart doctor`.

## What it does not do

- **No fallback.** If the Mac is off or asleep, jobs wait in GitHub's queue.
- **No x86.** Linux VMs are arm64. Jobs that need x86 stay on `ubuntu-latest`.
- **No caches between jobs.** Use `actions/cache`, or put what every job needs in the image.
- **No secrets from the Mac.** A job gets its secrets from GitHub, as on a hosted runner.
- **No fleets.** One Mac.

## Documentation

The same pages are at [minitart.dev/docs](https://minitart.dev/docs), which reads this section
for its sidebar.

### Using minitart

| Page                                                              | What it covers                                                         |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Setup](docs/setup.md)                                            | Setting a Mac up, step by step                                         |
| [The dashboard from another device](docs/tailnet.md)              | Opening the dashboard from your phone or laptop, over Tailscale        |
| [Moving a repo from GitHub's runners](docs/moving-from-github.md) | Naming the runner, the tools a step calls, caches, public repos        |
| [Security](docs/security.md)                                      | What a job can and cannot do, and what is not covered                  |
| [Command reference](docs/commands.md)                             | Every command and flag, made from the same source as `minitart --help` |

## Read more

How minitart is built, for whoever changes it:

- [Product](docs/product.md): what it is and what it promises
- [Architecture](docs/architecture.md): how it works, in one page
- [Decisions](docs/decisions/README.md): every consequential choice, with its reasons

## Licence

MIT. Tart and Softnet have their own licences (source-available; free for this use).
