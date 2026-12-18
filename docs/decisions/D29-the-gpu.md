# D29: The GPU is measured, minitart's share by GPU time, and Now shows the Mac as tiles

Status: `DECIDED`

## Decision

The Mac's hour on Now is five tiles: CPU, memory, network, disk and the GPU. Each shows its
figure now, minitart's share or what it is out of, and a line of the hour. A tile opens
History, where each has its chart over a day or more, a point every few minutes. The GPU is always shown, as the others are, and
kept a minute at a time with them (D27).

How busy the GPU is, is the driver's "Device Utilization %" (`ioreg -c IOAccelerator`, no
administrator needed). It changes from one moment to the next, so it is read every two
seconds and each ten-second point is the average of those readings.

minitart's share is by GPU time. Each client of the GPU counts the time its queues have used
(`accumulatedGPUTime`, read with `ioreg -l`). A macOS guest's GPU work is done for it by
`ParavirtualizedGraphicsGPUTask` processes, which macOS starts for the VM. Between two
points, the GPU time those processes used, out of the GPU time every client used, is the
VMs' share of how busy the GPU was. A client opened since the last point (its registry id is
past every one counted then; they only grow) counts all its time. A busy GPU whose time no
client counted, or whose clients could not be read, is not measured: its split is not known.
A Linux guest cannot use the GPU (Virtualization.framework
gives it 2D only), so a Mac of Linux jobs shows the rest of the Mac alone.

## Why

The owner asked for a GPU chart, and found Now too full to add a fifth full-size chart to.
The page's own rule (D23) is to lead with what needs the owner. The figures and the
timeline answer that, and the resources are where one digs in, so they became small and
the charts went to History. On a phone the four charts took about two screens; the tiles
take less than one.

Measured on this Mac, a macOS 26 guest running a Metal compute loop, in a throwaway VM:

- The VM's own process (`com.apple.Virtualization.VirtualMachine`) used no GPU time while
  the guest kept the GPU at 98%. The guest's work was in the `ParavirtualizedGraphicsGPUTask`
  processes, whose parent is launchd, not the VM.
- Counted as a job VM, the points read about 94% minitart's and 3 to 5% the rest of the Mac.
  Counted as the owner's own VM, 0% and about 98%.
- One reading every ten seconds would be luck: readings a quarter of a second apart went
  0, 5, 0, 6, 10, 0.

The GPU time of all clients added up runs far past the clock (queues overlap: 936% in ten
seconds of one loop), so it only splits how busy the GPU was, and never says it.

## Consequences

- Which VM a GPU task works for cannot be read without an Apple API that is private. So a
  guest's GPU work counts as minitart's only while every VM on the Mac is one of minitart's
  job VMs; with a VM of the owner's own running too, all of it counts as everything else.
- The figures are Apple's driver's, not a documented API. A Mac or a macOS that does not
  give them shows the GPU as not measured, never as idle; the minutes kept say so with a
  null, and History draws a gap.
- Minutes kept before minitart 0.1.37 have no GPU: History shows its chart from then on.
- The disk tile is not split by who, as its chart was not (D23), nor are the writes it
  says (D33).
- The hour's ten-second points, with a crosshair, are no longer on Now: a tile says the
  figure now in text, and History's finest range is a day in five-minute steps.
- A client that closed between two points loses what it used since the last: a GPU used by
  short-lived programs only shares out what the long-lived ones did.
