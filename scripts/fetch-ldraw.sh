#!/usr/bin/env bash
# Downloads the LDraw parts library into assets/ldraw/ (gitignored: it's ~140 MB zipped, 620 MB
# unpacked). Only needed to pack a model — see pack-ldraw.sh. Nothing here ships to the browser.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="$root/assets/ldraw"
archive="$target/complete.zip"

mkdir -p "$target"

if [ -d "$target/ldraw/parts" ]; then
    echo "Parts library already unpacked at assets/ldraw/ldraw — nothing to do."
    exit 0
fi

if [ ! -f "$archive" ]; then
    echo "Downloading the LDraw parts library (~140 MB)..."
    curl -fL --progress-bar -o "$archive" https://library.ldraw.org/library/updates/complete.zip
fi

echo "Unpacking..."
unzip -q -o "$archive" -d "$target"
echo "Parts library ready at assets/ldraw/ldraw"
