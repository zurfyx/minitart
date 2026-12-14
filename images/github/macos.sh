#!/bin/zsh
# Runs once, after images/macos.sh, inside the VM that becomes the macOS image: what a job
# from GitHub needs. GitHub's runner, and `gh`, which GitHub's own runners have and no
# setup action installs, so workflows call it as if it were always there (D11).
#
# RUNNER_URL and RUNNER_SHA256 name the GitHub Actions runner release to install.
set -euo pipefail

# Cirrus Labs' Xcode images have gh already; their base image has Homebrew to add it.
if ! command -v gh >/dev/null; then
  if command -v brew >/dev/null; then
    brew install --quiet gh
  else
    echo "minitart: this image has neither gh nor Homebrew; it is built without gh"
  fi
fi

mkdir -p "$HOME/actions-runner"
cd "$HOME/actions-runner"
curl -fsSL -o runner.tar.gz "$RUNNER_URL"
echo "$RUNNER_SHA256  runner.tar.gz" | shasum -a 256 -c -
tar xzf runner.tar.gz
rm runner.tar.gz

sync
echo "minitart: the macOS image is ready"
