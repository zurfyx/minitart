# D18: Keeping VMs booted ahead of jobs

Status: `DEFERRED`

A VM is started when a job is queued, so a job waits for a poll and a boot. From starting
its VM to taking its job took 15 seconds for Linux and 36 for macOS: the medians of a
week's jobs on one Mac mini, at the end of 2026. Nine in ten took at most 19 and 46. A VM kept booted
would take a job at once.

A runner is registered to one repo, so a warm VM is warm for one repo; with several repos
and two macOS slots, guessing which repo is next mostly guesses wrong. Not worth it until
boot time is what people wait for.
