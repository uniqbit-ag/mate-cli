#!/usr/bin/env bash
set -uo pipefail

if (( BASH_VERSINFO[0] < 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] < 1) )); then
  echo "mate-appliance: this entrypoint needs bash 5.1 or newer; this is ${BASH_VERSION}." >&2
  exit 1
fi

STARTUP_SCRIPT="${MATE_STARTUP_SCRIPT:-/opt/mate/tools/startup/startup.ts}"
BUN="${MATE_BUN:-bun}"
MATE="${MATE_COMMAND:-mate}"

export MATE_UPDATE_POLICY=pinned

log() { printf 'mate-appliance: %s\n' "$*" >&2; }
fail() { log "$*"; exit 1; }

HOME_DIR="${HOME:?mate-appliance: HOME is not set}"
rm -f -- "$HOME_DIR"/.mate-setup-npmrc.*

mkdir -p "$HOME_DIR/.claude" "$HOME_DIR/.config/opencode" \
  || fail "the agent home directories could not be created under $HOME_DIR"

"$BUN" "$STARTUP_SCRIPT" --clean-home \
  || fail "the retained home directory could not be reconciled under $HOME_DIR"

CREDENTIALS="$("$BUN" "$STARTUP_SCRIPT" --credentials)" || exit 1
if [[ -n "$CREDENTIALS" ]]; then
  eval "$CREDENTIALS" || fail "the supplied credentials could not be read"
fi
unset CREDENTIALS

PLAN="$("$BUN" "$STARTUP_SCRIPT")" || exit 1
eval "$PLAN" || fail "the startup plan could not be read"

if [[ -n "${MATE_PLAN_AUDIENCE:-}" ]]; then
  export MATE_AUDIENCE="$MATE_PLAN_AUDIENCE"
else
  unset MATE_AUDIENCE
fi

unset MATE_PLUGIN_REGISTRY_TOKEN MATE_GIT_CLONE_TOKEN MATE_PLUGIN_REGISTRY

: "${MATE_PLAN_COMPANION:?startup produced no companion}"
: "${MATE_PLAN_STUDIO_PORT:?startup produced no Studio port}"

STUDIO_ARGS=(studio serve --port "$MATE_PLAN_STUDIO_PORT" --host "$MATE_PLAN_STUDIO_HOST" --profile appliance)
[[ -n "$MATE_PLAN_STUDIO_WRITABLE" ]] && STUDIO_ARGS+=(--writable)
if [[ -n "${MATE_PLAN_STUDIO_TERMINAL:-}" ]]; then
  STUDIO_ARGS+=(--terminal --detach-timeout "${MATE_PLAN_STUDIO_DETACH_MINUTES:-30}" --companion "$MATE_PLAN_COMPANION")
  [[ -z "${MATE_PLAN_GIT_SYNC:-}" ]] && STUDIO_ARGS+=(--no-git)
fi
if [[ -n "${MATE_PLAN_STUDIO_ALLOWED_HOSTS:-}" ]]; then
  STUDIO_ARGS+=(--allowed-host "$MATE_PLAN_STUDIO_ALLOWED_HOSTS")
fi
if [[ -n "${MATE_PLAN_STUDIO_PUBLIC_ORIGIN:-}" ]]; then
  STUDIO_ARGS+=(--public-origin "$MATE_PLAN_STUDIO_PUBLIC_ORIGIN")
fi

STUDIO_PID=""
SENT_SIGNAL=""
TERMINATING=""

forward() {
  local signal="$1"
  TERMINATING=1
  SENT_SIGNAL="$signal"
  log "received SIG$signal; stopping Studio and its agent sessions"
  [[ -n "$STUDIO_PID" ]] && kill -"$signal" "$STUDIO_PID" 2>/dev/null
  return 0
}

trap 'forward INT' INT
trap 'forward TERM' TERM

# Only as the container's init: anywhere else `kill -1` would reach the
# operator's own processes.
stop_leftovers() {
  (( $$ == 1 )) || return 0
  kill -TERM -1 2>/dev/null || return 0
  local tries=0
  while kill -0 -1 2>/dev/null && (( tries < 50 )); do
    sleep 0.1
    tries=$((tries + 1))
  done
  kill -KILL -1 2>/dev/null || true
  wait 2>/dev/null
}

cd "$MATE_PLAN_COMPANION" || fail "the selected companion $MATE_PLAN_COMPANION is not reachable"

# A shell without job control starts every background command with SIGINT
# ignored. The disposition is fixed when the child is started, so job control
# is turned off again straight afterwards.
set -m
MATE_ARTIFACT_PATH="$MATE_PLAN_COMPANION" "$MATE" "${STUDIO_ARGS[@]}" &
STUDIO_PID=$!
set +m

log "studio on $MATE_PLAN_STUDIO_HOST:$MATE_PLAN_STUDIO_PORT"

STUDIO_STATUS=0
while :; do
  # A trapped signal interrupts the wait, returning 128 + n and leaving the
  # variable *unset* — that is not Studio ending, so the loop waits again after
  # the trap has forwarded the signal.
  ENDED=""
  wait -n -p ENDED "$STUDIO_PID"
  status=$?
  [[ -z "${ENDED:-}" ]] && continue
  STUDIO_STATUS=$status
  break
done

log "studio ended with status $STUDIO_STATUS"
stop_leftovers

signal_number() {
  case "$1" in
    INT) echo 2 ;;
    TERM) echo 15 ;;
    *) echo "" ;;
  esac
}

if (( STUDIO_STATUS > 128 )) && [[ -n "$TERMINATING" ]]; then
  expected="$(signal_number "$SENT_SIGNAL")"
  if [[ -n "$expected" ]] && (( STUDIO_STATUS == 128 + expected )); then
    log "stopped by SIG$SENT_SIGNAL, which this container forwarded; exiting 0"
    exit 0
  fi
fi

exit "$STUDIO_STATUS"
