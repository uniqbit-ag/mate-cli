#!/usr/bin/env bash
set -euo pipefail

TOOLS="${1:?usage: mate-prepare-chat-bridges <tools-dir> <destination>}"
DEST="${2:?usage: mate-prepare-chat-bridges <tools-dir> <destination>}"
CORE="$TOOLS/node_modules/@uniqbit/mate-core"

pinned="$(node -p 'require(process.argv[1]).dependencies["@ai-sdk/harness-claude-code"]' "$CORE/package.json")"
harness="$CORE/node_modules/@ai-sdk/harness-claude-code"
[[ -d "$harness" ]] || harness="$TOOLS/node_modules/@ai-sdk/harness-claude-code"
installed="$(node -p 'require(process.argv[1]).version' "$harness/package.json")"
if [[ "$installed" != "$pinned" ]]; then
  echo "mate-prepare-chat-bridges: the installed Claude Code harness $installed is not the pinned $pinned" >&2
  exit 1
fi

rm -rf "$DEST"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
HOME="$scratch" bun "$CORE/src/lib/studio-chat/prepare-bridges.ts" "$DEST"

compgen -G "$DEST/claude-code/.bootstrap-*.ok" >/dev/null \
  || { echo "mate-prepare-chat-bridges: the Claude Code bridge has no bootstrap marker" >&2; exit 1; }
"$DEST/claude-code/node_modules/.bin/claude" --version >/dev/null 2>&1 \
  || { echo "mate-prepare-chat-bridges: the Claude Code bridge's Agent SDK binary does not run" >&2; exit 1; }
chmod -R a+rX,go-w "$DEST"
echo "mate-prepare-chat-bridges: prepared the Claude Code bridge $installed in $DEST"
