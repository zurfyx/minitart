# Security

minitart runs code you did not review (a dependency, a third-party action) on a Mac that
also holds your keys, your files and a place on your home network. This page says what
stands between the two, what is checked, and what is not covered.

## What a job can and cannot do

A job runs as an administrator inside its VM. Assume it controls the VM completely.

| A job…                                              |          |                                                                                                                                       |
| --------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| reads this Mac's files, keychain or processes       | cannot   | The VM boundary: Apple's Virtualization framework. No folder is shared with a VM.                                                     |
| reads the clipboard                                 | cannot   | VMs start with `--no-clipboard`.                                                                                                      |
| reaches your router, NAS, printers, other computers | cannot   | Softnet forwards only to public internet addresses.                                                                                   |
| reaches your tailnet                                | cannot   | Same, and `100.64.0.0/10` is blocked by name.                                                                                         |
| reaches other VMs                                   | cannot   | Each VM has its own network. Another VM's address is private, so Softnet drops it; macOS does not forward between VM networks either. |
| uses IPv6                                           | cannot   | Softnet drops every frame that is not IPv4 or ARP. Read in its source; `selftest` does not test it.                                   |
| reaches the internet                                | can      | It has to: checkouts, packages, GitHub itself.                                                                                        |
| reaches this Mac at the VM's gateway address        | DNS only | The firewall rule of the setup drops everything else; its first version lets DHCP in too. See "The gateway" below.                    |
| leaves something for the next job                   | cannot   | The VM is deleted. The next one is a new clone of the image.                                                                          |
| reads the GitHub App's key                          | cannot   | The key never enters a VM.                                                                                                            |
| registers more runners, or reads other repos        | cannot   | A VM holds the config of one runner for one job, already used.                                                                        |
| reads the config of its own runner                  | can      | It runs as the runner's user. The config is good for that one job and nothing more.                                                   |
| uses the secrets its own workflow was given         | can      | Those are the job's. A job that leaks them is a GitHub Actions problem.                                                               |
| uses the Mac's CPU, memory and disk                 | can      | Up to the VM's size. What a VM prints is kept up to 4 MB, for the newest 50 VMs.                                                      |

## The network is an allowlist

A VM's traffic passes through [Softnet](https://github.com/openai/softnet), a userspace
packet filter that Tart runs between the VM and the Mac. Softnet forwards a packet only if
its destination is a **globally routable IPv4 address**, or the VM's own gateway. Everything
else is dropped: every private range, link-local, carrier-grade NAT, multicast, and all of
IPv6.

That is an allowlist. Nothing about your network is listed in minitart, so nothing needs
updating when your network changes: a new VPN, a new subnet, a new overlay network like
Tailscale all use addresses that are not globally routable, and are out of reach on the day
they appear. minitart adds one explicit block, `100.64.0.0/10`, the range Tailscale uses, so
that does not rest on a definition.

**minitart does not start a VM on any other network.** If Softnet is missing or cannot run,
no VM is started and the dashboard says why. The one exception is the flag
`--unsafe-shared-network`, for trying minitart out before Softnet is set up: it prints a
warning on start and the dashboard shows it on every page load.

Softnet needs root to create its network interface, so its binary is setuid root. That takes
`sudo`, and again after every Softnet upgrade. When the setup installs Softnet it pins
it, so a routine `brew upgrade` leaves it alone; `minitart upgrade` replaces it on purpose
and runs `doctor --fix` again. A Softnet that was already there is not pinned: `doctor` notes
it, and `doctor --fix` or the first `minitart upgrade` pins it. From a checkout it is upgraded
by hand. Whichever way it went, `doctor` says when the bit is missing.

The first `minitart start` in a terminal sets this up, and `minitart doctor --fix` repairs it.
Both run these as root, asking for the Mac's password: make Softnet
setuid root; install the firewall rule below (its pf anchor, and a LaunchDaemon that loads
it at boot); and `pmset -a sleep 0`. They run the firewall script from minitart's Homebrew
folder, which your account can write to. Where Tart or Softnet is missing, they first tell
Homebrew to trust those two formulae of `openai/tools`, and install them.

`minitart start` lists all of it and asks before it runs any of it, and runs nothing it did not
list. It shows each command as it runs. Without a terminal, as a service runs it, it asks
nothing and runs none of it. A setup that stops halfway starts no VM: the firewall script writes
the file that marks it as done only after pf has loaded the rules.

### The gateway

Softnet lets a VM reach one address of the Mac: the gateway of the VM's own little network,
because macOS answers the VM's DNS there (Softnet answers its DHCP itself). Whatever the Mac
serves to every network answers at that address too, and macOS serves a few things that way
by itself: AirPlay Receiver, Kerberos when a sharing service is on, Handoff. Measured on the
Mac this was built on, a job could open four such ports.

