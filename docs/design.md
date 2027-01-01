# Design

The dashboard is a tool you glance at, and so is the menu bar app. It follows the same rules
as the owner's other product UIs: a plain canvas, theme tokens only, one accent, few boxes,
motion only when state changes, and text lines near 70 characters.

## Tokens

Every colour, font and radius is a custom property in `dashboard/tokens.css`. Nothing else
in CSS or scripts names a colour; a tint is mixed from the tokens with `color-mix`. The
manifest, the theme-color tags and the icons repeat token values, since they cannot read
them. `site/public/tokens.css` is a copy, and a test keeps the two identical. Light and dark
follow `prefers-color-scheme`; the dark values are chosen, not inverted.

| Token                                   | Use                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| `--bg`                                  | The page, edge to edge                                                          |
| `--ink`, `--body`, `--muted`            | Text: names, prose, everything secondary                                        |
| `--rule`, `--rule-strong`               | Hairlines between rows; control borders; chart grid                             |
| `--hover`, `--code-bg`                  | Hovered controls; the log and code                                              |
| `--scrim`                               | The page, dimmed behind a dialog or a phone's menu                              |
| `--accent`, `--accent-ink`              | The one accent, raspberry: the primary button, focus, the point of the headline |
| `--ok`, `--warn`, `--bad`, `--busy`     | A state, and nothing else                                                       |
| `--viz-vm`, `--viz-other`, `--viz-free` | Charts: minitart's VMs, everything else on the Mac, room to spare               |
| `--viz-linux`, `--viz-macos`            | The two kinds, where they tell series apart                                     |
| `--font`, `--mono`, `--radius`          | Text, code and numbers, corners                                                 |

## Rules

- **Rows, not cards.** A list is rows with a hairline between them. Boxes are for the log
  and for an alert.
- **A state is a glyph and a word in the state's colour**: `✓ Passed`, `✕ Failed`,
  `● Running`, `○ Queued`. Never the colour alone, and a status colour is never decoration.
- **A job is named, then placed**: its name, and under it the repo, the workflow, the kind
  of VM and who it runs for (the login that triggered its run, or re-ran it), linked to them
  on GitHub.
- **A card opens over that name** when the pointer rests on it or the keyboard reaches it: who it
  is, and what they ran here ([D39](decisions/D39-a-card-over-a-name.md)). It opens after a third
  of a second, so crossing a list opens none, under the name or above it when there is no room, and
  stays while the pointer or the focus is on it, through live updates. Tab goes from the name to its
  link, and Escape closes it. A picture is round for a person and square for a GitHub App; without one, the first letter of the
  name stands there. It counts jobs and never says how many failed. There is none on touch.
- **Text wears text tokens.** Names are `--ink`, the rest `--muted` (the rail's views are
  `--body`, and the one open `--ink`). The accent is not a
  text colour except on hover, and for the one link of the card over a name.
- **Scrollbars have no track**: a quiet thumb over the page's own colour.
- **Numbers are tabular**, so a ticking duration does not shift its row.
- **The headline says what needs the owner**, most important first: no job can start; a
  runner GitHub stops giving jobs; jobs wait, and why; all is flowing; idle
  ([D23](decisions/D23-what-the-dashboard-leads-with.md)). A resource is named only as the
  reason a job waits: a busy CPU is the Mac doing its work, and says nothing to do.
- **The timeline is the slots**: a lane per VM the kind may run, a bar per VM, light while
  it starts and solid while it runs its job, ending in its state's glyph.
- **Charts are one hue and a gray**: minitart's VMs in `--viz-vm`, everything else in
  `--viz-other`, so the eye goes to minitart's share. The pair is checked for colour-blind
  separation in both themes. Every chart has a legend and its numbers in text beside it, and
  a crosshair whose tooltip lists every series; the keyboard moves it too. A tile's line is
  not a chart: its figures are the tile's text, and its chart is in History.
- **Charts are not redrawn under the pointer**, so a tooltip stays where it is read.
- **A live update leaves the page where it was scrolled to.**
- **The page lays out by its own width**, the window's less the rail's, so a wide window
  beside the rail lays out as a tablet. The rules are media queries on the window's width
  worked out from the rail and the page's padding, not a size container: Safari scrolls a
  phone's page up when an update redraws inside one. A scrollbar that takes room (Windows,
  Linux, a Mac with a mouse) moves them about 15px.
- **Now shows the Mac as tiles, History as charts**
  ([D29](decisions/D29-the-gpu.md)): CPU, memory, network, disk and GPU each a tile with its
  figure now, minitart's share or what it is out of, and a line of the hour without axes. A
  tile opens History, where its chart is. On a narrow page they are rows, the line on the
  right. What was not measured says so, and is a gap in a line, never a zero. The disk tile
  says under its figures what the whole Mac writes now, on a line of its own so that it never
  wraps mid-figure; its line stays the space's, its figure, and the writes have a chart of
  their own in History, after the disk's: one scale a chart, and bytes a second are not
  space ([D33](decisions/D33-what-the-mac-writes-to-its-disk.md)). The memory
  tile says, quietly under its figures, how many more VMs of each kind could start now:
  as many as the memory to spare holds at the kind's size, no more than its free slots
  ("Room for 2 Linux or 1 macOS", [D22](decisions/D22-a-vm-needs-its-memory-first.md)).
  A kind with no slot free, no image, or a runner GitHub no longer gives jobs is left out;
  with none free, while no VM may start, or with memory not known, nothing.
