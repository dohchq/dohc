#!/usr/bin/env bash
# Local only: seals the live server's address to each key of a clients run, and pushes the sealed files.
#   bash rc/push-notes.sh <run id> <note.json> <name>...
set -euo pipefail
run="$1"; note="$2"; shift 2; mkdir -p rc/notes; keys="$(mktemp -d)"
for name in "$@"; do
  until gh run download "$run" -n "rc-key-$name" -D "$keys/$name" 2>/dev/null; do sleep 8; done
  node rc/seal.mjs seal "$(cygpath -w "$keys/$name/key.pub.pem")" "$note" "$(cygpath -w "$keys/$name/sealed")"
  base64 -w 76 "$keys/$name/sealed" > "rc/notes/$run-$name.sealed" # as text: the contents API can change binary bytes
done
git add rc/notes && git commit -qm "Seal the test server's address for run $run" -m "Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>" && git push -q origin drive/release-candidate && echo pushed
