# Models

Every folder here is one playable LDraw model. Add one with:

    npm run model -- path/to/foo.mpd [--id foo] [--title "10179 · Millennium Falcon"] [--shadow <dir>]

`<id>` defaults to the file's base name, lower-cased, `_packed` stripped, anything outside `[a-z0-9-]`
turned into `-`. Re-running the command refreshes the generated files.

To regenerate `connections.json` and `report.md` of the folders that already exist (after changing `src3/tools` or
`ldcad-snaps.json`), in place from each `model.mpd` (no repacking, `model.json` untouched, shadow snaps merged when the
library is on disk):

    npm run models:refresh            # all models
    npm run models:refresh -- police  # one or more ids

## What gets written

    src3/assets/models/<id>/model.mpd         packed, self-contained MPD (what LDrawLoader loads)
    src3/assets/models/<id>/connections.json  instances + connections (src3/tools/connectivity.mjs)
    src3/assets/models/<id>/model.json        metadata; created only if missing, never overwritten
    src3/assets/models/<id>/report.md         connectivity report

Refresh the game afterwards; `[` / `]` switch between models.

## model.json

Only `title` is written for you; the rest are optional, edit by hand:

| key | meaning |
| --- | ------- |
| `title` | name in the model list (default: derived from the file name) |
| `hover` | tiles above the ground the model is spawned at (default from config) |
| `playerStart` | `{ "x": tiles, "y": tiles, "yaw": radians }` (default: computed from the model's bounds) |
| `order` | sort key in the model list |

## Libraries

- **LDraw parts library** (`scripts/fetch-ldraw.sh`, into `assets/ldraw/ldraw`) is needed only for models that are not
  packed yet: an MPD that references parts it does not contain is packed with `scripts/pack-ldraw.sh` on a temp copy.
- **LDCad Shadow Library** (`scripts/fetch-ldcad-shadow.sh`, into `assets/ldcad-shadow`; or set `LDCAD_SHADOW` / pass
  `--shadow`) improves joint detection: pins, axles, hinges, ball joints and clips come from real connector data. When it
  is on disk the snap lines for the new model's parts are merged into `src3/assets/ldcad-snaps.json` (nothing already
  there is removed). Without it, parts missing from that file fall back to heuristic connectors (studs and simple
  pins/axles only) and a warning is printed. Licence: `src3/assets/LDCAD-SNAPS-LICENSE.txt`.

## connections.json: kinds and fields

`connections[]` = `{a, b, kind, anchor, axis, source, limits?}`, LDraw frame in LDU (-Y up). `fixed` links weld two instances into
one rigid section; every other kind is a joint between sections.

| kind | axis | limits | notes |
| ---- | ---- | ------ | ----- |
| `fixed` | indicative only | - | studs, axle in axle hole, and the weaker evidence below |
| `revolute` | unit rotation axis | `[lo, hi]` radians of b relative to a, omitted when free | hinges, pins, turntables, clips on bars, wheels' own axles |
| `cylindrical` | unit axis | as revolute | rotates and slides |
| `prismatic` | unit slide direction (b relative to a) | `[lo, hi]` LDU of slide, always present | roller-door slats in grooved bricks, parallel axles in two holes |
| `magnet` | unit direction a -> b | - | two magnet bodies of different carriers facing across <= 3 LDU; anchor = middle of the gap. Not a section edge: the game decides what attraction does |

No `spherical` kind is emitted (ball joints that the matcher finds are emitted only where LDCad says so, and the game treats unknown kinds as fixed).

`source` says how sure the link is: `ldcad` (shadow connector data) > `heuristic` (primitive / class rules) > `contact` (two bricks
lie face to face, never for rotors) > `proximity` (an otherwise unattached assembly within 3 LDU of its nearest neighbour).
Cycles are broken at the weakest rigid link before any movable joint is welded.

Top level also carries `gears` (written by `gears.mjs`) and `wheels` (`wheels.mjs`: `[{instance, hub, axis, radius, width, centre, kind}]`, LDU).
Limits are swept on shrunk boxes by penetration depth (`joint-limits.mjs`); the LDCad library has no rotation limits of its own.

### `closure: true`

A link with `closure: true` closes a mechanism loop (a steering rack plate pinned to an arm that also pivots on the chassis) that the
section tree cannot hold. It keeps its real `kind` (never `fixed`), `anchor`, `axis` and swept `limits`, but it is NOT a tree edge: it
never merges sections or assemblies, and every tool-side graph (sections, assemblies, loops, consistency) ignores it. The game builds its
multibody from the other links and closes each closure softly (impulse joint) next to that tree.
