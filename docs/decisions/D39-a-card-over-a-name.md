# D39: A card over a name says who it is, and what they ran on this Mac

Status: `DECIDED`

## Decision

Resting the pointer on the name a job ran for, or reaching it with the keyboard, opens a card.
It has their picture, name and login, their jobs of the last seven days and how long those took,
and when their last job ended. A link goes to their jobs. On touch there is no card, and a tap
opens their GitHub profile as it does everywhere.

**The jobs come from this Mac's history, who it is from GitHub.** minitart asks for the public
profile with the App's token, and for the picture without it. It asks when a card is first opened
over someone, and then about once a day. A failure is tried again after an hour. What GitHub
answered is kept in memory only, for at most 200 people. Of a profile, only the name and the
picture are kept.

**GitHub is never waited for.** The card opens with what the Mac knows, and the name and picture
are filled in if they come within three seconds. Without them it shows the login and its first
letter. A card opened later has them.

**minitart serves the picture itself.** The page still loads nothing from anywhere else. A picture
is taken from `avatars.githubusercontent.com` alone, over HTTPS, with no redirect followed. It is
at most 40 KB, and has to begin as a PNG, a JPEG, a GIF or a WebP does.

**Only who ran a job here is asked about.** Anyone else is not found, and GitHub is not asked, so
the page is no way to look people up with the App's token.

**The link is a search for `by:` and the login**, which finds the jobs of that login alone, in any
case, so the list has the jobs the card counted. It can be typed in the Jobs view and in the
search (⌘K) too, beside other words.

## Why

A login says little to someone who does not know it, and the list shows one job at a time. The
card answers what the row cannot: who this is, and how much of the Mac's work is theirs.

### What was not chosen

- **GitHub's own card**, with the bio, the place and the followers. None of it is about jobs, and
  it is one click away.
- **How many of their jobs failed.** It would read as a score for a person. The Jobs view counts
  failures, by repo and range.
- **The picture from GitHub's address**, in the page. The page's policy would have to allow another
  host, and GitHub would see each time the dashboard is read.
- **Keeping it on disk.** It saves one request a person after a restart.

## Consequences

- minitart asks GitHub for two things more, a profile and a picture. Each is counted in the GitHub
  view.
- A new name or picture can take a day to show.
- Someone whose first job has not ended yet has no card.
