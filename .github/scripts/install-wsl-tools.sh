#!/usr/bin/env bash
# Installs Node.js and Bun into a WSL distribution, each download checked against the SHA-256 pinned here.
# Usage: install-wsl-tools.sh <node major version> <bun version>
set -euo pipefail

node_version=24.24.0
node_sha256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
bun_version=1.4.4
bun_sha256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
if [ "${node_version%%.*}" != "$1" ] || [ "$bun_version" != "$2" ]; then
  echo "This script pins Node.js $node_version and Bun $bun_version, not $1 and $2: update its versions and checksums." >&2
  exit 1
fi

work="$(mktemp -d)"
cd "$work"

node_file="node-v${node_version}-linux-x64.tar.xz"
curl -fsSLO "https://nodejs.org/dist/v${node_version}/$node_file"
echo "$node_sha256  $node_file" | sha256sum --check --strict -
tar -xJf "$node_file" -C /usr/local --strip-components=1 --no-same-owner

curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v${bun_version}/bun-linux-x64.zip"
echo "$bun_sha256  bun-linux-x64.zip" | sha256sum --check --strict -
unzip -q bun-linux-x64.zip
install -m 0755 bun-linux-x64/bun /usr/local/bin/bun
ln -sf /usr/local/bin/bun /usr/local/bin/bunx

cd /
rm -rf "$work"
node --version
bun --version
