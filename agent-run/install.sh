#!/usr/bin/env bash
# Installs Claude Code and what its sandbox needs on an Ubuntu runner: bubblewrap and socat.
set -euo pipefail

npm install --global @anthropic-ai/claude-code@2.1.341
sudo apt-get update -qq
sudo apt-get install -y -qq bubblewrap socat
if ! bwrap --unshare-user --unshare-pid --dev-bind / / true; then
    # Ubuntu 24.04 restricts unprivileged user namespaces through AppArmor.
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
    bwrap --unshare-user --unshare-pid --dev-bind / / true
fi
