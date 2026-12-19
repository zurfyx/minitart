# minitart

A very small manager for GitHub Actions runners on the owner's own Mac mini: every job runs
in a fresh Tart VM that reaches the internet and nothing private, and is deleted when the
job ends. One Node process (the manager and its dashboard), a menu bar app that watches it
(`app/`, D26), and one website with its docs (D35). It is public, and it holds a credential with
administration rights on its owner's repos, so smallness and the security model come before
features.

## Read before working

- `docs/product.md`: what minitart is and what it promises (authoritative product intent)
- `docs/architecture.md`: the system shape: the life of a job, the parts, the GitHub calls
- `docs/security.md`: what a job can and cannot do, and what is not covered. **A change that
  touches a row of its table changes the table in the same pull request.**
- `docs/setup.md`: setting a Mac up, step by step. Its commands are checked against
  `src/cli.ts` by `pnpm test`; a change to a step, or to what `doctor` prints, changes this
  file in the same pull request (`docs/tailnet.md` for the tailnet and its `doctor` lines).
- `docs/release.md`: how a push to `main` becomes a release and reaches the Homebrew tap
- `docs/design.md`: the look of the dashboard and the site, and the rules it follows
- `docs/testing.md`: the test layers, and what can only be tested on the Mac
- `docs/decisions/README.md`: **the decision register.** Every consequential choice lives
  here with status and blast radius. `DECIDED` rows are not re-litigated without new
  evidence. When you make a new consequential decision, add a row and its file in the same
  commit.

## Layout

```
src/         the manager: TypeScript that Node runs as it is (D07)
dashboard/   the page the manager serves: plain HTML, CSS and four scripts, no build
app/         the menu bar app: a Swift package, built by scripts/app.sh (D26)
images/      the scripts that turn an upstream image into a job image (D11)
firewall/    the pf rule that keeps a VM off the Mac's own services, and its removal (D21)
Formula/     the Homebrew formula's template; a release fills in its version (D16)
Casks/       the menu bar app's cask template; its release fills in version and sha256 (D26)
site/        minitart.dev: the landing page, and README.md and docs/ as its docs (D35)
cloudflare/  the Workers that serve the site and the demo, and their configs (D15, D28)
docs/        product, architecture, security, design, testing, and the decision register
scripts/     repo tooling, with its tests
test/        cases the dashboard and the app share (headline-cases.json)
.github/     CI, the pr-checklist job, the two release workflows, the live-site check
```

## Commands

```bash
pnpm install          # development tools only; minitart itself has no dependencies
pnpm demo             # the dashboard with made-up jobs and VMs, at 127.0.0.1:4141
pnpm demo:build       # the demo on the site, run in a browser, into demo/dist (D28)
pnpm start            # the real manager
pnpm typecheck        # strict TS (tsc, no emit): must pass before every commit
pnpm lint             # ESLint
pnpm format:check     # Prettier
pnpm test             # node --test over src/**/*.test.ts, scripts/**/*.test.mjs and dashboard/**/*.test.mjs
node src/main.ts --help         # every command: docs/commands.md, made from src/cli.ts
pnpm docs:check                 # the command reference is current, the docs' commands are real
pnpm docs:lint                  # the prose rules (Vale; `pnpm docs:setup` fetches it once)
pnpm site:build                 # the site into site/dist, and every link on it checked
node scripts/release.mjs plan   # what a push to main would release (docs/release.md)
(cd app && swift test)          # the menu bar app's tests
scripts/app.sh                  # builds app/build/minitart.app, signed for this Mac only
node scripts/release-app.mjs plan   # what a push to main would release of the app
```

## Conventions

- **No runtime dependencies** (D07). `dependencies` in `package.json` stays empty; reach for
  Node's standard library. A development dependency needs a reason.
- **Only erasable TypeScript** (D07): no enums, parameter properties or namespaces. Imports
  name the `.ts` file.
- **The demo is a host, not a branch.** `--demo` picks the made-up Mac once, in `main.ts`
  (`demoMac`, beside `thisMac`); the site's demo runs `src/api.ts` in the browser (D28).
  The manager, the server, the API and the dashboard do not ask whether it is a demo.
- **The security rules are code rules** (D01, D03, D04):
  - A VM is started only through `src/tart.ts`, which never passes `--dir` and always passes
    the network it was given. No code path shares a folder with a VM.
  - The App's key is used only in `src/github/app.ts`, to sign. `src/main.ts` loads and
    saves it; it goes nowhere else: not into a VM, a log, a response or an error message.
  - A runner's config reaches the guest on standard input, never as an argument.
  - Everything from outside is untrusted: request bodies, `settings.json`, and every name
    that comes from GitHub (jobs, workflows, repos). Validate, never coerce; write to the
    page as text, never HTML; pass to `tart` as arguments, never through a shell.
  - The dashboard listens on 127.0.0.1 and refuses any other connection (D10). It answers to
    `127.0.0.1`, `localhost`, and the tailnet names Tailscale Serve forwards to it, never to
    one Funnel publishes (D20). No flag or setting adds a name.
  - A repo is served only when the App is installed on it and it is in `settings.repos`
    (D03). A fresh install serves nothing.
- **Tests use the fakes**, not mocks of modules: `src/testing/fakes.ts` is a GitHub and a
  Tart in memory, and the manager is tested whole against them (`docs/testing.md`).
