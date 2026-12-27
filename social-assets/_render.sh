#!/usr/bin/env bash
# Rasterize dohc brand SVGs into social-ready PNGs using headless Chrome.
# Run from the social-assets/ directory.
set -euo pipefail
CHROME=/usr/bin/google-chrome
DIR="$(cd "$(dirname "$0")" && pwd)"

render() {  # render <html> <out.png> <w> <h>
  "$CHROME" --headless --disable-gpu --no-sandbox \
    --hide-scrollbars --force-device-scale-factor=1 --virtual-time-budget=5000 \
    --default-background-color=00000000 \
    --screenshot="$DIR/$2" --window-size="$3,$4" \
    "file://$DIR/$1" >/dev/null 2>&1
}

render 'mark.html#avatar-light'  dohc-avatar-light.png  1024 1024
render 'mark.html#avatar-dark'   dohc-avatar-dark.png   1024 1024
render 'mark.html#mark-graphite' dohc-mark-graphite.png 1024 1024
render 'mark.html#mark-bone'     dohc-mark-bone.png     1024 1024
render banner.html        dohc-social-banner.png 1280 640
render 'banner.html#dark' dohc-readme-banner-dark.png 1280 640
render readme.html        readme/valley-light.png 1920 912
render 'readme.html#dark' readme/valley-dark.png 1920 912
echo "done"
