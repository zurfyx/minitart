# minitart

A very small manager for GitHub Actions runners on the owner's own Mac mini: every job runs
in a fresh Tart VM that reaches the internet and nothing private, and is deleted when the
job ends. One Node process (the manager and its dashboard), a menu bar app that watches it
(`app/`, D26), and one website with its docs (D35). It is public, and it holds a credential with
administration rights on its owner's repos, so smallness and the security model come before
features.

## Read first

Always: `docs/product.md`, what minitart is and promises, and `docs/security.md`, what a job can
and cannot do. **A change that touches a row of its table changes the table in the same pull
request.** The rest, before you touch what it covers:

| before you touch                                                    | read                                     |
| ------------------------------------------------------------------- | ---------------------------------------- |
| the manager and what it asks of GitHub and Tart, in `src/`          | `docs/architecture.md`                   |
| `dashboard/` (served as it is, no build), or the look of `site/`    | `docs/design.md`                         |
| `app/`, the menu bar app, in Swift                                  | D26, and `docs/design.md` for its look   |
| a step of the setup, or what `doctor` prints: the page changes too  | `docs/setup.md`, `docs/tailnet.md`       |
| `images/`, the scripts that make a job image                        | D11, `docs/testing.md`                   |
| `firewall/`, the pf rule that keeps a VM off the Mac's own services | D21, `docs/testing.md`                   |
| `Formula/`, `Casks/`, a release script or workflow                  | `docs/release.md`                        |
| `site/` (its docs are `README.md` and `docs/`)                      | D35                                      |
| `cloudflare/`, the Workers that serve the site and the demo         | D15, D28                                 |
| a test, or the fakes                                                | `docs/testing.md`                        |
| nothing yet: you look for what to improve in how minitart ran       | `docs/learning-loop.md`                  |
| a choice with consequences                                          | `docs/decisions/README.md`, the register |

`Dnn` is a file in `docs/decisions/`. A `DECIDED` row is not re-litigated without new evidence; a
new consequential decision adds a row and its file in the same commit.

## Commands

```bash
pnpm install             # development tools only; minitart itself has no dependencies
pnpm demo                # the dashboard with made-up jobs and VMs, at 127.0.0.1:4141
pnpm demo:build          # the demo on the site, run in a browser, into demo/dist (D28)
pnpm start               # the real manager
node src/main.ts --help  # every command: docs/commands.md, made from src/cli.ts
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
  Tart in memory, and the manager is tested whole against them.
- **Every feature ships with tests**, and anything security-relevant gets a test that names
  the rule it holds. **A fix starts with a test, seen to fail without it.**
- **Names in examples and tests are made up** (`octo/app`). The owner's private repo names
  do not appear in this public repo.
- Workflow (D12): branch per unit of work (`feat/`, `fix/`, `docs/`, `chore/`), PR to `main`.
  The owner reviews and merges every PR himself: open it and stop there. Commits: concise
  imperative subject, authored by the repo owner. No AI attribution in commits or PRs.
- **Versions are not edited** (D16): they say `0.0.0`, and a merge that changes what ships is
  released by itself. It must be fit to run on the owner's Mac the moment it merges.
- Never deploy by hand (D15), and store no deploy secret in GitHub.
- Workflows: every action pinned to a full commit sha with a version comment,
  `contents: read` permissions, checkouts with `persist-credentials: false`, and GitHub's
  hosted runners, never minitart (D05).

## What to run

Run what the change calls for, then say in the PR what you ran. A check that did not run
has not passed.

| you changed                                            | run                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| anything, before pushing                               | the pre-push hook: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`                          |
| a command or a flag (`src/cli.ts`)                     | the `changing-the-cli` skill, then `pnpm docs:reference`                                                    |
| a page in `README.md` or `docs/`                       | `pnpm docs:check`, `pnpm docs:lint` (`pnpm docs:setup` once), `pnpm site:build`                             |
| the site, in `site/`                                   | `pnpm site:check`, `pnpm site:build`, then look at it: `pnpm site:dev`                                      |
| `cloudflare/`                                          | the `wrangler dev` command at the top of its config (the demo's after `pnpm demo:build`)                    |
| `.github/`                                             | `zizmor --persona pedantic .github` (`brew install zizmor`), a required check                               |
| `app/`                                                 | `(cd app && swift test)`, `scripts/app.sh`, then look at it                                                 |
| `images/`, `firewall/`, `src/tart.ts`, how a VM starts | on the Mac: `docs/testing.md`, layer 3, and the `rehearse-on-a-mac` skill. Or say in the PR that it was not |

## Skills

A procedure for one part of the repository lives in a skill, `.agents/skills/<name>/SKILL.md`,
linked from `.claude/skills/`. Read it before that work.

| before you                                                      | read                |
| --------------------------------------------------------------- | ------------------- |
| write or edit `README.md`, a page in `docs/` or the site's copy | `docs-voice`        |
| add, remove or change a command or a flag                       | `changing-the-cli`  |
| call a docs change done                                         | `review-docs`       |
| try a build on a Mac, beside the minitart that runs there       | `rehearse-on-a-mac` |

## What goes in this file

An agent loads this file whole at the start of every session, so it holds what every change
needs and nothing else. A line is added when an agent got something wrong without it. A
procedure, or a rule for one part of the repository, goes in a skill; what the code or a page
of `docs/` says is left out. `scripts/agent-files.test.mjs` holds its ceiling: to go over it,
cut something, or raise it in the same pull request and say why.

## Before a PR

CI has no AI in it. It checks that you did these and wrote them down (D13); it cannot check
that you did them well.

1. **Look at it.** Run what you changed and look at the result: the dashboard and the website
   in light and dark, at 1440px and 390px wide. For the menu bar app, open
   `app/build/minitart.app` against `pnpm demo`, or
   `app/build/minitart.app/Contents/MacOS/minitart-app --render-marks <folder>` for every
   state of its mark. Put the screenshots in the PR. A change nobody can see says so:
   `No visual change: <reason>`.
2. **Have it reviewed.** Run a code review on the final diff (`/code-review` in Claude Code,
   or a fresh agent that has not seen your reasoning). Fix each finding or answer it in the
   PR.
3. **Test it.** What the table above says for each part you changed.
4. **Fill in the PR template**, tick its boxes, and set `Verified at:` to the head commit
   you verified.

**After every amendment, do it again.** A new push makes the `pr-checklist` job fail until
`Verified at:` names the new head commit. Update it only after looking and reviewing again.

Machine-specific notes go in `AGENTS.local.md`, which is gitignored.
