#!/usr/bin/env bash
# Runs one journey. Its output can show the server's address and codes, so it goes to the sealed evidence only.
set -uo pipefail
mkdir -p "$RUNNER_TEMP/out"; cd apps/desktop
RC_PART="$1" pnpm exec playwright test --config playwright.rc.config.ts -g "$2" > "$RUNNER_TEMP/out/$1.log" 2>&1
status=$?
echo "$status" > "$RUNNER_TEMP/out/$1.exit"
echo "$1: exit $status"
exit "$status"
