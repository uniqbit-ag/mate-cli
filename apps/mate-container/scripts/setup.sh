#!/usr/bin/env bash
set -euo pipefail

COMPANION="${1:?usage: setup.sh <companion-path>}"
: "${MATE_PLUGIN_REGISTRY_SCOPE:?}" "${MATE_PLUGIN_REGISTRY_URL:?}" "${MATE_PLUGIN_REGISTRY_TOKEN:?}"
MATE="${MATE_COMMAND:-mate}"

umask 077
NPMRC="$(mktemp "${HOME:?}/.mate-setup-npmrc.XXXXXX")"
trap 'rm -f "$NPMRC"' EXIT

AUTH_PATH="${MATE_PLUGIN_REGISTRY_URL#*:}"
# npm expands `${VAR}` when it reads the config, so the file names the token rather than holding it.
printf '%s:registry=%s\n//%s:_authToken=${MATE_PLUGIN_REGISTRY_TOKEN}\n' \
  "$MATE_PLUGIN_REGISTRY_SCOPE" "$MATE_PLUGIN_REGISTRY_URL" "${AUTH_PATH#//}" >"$NPMRC"

cd "$COMPANION"
NPM_CONFIG_USERCONFIG="$NPMRC" MATE_ARTIFACT_PATH="$COMPANION" \
  "$MATE" install --yes --frozen-plugins
