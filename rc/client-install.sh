#!/usr/bin/env bash
# Installs 0.4.0 ("old") or the unmodified release candidate ("new") on a throwaway runner, and prints its hash.
set -euo pipefail
sum() { if command -v sha256sum > /dev/null; then sha256sum < "$1" | cut -d" " -f1; else shasum -a 256 < "$1" | cut -d" " -f1; fi; } # From stdin: a path with backslashes changes the output
win=""; [[ "$RUNNER_OS" == Windows ]] && win=1
if [[ "$1" == old ]]; then
  mkdir -p "$RUNNER_TEMP/old"
  if [[ -n "$win" ]]; then file=dohc-0.4.0-win-x64.exe; want=19724e62aef0a90964ed58e24ab31e8f4e21ad47bb04ef5d82099d1a3b71439c
  else file=dohc-0.4.0-mac-arm64.zip; want=96ebdffbdde03b06a723c6c6d1605acbc9954a0b9408dd132e9664ebb4aba066; fi
  gh release download v0.4.0 --repo "$GITHUB_REPOSITORY" --pattern "$file" --dir "$RUNNER_TEMP/old"
  [[ "$(sum "$RUNNER_TEMP/old/$file")" == "$want" ]] || { echo "::error::0.4.0 is not the published file."; exit 1; }
  if [[ -n "$win" ]]; then
    powershell -NoProfile -Command "Start-Process -Wait -FilePath '$(cygpath -w "$RUNNER_TEMP/old/$file")' -ArgumentList '/S'"
    new="$(find "$RUNNER_TEMP/new" -name 'dohc-*-win-x64.exe' | head -1)"
    app="$LOCALAPPDATA\\Programs\\dohc\\dohc.exe"
    [[ -f "$app" ]] || app="$(cygpath -w "$(find "$(cygpath "$LOCALAPPDATA")/Programs" '/c/Program Files' -maxdepth 3 -iname dohc.exe 2>/dev/null | head -1)")"
    { echo "RC_NEW=$(cygpath -w "$new")"; echo "RC_APP=$app"; echo "RC_APP_B=$RUNNER_TEMP\\second\\dohc\\dohc.exe"; } >> "$GITHUB_ENV"
  else
    ditto -xk "$RUNNER_TEMP/old/$file" /Applications
    new="$(find "$RUNNER_TEMP/new" -name 'dohc-*-mac-arm64.zip' | head -1)"
    mkdir -p "$RUNNER_TEMP/new-app" && ditto -xk "$new" "$RUNNER_TEMP/new-app"
    { echo "RC_NEW=$RUNNER_TEMP/new-app/dohc.app"; echo "RC_APP=/Applications/dohc.app/Contents/MacOS/dohc"; echo "RC_APP_B=$RUNNER_TEMP/second/dohc.app/Contents/MacOS/dohc"; } >> "$GITHUB_ENV"
  fi
  echo "This version's file: $(basename "$new") sha256 $(sum "$new")"
  { echo "RC_NOTE=$RUNNER_TEMP/note/note.json"; echo "RC_OUT=$RUNNER_TEMP/out"; echo "RC_HEADED=1"; echo "RC_CAN_CUT_NETWORK=1"; } >> "$GITHUB_ENV"
  # The browser's own "Open dohc?" question is answered ahead of time. Nothing else about the click changes.
  policy='[{"protocol":"dohc","allowed_origins":["*"]}]'
  if [[ -n "$win" ]]; then
    MSYS2_ARG_CONV_EXCL='*' reg add 'HKLM\Software\Policies\Google\Chrome' /v AutoLaunchProtocolsFromOrigins /t REG_SZ /d "$policy" /f > /dev/null
    powershell -NoProfile -Command "Set-NetFirewallProfile -Profile Domain,Public,Private -Enabled True -DefaultOutboundAction Allow"
  else
    sudo mkdir -p '/Library/Managed Preferences'
    printf '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>AutoLaunchProtocolsFromOrigins</key><array><dict><key>protocol</key><string>dohc</string><key>allowed_origins</key><array><string>*</string></array></dict></array></dict></plist>' \
      | sudo tee '/Library/Managed Preferences/com.google.Chrome.plist' > /dev/null
    sudo killall cfprefsd || true
  fi
else
  # Also makes a second, byte-for-byte copy, so one "computer" can lose its network alone.
  if [[ -n "$win" ]]; then
    powershell -NoProfile -Command "Get-Process dohc,dohc-workspace-engine -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Process -Wait -FilePath '$RC_NEW' -ArgumentList '/S'"
    mkdir -p "$RUNNER_TEMP/second" && cp -r "$(cygpath "$(dirname "$(cygpath "$RC_APP")")")" "$RUNNER_TEMP/second/dohc"
    unpacked="$(find "$RUNNER_TEMP/new" -path '*win-unpacked/resources/app.asar' | head -1)"
    echo "Installed app.asar: $(sum "$(dirname "$(cygpath "$RC_APP")")/resources/app.asar"); packaged app.asar: $(sum "$unpacked")"
  else
    pkill -f /Applications/dohc.app || true
    rm -rf /Applications/dohc.app && ditto "$RC_NEW" /Applications/dohc.app
    mkdir -p "$RUNNER_TEMP/second" && ditto "$RC_NEW" "$RUNNER_TEMP/second/dohc.app"
    echo "Installed app.asar: $(sum /Applications/dohc.app/Contents/Resources/app.asar)"
    codesign -dv /Applications/dohc.app 2>&1 | grep -E 'Signature|Identifier|TeamIdentifier' || true
  fi
fi
