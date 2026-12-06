#!/usr/bin/env bash
# PostToolUse (Edit|Write|MultiEdit): lint the file Claude just edited with
# Oxlint (type-aware; ~0.5 s). On errors, print them to stderr and exit 2 so
# Claude sees them and fixes the root cause. Anything else passes silently.
set -uo pipefail

file=$(jq -r '.tool_input.file_path // empty')
case "$file" in
  *.ts | *.tsx | *.js | *.jsx | *.mjs | *.cjs | *.mts | *.cts) ;;
  *) exit 0 ;;
esac
[ -f "$file" ] || exit 0

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
[ -x node_modules/.bin/oxlint ] || exit 0 # deps not installed yet

if ! out=$(node_modules/.bin/oxlint --type-aware --no-error-on-unmatched-pattern "$file" 2>&1); then
  {
    echo "Oxlint found problems in $file. Lint errors are instructions: fix the root cause."
    echo "Don't add oxlint-disable/eslint-disable comments or loosen .oxlintrc.json without asking."
    echo
    echo "$out"
  } >&2
  exit 2
fi
