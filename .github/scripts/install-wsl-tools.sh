#!/usr/bin/env bash
# Installs Node.js and Bun into a WSL distribution, each download checked against its published SHA-256.
# Usage: install-wsl-tools.sh <node major version> <bun version>
set -euo pipefail

node_major="$1"
bun_version="$2"
work="$(mktemp -d)"
cd "$work"

node_base="https://nodejs.org/dist/latest-v${node_major}.x"
curl -fsSLO "$node_base/SHASUMS256.txt"
node_file="$(grep -oE 'node-v[0-9.]+-linux-x64\.tar\.xz$' SHASUMS256.txt)"
curl -fsSLO "$node_base/$node_file"
grep " $node_file\$" SHASUMS256.txt | sha256sum --check --strict -
tar -xJf "$node_file" -C /usr/local --strip-components=1 --no-same-owner

bun_base="https://github.com/oven-sh/bun/releases/download/bun-v${bun_version}"
curl -fsSL "$bun_base/SHASUMS256.txt" -o bun-SHASUMS256.txt
curl -fsSLO "$bun_base/bun-linux-x64.zip"
grep ' bun-linux-x64.zip$' bun-SHASUMS256.txt | sha256sum --check --strict -
unzip -q bun-linux-x64.zip
install -m 0755 bun-linux-x64/bun /usr/local/bin/bun
ln -sf /usr/local/bin/bun /usr/local/bin/bunx

cd /
rm -rf "$work"
node --version
bun --version
