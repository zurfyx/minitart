# Is minitart for you?

If you have private repos and a Mac that can stay on, probably. minitart gives one person, or a few,
the CI that bigger teams have, on a Mac you already own.

## What you get

- **You stop running the tests yourself.** Push, and get on with something else. GitHub shows the
  result beside the commit.
- **Everyone on the repo gets the same check.** Collaborators don't need a Mac, Xcode or your setup.
- **Your coding agents already know how it works.** It's plain GitHub Actions: they can push, read
  the log and fix what failed.
- **No minutes to count.** GitHub doesn't charge for jobs on your own machine today.
- **Your Mac stays yours.** Every job gets a fresh virtual machine that can't see your files or
  reach your home network ([Security](security.md)).
- **You're not locked in.** Change one label and a job runs on GitHub's runners again.

## What your Mac needs

|            | Download                       | Free disk         |
| ---------- | ------------------------------ | ----------------- |
| Linux jobs | 3 GB                           | About 30 GB       |
| macOS jobs | About 70 GB, with Xcode inside | About 100 GB more |

The Mac itself needs Apple silicon and macOS 26 or newer, and minitart looks after one. Someone has
to stay logged in: after a restart, no job runs until you log in. You only need the macOS download
if you have macOS jobs.

## Questions people ask first

### Wouldn't a test script do?

Often, yes. If you work alone, your tests take seconds and you remember to run them, a script is
faster than any CI.

CI earns its place when one of those stops being true. A job starts from what you committed, so it
finds the file you forgot to add. It runs while you get on with something else, and every commit
keeps its result. When an agent wrote the code, you have the tests' word for it, not the agent's.

### What about a Git hook?

Use one for quick checks. Don't rely on it: `git push --no-verify` skips it, and coding agents have
done that. GitHub can refuse to merge until a job has passed. On a private repo, that needs GitHub
Pro or Team.

### Why not run GitHub's runner in a second macOS account?

It's a fair choice when only your own code runs. Jobs start at once and use the Xcode you already
have. But a job there can read any folder you've left open to other accounts, and reach whatever
your Mac serves on `localhost`. What one job leaves behind is there for the next.

A minitart job can't do any of that, because it runs in a VM that's deleted afterwards.
[Security](security.md) has the whole list, and what minitart doesn't protect you from.

### What about Xcode Cloud?

It's CI too, and a good fit if you only build Apple apps and don't want to look after a Mac. 25
hours a month come with the Apple Developer Program (January 2027). You set it up in Xcode, and its
workflows live with Apple. minitart runs the workflow files in your repo, which your coding agents
already read and edit, and your Linux jobs too.

### Which simulators come with the macOS image?

iOS, watchOS, tvOS and visionOS, each in the version that came with the image's Xcode. A job that
needs an older iOS can download it with `xcodebuild -downloadPlatform`.

### Can I ship to TestFlight?

Yes, with one App Store Connect key kept on GitHub. [Upload to TestFlight](testflight.md) has the
workflow.

### What does minitart change on my Mac?

The first `minitart start` shows you the list and waits for a yes. It installs Tart, which runs the
VMs, and Softnet, which keeps them off your network and has to run as root for that. It adds a
firewall rule. That takes your password once.

A desktop Mac is kept awake while minitart runs, and a laptop only while it has jobs. You can change
that in Settings. Your Mac's own sleep setting isn't touched. [Setup](setup.md#later) says how to
remove everything.

### Why does the GitHub App ask for Administration?

Because GitHub has no narrower permission for adding a runner to a repo. Anyone with the App's key
could change those repos, so the key stays on your Mac and never enters a VM. The App is yours
alone: you create it, and you choose its repos.
[The secrets on the Mac](security.md#the-secrets-on-the-mac) has the details.

### What does it cost?

Nothing. minitart is free, under the MIT licence, and GitHub doesn't charge for jobs on your own
machine today. In December 2025 GitHub announced a fee of $0.002 a minute for them, then postponed
it with no new date.

### What if minitart stops being maintained?

One person makes minitart, and runs their own projects on it. If it stopped, your workflows and
secrets would still be on GitHub. Change the label in `runs-on` and your jobs run on GitHub's
runners again.

## When something else fits better

- **Your repo is public, or your jobs fit in your GitHub plan.** GitHub's own runners do the job
  with no Mac to look after. Standard ones are free for public repos, which minitart
  [skips](moving-from-github.md#public-repos) unless you allow them. In January 2027 the Free plan
  includes $12 a month for private ones and Pro $18: about 190 or 290 macOS minutes, or 2,000 or
  3,000 Linux ones.
- **Your only Mac is a laptop you close.** Jobs wait until it wakes, and GitHub fails one that has
  waited for 24 hours.