- **Seven views, named in the address**: Now (`#now`), Jobs (`#jobs`, with its page and
  filters: `#jobs?repo=octo/app&page=2`), History (`#history?days=7`), Usage
  (`#usage?days=30`), and the Mac's GitHub (`#github`), Health (`#health`) and Settings
  (`#settings`). A link, the back button and an installed app's reload land where they were;
  `#mac`, from before This Mac was split, opens Health.
- **The views are a rail on the left**, each with a line icon, and beside some a count worth
  a glance: the jobs running, the repos served, and `! trouble` or `! 2 to do` in `--warn`
  when something is wrong. On a phone, where the rail is behind the menu, the menu's button has a
  dot in `--warn` then. The view open has a wash of the accent behind it that glides from
  the last one, and its icon in the accent; hover is a plain `--hover`, so the two are never
  confused. Below the views, whether the page is live, and Drain.
- **The GitHub view says how minitart reads GitHub**: its App, how often it asks, when it
  last did and how long reading took, the requests of the last hour (those answered "not
  modified" said apart, as they cost nothing), and the rate limit left as GitHub last
  reported it, then the repos and whether each is served. The counts start again when
  minitart does ("since 14:05" until it has run an hour). With the App on several accounts,
  the rate limit shown is the installation with the least left. While GitHub has said to
  wait, the view says until when.
- **Settings are grouped by space, not lines**, in sections (Linux VMs, macOS VMs, GitHub,
  History; each kind's count and size under its own) with a
  line under each heading only: each setting says what it is and what it does, its control
  on the right, the controls' edges in one line. Save is offered only
  once something has changed. On a phone the control goes under what it is.
- **Images come first in Settings**, a tile for each: what it is known by (its Xcode, or its
  Linux), the label a job asks for it with, a few things it has, the space it takes, and one
  state: "Newer version" in `--busy`, or "Up to date", "Pinned to 27.1" and "Your own image" in
  `--muted`. A newer version is news, not a fault: it is never `--warn`, nor counted as to do.
  What a build did not record is left out ([D11](decisions/D11-images-are-built-on-the-mac.md)).
- **A tile opens a dialog**, a sheet from the bottom on a phone, in the order it is needed: the
  lines a workflow asks for it with, how to update it, the choice of Xcode, and what is in it.
  Its button is the primary one only when there is something to get. While the image is updated, a
  bar in `--busy` and a line say where that is, the button is Stop, and the tile says the same
  ([D38](decisions/D38-an-image-is-updated-from-the-dashboard.md)).
  A command is in sight with its Copy; only what takes several lines to tell is folded.
- **No element shares its id with a view**: an address such as `#settings` would scroll
  to it, and take the focus there.
- **The search (⌘K, Ctrl K elsewhere) finds a view, a repo or a job**: a field at the top
  of the rail, an icon in a phone's bar, the middle of the installed app's row when Chrome's
  title bar is hidden. It opens over the dimmed page (full screen on a
  phone): the repos that match, the newest five jobs from the whole history with a line to
  every one in the Jobs view, then the views. One is picked, in the accent's wash, as the
  rail's view is; the keys move it, Enter opens it (a job opens its log). The Jobs view has
  the same search, in its address (`#jobs?q=test`). `by:mona` in either finds the jobs that login
  ran.
- **The installed app can hide Chrome's title bar** (Window Controls Overlay), and then uses
  that row as a Mac app's toolbar: the rail runs to the top of the window, the window's
  buttons in it; beside them, back and forward (greyed where there is nowhere to go), and the
  search's field in the middle of the row, which it takes over from the rail, before Chrome's
  own buttons. The row runs the window's width, and the page under it scrolls on its own, so
  its scrollbar starts below the row, as a Mac app's does below its toolbar. While a dialog dims the page, Chrome's
  corners of the row dim with it. The view's title stays
  on the page, and Live beside Drain, which it explains. What scrolls goes under the row,
  which shows a line once it does. The row and the rail's top drag the window; what is in
  them to click does not. A narrow window's row holds the phone's bar instead.
- **On a phone the rail is a menu** that slides in from the left, behind a menu button in a
  bar that names the view open and says whether it is live. Drain is only in the menu, out
  of a thumb's way.
- **The Jobs view is every job kept**, 50 a page, with how many there are, since when, and
  what they take on disk. Nothing is cut for its size; Health's Storage says what each
  thing minitart and Tart keep takes.
- **Usage is minutes first; prices are a reference**
  ([D25](decisions/D25-usage-and-list-prices.md)). Other providers' list prices are shown as
  what they are, with what they leave out, and nothing is "saved" or "lost": no headline, no
  payback, no comparison wording against anyone. A Providers menu by the heading, closed
  until opened, picks the providers in the table; each row's two menus pick the runners it
  is priced at, each with its price a minute. Above them, the range's minutes, jobs and VM
  time, and what this Mac costs a month: its price written off over its life, and its power
  at the owner's price of electricity, each left out when not given.
- **Linux and macOS are blue and raspberry** where the kinds are what tells series apart
  (`--viz-linux`, `--viz-macos`), checked as a pair for colour-blind separation.
- **A log opens in a dialog**, over whichever view it was opened from. Escape, the Close
  button or a click outside closes it.
- **Motion only on a change of state**. Nothing pulses or spins while a job runs. All of it
  is off under `prefers-reduced-motion`.
- **Empty states are a sentence**, in `--muted`: "No job has run yet."
- **At 390px** a row wraps: the name on its own line, the facts under it.

## The landing page

- **It follows one job.** The job at the top of the dashboard's list is ringed in the picture,
  and the page goes down a line from its workflow to its VM and to the VM's end
  ([D35](decisions/D35-the-site-publishes-the-docs.md)). Before it, three short columns say why
  you'd want that on your own Mac. The sections after it are for whoever wants to check, compare or install.
- **Raspberry is that job, and a filled button.** Its ring, its name, the line, its VM and what
  the VM reaches are `--accent`. What the VM does not reach is `--muted`.
- **The rose tint** (`--rose`, in `site/src/styles/landing.css`) is the ground of what belongs
  to the job: 8% of `--accent` over `--bg`, 13% in the dark. Text on it stays `--ink`, `--body`
  or `--muted`.
- **Every picture is one moment.** The dashboard on a desktop and on a phone, light and dark, are
  photographed together from the demo, and `site/src/moment.ts` says what they show, for the
  menu, the alt texts and the job's name. The menu bar's menu is HTML, so that it is sharp and
  follows the theme; to a screen reader it is one image, and nothing in it takes the focus.
- **Up to 760px the desktop's window slides sideways**, at a size that can be read: the same
  picture as on a wide page, less its rail, in a window that goes on past the edge of the page
  and moves whole, bar and border, until its other side is in view. The cut edge is the only sign
  that it slides: no scrollbar, no dots, no arrows. The followed job's row is in it
  before any swipe. The phone stands whole beside the caption, and laps only over the line of
  text that the window's edge cuts through.
- **Up to 760px everything starts at the left edge**, and the line is one thread down it: from the
  job's name, past each step, down the VM's wall, to where the machine ends.
- **The hero has one filled button**: "Set it up", and up to 760px "Try the demo", since a phone
  installs nothing.
- **What scrolls sideways takes the focus**, under a name of its own, while it is wider than its
  box and only then (`site/src/scrolls.ts`).
- **A command is copied by an icon in its box's top corner**, in `--muted`, which turns into a tick
  for two seconds and says "Copied" to a screen reader. Its place is its own: no text goes under
  it. On touch it takes 44px of finger. Without JavaScript there is no button, and the command
  is text to select. Up to 760px a command keeps to its line and scrolls in its box.
- **The page is 1168px wide**, and so is the header of every page. The docs keep a column of
  text no wider than it reads well. From 1300px the pictures reach past the page's edges.
- **The line is drawn as it scrolls into view**, the one motion on the page that no change of
  state causes, and off under `prefers-reduced-motion` like the rest.
- **The docs menu** is folded under **Menu** on a phone, so that a page begins with its own words. It is
  open beside the page where there is room, and without JavaScript.

## Icons

The mark is a Mac mini with a screen rising from it and a prompt, `>_`, on the screen, in
the accent: one colour, with the prompt, the status light and the gap between screen and Mac
cut out. `favicon.svg` is the mark alone, for tabs and the top of the rail, in the dark accent
when the system is dark. The app icon, `dashboard/icons/app-icon.svg`, is the mark in white
on the accent, edge to edge: as the maskable icon, a system cuts its own shape from it and
the mark stays inside any of them. The PNGs are rendered from those two files by Chrome: 192
and 512 pixels (square for maskable, rounded for any), 180 for Apple, which rounds it
itself, and 16 and 32 for `favicon.ico` and browsers that do not draw SVG in a tab. The
website has copies, and a test keeps them the same.

In the menu bar the mark is a template image, so macOS colours it like its own icons, and
its screen says the state: the prompt, outlined, when idle; filled, with the number of jobs
running cut out of it; `!` when the owner is needed; a pause sign when draining; faint when
minitart is not there. `minitart-app --render-marks <folder>` draws each one, light and
dark. The app's icon, `app/Resources/AppIcon.icns`, is rendered from `app-icon.svg` on
macOS's grid.

## Words

Sentence case. Plain verbs. The dashboard says what happened ("no job came for it"), not
what a component did.
