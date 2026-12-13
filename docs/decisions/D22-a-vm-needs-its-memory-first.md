# D22: A VM is started only when the Mac has the memory for it

Status: `DECIDED`

## Decision

Each kind of VM has its own size: the CPUs and the memory every Linux VM is set to, and
those every macOS VM is set to. They start the same (the default size of a VM, from the
Mac's memory and cores); the owner sizes each kind for its jobs in Settings.

Before starting a VM, minitart asks macOS how much memory it has to spare and whether it is
under memory pressure. To spare means: free, holding files it can read again from disk, or
marked disposable by its owner (`vm_stat`). Memory that programs are using does not count,
including the part macOS calls inactive, which it could only free by compressing or swapping
it. A VM is started only if there is room for its kind's whole size and macOS is not under
pressure. Every VM that has no job yet has the whole size it was given set aside, since it
has taken almost none of it so far. Otherwise the job waits on GitHub, and the queue and the
top of the dashboard say why, naming the kind and its size. It is asked again every few
seconds.

Jobs start oldest first across both kinds: when the oldest job's VM does not fit, a newer
job does not start ahead of it, even if its kind is smaller and would fit. Its note says an
older job of the other kind starts first. A job whose runner GitHub no longer gives jobs
([D31](D31-the-runner-has-a-date.md)) waits for a rebuild, not for memory, so the jobs
behind it do not wait for it.

The memory tile on Now says how many more VMs of each kind the memory to spare holds, by
the same arithmetic ("Room for 2 Linux or 1 macOS"), no more than each kind's free slots. A
kind with no slot free, no image, or a runner GitHub no longer gives jobs (D31) is left
out; with none free, while no VM may start (draining, or the network not closed), and when
macOS cannot be asked, it says nothing.

This is on top of the settings' own limit: the VMs that may run at once, each kind at its
own size, must fit, together, in the Mac's memory.

## Why

A Mac that runs jobs is often also the Mac someone works at. The settings can say "four VMs
of 12 GB" on a 64 GB Mac, and be right on an idle one and wrong while its owner has a
browser, an editor and a simulator open.

Measured on the Mac this was built on: a 12 GB Linux VM takes 1.6 GB of the Mac's memory
when idle, 9.6 GB once its guest has used 8 GB, and keeps that until it is deleted, whatever
the guest frees. A guest that asks for more than its size is refused inside the guest. So a
Linux VM cannot take more than its size, and can take all of it, later. Starting one is a
promise of that much memory, and the time to check is before it starts.

One size did not fit both kinds. On a Mac whose history was looked at, memory, not slots,
was what held jobs back, for hours at a time with a slot free. Most Linux jobs stayed well
under their VM's size, a few used nearly all of it; a macOS VM's resident size was seen above
its configured size. A size for each kind lets the owner give Linux VMs what Linux jobs use,
so more of them fit, and macOS VMs more.

Oldest first, because the other way round a macOS job could wait for good: while Linux jobs
keep coming, each smaller Linux VM would take the memory a macOS VM was waiting to have.

Without the check nothing breaks at once: macOS compresses memory and swaps to disk. It gets
slow for the jobs and for the person at the Mac, and at the far end macOS stops programs to
free memory. Waiting a few seconds for room costs less than that.

## What is set aside: the size given, not what VMs use

Looked into, and kept as it is: a VM with no job yet has the size it was given set aside,
not what VMs of its kind were seen to use.

- Set aside less than the size, and VMs started together can later grow, together, past
  what the Mac had: a Linux VM keeps all it took until it is deleted, and some jobs take
  nearly all of their size. The size is the promise; what jobs usually use is for the owner
  to set the size by.
- The check counts a VM by what it has taken only once it runs its job, through macOS's own
  reading. A VM that takes more than its size shows there, and holds the next VM back by
  that much.

Open: a macOS VM's resident size was seen above its configured memory. Part of that may be
files its disk image cached, which macOS counts as memory to spare and which the check
already treats so; part may be the Virtualization framework's own memory for the guest
(its display, its devices), which is not. Which part is which was not measured. If a macOS
VM proves to take more than its size for good, the check should set aside its size plus
that overhead. To find out, on a Mac running a macOS job: `footprint` on the VM's
Virtualization process (its footprint leaves out file pages macOS can drop) against the size
given, early in the job and near its end.

## Consequences

- A job can wait while a slot is free, when the Mac is busy with something else.
- A newer Linux job can wait behind an older macOS job that does not fit yet. A macOS size
  the Mac seldom has to spare holds Linux jobs back with it, until the owner lowers it; the
  settings check sizes against the Mac's memory, not against what it usually has spare.
- It is a judgement at the moment a VM starts. VMs that were started in leaner times can
  still grow to their size later, together; the settings' limit is what bounds that.
- A VM that is running its job is counted by what it has taken so far, not by its size, so
  jobs that grow late can still add up to more than there is. The settings' limit bounds
  that, and macOS's own pressure signal stops new VMs when it happens.
- A VM keeps the size it was cloned with: a size changed in Settings is what the next VM of
  the kind gets.
- A macOS VM is never set below what its guest needs: Tart refuses one below its image's
  minimum (2 CPUs and 4 GB for the macOS images minitart builds from), so Settings does too.
  A file saved with one size for both kinds gives each kind that size, macOS no less than
  its minimum.
- When macOS cannot be asked, nothing is held back, and no room is shown.
