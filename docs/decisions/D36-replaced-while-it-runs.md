# D36: Replaced by a plain `brew upgrade`, minitart lets its jobs finish and restarts itself

Status: `PROPOSED`

## Decision

`minitart upgrade` stays the way to upgrade ([D16](D16-how-minitart-is-installed.md)). A plain
`brew upgrade` is made safe:

- **The dashboard is read into memory at start**, so a page is served whatever happens to the
  files, and is of the version whose API it asks. A page left open across a restart loads
  itself again when the version changes.
- **minitart looks at what is installed every half a minute**, through Homebrew's
  `opt/minitart` link. Another version, found twice in a row, that answers `--version`, is
  what it restarts as: it drains, and ends once no VM is left. Homebrew's service then starts
  the new version. The stop is kept as `replaced`, with the version (D30).
- **The headline, Health and the menu bar say so** while it waits.
- **It does not end where that would be wrong**, and Health says what to run instead:
  - nothing is known to start the new version: it was started in a terminal, or by the
    LaunchAgent of `minitart service install`, which may name the old version's folder;
  - the new version does not start;
  - its last run ended for this same version, and the old one came back;
  - `history.db` could not be opened, so that could not be known.
- **Somebody else's drain is left alone.** A drain the owner or `minitart upgrade` asked for,
  before or after minitart's own, holds the restart until it ends. An owner who resumes
  minitart's own drain is not drained again for that version.

Softnet: `doctor` notes one that Homebrew has not pinned, and `doctor --fix` pins it.

## Why

Homebrew 7 installs the new version, moves the `opt` link to it, and deletes the old one at
the end of the same command. It leaves the service's process running, and prints a caveat to
run `brew services restart`. The old process then answered 500 to every page, since it read
the dashboard's files per request, and nothing said why.

### What was found

What the sources say:

- Homebrew restarts no service on an upgrade. Its maintainers were asked for it and declined,
  as a changed configuration may break the server
  ([homebrew-services#279](https://github.com/Homebrew/homebrew-services/issues/279)). They
  also declined to warn about a running process before deleting its files
  ([brew#25053](https://github.com/Homebrew/brew/issues/25053)). `brew bundle` can restart a
  service it upgraded
  ([docs](https://docs.brew.sh/Brew-Bundle-and-Brewfile)).
- Tailscale and Ollama compare the version of the command with that of the server and warn
  when they differ ([tailscale](https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/cli.go),
  [ollama](https://github.com/ollama/ollama/blob/main/cmd/cmd.go)).
- Syncthing compiles its page into its binary
  ([source](https://github.com/syncthing/syncthing/blob/main/lib/api/auto/doc.go)).
- GitHub's runner waits for its job, ends, and comes back as the new version
  ([source](https://github.com/actions/runner/blob/main/src/Runner.Listener/SelfUpdater.cs)).
  GitLab says to stop its runner gracefully for an upgrade, and that a package that restarts
  it at once kills its jobs ([docs](https://docs.gitlab.com/runner/configuration/init.html)).
- cloudflared ends after updating itself, for its supervisor to start it, and does not
  in a terminal
  ([source](https://github.com/cloudflare/cloudflared/blob/master/cmd/cloudflared/updater/update.go)).
- Debian restarts a service after its package is upgraded, by default, and warns about a
  daemon confused by files that change under it
  ([dh_installsystemd](https://manpages.debian.org/testing/debhelper/dh_installsystemd.1.en.html)).
- launchd starts a `KeepAlive` job again whenever it ends, at most once in ten seconds
  (`man launchd.plist`).

What follows from them, for minitart: the usual answer under Homebrew is to tell the owner.
The usual answer of a program that runs CI jobs is to finish them and come back as the new
version. minitart is both, with a supervisor that starts whatever is installed, so it can do
the second, and falls back to the first.

### What was not chosen

- **Only telling the owner.** It leaves an old minitart running until somebody looks, and the
  command Homebrew itself suggests, `brew services restart`, fails the running jobs.
- **Only the files in memory.** The page works, and nobody learns that the version running is
  not the one installed.
- **The formula restarting the service.** Homebrew runs `post_install` in a sandbox and is
  retiring it for a fixed list of steps, none of which restarts a service. It could not wait
  for jobs either.
- **Keeping the old version's files**, with `HOMEBREW_NO_CLEANUP_FORMULAE` or a `.keepme`
  file. The first is a setting of the owner's shell, the second is not documented, and both
  leave the old version running.
- **A bottle.** It changes nothing here: see "Homebrew's warning" below.

### Homebrew's warning

`brew upgrade` can end with "The following dependents of upgraded formulae are outdated but
will not be upgraded because they are not bottled: minitart". What sets it off is Node, or a
library that minitart depends on through Node, among what is upgraded. Homebrew looks for
installed formulae that depend, at any depth, on one it upgrades, and lists those that are
outdated and have no bottle
([`upgrade/dependents.rb`](https://github.com/Homebrew/brew/blob/main/Library/Homebrew/upgrade/dependents.rb),
since [brew#12487](https://github.com/Homebrew/brew/pull/12487)). It says so only when another
dependent is outdated too, one that has a bottle. The list is made before anything is
installed, and is not compared with what the same command upgrades. So it can name minitart in
the very run that upgrades it. It is harmless.

A bottle would end it. `brew tap-new` sets a tap up to build bottles
([docs](https://docs.brew.sh/How-to-Create-and-Maintain-a-Tap)), and they save building
software on each Mac; minitart has nothing to build. A bottle would also have Homebrew upgrade
an outdated minitart whenever Node or a library of it is upgraded by name, and each release
would need one built and uploaded. So there is none.

## Consequences

- The first upgrade it helps is the one after the version that brings it: an older minitart
  that is running knows nothing of this.
- A long job holds the restart, and the jobs that come meanwhile wait on GitHub, as with
  `minitart upgrade`.
- `brew services` copies its service file when it starts a service. A restart by itself keeps
  the old copy: a release that changes the formula's `service` block needs
  `minitart upgrade`, or `brew services restart` with no job running.
- A new version that answers `--version` and then fails is started again by launchd every ten
  seconds, as after any upgrade. The old one is gone by then.
- A plain `brew upgrade` leaves a pinned Softnet alone. One that is not pinned loses its
  permission: no new VM starts, and the headline says to run `minitart doctor --fix`.
- `minitart upgrade` may be run while minitart restarts by itself. Where a service keeps
  minitart, it asks for the drain for up to a minute, and again of the one that comes back.
- `minitart upgrade --now` drains too, without waiting: no job starts on a half-done upgrade,
  and minitart does not restart in the middle of it.
- Homebrew's Node may be replaced under the process as well. It goes on with what it has
  loaded: only starting its own program file again would fail, and the manager never does.
