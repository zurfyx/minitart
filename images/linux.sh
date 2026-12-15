#!/bin/bash
# Runs once, inside the VM that becomes the Linux image (`minitart image build linux`).
# Every job VM is a clone of the result, so what is installed here is what a job starts with.
# This is the base: the system and the tools any CI job may assume. What GitHub's runner
# needs comes after it, from images/github/linux.sh (D11).
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
# The image's own apt waits for dpkg's lock, which Ubuntu may hold just after boot, and keeps
# a config file the upstream image changed rather than stopping to ask.
apt() {
  sudo -E apt-get -o DPkg::Lock::Timeout=600 \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@"
}

# No upgrades in a job VM. Ubuntu's unattended-upgrades and its apt timers start a minute
# after boot, take dpkg's lock, and a job's own `apt-get install` (Playwright's
# `install --with-deps`, for one) fails at once on it. A job VM lives for one job: the system
# is upgraded here, when the image is built, never in a job's first minutes (D11). Stopping
# the services waits for a run the timers already started, whose lock on apt's lists no
# timeout covers.
sudo systemctl disable --now apt-daily.timer apt-daily-upgrade.timer
sudo systemctl mask --now apt-daily.service apt-daily-upgrade.service
if dpkg -s unattended-upgrades >/dev/null 2>&1; then
  apt purge -y -qq unattended-upgrades
fi

apt update -qq
apt full-upgrade -y -qq
apt install -y -qq --no-install-recommends \
  ca-certificates curl git jq tar unzip zip build-essential python3-pip \
  docker.io docker-buildx docker-compose-v2

# Jobs use Docker (`container:`, `services:`, `docker build`) without sudo.
sudo usermod -aG docker "$USER"
sudo systemctl enable --now docker

# The VM's network carries IPv4 only (Softnet drops every other frame), so IPv6 is turned
# off rather than left to time out. On the kernel command line, because a sysctl is undone
# when the network comes up. This is for speed: the host enforces the network, and a job,
# which is root in here, can undo nothing that matters.
echo 'GRUB_CMDLINE_LINUX="$GRUB_CMDLINE_LINUX ipv6.disable=1"' |
  sudo tee /etc/default/grub.d/99-minitart.cfg >/dev/null
sudo update-grub

apt clean
sync
echo "minitart: the Linux base is ready"
