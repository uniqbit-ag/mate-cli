#!/bin/sh

fake_hint="For a deliberate fake, put a secretlint-disable-line comment on the same line; CI accepts no other secretlint comment."

for file in "$@"; do
  shift
  if [ -f "$file" ] && [ ! -L "$file" ]; then
    set -- "$@" "$file"
  fi
done
[ $# -gt 0 ] || exit 0

if ! bunx --no-install secretlint --version >/dev/null 2>&1; then
  echo "secretlint is not installed. Run bun install, then commit again." >&2
  exit 1
fi

bunx --no-install secretlint --no-glob --no-gitignore "$@"
status=$?
if [ $status -eq 1 ]; then
  echo "secretlint found a secret. Remove it. $fake_hint" >&2
  exit 1
elif [ $status -ne 0 ]; then
  echo "secretlint could not scan the staged files (exit $status)." >&2
  exit $status
fi

case "$(betterleaks --version 2>/dev/null)" in
  2.*) ;;
  *)
    echo "betterleaks 2.x is not installed, so generic passwords and API keys are only checked in CI, after the push." >&2
    exit 0
    ;;
esac

betterleaks filesystem --redact --no-banner --validate=false --analyze=false \
  --ignore-file=.betterleaksignore --allow-signature=secretlint-disable-line -- "$@"
status=$?
if [ $status -ne 0 ]; then
  echo "betterleaks found a secret or failed (exit $status). Remove any secret it lists. $fake_hint" >&2
fi
exit $status
