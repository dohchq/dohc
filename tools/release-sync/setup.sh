#!/usr/bin/env bash
# Unpacks the packaged app twice, and the previous release once if given, starts Postgres and trusts this run's CA
# on a throwaway test machine.
# Usage: setup.sh <packaged files> <work folder> <host name> [previous release's files]
set -euo pipefail
[[ "${CI:-}" == true ]] || { echo "This changes the machine's trusted certificates and hosts file. Run it only on a throwaway runner."; exit 1; }
files="$1"; work="$2"; host="$3"; previous="${4:-}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
copies=(one two); [[ -z "$previous" ]] || copies+=(previous)
mkdir -p "${copies[@]/#/$work/}"
only() { local found=("$1"/$2); [[ ${#found[@]} -eq 1 && -f "${found[0]}" ]] || { echo "::error::Expected one $2 in $1." >&2; return 1; }; echo "${found[0]}"; }
# The folder that holds the files each copy of the app comes from.
source_of() { if [[ "$1" == previous ]]; then echo "$previous"; else echo "$files"; fi; }
case "$RUNNER_OS" in
  Windows)
    installed="$(cygpath "$LOCALAPPDATA")/Programs/dohc"
    install() {
      local installer; installer="$(only "$1" 'dohc-*-win-x64.exe')"
      powershell -NoProfile -Command "\$p = Start-Process -Wait -PassThru -FilePath '$(cygpath -w "$installer")' -ArgumentList '/S'; exit \$p.ExitCode"
    }
    # The new installer runs over the previous release, as it does for a person who updates.
    if [[ -n "$previous" ]]; then install "$previous"; cp -r "$installed/." "$work/previous/"; fi
    install "$files"
    cp -r "$installed/." "$work/one/"; cp -r "$installed/." "$work/two/"
    app=dohc.exe; inside=resources
    pg="$(cygpath "$PGBIN")"
    powershell -NoProfile -Command '$s = Get-Service postgresql*; Set-Service $s.Name -StartupType Manual; Start-Service $s.Name'
    psql() { "$pg/psql.exe" "$@"; }
    ;;
  macOS)
    for copy in "${copies[@]}"; do
      archive="$(only "$(source_of "$copy")" 'dohc-*-mac-arm64.zip')"
      ditto -xk "$archive" "$work/$copy"
    done
    app=dohc.app/Contents/MacOS/dohc; inside=dohc.app/Contents/Resources
    # macOS lets an app read a saved key only with the signature that saved it, and asks the person otherwise. Published
    # versions share one signature. The package here has none, so it and the previous release both get the same key.
    # It must have the name Electron looks for, "dohc Key". Electron moves a key named "dohc" to that name, and then
    # only the app that moved it can read it.
    signers="apple-tool:"
    for copy in "${copies[@]}"; do
      signature="$(codesign -dvvv "$work/$copy/dohc.app" 2>&1)"
      team="$(sed -n 's/^TeamIdentifier=//p' <<< "$signature")"
      if [[ -n "$team" && "$team" != "not set" ]]; then signers+=",teamid:$team"
      else signers+=",cdhash:$(sed -n 's/^CDHash=//p' <<< "$signature")"; fi
    done
    # Each test computer has its own home, so the apps look for this file in it and never use this machine's own keychain.
    mkdir -p "$work/keychains"
    keychain="$work/keychains/login.keychain-db"
    security create-keychain -p release-sync "$keychain"
    security set-keychain-settings "$keychain"
    security unlock-keychain -p release-sync "$keychain"
    security add-generic-password -A -s "dohc Safe Storage" -a "dohc Key" -w "$(openssl rand -base64 16)" "$keychain"
    security set-generic-password-partition-list -s "dohc Safe Storage" -a "dohc Key" -S "$signers" -k release-sync "$keychain" > /dev/null
    brew install --quiet postgresql@17 > /dev/null
    brew services start postgresql@17 > /dev/null
    pg="$(brew --prefix postgresql@17)/bin"
    for _ in $(seq 60); do "$pg/pg_isready" -q -h 127.0.0.1 && break; sleep 1; done
    psql() { "$pg/psql" -h 127.0.0.1 -d postgres "$@"; }
    ;;
  Linux)
    for copy in "${copies[@]}"; do
      image="$(only "$(source_of "$copy")" 'dohc-*-linux-x86_64.AppImage')"
      chmod +x "$image"
      (cd "$work/$copy" && "$image" --appimage-extract > /dev/null)
    done
    app=squashfs-root/dohc-desktop; inside=squashfs-root/resources
    sudo systemctl start postgresql
    psql() { sudo -u postgres psql "$@"; }
    # Chromium's sandbox needs the user namespaces Ubuntu 24.04 restricts. The .deb and .rpm bring their own rule.
    sudo sysctl -q kernel.apparmor_restrict_unprivileged_userns=0
    ;;
esac
psql -q -v ON_ERROR_STOP=1 -c "CREATE ROLE dohc LOGIN SUPERUSER PASSWORD 'dohc'" -c "CREATE DATABASE dohc OWNER dohc"

# The test's host name must reach this machine before the engines are tried.
if [[ "$RUNNER_OS" == Windows ]]; then echo "127.0.0.1 $host" >> /c/Windows/System32/drivers/etc/hosts
else echo "127.0.0.1 $host" | sudo tee -a /etc/hosts > /dev/null; fi
tsx="$(cd "$root/services/workspace-api/node_modules/tsx/dist" && pwd)/loader.mjs"
native() { if [[ "$RUNNER_OS" == Windows ]]; then cygpath -m "$1"; else echo "$1"; fi; }
tsx="$(native "$tsx")"; [[ "$tsx" == /* ]] || tsx="/$tsx"
apps=(); resources=()
for copy in "${copies[@]}"; do
  apps+=("$(native "$work/$copy/$app")"); resources+=("$(native "$work/$copy/$inside")")
done
node --import "file://$tsx" "$(native "$root/tools/release-sync/prepare.mts")" "$(native "$work")" "$host" "${resources[@]}"

# The engine trusts the CA through its copy. Everything else uses this machine's own trust store: Chrome and the
# app's windows read it directly, and the app's main process reads it because Node's NODE_USE_SYSTEM_CA is set.
case "$RUNNER_OS" in
  Windows) powershell -NoProfile -Command "Import-Certificate -FilePath '$(cygpath -w "$work/ca.pem")' -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null" ;;
  macOS) sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$work/ca.pem" ;;
  Linux)
    sudo cp "$work/ca.pem" /usr/local/share/ca-certificates/release-sync.crt
    sudo update-ca-certificates > /dev/null
    mkdir -p "$work/nssdb"
    certutil -d "sql:$work/nssdb" -N --empty-password
    certutil -d "sql:$work/nssdb" -A -t C,, -n release-sync -i "$work/ca.pem"
    ;;
esac
{
  echo "RELEASE_SYNC_FOLDER=$(native "$work")"
  echo "RELEASE_SYNC_HOST=$host"
  (IFS='|'; echo "RELEASE_SYNC_APPS=${apps[*]}")
  echo "RELEASE_SYNC_RESOURCES=${resources[0]}"
  echo "RELEASE_SYNC_POSTGRES=postgres://dohc:dohc@127.0.0.1:5432/dohc"
} >> "$GITHUB_ENV"
