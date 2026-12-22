# D37: The first `minitart start` sets the Mac up, after one question, and hands over to the service

Status: `PROPOSED`

## Decision

Installing minitart is two lines: `brew install zurfyx/tap/minitart`, then `minitart start`.

**Typed in a terminal, `minitart start` leaves minitart running.** It

1. checks the Mac. Where something is missing, it lists what it will change and why, and asks
   one question, whose default is no. A yes runs the commands `doctor --fix` runs
   (`applyFixes`), and only those that were listed;
2. builds the Linux image when there is none;
3. starts the service that suits the install, waits for the dashboard to answer, and opens it
   when GitHub is not connected.

On a Mac that is set up, the first two find nothing to do and nothing is asked. Where minitart
already runs, it prints the address and starts nothing.

**Without a terminal, `minitart start` is the manager itself**, as the services run it. It
asks nothing, installs nothing, never runs `sudo` and starts no service. On a Mac that is not
set up it starts no VM, and the dashboard, Health, the menu bar and its log say to run
`minitart start` in Terminal.

**What counts as a terminal**: standard input and output are both one, `CI` is not set, and the
parent is not launchd (process 1). So neither path can lead to the other in a loop: the typed
one starts a service, whose process has launchd as its parent and no terminal, and that one
starts nothing.

**The flags:**

| Typed in a terminal       | What it does                                                            |
| ------------------------- | ----------------------------------------------------------------------- |
| `--foreground`            | Runs in the window until stopped, and sets nothing up                   |
| `--port <n>`              | Sets up, and keeps the port for the service: minitart's own LaunchAgent |
| `--unsafe-shared-network` | Runs in the window, and sets nothing up: never made permanent by this   |
| `--demo`                  | Runs in the window, and neither sets up nor looks at this Mac           |

**The order is the safety.** Tart and Softnet, then Softnet's permission, then the firewall
rule, then sleep. A step that fails ends the setup there. No image is built, since that boots a
VM, and no service is started. The next `minitart start` checks again, so what is done is not
done twice. A Mac that cannot be kept awake is the exception: it is said, and minitart starts.

The firewall script writes the file of its LaunchDaemon last, once pf has loaded the rules, and
removes an older one first. The checks look for that file, so a script that fails or is
stopped halfway does not pass for a closed network.

**Set up, or broken since.** That file outlasts upgrades, and a setup writes it only after the
rest of the network is in order. So a Mac without it was never set up, or had the script stop halfway, and is told
`minitart start`, which carries on. A Mac with it that fails a check is told
`minitart doctor --fix`. A newer rule is only a note on a Mac whose rule already closes it
([D21](D21-what-a-job-reaches-on-the-mac-itself.md)), so `minitart start` does not ask for it.

## Why

`doctor --fix` as the second line of an install says that something is broken on a Mac where
nothing is. It was followed by two more commands that everyone needs, in an order to remember.

### What was found

What the sources say:

- **Homebrew's installer** prints "This script will install:" with the paths, and waits for
  Return. With `CI` set, or when standard input is not a terminal, it does not ask
  ([install.sh](https://github.com/Homebrew/install/blob/HEAD/install.sh)).
- **Colima**: `colima start` returns to the shell with the VM running, and `--foreground` keeps
  it in the window ([start.go](https://github.com/abiosoft/colima/blob/main/cmd/start.go)). Its
  Homebrew service passes that flag
  ([formula](https://github.com/Homebrew/homebrew-core/blob/HEAD/Formula/c/colima.rb)). It says
  "sudo password may be required" right before the step that needs it
  ([daemon.go](https://github.com/abiosoft/colima/blob/main/environment/vm/lima/daemon.go)).
- **Ollama**: a command that finds no server starts the Mac app, waits for it, and goes on
  ([start_darwin.go](https://github.com/ollama/ollama/blob/main/cmd/start_darwin.go)).
- **Docker Desktop** runs without privileges and asks for the password only when a setting
  needs it
  ([docs](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/)).
- **Tailscale's** open-source daemon and **GitHub's runner** leave the service to a separate
  command ([Tailscale](https://github.com/tailscale/tailscale/wiki/Tailscaled-on-macOS),
  [GitHub](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application)).

What follows from them, for minitart, is inference: a `start` that comes back with the thing
running is what people expect of a tool like this, with a flag for the window. The password
belongs right before the step that needs it. A list and one question is the usual form of
consent, and the absence of a terminal the usual sign that nobody can answer. minitart's
default is no, where Homebrew's Return goes on, because a yes here gives a program root.

### What was not chosen

- **A command for the setup alone.** One more thing to know about, and `start` would still have to
  say that it was not run.
- **A flag for the services to pass**, as Colima's does. The LaunchAgents people have say
  `minitart start` and nothing else, so its absence could not mean a terminal. And one written
  with the flag would not start an older minitart.
- **Offering the macOS image with a question.** Tens of gigabytes hold the terminal for long,
  before minitart runs at all. It is named at the end, with its command.
- **Counting a macOS image that was never built as something to do.** Most of a first setup
  would then end with minitart asking for its owner. It is a note, until a macOS job waits for
  it. An image that `images.json` says was built, and is gone, is a fault.
- **Asking for the password first**, with `sudo -v`. Homebrew's installs come in between, and
  the password would be asked for before anything needs it.
- **Making `--unsafe-shared-network` permanent.** It is for trying minitart out. Whoever wants it
  at every login says so with `minitart service install --unsafe-shared-network`.

## Consequences

- Homebrew asks before it installs, when it is typed in a terminal. The setup turns that off for
  its own commands (`HOMEBREW_NO_ASK`), since its one question has just been answered. What
  Homebrew asks at `brew install zurfyx/tap/minitart` is its own: to trust the formula, and to
  go on.
- `minitart start` typed in a terminal does not stay in it: Ctrl-C ends nothing once it is done.
  `--foreground` is for that.
- With `--port`, or with `MINITART_HOME` or `TART_HOME` set to a folder of the owner's own,
  Homebrew's service cannot be used: it takes no flags and knows no folders. minitart's own
  LaunchAgent is, and it carries them. It does not restart by itself after a plain
  `brew upgrade` ([D36](D36-replaced-while-it-runs.md)).
- `~/.minitart/running.json` holds the port minitart last listened on, so that a second start
  finds the first wherever it is. Two would delete each other's VMs. One started by a version
  that did not write the file, on a port of its own, is not found.
- One setup runs at a time, held by `~/.minitart/setup.lock`: two would delete each other's
  image while it is built.
- Only the typed command looks for another minitart. A service started by hand beside one that
  runs, such as `brew services start minitart` after `minitart start --port 4200`, is a second
  one.
- minitart's own LaunchAgent names the folders it was installed with. The commands read them
  from it when the shell names none, so an image is built where the service looks, and a
  service written again, by this or by `minitart upgrade`, keeps them.
- The menu bar app and minitart are released apart. The app asks an older minitart for nothing it
  does not have: it looks for `--foreground` in its help, and starts the service itself if there
  is none.
- `minitart upgrade` and a restart by itself do not change: they start the service, not this.
