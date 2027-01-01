# D40: minitart keeps the Mac awake, always or only for its jobs, without changing the Mac's own settings

Status: `DECIDED`

## Decision

A sleeping Mac runs no jobs, and does not see that one waits. The setting **Keep this Mac awake**
says when minitart keeps it from sleeping:

| The setting | The Mac stays awake                                                  |
| ----------- | -------------------------------------------------------------------- |
| On          | For as long as minitart runs, so that it can take a job at any time  |
| Off         | While there is a job's work to do, and while an image is being built |

**A job's work** begins when it is seen to wait, for a VM, a slot, memory or another try, and ends
when its VM is deleted. A VM that cannot be deleted no longer counts once its job is over. Nor does a
job that waits for the owner, as no time awake would start it: its kind is turned off or has no
image, minitart drains, or the Mac's network is not closed.

**What only waits counts for an hour**, since a job last ran or a new one came. That goes for jobs,
and for VMs whose job has not come. After it the Mac may sleep until a new job comes or one starts. A
VM that runs its job counts for as long as it does.

**Between jobs, the hold stays a while**: a minute longer than until GitHub is next asked. A
workflow's next job is only queued once the one before it ends.

**Until the owner chooses, it is on for a Mac without a battery, and off for one with a battery.**
`pmset -g batt` says which, asked once. Where it does not, it is on. It is saved with the other
settings, as the VM counts that fit the Mac are: the first change to any of them writes it down. The
first start says which it is, and where to change it.

**An image being built keeps the Mac awake**, whatever the setting says: by the first start, by
`minitart image build` or from the dashboard. It is a long download that its owner has asked for. An
update from the dashboard that waits for its turn among the jobs does not.

It asks with macOS's own tool, as a child process: `caffeinate -i -w <minitart's process>`
(`src/awake.ts`). The manager has one at most, for all its reasons together.

- `-i` keeps the Mac from sleeping because nobody uses it, and from nothing else. A closed lid,
  the Apple menu and a low battery still put it to sleep.
- `-w` ends it with minitart, however minitart ends: stopped, upgraded, crashed or killed.

If `caffeinate` ends by itself, minitart says so in Activity, once, and tries again each minute.

**The Mac's own sleep setting is never changed**, by the setup, by `doctor --fix` or by turning
this on or off. A Mac set never to sleep stays so, whoever set it.

**Health and `doctor` say what macOS says.** They read the Mac's setting and the list of what
holds it awake (`pmset -g`, `pmset -g assertions`), and find minitart there by its process. That
works from `doctor` too, which is another process.

| The Mac                                               | What they say |
| ----------------------------------------------------- | ------------- |
| Never sleeps, by its own setting                      | OK            |
| Is kept awake by minitart, with the setting on        | OK            |
| May sleep between jobs: the setting is off            | A note        |
| May sleep: minitart does not run                      | A note        |
| May sleep: minitart should keep it awake and does not | To be fixed   |

With the setting off, they say the same while a job runs: it is true of the Mac, and a line that
came and went with every job would say nothing more.

## Why

`sudo pmset -a sleep 0` keeps a Mac awake too, and it is what people are told to run. It needs
the password. It is kept after minitart is stopped, or removed, and its owner then has a Mac
that never sleeps and no reason why. Asking macOS for as long as minitart needs it has none of that.

Two ways, because Macs are of two kinds. A Mac mini is there to take jobs at night, and only one
that is awake asks GitHub for them. A laptop is carried about: kept awake on its battery, it would use it up doing nothing. But one that fell asleep in the middle of a job would fail it.

### What was not chosen

- **Staying awake for as long as a job waits.** minitart keeps the jobs it last saw while GitHub
  cannot be reached, so one that is long gone would keep a laptop awake until its battery is empty.
- **Never keeping it awake, as the other choice.** A job would be lost whenever its owner left the
  Mac alone for a few minutes.
- **Waking the Mac for a job.** Something would have to ask GitHub while it sleeps.
- **A third choice, by power source.** One setting and a default that fits the Mac say enough.
- **`caffeinate -s`**, which counts on mains power only. Apple's developer header
  (`IOPMLib.h`) calls what it asks for, `PreventSystemSleep`, deprecated, and says not to use
  it. It names what `-i` asks for, `PreventUserIdleSystemSleep`, instead.
- **Changing the setting back** on a Mac where it was changed for minitart. minitart cannot tell who
  changed it.

## Consequences

- With the setting on, a laptop on its battery with its lid open stays awake for as long as minitart
  runs.
- With it off, a job that comes while the Mac sleeps waits until somebody wakes it, and GitHub
  gives up on a job after a day.
- A laptop whose lid is closed during a job sleeps, and the job may fail.
- The setup asks for the password for Softnet and the firewall rule alone.
- While minitart is stopped the Mac may sleep, and between a restart and the login, unless an image
  is being built.
