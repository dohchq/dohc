#!/usr/bin/env bash
# After the server refuses a list for lack of room, waits two minutes and gives the accounts more, as an operator would:
# change the setting and start again. Its output stays in the sealed server logs.
set -euo pipefail
cd "$RUNNER_TEMP/bundle/dohc-release"
relay="$(docker ps -q --filter name=sync-relay | head -1)"
until docker logs "$relay" 2>&1 | grep -E 'POST /sync/:workspaceId/datasets/\S* 413' > /dev/null; do sleep 5; done
date -u +"%T refused a list"; sleep 120
sed -i "s|^DOHC_RELAY_ACCOUNT_QUOTA_BYTES=.*|DOHC_RELAY_ACCOUNT_QUOTA_BYTES='$1'|" .env.self-host
node scripts/check-self-host.mjs --start || true
date -u +"%T the limit is now $1"
