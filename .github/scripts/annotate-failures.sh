#!/usr/bin/env bash
# Runs a command and, when it fails, repeats its failures as an error annotation of the step.
# Annotations are public on the run's checks; the full log needs a login.
# Usage: annotate-failures.sh <command> [args...]
set -uo pipefail

log="$(mktemp)"
"$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ]; then
  failures="$(grep -E '\(fail\)' "$log" | sed -E 's/^@[^ ]+ [a-z:-]+: //' | sort -u | head -200)"
  [ -n "$failures" ] || failures="$(grep -E -A6 'error:|Error:|panic|FAIL' "$log" | grep -v '^--$' | head -60)"
  summary="${failures}"$'\n'"--- last lines ---"$'\n'"$(tail -n 30 "$log")"
  summary="${summary//$'\r'/}"
  summary="${summary//%/%25}"
  summary="${summary//$'\n'/%0A}"
  echo "::error title=Test failures::${summary:0:60000}"
fi
rm -f "$log"
exit "$status"