- **Every feature ships with tests**, and anything security-relevant gets a test that names
  the rule it holds.
- **Design**: colours, fonts and radii come from `dashboard/tokens.css`; `site/public/tokens.css`
  is a copy and a test keeps them identical. No raw colours elsewhere. A state is a glyph
  and a word in the state's colour, never the colour alone. Motion only on a change of state
  (`docs/design.md`).
- **Docs are rewritten, never amended** (D14): when reality changes, rewrite the doc to read
  as if written fresh today. Git is the changelog.
- **Names in examples and tests are made up** (`octo/app`). The owner's private repo names
  do not appear in this public repo.
- Workflow (D12): branch per unit of work (`feat/`, `fix/`, `docs/`, `chore/`), PR to
  `main`, never commit to `main` directly. The owner reviews every PR and squash-merges it
  himself: open the PR and stop there. Commits: concise imperative subject, authored by the
  repo owner, no AI trailers. PR descriptions carry no AI attribution either.
- **Versions are not edited** (D16). `package.json`, `Formula/minitart.rb` and
  `Casks/minitart-app.rb` say `0.0.0` and stay that way; a release takes the next patch
  number by itself. A change to what ships is released when it reaches `main`: `src/`,
  `dashboard/`, `images/`, `firewall/` and `package.json` as minitart, and `app/` (but its
  tests) or `scripts/app.sh` as the menu bar app, its own `app-vX.Y.Z`, signed and
  notarized. Either must be fit to run on the owner's Mac the moment it merges.
- Never deploy by hand (D15). Cloudflare's Workers Builds deploys the website and the demo
  on pushes to `main`, and a Preview of each from every other branch; the commands are in
  `cloudflare/*.jsonc`. No deploy secret is stored in GitHub. A change under `cloudflare/` is
  run before a PR with the `wrangler dev` command at the top of its config (the demo's after
  `pnpm demo:build`).
- Workflows: every action pinned to a full commit sha with a version comment,
  `contents: read` permissions, checkouts with `persist-credentials: false`. The `zizmor` CI
  job must stay clean. CI runs on GitHub's hosted runners, never on minitart (D05).

## What to run

Run what the change calls for, then say in the PR what you ran. A check that did not run
has not passed.

| you changed                              | run                                                      |
| ---------------------------------------- | -------------------------------------------------------- |
| code in `src/`, `dashboard/`, `scripts/` | `pnpm typecheck`, `pnpm lint`, `pnpm test`               |
| a command or a flag (`src/cli.ts`)       | the `changing-the-cli` skill, then `pnpm docs:reference` |
| a page in `README.md` or `docs/`         | `pnpm docs:check`, `pnpm docs:lint`, `pnpm site:build`   |
| the site, in `site/`                     | `pnpm site:check`, `pnpm site:build`, then look at it    |
| `cloudflare/`                            | the `wrangler dev` command at the top of its config      |
| a skill, or this file                    | `pnpm test`                                              |
| anything, before pushing                 | the pre-push hook: typecheck, lint, format, test         |

## Skills

A procedure for one part of the repository lives in a skill, `.agents/skills/<name>/SKILL.md`,
linked from `.claude/skills/`. Read it before that work.

| before you                                                      | read               |
| --------------------------------------------------------------- | ------------------ |
| write or edit `README.md`, a page in `docs/` or the site's copy | `docs-voice`       |
| add, remove or change a command or a flag                       | `changing-the-cli` |
| call a docs change done                                         | `review-docs`      |

## What goes in this file

An agent loads this file whole at the start of every session, so it holds what every change
needs and nothing else. A line is added when an agent got something wrong without it. A
procedure, or a rule for one part of the repository, goes in a skill. What a tool can read
from the code is left out. The file has a ceiling, held by `scripts/agent-files.test.mjs`:
to go over it, cut something, move it to a skill, or raise the ceiling in the same pull
request and say why.

## Before a PR

CI has no AI in it. It checks that you did these and wrote them down (D13); it cannot check
that you did them well.

1. **Look at it.** Run what you changed and look at the result: `pnpm demo` for the
   dashboard, `pnpm site:dev` for the website, in light and dark, at 1440px and 390px
   wide. For the menu bar app, `scripts/app.sh`, then open `app/build/minitart.app` against
   `pnpm demo`, or
   `app/build/minitart.app/Contents/MacOS/minitart-app --render-marks <folder>` for every
   state of its mark. Put the screenshots in the PR. A change nobody can see says so:
   `No visual change: <reason>`.
2. **Have it reviewed.** Run a code review on the final diff (`/code-review` in Claude Code,
   or a fresh agent that has not seen your reasoning). Fix each finding or answer it in the
   PR.
3. **Test it.** `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test` (the
   pre-push hook runs them). A change under `app/` also runs `cd app && swift test`; the
   hook does not. A change to how VMs start, to the network or to the images is also run on
   the Mac: `docs/testing.md`, layer 3. Say in the PR what you ran.
4. **Fill in the PR template**, tick its boxes, and set `Verified at:` to the head commit
   you verified.

**After every amendment, do it again.** A new push makes the `pr-checklist` job fail until
`Verified at:` names the new head commit. Update it only after looking and reviewing again.

Machine-specific notes go in `AGENTS.local.md`, which is gitignored.
