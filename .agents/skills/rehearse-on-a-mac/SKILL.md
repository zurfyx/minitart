---
name: rehearse-on-a-mac
description: Use when trying a build of minitart on a Mac before it merges - a change to src/tart.ts, images/, firewall/, how VMs start, the service, or an upgrade. How to do it beside a minitart that is serving jobs, without touching it.
---

# Rehearse a build on a Mac

The Mac may be running jobs with the installed minitart. A rehearsal shares nothing with it:

| its own       | how                                  | or else                                                        |
| ------------- | ------------------------------------ | -------------------------------------------------------------- |
| files         | `MINITART_HOME`                      | it writes the live settings and history                        |
| VMs, images   | `TART_HOME`                          | **it deletes the live job VMs**, as leftovers it does not know |
| port          | `--port`, or `MINITART_PORT`         | it cannot listen: the live one has 4141                        |
| launchd label | a plist of your own (below)          | it replaces the live service                                   |
| GitHub App    | none: never copy the live `app.json` | both take the same jobs                                        |

Never run these in a rehearsal, whatever the variables say: `minitart start` typed in a
terminal without `--foreground`, `minitart service install` or `uninstall`, `minitart upgrade`,
`minitart doctor --fix`, `brew services`. They change the Mac's one service, Homebrew's software
or the firewall. A first start, or a new `firewall/install.sh`, is rehearsed in a new macOS VM
instead, where VMs cannot boot, so the image build fails there. Note the live process first, and
compare at the end: `launchctl list | grep minitart`.

## A checkout

Run every command through `"$T/run"`, which sets the variables: one that misses them works on the
live files and VMs. A new shell needs `T` again, and without it `"$T/run"` fails, as it should.

```bash
T=$(mktemp -d /private/tmp/minitart-try.XXXXXX) && mkdir "$T/tart" && echo "T=$T"
cat >"$T/run" <<END
#!/bin/sh
export MINITART_HOME=$T/home TART_HOME=$T/tart MINITART_PORT=4199
exec "\$@" </dev/null
END
chmod +x "$T/run"
"$T/run" node src/main.ts start --foreground
```

`</dev/null` matters: from a terminal, `start` finds the live minitart and refuses. With no App
it starts no VM; the checks, the page and the API are real.

## With real VMs

They take memory the live jobs then wait for: do it when the Mac is quiet. A change to how VMs
start is run with both kinds (`docs/testing.md`), and a Mac runs two macOS VMs at most, the live
ones among them.

- An image: `"$T/run" node src/main.ts image build linux` builds one (a 3 GB download). Or copy
  the live one, which takes no disk until it changes:
  `mkdir "$T/tart/vms" && cp -Rc ~/.tart/vms/minitart-base-linux "$T/tart/vms/"`.
- The network: `"$T/run" node src/main.ts selftest`.
- The manager: a script of your own, run the same way, that gives `Manager` a real `TartCli` and
  the `FakeGitHub` of `src/testing/fakes.ts`. Its runner config is made up, so the image needs a
  stand-in for the runner. A real job needs the App: it is run after release.

## As Homebrew installs it, swapped while it runs

minitart knows Homebrew by its folders and its service by its label, so lay a copy out the same
way and add your label to the copy's list, never to the repo's:

```bash
L=try.minitart
put() { # one version
  node scripts/release.mjs pack "$1" "$T/out"
  K=$T/Cellar/minitart/$1 && mkdir -p "$K/libexec" "$K/bin" "$T/opt"
  tar xzf "$T/out/minitart-$1.tar.gz" --strip-components 1 -C "$K/libexec"
  sed -i '' "s/BREW_SERVICE_LABELS = \[/&'$L', /" "$K/libexec/src/upgrade.ts"
  printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(which node)" "$K/libexec/src/main.ts" >"$K/bin/minitart"
  chmod +x "$K/bin/minitart"
}
link() { ln -sfn "../Cellar/minitart/$1" "$T/opt/minitart"; }
put 9.9.1 && link 9.9.1
P=$T/$L.plist && plutil -create xml1 "$P"
plutil -insert Label -string $L "$P"
plutil -insert KeepAlive -bool true "$P"
plutil -insert ProgramArguments -json "[\"$T/opt/minitart/bin/minitart\",\"start\",\"--port\",\"4199\"]" "$P"
plutil -insert EnvironmentVariables -json "{\"PATH\":\"$T/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin\",\"MINITART_HOME\":\"$T/home\",\"TART_HOME\":\"$T/tart\"}" "$P"
plutil -insert StandardOutPath -string "$T/log" "$P"
plutil -insert StandardErrorPath -string "$T/log" "$P"
launchctl bootstrap gui/$UID "$P"
```

- **minitart**, in Homebrew's order: `put 9.9.2`, `link 9.9.2`, then
  `rm -r "$T/Cellar/minitart/9.9.1"`. About a minute later the log says `9.9.1, ends for it`, and
  `curl -s 127.0.0.1:4199/api/state | jq .version` says 9.9.2.
- **Tart**: copy `/opt/homebrew/Cellar/tart/<version>` under `$T/Cellar/tart/`, correct the path
  inside its `bin/tart`, and link that from `$T/bin`, first on the PATH above. Homebrew removes
  the link, puts the new folder in place, links it about 1.4 seconds later, and deletes the old
  folder last. Softnet stays the installed one: a copy would need root.

## After

```bash
launchctl bootout gui/$UID/try.minitart
"$T/run" tart list   # nothing left running
rm -r "$T"
```

In the pull request, give a table of the cases and what happened, and what was not tried.
