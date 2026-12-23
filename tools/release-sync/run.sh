#!/usr/bin/env bash
# Runs the release sync check on a machine setup.sh prepared. This repository's logs are public, so all output
# passes through the cleaner, which removes codes, links, addresses and tokens.
set -euo pipefail
cd "$(dirname "$0")/../../apps/desktop"
clean() { node e2e/release-sync/redact.ts; }
if [[ "$RUNNER_OS" == Linux ]]; then
  # Chrome in the test reads the same certificate store as the app's windows.
  mkdir -p ~/.pki && cp -r "$RELEASE_SYNC_FOLDER/nssdb" ~/.pki/nssdb
  # The app keeps a sign-in only with a real keyring.
  xvfb-run -a -s '-screen 0 1600x1000x24' dbus-run-session -- bash -c \
    'printf "\n" | gnome-keyring-daemon --unlock --components=secrets > /dev/null
     exec pnpm exec playwright test -c playwright.release-sync.config.ts' 2>&1 | clean
else
  pnpm exec playwright test -c playwright.release-sync.config.ts 2>&1 | clean
fi
