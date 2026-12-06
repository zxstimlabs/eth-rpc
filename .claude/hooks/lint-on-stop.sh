#!/usr/bin/env bash
# Stop: run the full lint (type-aware + type-check, ~0.5 s) before Claude
# finishes. On failure, exit 2 so Claude keeps going and fixes it. If this
# hook already sent Claude back once (stop_hook_active), let it stop, so it
# can never loop.
set -uo pipefail

[ "$(jq -r '.stop_hook_active // false')" = "true" ] && exit 0

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
[ -x node_modules/.bin/oxlint ] || exit 0 # deps not installed yet

if ! out=$(node_modules/.bin/oxlint --type-aware --type-check 2>&1); then
  {
    echo "The full lint (bun run lint) fails. Fix the root cause before finishing;"
    echo "don't add disable comments or loosen .oxlintrc.json without asking."
    echo
    echo "$out"
  } >&2
  exit 2
fi
