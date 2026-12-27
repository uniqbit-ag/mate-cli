#!/usr/bin/env bash
# Runs a command and, when it fails, repeats its failures as annotations of the step.
# Annotations are public on the run's checks; the full log needs a login. GitHub keeps 4096
# characters of each, ten of each level per step and fifty per job. So the list of failing tests
# takes up to three errors, the error lines of every failing test up to six notices, and the lines
# before the first failing test of each of four test files, where Bun prints its error, a warning each.
# Usage: annotate-failures.sh <command> [args...]
set -uo pipefail

encode() {
  local text="${1//$'\r'/}"
  text="${text//%/%25}"
  printf '%s' "${text//$'\n'/%0A}" | cut -c1-3900
}

# Writes each annotation of the given level and title, filled from stdin up to 3600 characters each.
annotate_chunks() {
  local level="$1" title="$2" limit="$3" chunk="" count=0 line
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$chunk" ] && [ $((${#chunk} + ${#line})) -gt 3600 ]; then
      [ "$count" -lt "$limit" ] && echo "::$level title=$title::$(encode "$chunk")"
      count=$((count + 1))
      chunk=""
    fi
    chunk="${chunk:+$chunk$'\n'}$line"
  done
  [ -n "$chunk" ] && [ "$count" -lt "$limit" ] && echo "::$level title=$title::$(encode "$chunk")"
  return 0
}

log="$(mktemp)"
shown=0
show_new() {
  local size
  size=$(($(wc -c < "$log")))
  [ "$size" -gt "$shown" ] && tail -c "+$((shown + 1))" "$log" | head -c "$((size - shown))"
  shown=$size
}
# The command writes to the log, not to this step's output: GitHub ends a step only when nothing
# holds its output any more, and a process the tests left behind would.
# Without GITHUB_ACTIONS, Bun writes no annotations of its own, which would use up the job's fifty.
env -u GITHUB_ACTIONS "$@" > "$log" 2>&1 &
command_pid=$!
while kill -0 "$command_pid" 2> /dev/null; do
  show_new
  sleep 1
done
wait "$command_pid"
status=$?
show_new
# `bun run --filter` puts the package name before each line, which hides a test's own annotations.
sed -nE 's/^@[^ ]+ [a-z:-]+: (::(notice|warning|error)[ :].*)$/\1/p' "$log"
if [ "$status" -ne 0 ]; then
  failures="$(grep -E '\(fail\)' "$log" | sed -E -e 's/^@[^ ]+ [a-z:-]+: //' -e 's/^\(fail\) //' -e 's/ \[[0-9.]+m?s\]$//' | sort -u | head -200)"
  if [ -n "$failures" ]; then
    printf '%s\n' "$failures" | annotate_chunks error "Test failures" 3
    sed -E 's/^@[^ ]+ [a-z:-]+: //' "$log" | awk '
      /this test timed out/ { if (listed) print "   " substr($0, 1, 300); next }
      { listed = 0 }
      /\(pass\)|\(skip\)|^::/ { kept = 0; next }
      /^[[:space:]]*(error:|Expected|Received|code:|path:|ENOENT|EBUSY|EPERM|EACCES|fatal:)/ {
        if (kept < 4) lines[kept++] = substr($0, 1, 300)
        next
      }
      /\(fail\)/ {
        sub(/ \[[0-9.]+m?s\]$/, "")
        if ($0 in seen) { kept = 0; next }
        seen[$0] = 1
        listed = 1
        print "## " substr($0, 1, 200)
        for (i = 0; i < kept; i++) print "   " lines[i]
        kept = 0; next
      }
    ' | annotate_chunks notice "Failure errors" 6
  else
    # No failing test: the cause is at the end of the output, such as a cleanup after the tests.
    echo "::error title=Test failures::$(encode "$(grep -v '(pass)' "$log" | tail -c 3600)")"
  fi
  details="$(mktemp -d)"
  sed -E 's/^@[^ ]+ [a-z:-]+: //' "$log" | awk -v out="$details" '
    /\.test\.tsx?:$/ { testfile = $0; next }
    /\(pass\)|\(skip\)|^[[:space:]]*$|^::/ { next }
    /\(fail\)/ {
      if (shown < 4 && !(testfile in seen)) {
        seen[testfile] = 1
        file = sprintf("%s/%02d", out, shown++)
        for (i = 0; i < kept; i++) print buffer[i] > file
        print > file
        close(file)
      }
      kept = 0; next
    }
    { if (kept == 14) { for (i = 1; i < 14; i++) buffer[i - 1] = buffer[i]; kept = 13 } buffer[kept++] = $0 }
  '
  count=0
  for file in "$details"/*; do
    [ -f "$file" ] || continue
    echo "::warning title=Failure details::$(encode "$(cat "$file")")"
    count=$((count + 1))
  done
  rm -rf "$details"
fi
rm -f "$log" 2> /dev/null
exit "$status"
