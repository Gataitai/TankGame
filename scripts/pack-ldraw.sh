#!/usr/bin/env bash
# Packs a raw LDraw model into a self-contained .mpd for the browser.
#
# A model downloaded from the LDraw Official Model Repository is only a list of part references:
# falcon.mpd names 289 part files it does not contain. Packing inlines every referenced part and
# primitive, so the game fetches one file instead of thousands — and LDrawLoader still sees each
# brick as its own group, because the part references themselves are unchanged.
#
# Usage: scripts/pack-ldraw.sh public/models/falcon.mpd
# Output: public/models/falcon_packed.mpd
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
library="$root/assets/ldraw/ldraw"

if [ $# -ne 1 ]; then
    echo "Usage: scripts/pack-ldraw.sh <model.mpd>" >&2
    exit 1
fi

source_model="$1"
[ -f "$source_model" ] || { echo "No such model: $source_model" >&2; exit 1; }

if [ ! -d "$library/parts" ]; then
    echo "The LDraw parts library is missing. Run scripts/fetch-ldraw.sh first." >&2
    exit 1
fi

name="$(basename "$source_model")"
base="${name%.*}"
out_dir="$(cd "$(dirname "$source_model")" && pwd)"

cp "$source_model" "$library/models/$name"

# ldrawPath inside packLDrawModel.mjs is './', so it has to run from the library root
(cd "$library" && node "$root/scripts/packLDrawModel.mjs" "models/$name")

mv "$library/models/${name}_Packed.mpd" "$out_dir/${base}_packed.mpd"
rm -f "$library/models/$name"

# Make references to the model's own embedded parts agree with how they are named, so nothing is
# left to be fetched at runtime (and so the file can be parsed outside a browser at all)
node "$root/scripts/reconcile-packed-ldraw.mjs" "$out_dir/${base}_packed.mpd"

echo "Packed -> ${out_dir}/${base}_packed.mpd"
ls -la "$out_dir/${base}_packed.mpd"
