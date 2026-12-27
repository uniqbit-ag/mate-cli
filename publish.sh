#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Publish order matters. The extension goes first: a released CLI must never name
# an extension version `mate vscode setup` cannot download. Core must exist on the
# registry before the CLI and the MCP server that pin it, so a partially failed
# publish never leaves a released package referencing an unpublished version.
EXTENSION_NAME="@uniqbit/mate-vscode"
PACKAGE_NAMES=(
  "$EXTENSION_NAME"
  "@uniqbit/mate-core"
  "@uniqbit/mate"
  "@uniqbit/mate-mcp"
)
PACKAGE_DIRS=(
  "$ROOT_DIR/apps/mate-vscode"
  "$ROOT_DIR/packages/mate-core"
  "$ROOT_DIR/apps/mate-cli"
  "$ROOT_DIR/apps/mate-mcp"
)

REGISTRY="https://registry.npmjs.org/"

if [[ $# -lt 1 || $# -gt 2 || -z "${1:-}" ]]; then
  echo "Usage: ./publish.sh <latest|canary> [release-tag]" >&2
  exit 1
fi

TAG="$1"

# Publication needs the OIDC identity only the release workflow's publish job
# receives; anywhere else there is no credential, and no other path is allowed.
if [[ "${GITHUB_ACTIONS:-}" != "true" || "${GITHUB_WORKFLOW_REF:-}" != */.github/workflows/release.yml@* ]]; then
  echo "Error: publish.sh only runs inside the release workflow (.github/workflows/release.yml)." >&2
  echo "Run bun release or bun release:canary; the pushed signed tag starts the publication." >&2
  exit 1
fi

case "$TAG" in
  latest|canary) ;;
  *)
    echo "Error: unsupported npm dist-tag '$TAG'; expected latest or canary." >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required but was not found in PATH." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but was not found in PATH." >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "Error: bun is required but was not found in PATH." >&2
  exit 1
fi

read_version() {
  node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$1/package.json"
}

VERSION="$(read_version "$ROOT_DIR/apps/mate-cli")"

for DIR in "${PACKAGE_DIRS[@]}"; do
  PACKAGE_VERSION="$(read_version "$DIR")"
  if [[ "$PACKAGE_VERSION" != "$VERSION" ]]; then
    echo "Error: $DIR/package.json is at version '$PACKAGE_VERSION' but @uniqbit/mate is at '$VERSION'." >&2
    echo "All public packages must be released with synchronized versions (run the release pipeline, not npm publish directly)." >&2
    exit 1
  fi
done

if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  CHANNEL="latest"
elif [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-canary\.[0-9]+$ ]]; then
  CHANNEL="canary"
else
  echo "Error: unsupported version shape '$VERSION'; expected x.y.z (latest) or x.y.z-canary.n (canary)." >&2
  exit 1
fi

if [[ "$TAG" != "$CHANNEL" ]]; then
  echo "Error: version '$VERSION' cannot be published with dist-tag $TAG; it belongs to $CHANNEL." >&2
  exit 1
fi

# A dispatched retry runs on a branch ref, so the workflow passes the tag.
RELEASE_TAG="${2:-${GITHUB_REF_NAME:-}}"
if [[ "$RELEASE_TAG" != "$VERSION" ]]; then
  echo "Error: release tag '$RELEASE_TAG' does not match version '$VERSION' of ${PACKAGE_NAMES[*]}." >&2
  echo "Publish only from the signed tag release-it created for this version." >&2
  exit 1
fi

PACK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$PACK_DIR"
}
trap cleanup EXIT

for NAME in "${PACKAGE_NAMES[@]}"; do
  echo "Previewing $NAME@$VERSION publish contents..."
  npm pack --dry-run --workspace "$NAME"
done

# Packs the package in $2 once and prints the tarball's path. That file is the
# one published below, and nothing is published before every package is packed.
pack() {
  local name="$1" dir="$2"
  local tarball="$PACK_DIR/uniqbit-${name#@uniqbit/}-$VERSION.tgz"
  (cd "$dir" && CI=1 npm pack --pack-destination "$PACK_DIR" --loglevel error >&2) || {
    echo "Error: packing $name failed; nothing was published." >&2
    return 1
  }
  if [[ ! -f "$tarball" ]]; then
    echo "Error: npm pack did not create $(basename "$tarball") for $name; nothing was published." >&2
    return 1
  fi
  printf "%s" "$tarball"
}

integrity() {
  node -e 'process.stdout.write("sha512-" + require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$1"
}

PACKED_INTEGRITIES=()
PACKED_TARBALLS=()
for i in "${!PACKAGE_NAMES[@]}"; do
  TARBALL="$(pack "${PACKAGE_NAMES[$i]}" "${PACKAGE_DIRS[$i]}")"
  INTEGRITY="$(integrity "$TARBALL")"
  PACKED_TARBALLS+=("$TARBALL")
  PACKED_INTEGRITIES+=("$INTEGRITY")
done

# Core carries the VSIX digest release preparation recorded; `mate vscode setup`
# refuses any other VSIX, so a differing rebuild must never be published.
if ! bun "$ROOT_DIR/apps/mate-vscode/scripts/release-vsix.ts" verify "$VERSION" "${PACKED_TARBALLS[0]}" "$ROOT_DIR"; then
  echo "Error: the packed $EXTENSION_NAME VSIX does not match the release VSIX record; nothing was published." >&2
  exit 1
fi

if ! bun "$ROOT_DIR/scripts/release-packs.ts" verify "$VERSION" "$PACK_DIR"; then
  echo "Error: a packed package differs from what release preparation packed; nothing was published." >&2
  exit 1
fi

# Prints the registry integrity of an exact version, or nothing when that
# version does not exist. Any other registry failure stops the release.
published_integrity() {
  local output status=0
  output="$(npm view "$1@$VERSION" dist.integrity --registry "$REGISTRY" 2>&1)" || status=$?
  if [[ $status -eq 0 ]]; then
    printf "%s" "$output"
  elif [[ "$output" != *E404* ]]; then
    echo "Error: could not read $1@$VERSION from $REGISTRY:" >&2
    echo "$output" >&2
    exit 1
  fi
}

# A rerun of the release workflow completes a partial publication: versions
# already on the registry with the identical tarball are skipped, and any other
# tarball under the same version stops the run before publishing further.
for i in "${!PACKAGE_NAMES[@]}"; do
  NAME="${PACKAGE_NAMES[$i]}"
  PACKED="${PACKED_INTEGRITIES[$i]}"
  PUBLISHED="$(published_integrity "$NAME")"
  if [[ -n "$PUBLISHED" ]]; then
    if [[ "$PUBLISHED" == "$PACKED" ]]; then
      echo "Skipping $NAME@$VERSION: already published with the same integrity."
      continue
    fi
    echo "Error: $NAME@$VERSION is already published as $PUBLISHED, but this release packed $PACKED." >&2
    echo "A published version cannot be replaced; no further package was published." >&2
    exit 1
  fi

  echo "Publishing $NAME@$VERSION with tag: $TAG"
  if ! npm publish "${PACKED_TARBALLS[$i]}" --access public --tag "$TAG" --provenance --registry "$REGISTRY"; then
    echo "Error: npm rejected $NAME@$VERSION. Check its trusted publisher on npmjs.com" >&2
    echo "(repository uniqbit-ag/mate-cli, workflow release.yml, environment npm-publish) and that the job has id-token: write." >&2
    exit 1
  fi
  echo "Published $NAME@$VERSION with tag: $TAG"
done
