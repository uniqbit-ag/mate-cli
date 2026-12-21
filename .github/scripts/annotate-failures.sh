#!/usr/bin/env bash
# Runs a command and, when it fails, repeats its failures as an error annotation of the step.
# Annotations are public on the run's checks; the full log needs a login.
# Usage: annotate-failures.sh <command> [args...]
set -uo pipefail

log="$(mktemp)"
"$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ]; then
  # The lines before each of the first failing tests, where Bun prints its error, then every failing test.
  details="$(sed -E 's/^@[^ ]+ [a-z:-]+: //' "$log" | awk '
    /\(pass\)|^[[:space:]]*$|^::/ { next }
    /\(fail\)/ {
      if (shown < 25) { for (i = 0; i < kept; i++) print buffer[i]; print; print "~~"; shown++ }
      kept = 0; next
    }
    { if (kept == 12) { for (i = 1; i < 12; i++) buffer[i - 1] = buffer[i]; kept = 11 } buffer[kept++] = $0 }
  ')"
  failures="$(grep -E '\(fail\)' "$log" | sed -E 's/^@[^ ]+ [a-z:-]+: //' | sort -u | head -200)"
  [ -n "$failures" ] || details="$(tail -n 60 "$log")"
  summary="${failures}"$'\n'"--- details ---"$'\n'"${details}"
  summary="${summary//$'\r'/}"
  summary="${summary//%/%25}"
  summary="${summary//$'\n'/%0A}"
  echo "::error title=Test failures::${summary:0:60000}"
fi
rm -f "$log"
exit "$status"
