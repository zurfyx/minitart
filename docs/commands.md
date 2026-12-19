# Command reference

<!-- Made by `pnpm docs:reference` from src/cli.ts. Edit that file, not this one. -->

Every command and flag of `minitart`, made from the same source as `minitart --help`. A
checkout runs the same commands as `node src/main.ts`, followed by the same words.

## `minitart start`

Run the manager and its dashboard.

| Flag | What it does |
| ---- | ------------ |
| `--port <n>` | The dashboard's port (default 4141) |
| `--unsafe-shared-network` | Let VMs reach your LAN (for trying minitart out only) |
| `--demo` | Made-up jobs and VMs, to look at the dashboard |

## `minitart doctor`

Check that this Mac is set up.

| Flag | What it does |
| ---- | ------------ |
| `--fix` | Run the fixes that need the Mac's password, asking for it |

## `minitart upgrade`

A new minitart: jobs finish, the software changes, it restarts.

| Flag | What it does |
| ---- | ------------ |
| `--now` | Do not wait for running jobs; they fail and can be re-run |

## `minitart drain`

Start no new jobs; the running ones finish.

## `minitart resume`

Start new jobs again, after drain.

## `minitart image build <kind>`

Build the image job VMs are cloned from: linux or macos.

`<kind>` is one of `linux`, `macos`.

| Flag | What it does |
| ---- | ------------ |
| `--from <image>` | The image to start from |

## `minitart selftest`

Boot a VM and check what it can reach.

## `minitart service install`

Start minitart at login, with these flags.

| Flag | What it does |
| ---- | ------------ |
| `--port <n>` | The dashboard's port (default 4141) |
| `--unsafe-shared-network` | Let VMs reach your LAN (for trying minitart out only) |

## `minitart service uninstall`

Stop starting minitart at login.

## Without a command

| Flag | What it does |
| ---- | ------------ |
| `--version` | Print minitart's version |
| `--help` | Print this |
