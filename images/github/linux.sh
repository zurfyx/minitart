#!/bin/bash
# Runs once, after images/linux.sh, inside the VM that becomes the Linux image: what a job
# from GitHub needs. GitHub's runner, and `gh`, which GitHub's own runners have and no
# setup action installs, so workflows call it as if it were always there (D11).
#
# RUNNER_URL and RUNNER_SHA256 name the GitHub Actions runner release to install.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

# gh from GitHub's own package repository, as GitHub's runners have it: Ubuntu's is years old.
sudo mkdir -p -m 755 /etc/apt/keyrings
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg |
  sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" |
  sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
sudo -E apt-get -o DPkg::Lock::Timeout=600 update -qq
sudo -E apt-get -o DPkg::Lock::Timeout=600 install -y -qq --no-install-recommends gh

mkdir -p "$HOME/actions-runner"
cd "$HOME/actions-runner"
curl -fsSL -o runner.tar.gz "$RUNNER_URL"
echo "$RUNNER_SHA256  runner.tar.gz" | sha256sum -c -
tar xzf runner.tar.gz
rm runner.tar.gz
sudo ./bin/installdependencies.sh

sudo apt-get -o DPkg::Lock::Timeout=600 clean
sync
echo "minitart: the Linux image is ready"
