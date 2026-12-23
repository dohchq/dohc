#!/usr/bin/env bash
# Local only: downloads one client's sealed evidence into its own folder and opens it.
set -euo pipefail
d="$HOME/.dohc-rc8/results/$1-$2"; mkdir -p "$d"; gh run download "$1" -n "rc-result-$2" -D "$d"
node rc/seal.mjs open "$(cygpath -w "$HOME/.dohc-rc8/key.pem")" "$(cygpath -w "$d/evidence.sealed")" "$(cygpath -w "$d/evidence.tgz")"
(cd "$d" && tar -xzf evidence.tgz && ls -la out); echo "$d"
