# Setup

Setting minitart up on a Mac, from nothing to jobs running. Written for a person, or for a
coding agent working on the Mac. Every step says how to tell it worked.

An agent cannot do the steps marked **Owner**: they need the Mac's password, a browser that is
logged in to GitHub, or a choice that is the owner's.

## 0. What you need

- An Apple silicon Mac on macOS 26 or newer, that stays on.
- Homebrew, which brings Node. From a checkout instead, Node 24 or newer (`node --version`).
- About 30 GB of free disk for Linux jobs. For macOS jobs, 100 GB more, or 60 GB
  without Xcode.
  Updating an image takes as much again until it finishes.

## 1. Install and start (**Owner**, password)

```bash
brew install zurfyx/tap/minitart
minitart start
```

Homebrew asks whether to trust minitart's formula, as it does for any formula that is not its
own, and whether to install it. Press `y`.

For the menu bar app too, use `brew install zurfyx/tap/minitart zurfyx/tap/minitart-app`
instead of the first line ([step 8](#8-optional-minitart-in-the-menu-bar)).

On a new Mac, `minitart start` lists what it changes and why, and asks once. A yes does what
[By hand](#by-hand) describes, showing each command as it runs, and macOS asks for the
password. Then it builds the image for Linux jobs, from Ubuntu (a 3 GB download), starts
minitart in the background, from every login too, and opens the dashboard. A no changes nothing.

If a step fails, or you press Ctrl-C, it says so. Run `minitart start` again to carry on: what
is done is not done again. Until the network is closed, minitart starts no VM: jobs wait on
GitHub.

Check: it says that minitart is running, and <http://127.0.0.1:4141> opens in a browser on
the Mac. `minitart start` again says that it is already running.

To run it from the source instead, clone the repo and write `node src/main.ts` wherever this
page says `minitart`.

## 2. Create the GitHub App (**Owner**, in a browser on the Mac)

minitart talks to GitHub as a GitHub App that belongs to you. GitHub creates an App only
from a browser that is logged in as you, so this is two clicks nobody can make for you:

1. On the Mac, open <http://127.0.0.1:4141> and click **Create the GitHub App**. GitHub
   shows the App's name and permissions, already filled in. Confirm. **Administration** is among
   them because GitHub has no narrower one for adding a runner to a repo; what the App's key could
   do with it is in [Security](security.md#the-secrets-on-the-mac).
2. GitHub then asks where to install it. Choose **Only select repositories**, and pick the
   repos whose jobs this Mac should run.

The App's key is saved to `~/.minitart/app.json` by itself. It has to be a browser on the
Mac: the dashboard refuses setup from any other machine.

Back in the dashboard, under **GitHub**, the **Repos** section lists the repos you picked,
each `Not served`. Click **Serve** on the ones this Mac should run jobs for. A repo is
served only when the App is installed on it _and_ it is turned on here, so choosing "All
repositories" by mistake serves nothing.

Check: those repos show `Watching`. A public repo shows `Public, skipped`; that is the
default, on purpose.

To install the App on more repos later, use **Add or remove repos on GitHub** under the
list. It goes to the App's page on GitHub.

## 3. Build the macOS image, for macOS jobs

```bash
minitart image build macos     # downloads about 70 GB the first time
```

It has macOS 26 and the newest Xcode that Cirrus Labs has put on it, with its iOS, watchOS, tvOS
and visionOS simulators. To stay on one Xcode, name its version:

```bash
minitart image build macos --from ghcr.io/cirruslabs/macos-tahoe-xcode:27.2
```

If no job needs Xcode, start from the base image, a download of about 30 GB:

```bash
minitart image build macos --from ghcr.io/cirruslabs/macos-tahoe-base:latest
```

If you need only one kind of job, set the other to 0 VMs in the dashboard's **Settings**.

Until it is built, `doctor` and the dashboard's **Health** show a note, and nothing is wrong. Once a
macOS job is queued, they say that it waits for the image.

Check: `minitart doctor` shows `ok` for each image you built.

## 4. Test the isolation

```bash
minitart selftest
```

It boots a VM the way a job VM boots and, from inside it, tries to reach the internet (must
work), your router and this Mac on every address it has (must not), and the VM's own
gateway, which is also this Mac, on the ports this Mac serves to every network (the
firewall rule must drop them all).

Check: it ends with `A job can reach the internet, but not your network or this Mac.` **Serve no
repo until it does.** A `FAIL` line names what a job could reach. A port open at the VM's gateway is a
service of this Mac that a job can talk to, with the program's name beside it. An open or
refused port there means the firewall rule is not installed or not loaded, or that more VMs
are running than it covers.

## 5. Point a workflow at it

In a repo you picked:

```yaml
jobs:
  test:
    runs-on: minitart-linux # or minitart-macos
```

Check: push it. In the dashboard's Jobs list the job shows **Queued**, then **Running** with
its VM, then **Passed**; the Jobs view keeps it after that. Afterwards `tart list` shows no
`minitart-linux-…` VM.

## 6. Decide what happens after a restart (**Owner**)

minitart starts when you log in. After a power cut, nothing runs until someone logs in,
unless the Mac logs in by itself, and macOS allows that only with FileVault off.

- **Keep FileVault on** (the disk stays encrypted): log in after a restart. Jobs wait in
  GitHub's queue meanwhile.
- **Turn FileVault off and automatic login on** (System Settings, Users & Groups): the Mac
  comes back by itself. Anyone with the Mac in their hands can read its disk.

`doctor` shows which one you have, as a note.

## 7. Optional: the dashboard on your tailnet

To open the dashboard from your phone or laptop, let Tailscale forward a name on your
tailnet to it: [The dashboard from another device](tailnet.md).

### As an app

The dashboard can be installed as an app, with its own window and a place in the Dock, from
`http://127.0.0.1:4141` or from its tailnet name. In Chrome or Edge: the install button at
the end of the address bar. In Safari: **File → Add to Dock**. On an iPhone or iPad, from
the tailnet name: **Share → Add to Home Screen**. Installed from both, it is two apps, one
for each address.

It is the same page, live from minitart: it needs minitart running, and shows nothing
offline.

## 8. Optional: minitart in the menu bar

```sh
brew install zurfyx/tap/minitart zurfyx/tap/minitart-app
```

It installs minitart too, if it is not yet, and upgrades one that is out of date, as a plain
`brew upgrade` would ([Later](#later)).

The menu bar shows minitart's mark, a Mac mini with a screen: the number of jobs running on
the screen, an exclamation mark when it needs you, and a pause sign when it is draining. Its
menu has the dashboard's headline, the jobs running, Open Dashboard and Drain. When minitart
is not running or not set up, it says so and offers to start it, or to finish the setup in
Terminal. It opens at login; Settings → Open at Login turns that off. `minitart upgrade`
upgrades it with the rest
([D26](decisions/D26-a-menu-bar-app.md)).

## By hand

What the first `minitart start` does, for whoever would rather do it themselves. Do it before
step 1's `minitart start`, which then has nothing left to ask. `minitart doctor` changes
nothing: it lists what is missing, with the command for each on your Mac.

**Tart and Softnet**, from their own tap. Homebrew stops an install that needs a formula from a
tap it has not been told to trust, so these two are trusted first, and nothing else of the tap:

```bash
brew trust --formula openai/tools/tart openai/tools/softnet
brew install openai/tools/tart
brew pin softnet
```

The pin keeps a routine `brew upgrade` from replacing Softnet's binary, which would cost it the
permission that comes next. `minitart upgrade` upgrades it.

**Softnet's permission.** Softnet is what keeps a job off your home network, and it needs root
to create its network interface:

```bash
sudo chown root /opt/homebrew/Cellar/softnet/<version>/bin/softnet
sudo chmod u+s /opt/homebrew/Cellar/softnet/<version>/bin/softnet
```

**The firewall rule** is what keeps a job off the Mac itself. A VM can always reach the Mac
at one address, for DNS, and macOS serves other things there too (AirPlay, Handoff,
sharing). The rule lets DNS through and drops the rest. `doctor` prints the line, a
`sudo sh …/firewall/install.sh`.

minitart's first rule also let DHCP through, which its jobs do not use with today's Softnet.
Jobs run behind it as before. `doctor` and Health show a note that a newer rule is out, and
`minitart doctor --fix` installs it, as does `minitart upgrade`. VMs of your own on macOS's
shared network are expected to get no address behind the newer rule: see "A VM of your own
gets no address" below. Restart a minitart from before the newer rule once that is installed,
as `minitart upgrade` does: it does not know the rule, and starts no VM behind it.

It writes two files (`/etc/pf.anchors/minitart` and a LaunchDaemon that loads it at boot)
and touches nothing else. Read it first if you like: it is short. Its neighbour,
`uninstall.sh`, removes it.

**The image for Linux jobs**, a 3 GB download the first time:

```bash
minitart image build linux
```

**The service.** `brew services start minitart`, or from a checkout
`node src/main.ts service install`. To run minitart in a Terminal window instead, until you
stop it, `minitart start --foreground`.

Check: `minitart doctor` shows `ok  Network: Softnet: jobs reach the internet and nothing private`
and `ok  Firewall: A VM reaches this Mac for DNS only`, and no `FIX` for Tart or Linux image. Step 4 tests the first two for real. The log of Homebrew's service is
`/opt/homebrew/var/log/minitart.log`; the other's is `~/.minitart/logs/manager.log`.

## A VM of your own gets no address

Tart's default network, other VM apps and Internet Sharing can use macOS's shared network,
where the Mac hands out addresses by DHCP. The firewall rule covers `bridge100` to
`bridge131`, whoever uses them, and lets in DNS alone. So a VM of your own there, or a device
that shares the Mac's connection, is expected to get no address. One that has an address
keeps it until its lease runs out, which can take a day. This was read from the rule, not
tested.

To tell: `minitart doctor` says `A VM reaches this Mac for DNS only`, and inside the VM its
network has no address, or one that starts with `169.254`. `tart ip <vm>` can still print an
old address until the lease runs out.

For a Tart VM that needs only the internet, start it on Softnet, which hands out addresses
itself:

```bash
tart run --net-softnet <vm>
```

For anything else, go back to the first rule, which lets DHCP in. minitart's jobs run behind
it too. This is the installer from v0.1.49, which had it:

```bash
curl -fsSLo ~/minitart-firewall-v1.sh https://raw.githubusercontent.com/zurfyx/minitart/v0.1.49/firewall/install.sh
sudo sh ~/minitart-firewall-v1.sh
```

Check: `doctor` shows `ok  Firewall: A VM reaches this Mac for DHCP and DNS only`, with a note
that a newer rule is out. Restart the VM. `minitart doctor --fix` and `minitart upgrade` put
the newer rule in again, so run the last line again after either. They leave the first rule
in place only where minitart's own service runs with `--unsafe-shared-network`. No setting
keeps it.

## Later

- **minitart keeps the runner current.** GitHub stops giving a runner jobs some weeks after a
  newer one is out, and at once after a critical release. An image's runner never updates
  itself, so minitart keeps the newest release on the Mac and sends it into each VM whose
  image is older; nothing to do ([D32](decisions/D32-the-newest-runner-is-sent-in.md)).
  Rebuild an image for the OS's patches and new tools, and the VMs stop needing the runner
  sent in. Only if minitart cannot get the newest runner for long do `doctor` and
  Health say the date GitHub set, as a note until a week before it and as a `FIX` from then
  on; a rebuild fixes it ([D31](decisions/D31-the-runner-has-a-date.md)).
- **Updating an image.** The dashboard's **Settings** say when there is a newer version of an
  image yours was built from. Open it there and press **Update now**, or run
  `minitart image build linux`, or `macos`. It starts from the image you chose last time, and
  downloads it again only when there is a newer version. Jobs run on the image you have until the
  new one has started a runner. One macOS job runs at a time while the page updates a macOS image.
  A build from a terminal needs one of the two macOS VMs free. To change what it starts from,
  give another image with `--from`
  ([D38](decisions/D38-an-image-is-updated-from-the-dashboard.md)).
- **An image of your own.** `--from` also takes the name of a VM on this Mac, so you can add
  what your jobs need by hand:

  ```bash
  tart clone ghcr.io/cirruslabs/macos-tahoe-xcode:latest my-macos
  tart run my-macos     # install what you need, then shut the VM down
  minitart image build macos --from my-macos
  ```

  The VM needs what Cirrus Labs' images have: Tart's guest agent, and `sudo` without a
  password. minitart never changes `my-macos`, so a rebuild has the versions you left in it.

- **Upgrading.** `minitart upgrade`. It lets running jobs finish and starts no new ones,
  upgrades minitart, Tart and Softnet together (and the menu bar app, if you have it), asks
  for the Mac's password once to give the new Softnet its permission back (`doctor --fix`),
  and restarts minitart if a service runs it. When a newer firewall rule is out, the same
  step installs it; without the password, it stays a note. Your own VMs on macOS's shared
  network are expected to get no address behind it: see "A VM of your own gets
  no address" above. `doctor` and the dashboard say
  when a newer minitart is out. With `--now` it does not wait: running jobs fail on GitHub
  and can be re-run.
- **When something breaks.** `minitart doctor` says what, and `minitart doctor --fix` puts
  right what a command can, asking for the password when it needs it. A Softnet that Homebrew
  replaced, for one, has lost its permission.
- **After a plain `brew upgrade`.** The minitart that is running carries on. Within a minute
  or so it starts no new jobs, and once the running ones end it restarts as the new version;
  the dashboard and the menu bar say so. **Resume** keeps the old one running instead. Do not
  run `brew services restart`, which Homebrew suggests: it does not wait for running jobs.
  When minitart is not run by `brew services`, or the new version does not start, **Health**
  says what to run ([D36](decisions/D36-replaced-while-it-runs.md)).
- **The Mac is busy with something else.** minitart starts a VM only when the Mac has the
  memory for it at that moment; otherwise the job waits and the dashboard says so, and the
  memory tile on Now says how many more of each kind there is room for. Each kind has its own
  size: to give jobs less of the Mac for good, or to fit more Linux VMs whose jobs use less
  than they are given, lower a kind's count or its memory in the dashboard's **Settings**. A
  macOS VM needs 2 CPUs and 4 GB at least.
- **Pausing for something else.** `minitart drain` starts no new jobs and lets the running
  ones finish; `minitart resume`, or a restart, undoes it.
- **Backing up.** `~/.minitart/settings.json` is the whole configuration: the repos that are
  served, each kind's VM count and size, timings. It is plain JSON, written by the dashboard and
  checked every time it is read. `~/.minitart/app.json` holds the App's key: back it up like
  a password, or do not, and create a new App on a new Mac. `~/.minitart/history.db` is the
  year of jobs the Jobs and Usage views show: back it up if you want them on a new Mac.
- **Seeing the dashboard from another device.** Step 7.
- **Running it as its own macOS user.** It works: do every step above logged in as that
  user, and make it the user that logs in automatically
  ([D09](decisions/D09-a-launchagent-in-your-account.md)).
- **Sleep.** A sleeping Mac runs no jobs, and does not see that one waits. **Keep this Mac awake**,
  in the dashboard's Settings, is on for a Mac without a battery: it stays awake while minitart
  runs. It is off for a Mac with one: that Mac stays awake only while jobs run, and while an image
  is built. For a job that only waits, it stays awake for an hour. Jobs that come while it sleeps
  wait until it wakes. Closing a laptop's lid puts it to sleep either way, and the jobs it was
  running may fail ([D40](decisions/D40-minitart-keeps-the-mac-awake.md)).

  Your Mac's own sleep setting is yours: minitart does not change it. If you once ran
  `sudo pmset -a sleep 0` for minitart, or a setup did, the Mac stays awake without minitart too.
  To undo that, say after how many minutes unused it may sleep, on battery and on mains power:
  `sudo pmset -a sleep 10`. Or run `sudo pmset restoredefaults`, which puts every power setting
  back to macOS's default, not only this one.

- **Removing it.** `brew services stop minitart` (or `minitart service uninstall`, from a
  checkout or on a port of your own), delete the App on GitHub (Settings,
  Developer settings, GitHub Apps), run the firewall's `uninstall.sh` with `sudo` (it is
  beside `install.sh`, whose path `doctor` printed), then
  `brew uninstall --zap --cask minitart-app` if you have the menu bar app, and
  `brew uninstall minitart`, and delete `~/.minitart` and the two images
  (`tart delete minitart-base-linux minitart-base-macos`). If your Mac still never sleeps, see
  **Sleep** above.
