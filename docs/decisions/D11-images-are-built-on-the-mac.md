# D11: Images are built on the Mac from an upstream image and readable scripts

Status: `DECIDED`

## Decision

`minitart image build linux|macos` makes the image job VMs are cloned from: it clones an
upstream image (by default Cirrus Labs' Ubuntu, and their macOS 26 image with Xcode; any
Tart image with `--from`), boots it, runs two scripts in it, and keeps the result as `minitart-base-<kind>`:

- **The base**, `images/<kind>.sh`: the system as jobs need it, and the tools any CI job may
  assume. On Linux that is Docker, `build-essential`, `git`, `curl`, `jq`, and Python with
  `pip`.
- **What GitHub's jobs need**, `images/github/<kind>.sh`: GitHub's runner, checked against
  the checksum GitHub publishes, and `gh`.

Then it looks for the tools a job is most likely to call without installing them first, and
records which the image has in `images.json`, next to the runner version. A tool counts only
if it runs: macOS keeps stand-ins on the PATH for the developer tools it lacks. The build
prints the list. It also records the versions an image is chosen for (its system, Xcode, the
newest iOS simulator) and which version of the starting image it was built from. The dashboard
shows all of it in Settings, under Images.

**What goes in an image:** what GitHub's hosted image has and no setup action provides.
`gh` qualifies: GitHub's runners have it, workflows call it as if it were always there, and
no official action installs it. Node, Go, Rust, Java and Python versions do not: each has a
setup action (`actions/setup-node` and the rest), and any version in the image would be the
wrong one for someone. `pip` is the one convenience: the base already has Python, and
Ubuntu's Python comes without it.

**The macOS image has Xcode** unless the owner starts from another. It passes the rule above:
GitHub's image has it, and no setup action installs it, only picks one that is there. It has one
Xcode, the newest Cirrus Labs has put on macOS 26, and its iOS simulator, where GitHub's keeps
several of each. Their macOS 27 images can have a newer Xcode. They are not the default because
minitart runs on Macs with macOS 26, where a macOS 27 VM has not been tried.

**What a build starts from** is the image given with `--from`, else the one the last build
started from, as `images.json` recorded it, else the default. A tag such as `latest` is asked
of the registry on every build, and downloaded when it stands for another version than the
one on the Mac. The size is said first. A digest, or a VM of the owner's own, is used as it
is. When the registry gives no answer, the version already on the Mac is used, and the build
says so.

**Once a day the registry is asked** whether the tag has moved, and Settings say "Newer version"
when it has, with the size of the download. Nothing is downloaded by itself, and it is not
counted as something to do, since jobs run as well on the image in use.

minitart publishes no images.

## Why

The macOS default has Xcode because it is what most macOS jobs are for, and its lack only shows
as a job that fails after an image was downloaded and built. Cirrus Labs' base image is 27 GB to
download and 40 GB on the disk, and the one with Xcode 71 and 83 (December 2026). Whoever needs
no Xcode saves that with `--from`, once.

A published image would be a thing to maintain, to trust and to keep patched, and it would
be most of the project. Short scripts on top of an image someone else maintains are
auditable, and the owner can add what their jobs need (Xcode, a toolchain) by starting from
another image or editing a script. Services that copy GitHub's hosted images whole rebuild
tens of gigabytes every week or month; that is what they are paid for, and one Mac neither
needs nor holds it.

The rule above keeps the image small without leaving holes nobody can see: what has a setup
action is installed by the workflow, at the version it asks for, and what has none is in the
image.

The base and GitHub's part are two scripts so the system and the forge stay apart: a forge
other than GitHub, if minitart ever serves one, is another script beside `images/github/`,
on the same base. Each runs as its own step, so a failed build says which one failed, and
only GitHub's is given the runner's URL and checksum.

The list of tools is recorded because a job's surprises come from what its image lacks, and
"far less than GitHub's" is not something a workflow author can check.

A rebuild keeps the image it started from because the command that `doctor` and the dashboard
give is `minitart image build macos`, and following it must not take Xcode away. It asks the
registry because patches are the reason to rebuild, and Tart alone uses the download it has.

The image is built in a staging VM. It replaces the old one only when both scripts succeed and a
copy of it starts its runner, so a failed build leaves a working image.

## Consequences

- The first macOS build downloads about 70 GB, and so does a rebuild when the tag has
  moved. A tag such as `:27.2` keeps its Xcode, and a digest keeps everything as it was.
- During a rebuild the Mac holds the image in use and the new one. Tart deletes the older
  download once the tag has moved.
- A job VM never upgrades itself: the Linux base removes Ubuntu's unattended-upgrades and
  turns off its apt timers, which would otherwise take dpkg's lock in a VM's first minutes
  and fail a job's own `apt-get install`. The base upgrades every package instead, so a
  Linux image is as current as its last build, and a rebuild is how it is patched.
- Images go stale: the OS needs patches, and GitHub stops giving a runner jobs 30 days after
  a newer one is out (at once, after a critical release). minitart keeps the newest runner
  on the Mac and sends it into VMs whose image is older (D32), so the runner's date passes
  without a rebuild, and says one only when it cannot (D31). Rebuilding is one command,
  or a button ([D38](D38-an-image-is-updated-from-the-dashboard.md)), and is not automated.
- A workflow that calls a tool the image lacks fails with "command not found". Moving a repo
  from GitHub's runners means adding the setup actions its jobs relied on without saying so
  (`docs/moving-from-github.md`).
- A new tool in a script reaches an install at its next rebuild, which nothing forces on a
  date.
