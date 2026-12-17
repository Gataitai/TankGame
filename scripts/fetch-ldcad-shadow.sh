#!/usr/bin/env bash
# Fetches the LDCad Shadow Library into assets/ldcad-shadow/ (gitignored). It carries the connector
# ("snap") metadata of ~4,300 LDraw parts, which src3/tools/add-model.mjs uses to find real joints
# (pins, axles, hinges, ball joints, clips) instead of falling back to heuristics. Only needed when
# adding a model that uses parts not yet in src3/assets/ldcad-snaps.json; nothing here ships to the
# browser. Licence: CC BY-SA 4.0 (Roland Melkert), see src3/assets/LDCAD-SNAPS-LICENSE.txt.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="$root/assets/ldcad-shadow"

if [ -d "$target/parts" ]; then
    echo "Shadow library already present at assets/ldcad-shadow — nothing to do."
    exit 0
fi

mkdir -p "$root/assets"
echo "Cloning the LDCad Shadow Library..."
git clone --depth 1 https://github.com/RolandMelkert/LDCadShadowLibrary "$target"
echo "Shadow library ready at assets/ldcad-shadow"