So the setup closes it, with macOS's own firewall (`firewall/install.sh`, run once with
`sudo`): on a VM's network, the Mac accepts DNS and drops everything else addressed to it.
That is an allowlist too. A service you turn on next year is not reachable from a job
without being listed anywhere.

minitart's first version of the rule also accepts DHCP. Softnet answers that before it
reaches the Mac, so jobs run behind either version, and `doctor` shows a note that the newer
one is out.

The rule is for a VM's own gateway. Each VM has a network of its own and the Mac has an
address on each, that VM's gateway. A VM does not reach the Mac's addresses on other VMs'
networks because they are private, so Softnet drops them, and macOS does not let a VM reach
them either; `selftest` tries them too.

The rule covers the 32 VM interfaces macOS creates first, `bridge100` to `bridge131`.
minitart runs at most 28 VMs at once (2 macOS, 26 Linux), which leaves four for an image
build of each kind, `selftest`, and one VM of your own. A VM on a later interface would not
be behind the rule.

Until the rules are installed minitart starts no VM, as it starts none without Softnet: jobs
wait on GitHub, and the dashboard says which step is missing.

`minitart doctor` says whether the rules are installed, and `minitart selftest` is the
proof: from inside a VM it tries the gateway on the ports a Mac commonly serves and on every
port this Mac listens on for all networks, and fails for each one that answers at all.

The dashboard listens on `127.0.0.1`, which a VM cannot reach with or without the rules.

### Narrower than "the internet"

Softnet can also be told to deny everything and allow listed address ranges. minitart does
not use that: rules are IP ranges, not names, and the addresses behind `github.com`,
`registry.npmjs.org` or a container registry change daily. Allowing by name takes a proxy
([D19](decisions/D19-egress-by-domain.md)).

## Check it: `minitart selftest`

Promises about networks are worth what a test says. `minitart selftest` boots a VM exactly
the way a job VM boots and, from inside it, tries to connect to:

- the internet (must succeed);
- your router, on the ports routers answer on (must time out);
- this Mac, at every address it has outside its VM networks, on common service ports (must
  time out);
- this Mac, at its address on each other VM's network running when the test starts, on the
  same ports (must time out);
- this Mac at the VM's gateway, on the ports a Mac commonly serves and every port your
  programs listen on, all but DNS (must time out: the firewall rule drops them).

A connection that is _refused_ counts as a failure of the test: a refusal means the packet
arrived. Run it after setting up, and again after changing how the Mac is networked.

## Which repos, and who can run code

- **A repo is served when two lists agree.** The GitHub App must be installed on it, and the
  owner must have turned it on in the dashboard. GitHub enforces the first: the App's token
  cannot register a runner anywhere else. The second is there because the first is easy to
  get wrong: GitHub's install page offers "All repositories" first, and one click there
  would otherwise put every repo of the account, present and future, on this Mac. A repo the
  App can see and nobody turned on is listed as "Not served", and its queue is not even
  read.
- **Public repos are skipped** unless you turn that off. On a public repo, anyone can open a
  pull request that changes a workflow, and that workflow would run on your Mac. The VM and
  the network would still hold, but a stranger would be choosing what your Mac runs.
- **Anyone who can push to a served repo can run code in a VM on your Mac.** That is what a
  CI runner is.

## The secrets on the Mac

| Secret                | Where                             | Lifetime                 |
| --------------------- | --------------------------------- | ------------------------ |
| The App's private key | `~/.minitart/app.json`, mode 0600 | Until you delete the App |
| An installation token | The manager's memory              | One hour                 |
| A runner's config     | Passed into its VM on stdin       | One job                  |

The key is a file, not a keychain item. A process running as you can read either (the
keychain hands an item to the tool that stored it without asking), so the keychain would add
a step and no protection. What protects the key is that jobs do not run as you: they run in
a VM.

With the key, someone could register runners on the repos the App is installed on, read
their workflow logs, and change their settings (Administration: write has no narrower form),
which includes adding a deploy key or a collaborator, making a private repo public, or
deleting it. A runner they register with minitart's labels can be handed those repos' jobs,
and with them each job's secrets and checkout token. The App's tokens cannot read code or
secrets directly, but those powers reach both; that is why the key never leaves the Mac or
enters a VM.

## The dashboard

- **It listens on `127.0.0.1` and nowhere else.** There is no option to change that, and a
  connection that did not come from the Mac is refused.
