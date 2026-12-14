# D32: The newest runner is kept on the Mac and sent into VMs whose image is older

Status: `DECIDED`

## Decision

minitart keeps the newest GitHub Actions runner release of each kind on the Mac, in
`~/.minitart/runners/`, when it is newer than the runner in that kind's image. It asks GitHub
for the newest release every hour, and at once after GitHub refused a runner as too old
(D31). A release is downloaded beside its final name, checked against the checksum GitHub
publishes while it downloads, and renamed into place only when it matches. The copy it
replaces is removed after, so a failed download keeps what was there. When an image is
rebuilt with that runner, or a newer one, the kept copy is removed.

When a VM has booted, before its runner is registered, minitart sends the kept runner in, if
it is newer than the image's: on standard input, in pieces of 8 MB, which the guest appends to
one file. The guest checks the file against the same checksum, unpacks it into
`~/actions-runner-fresh`, and the runner starts from there. An image's own `~/actions-runner`
is left as it is. If a step fails, or takes more than a minute, the image's runner runs, and
what was sent is removed if the guest still answers.

The version GitHub's dates are read for (D31) is the one VMs run: the kept one when it is
newer and the last send of that kind worked, otherwise the image's. So a runner that cannot be
sent is warned of like one that cannot be fetched.

Only a kind whose image minitart built, and so recorded, gets a runner kept: nothing else
would use it.

## Why

The runner baked into an image never updates, and GitHub stops giving an old runner jobs 30
days after a newer one is out, at once after a critical release. D31 says the date, louder as
it comes; but on a Mac mini with no screen, a warning nobody reads is CI that stops, which
is what the owner most wants never to happen. A runner that follows GitHub's releases by
itself removes the date instead of announcing it.

Three ways were weighed, measured on this Mac with runner 2.339.0 (89 MB, Linux, arm64) and
Tart 2.43.0:

| Way                                                     | Cost per job                                        |
| ------------------------------------------------------- | --------------------------------------------------- |
| The image's runner only                                 | none; a deadline every month                        |
| Send the runner into every VM                           | 2.3 to 3.4 s                                        |
| Every VM downloads it from GitHub                       | 3.9 to 5.9 s, and GitHub per job                    |
| Send it only when it is newer than the image's (chosen) | none, except between a release and the next rebuild |

A Linux VM boots in about 5 s, so sending the runner into every VM would add half again to
the time before a job starts, for nothing most of the month. Sending it only while the image
is behind costs that only in the weeks between a release and the next rebuild, and nothing
otherwise. Downloading in the VM would add GitHub to every job's start and still cost more.

The runner goes in on standard input because that is the one way into a VM minitart already
uses: no shared folder (D01), and nothing a VM can reach on the Mac (D21). `tart exec` drops
an input much past 16 MB ("Transport became inactive", measured between 16 and 32 MB), so
the runner goes in pieces; twelve 8 MB pieces took the time above. Sent by minitart itself,
checked and unpacked, it took 2.2 s into a Linux VM and 4.9 s into a macOS one.

Checking the checksum twice, on the Mac while downloading and in the guest after sending,
means what runs is GitHub's release whatever happens between the two.

A scheduled job elsewhere (a GitHub workflow, say) was not used: it could not put anything on
the Mac, and GitHub turns off a scheduled workflow after 60 days without activity. minitart is
the process that runs on the Mac all the time, so it is the one that keeps the runner.

## Consequences

- A new runner release reaches the next job within the hour, with no command run. D31's date
  is said only when minitart cannot get the newest runner (GitHub failing for days, a full
  disk) or cannot send it into VMs, and a rebuilt image fixes it then.
- Rebuilding an image is for the OS's patches and new tools, and to stop sending the runner
  in; nothing forces it on a date.
- Between a release and a rebuild, each VM's start takes a few seconds more. The time is in
  each job's start-up (D30), between boot and the runner's registration.
- The runner's system dependencies come from the image (`installdependencies.sh`, run at
  build time). A release that needs a new one would fail in the VM until a rebuild, which is when they are installed.
- About 200 MB on the Mac while both kinds are behind their images: one release of each.
- Two requests an hour to GitHub's public API, without the App, well under its limit.
