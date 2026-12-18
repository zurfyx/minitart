# D33: What the Mac writes to its disk is measured, for the whole Mac, in what is there

Status: `DECIDED`

## Decision

Every ten seconds, with the other points (D23), minitart reads how many bytes the Mac's
internal disk has read and written since the Mac started, and makes of the two counts a rate:
bytes a second since the last counts. They are kept a minute at a time with the charts, the
average and the peak (D27).

The counts are the disk driver's own, its "Statistics" in the I/O registry, read with
`ioreg -r -d 2 -w 0 -l -c IOBlockStorageDevice`: each disk, then its driver with "Bytes
(Read)" and "Bytes (Write)". No administrator is needed, and they are exact to the byte. Only a
disk whose "Protocol Characteristics" say it is internal is counted: on a Mac mini, the one
that is soldered in, every volume on it (the system, the data, swap). A disk image macOS has
attached is left out, as what is written to it is written to a file on a counted disk; an
external disk is left out too. A Mac with a card reader built in may call it internal, and a
card in it would be counted; a Mac mini has none.

It is shown in what was there, with no new tile and no new view:

- **Now**: the disk tile's figure stays the space free, and its line the space in use. Under
  what the disk is out of, a line says what the Mac writes now: "writing 120 MB/s".
- **History**: a chart of its own, "Disk writes", after the disk's, of the step's average
  write rate, its peak in the tooltip. Bytes a second are not space, so they do not share the
  disk chart's scale.

Reads are kept but not shown: the same counts give them, and a look back with `sqlite3` can
say whether a busy minute was reading or writing.

## Why

A user asked whether minitart measures disk writes, having seen an earlier builder of theirs
go "a bit rogue". A Mac mini's disk is soldered in, and writing is what wears it: a job that
writes without end shortens the life of a part that cannot be replaced. The owner agreed, on
one condition: nothing new on the page, the writes go into what is there.

The I/O registry was picked from what macOS gives without root, measured on the Mac:

| Source                              | Exact               | Cost each ten seconds                      |
| ----------------------------------- | ------------------- | ------------------------------------------ |
| `ioreg ... -c IOBlockStorageDevice` | to the byte         | about 35 ms, 6 KB of text                  |
| `top -l 1 -n 0`, its "Disks:" line  | to a gigabyte (`G`) | about 2.6 s of CPU: it reads every process |
| `iostat -d -c 2 -w 1`               | to 0.01 MB/s        | blocks a second for its second line        |

`top`'s total is the same count rounded to gigabytes, too coarse for ten seconds. `iostat`
reads the same count but makes its own rate over its own second. The registry is the count
itself, as cheap to read as the GPU's (D29).

## Not split by who

The other charts split minitart's VMs from the rest of the Mac. This one cannot, honestly,
without root:

- macOS counts a process's disk bytes only in `proc_pid_rusage`, a C call. `ps -o oublk`
  prints `-` for a live process; `iotop`, `fs_usage`, `rwsnoop` and `taskinfo` need root.
- A VM's disk is a file Virtualization.framework reads and writes itself, not a disk in the
  registry: it has no driver, and so no counts, of its own.
- Calling `proc_pid_rusage` would take a program of our own (a native helper, which D07 rules
  out) or JavaScript for Automation's bridge into C through `osascript`, which can call it (tried
  on one of the owner's own processes) but is a native helper by another name. Which process a
  guest's writes are charged to could not be checked either, without running a VM to measure.

So the writes are the whole Mac's, as the disk's space is (D23): the chart says "by the whole
Mac", and the tile does not show minitart's share.

## Consequences

- A job's own writes are not kept with it (D30): there is no figure for one VM. A job that
  writes without end shows in the disk tile's figure while it runs, and as a rise in History's
  Disk writes chart, under the VMs up then.
- What is counted is what the Mac sent to the disk. How worn the disk is (its SMART
  "Percentage Used") is not read: macOS gives it only to a tool of its own.
- A disk first seen (attached since), or whose count went back (counted again from zero),
  counts from its next point. A point whose counts could not be read, or that has none to
  count from, is not measured: a null, never 0. The next counts from the last that were read.
- Minutes kept before minitart read the disk have none: a database from before gains the
  columns, its rows read as not measured, and History draws a gap there.
- About 10 MB a year more in `history.db`, measured: four whole numbers a minute (reads and
  writes, each average and peak, in tenths, as the network's are). Writes alone would be half.
- The demo makes them up through the same point as its other figures: a VM reads its image as
  it boots and a job writes most as it unpacks its tools and builds.
