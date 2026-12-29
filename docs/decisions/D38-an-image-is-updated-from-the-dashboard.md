# D38: A button updates the image a kind has, and choosing another stays a command

Status: `DECIDED`

## Decision

Each image's dialog in Settings has a button: "Update now" when its registry has a newer version,
"Rebuild now" when it has none, and "Build now" when the kind has no image. It runs what
`minitart image build <kind>` runs ([D11](D11-images-are-built-on-the-mac.md)).

**The page says which kind, and nothing else.** The image a build starts from is the one the last
build did, or the default. Choosing another is `--from`, typed on the Mac. The name jobs' VMs
are cloned from is not the page's to change either: only `settings.json` names another. An image
that minitart did not build, named there, is never replaced by one that it does.

**The new image is tried before it replaces the old one.** A copy of it is booted as a job's VM is,
and its runner must say the version that was installed. If that fails, or anything before it, the
image jobs use stays. A build from a terminal does the same. The old image is moved
aside, and deleted last, so there is one at any moment that something can fail.

**Jobs come with it, and it takes its turn:**

- One update runs at a time, and one build of a kind, from the page or a terminal
  (`~/.minitart/build-<kind>.lock`).
- Its VM has the size of a job's. It waits for memory as a job does
  ([D22](D22-a-vm-needs-its-memory-first.md)), and no job is started in the memory it is about to
  take.
- A macOS update has one of the two VMs macOS allows, from when its download ends. One macOS job
  runs beside it, and the others wait with that as the reason.

**It can be stopped,** from the same dialog. Its VMs are deleted, and the image jobs use stays.

**An upgrade waits for it.** `minitart upgrade`, and the restart after a plain `brew upgrade`
([D36](D36-replaced-while-it-runs.md)), let it finish as they let jobs finish. While minitart
drains, no update begins. When minitart is told to end at once, the update ends too. What a
minitart that was killed left of one is deleted at the next start.

## Why

The dashboard says that there is a newer version, and is often read on a phone. An answer that
begins with finding a terminal on the Mac is put off.

A page that could name an image would let whoever reaches it choose what every later job runs in.
[D20](D20-the-dashboard-on-a-tailnet.md) gives the tailnet what someone at the Mac has on the
page, and an image's name is not on it. Updating the image the owner chose trusts nobody new.

A build from a terminal is watched. One begun from a phone is not, so an image that boots
and cannot start its runner would only show as jobs that fail. The copy is what finds it, and is
deleted, so nothing has run in the image that is kept.

Without a slot of its own, a macOS update would wait for as long as macOS jobs are queued, since
the next job takes a slot the moment it is free.

### What was not chosen

- **Updating by itself**, on a schedule. The download is tens of gigabytes, and a new Xcode can
  break a build that worked. When that happens is the owner's to choose.
- **Choosing an image on the page.** See above. The dialog has the command ready to copy.
- **Pausing jobs for it.** A download takes longer than most jobs, and needs none of their VMs.

## Consequences

- Who reaches the dashboard can start a large download, and can stop one.
- A download that is stopped begins again from its start.
- macOS jobs run one at a time while a macOS image is built.
- An upgrade can wait for a long download. It says so, and that the dashboard can stop it.
