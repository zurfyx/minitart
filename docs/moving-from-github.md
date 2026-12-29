# Moving a repo from GitHub's runners

Most workflows run on minitart once their `runs-on` names it. The ones that do not fail for a
handful of reasons, each the same in every repo: a job that worked on GitHub's runners
relied on something those runners have and a minitart VM does not. This page lists them, so
a repo moves in one pull request instead of one failed run at a time.

## Name the runner

```yaml
runs-on: minitart-linux # or minitart-macos
```

To keep a way back without editing workflows, read the label from a repository variable.
Which side the fallback is on depends on how long the move is meant to last:

```yaml
# Trying minitart out, or for a while: GitHub's runners unless RUNNER_LINUX says minitart-linux.
runs-on: ${{ vars.RUNNER_LINUX || 'ubuntu-latest' }}

# For good: minitart unless RUNNER_LINUX says otherwise, say while the Mac is down.
runs-on: ${{ vars.RUNNER_LINUX || 'minitart-linux' }}
```

The second form cannot send jobs back to GitHub by a variable deleted or never set. If GitHub's
minutes are why you moved, a test that fails on any other `runs-on` keeps a new job, or one
copied from another repo, from going back to them unnoticed: read every
`.github/workflows/*.yml`, and fail on a `runs-on` that is not one of your forms, and on a job
that calls another repository's workflow, which runs wherever that workflow says.

## Install what a step calls

GitHub's hosted images have hundreds of tools; a minitart image has what
[D11](decisions/D11-images-are-built-on-the-mac.md) lets in: what GitHub's image has and no
setup action provides. `minitart image build` prints what an image has, and keeps it in
`~/.minitart/images.json`; the dashboard shows it in **Settings**, under Images. With the default
Linux image and Cirrus Labs' Xcode image for macOS:

| Linux                                               | macOS                                                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| git, curl, jq, make, gcc, python3, pip3, docker, gh | git, curl, jq, yq, make, gcc, cmake, python3, pip3, gh, node, npm, pnpm, java, ruby, swift, xcodebuild, fastlane, brew, aws |

A step that runs `node`, `go`, `cargo`, `java` or a cloud CLI on Linux fails with "command
not found". Add the setup action the job leaned on without saying so: `actions/setup-node`,
`actions/setup-go`, `actions/setup-java`, `actions/setup-python`, or
`dtolnay/rust-toolchain` for Rust. Look past `run:` steps too: an action may call a tool
itself.

An action written in JavaScript runs on the Node the runner brings, so the action itself
needs nothing; what it calls in turn, it needs like any step.

## Key caches by architecture

minitart's VMs are arm64. A cache saved by GitHub's x64 runners and restored on minitart
holds binaries that do not run: browsers, compiled dependencies, toolchains. Put
`${{ runner.arch }}` in every cache key that holds binaries. For a cache tied to the
distribution (Playwright's WebKit, for one), name it too: minitart builds its Linux image from
Cirrus Labs' `ubuntu:latest`, which moves to a new Ubuntu when Cirrus Labs moves it.

```yaml
- id: os
  run: echo "release=$(. /etc/os-release && echo "$ID-$VERSION_ID")" >> "$GITHUB_OUTPUT"
- uses: actions/cache@v4
  with:
    path: ~/.cache/ms-playwright
    key: playwright-${{ steps.os.outputs.release }}-${{ runner.arch }}-${{ hashFiles('pnpm-lock.yaml') }}
```

A job that needs x86 itself (an amd64-only container image, an x86 binary) stays on
`ubuntu-latest`.

## Keep publishing on GitHub's runners

npm's trusted publishing (OIDC, no token) works only from GitHub-hosted runners; npm does not
support self-hosted ones ([npm's docs](https://docs.npmjs.com/trusted-publishers)). A
release job that publishes to npm that way stays on `ubuntu-latest`. It is one short job per
release.

## Public repos

minitart skips public repos unless you allow them
([D05](decisions/D05-private-repos-only.md)): a job from a public repo waits in GitHub's
queue for a runner that never comes. GitHub's runners are free for public repos, so a repo
that is going public goes back to them first: with the first form above, delete the
variable.