- **On your tailnet, if you set it up.** Tailscale Serve can forward a tailnet name to the
  dashboard. minitart asks Tailscale which names it forwards and answers to those. Everyone
  your tailnet lets reach that name can do everything someone at the Mac can: see every job
  and log, change which repos are served, update an image, create the GitHub App. There are no accounts in
  minitart; who gets in is your tailnet's access rules. Setting it up:
  [The dashboard from another device](tailnet.md).
- **Not the internet.** It has no accounts: whoever reaches it can do everything you can.
  Exposing it publicly, through Tailscale Funnel or any other tunnel, is the same mistake as
  for any service on the Mac. minitart refuses requests Tailscale marks as coming through
  Funnel, but it cannot see every tunnel.
- Requests under any other `Host` are refused, so a web page cannot read the dashboard by
  pointing a name of its own at `127.0.0.1`. Changes also need a same-origin `Origin`. Every answer
  tells the browser it is for this page alone (`Cross-Origin-Resource-Policy`), so a page elsewhere
  cannot tell one answer from another. What it asks of `/api/` is refused before it is looked at, so
  the time an answer takes tells it nothing either.
- **The menu bar app** talks only to the dashboard at `127.0.0.1`. It reads `/api/state` and
  posts `/api/drain`. Its other actions are commands you could type. It opens Terminal on
  `minitart start`, `minitart doctor --fix`, `minitart upgrade`, or
  `brew install zurfyx/tap/minitart && minitart start`, where you type the password. For a
  minitart older than the app, it starts the service itself.
  It holds no key and listens on nothing. The `Origin` check stops web pages, not programs:
  a process running as you can do anything the dashboard can, as it could already by reading
  `~/.minitart`.
- **An image can be updated from the page, not chosen.** The page says which kind, and minitart
  builds from the image the owner chose on the Mac
  ([D38](decisions/D38-an-image-is-updated-from-the-dashboard.md)).
- Job, workflow and repo names come from GitHub and are written to the page as text, never
  as HTML. The page loads nothing from anywhere else.
- **The picture on the card over a name is one that someone uploaded to GitHub.** minitart fetches
  it, from GitHub's host for them and no other, and serves it only if it begins as a PNG, a JPEG, a
  GIF or a WebP does. GitHub is asked about nobody who ran no job here
  ([D39](decisions/D39-a-card-over-a-name.md)).

## What is not covered

- **A hypervisor escape.** If a job breaks out of Apple's Virtualization framework,
  everything above is void. Such bugs are rare and valuable. Keep macOS updated.
- **A bug in Softnet or Tart.** Same, for the network. `selftest` catches a
  misconfiguration, not a flaw.
- **The image's supply chain.** Job VMs start from an image built on your Mac from an
  upstream image (Cirrus Labs' Ubuntu and macOS images by default). A tag such as `latest`
  is whatever its publisher has put there on the day of the build; to fix the version, build
  `--from` its digest, `name@sha256:…`. To that, the build adds:
  - Ubuntu's packages, from Ubuntu's archive;
  - GitHub's runner, whose download is checked against the checksum GitHub publishes. A
    newer one kept on the Mac (D32) is checked the same way when it downloads, and again
    inside the VM after it is sent in on standard input, before it runs;
  - `gh`, from GitHub's package repository at cli.github.com, whose key the build fetches
    over HTTPS, so what is trusted is that site. The repository stays configured in the
    image, so a job's `apt-get update` trusts it too;
  - on macOS, `gh` from Homebrew when the upstream image lacks it, so Homebrew's formulae and
    bottles.

  A bad package is a bad VM, not a bad Mac.

- **A job VM's own patches.** A Linux job VM's system is as current as the image's last
  build, which upgrades every package; the VM itself never upgrades
  ([D11](decisions/D11-images-are-built-on-the-mac.md)). Rebuild the image to patch it. A
  macOS image is as current as the upstream image it was built from.
- **Denial of service.** A job can use all the CPU, memory and disk its VM has. A VM is
  started only when macOS has its whole memory to spare and is not under pressure
  ([D22](decisions/D22-a-vm-needs-its-memory-first.md)).
- **minitart's own releases.** The formula and the menu bar app are published from `main`,
  which changes only through reviewed pull requests. The tap bot's key and the app's
  Developer ID and notarization keys live in GitHub environments only protected branches
  reach; none of them is on your Mac. Someone who could push to `main` or to the tap could
  ship code that runs as you, and as root at the next setup or `doctor --fix`.
- **What your workflows do with their own secrets.**

## Reporting a problem

Open a private security advisory on the repository (Security, then "Report a
vulnerability"). Please do not open a public issue for something exploitable.
