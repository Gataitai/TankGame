# Models

Every folder here is one playable LDraw model. Add one with:

    npm run model -- path/to/foo.mpd [--id foo] [--title "10179 · Millennium Falcon"] [--shadow <dir>]

The importer accepts LDraw `.mpd` and `.ldr` files and LEGO Digital Designer `.lxf` and `.lxfml` files.
For LDD files it runs the Python 3 converter and packs the resulting MPD before analysing connectivity.

    npm run model -- "7094 Kings Castle Siege.lxf"

LDD part poses come from the file. The same LDCad and gear analysis used for MPDs infers movable joints
and gear meshes. Install the libraries below for best results. The converter uses each part's main
material, and reports missing geometry (skipped) and unknown origin mappings (identity assumed). An import with
no usable parts fails. To apply a new mapping, rerun the original import.

Two things in an LDD file are rebuilt rather than copied:

- **Flexible parts** (chains, strings, hoses, ribbed hoses, cables) are stored in LXFML as a path of bones. They are laid
  along that path as a row of LDraw pieces: the library's own flexible-section parts (a chain link `30104k02`, a ribbed-hose
  segment `71944k02`, a braided-string segment `71149k02`, with their end pieces) at the pitch the library's straight version
  of the part has, or, for smooth tubes, short `77.dat` cylinders along the curve. A flexible part LDraw has no model of
  becomes a plain tube. Each row is wrapped in `0 TANKGAME ROPE BEGIN/END` lines, which `src3/tools/ropes.mjs` turns into
  `rope` joints (below).
- **Prints.** A decorated LDD part (`decoration="63187,0,0"`) becomes the LDraw printed variant (`3626bp01`...) listed in
  Sylvain Sauvage's decoration table, fetched by `scripts/fetch-ldd-decors.sh` into `assets/lxf-decors.jsonp` (git-ignored,
  GPL-3+ data from lxf2ldr.html; the importer fetches it itself when it is missing). ldraw.xml has no decoration data.
  A decoration with no entry, or whose `.dat` the library lacks, falls back to the plain part with a warning. The importer
  prints how many decorated parts were mapped.

The `.lxf`'s own render (`IMAGE100.PNG`) is copied to `<id>/thumbnail.png`, which is the picture in the game's set list.

Run `python3 src3/tools/test_lxf.py` to check a pair of gears on movable axles, the flexible-part conversion, the print
mapping and the rope links.

Models from `.mpd` have no render of their own: `npm run thumbnails` (dev server running) draws every model that lacks a
`thumbnail.png` with a headless Chrome and the game's own loader (`thumbnail3.html`, `src3/tools/thumbnails.mjs`; see its header).
`--thumbnail pic.png` on `npm run model` supplies one by hand.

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
    src3/assets/models/<id>/thumbnail.png     the set list picture (an .lxf's render, or npm run thumbnails)
    src3/assets/models/<id>/model.json        metadata; created only if missing, never overwritten
    src3/assets/models/<id>/report.md         connectivity report
    src3/assets/models/<id>/bricks.bin        the part list the game loads instead of parsing model.mpd (node src3/tools/bricks-bin.mjs <id>;
                                              npm run models:refresh makes it too). Its shapes go to public/parts/<hash>.bin, shared by all sets.
                                              Optional: a set without one is parsed from model.mpd, several seconds slower. Redo it after changing model.mpd.

Refresh the game afterwards; `[` / `]` switch between models.

## model.json

Only `title` is written for you; the rest are optional, edit by hand:

| key | meaning |
| --- | ------- |
| `title` | name in the model list (default: derived from the file name) |
| `hover` | tiles above the ground the model is spawned at (default from config) |
| `playerStart` | `{ "x": tiles, "y": tiles, "yaw": radians }` (default: computed from the model's bounds) |
| `order` | sort key in the model list |
| `theme` | the set list group: Star Wars, Castle, Ninjago, Atlantis, Power Miners, Agents, Exo-Force, Technic, City, Misc (`--theme X` on `npm run model`) |

## Joint and tread data in connections.json

All coordinates are LDraw world LDU (-Y up), the same space as `instances[].matrix`.

**`spherical` links** (ball and socket; rules in `src3/tools/balls.mjs`): `{ a, b, kind: "spherical", anchor, pivot, axis, cone, radius?, source }`

- `pivot` (= `anchor`): the ball centre, the point both bodies rotate about.
- `axis`: unit vector, the neutral direction of the ball's stem (from the ball part's body centre to the ball centre).
- `cone`: half-angle in radians the stem may tilt from `axis` (Technic ball 0.785, smaller balls 0.52 or 0.70). Twist about `axis` is free.
- `radius`: ball radius in LDU, when known.
- Sources: snap-matched `techBallJnt` pairs, ball-class / socket-class promotion of snap links (Technic rotation joints with a click pin), and ball centres found inside a socket part's box (towballs, Bionicle and Hero Factory sockets).

**`treads`** (top-level array, one entry per closed tread loop; `src3/tools/treads.mjs`):

| field | meaning |
| ----- | ------- |
| `axis` | unit rotation axis of the sprockets (normal of the plane the band runs in) |
| `links` | instance indices in order along the path, counter-clockwise about `axis` (right-hand rule) |
| `s` | arclength of each link centre along `path` (same order as `links`), LDU |
| `path` | closed polyline of the band centre line (segment k runs `path[k]` to `path[(k+1)%n]`) |
| `length`, `pitch`, `width`, `closed` | closed path length, mean link spacing, extent along `axis`, whether the ring closes |
| `sprockets` | `[{ instance, centre, radius }]` drive wheels inside the loop: centre on the loop plane, radius in LDU |

A link's frame at arclength s: origin = point on `path` at s, T = tangent (increasing s), A = `axis`, N = A x T. To drive the
band keep `L_i = inverse(F(s_i)) * M_i` (`M_i` = the link's instance matrix) once, and place link i at `F(s_i + travel) * L_i`.
All links of a loop are welded into one body in `connections` (`jointType: "track link"`). Minifig chains are never treads.
Clusters of fewer than 6 links are not treads.

## Mirrored parts (negative-determinant matrices)

Some instances in `connections.json` have a mirror in their matrix (3x3 determinant < 0). They come from the LDraw library itself:
`3819.dat` (left arm) is `3818.dat` mirrored, `970c00` / `3817c.dat` place the right leg as a mirrored copy, and so on (about 470 such
instances across the sets; the hose and chain pieces the LDD converter lays out used to add 800 more and no longer do).
three's `LDrawLoader` handles them (it reverses the winding of mirrored geometry), and so does a plain `Mesh` (WebGLRenderer flips the
front face when `object.matrixWorld.determinant() < 0`, WebGLRenderer.js:748). A `BatchedMesh` does not: the flip looks only at the
mesh's own matrix, never at the per-instance one, so `StaticBatch.ts` (`setMatrixAt(instanceId, mesh.matrixWorld)`) draws every mirrored
brick inside out: front faces are culled and the inside shows through. That is the see-through minifig right leg and left arm.
Fix for the batcher: when `det(matrix) < 0`, add the instance from a cached mirrored copy of the geometry (positions and normals with
x negated, triangle index order reversed) and post-multiply the matrix by `scale(-1, 1, 1)`, so the determinant is positive.

## Libraries

- **LDraw parts library** (`scripts/fetch-ldraw.sh`, into `assets/ldraw/ldraw`) is needed for LDD conversion and for
  LDraw models that reference parts they do not contain. The importer runs `scripts/pack-ldraw.sh` on a temporary copy.
- **LDD-to-LDraw mapping** (`assets/ldraw.xml`) is fetched with `scripts/fetch-ldraw-xml.sh` when an LDD import needs
  it. The script checks the SHA-256 of [Sylvain Sauvage’s mapping](https://wiki.ldraw.org/wiki/LDraw.xml)
  dated 2025-08-11. Set `LDD_LDRAW_XML` to use your own mapping file.
- **LDCad Shadow Library** (`scripts/fetch-ldcad-shadow.sh`, into `assets/ldcad-shadow`; or set `LDCAD_SHADOW` / pass
  `--shadow`) improves joint detection: pins, axles, hinges, ball joints and clips come from real connector data. When it
  is on disk the snap lines for the new model's parts are merged into `src3/assets/ldcad-snaps.json` (nothing already
  there is removed). Without it, parts missing from that file fall back to heuristic connectors (studs and simple
  pins/axles only) and a warning is printed. Licence: `src3/assets/LDCAD-SNAPS-LICENSE.txt`.

## Moving a model

Hold the right button over a part. The beam selects the part immediately. Movement starts with the
first drag or wheel input. Scroll up to push away and down to bring closer, up to 400 tiles away.
With nothing held, the wheel cycles weapons. Grab the heaviest rigid section to carry or throw the
whole model. Dragging a rotating section past its stop keeps the hull in place.

On a loose axle, start the drag along the shaft to slide it or across the shaft to rotate it.
Release and grab again to change direction of travel between these two modes. Gear trains stay in
rotation mode. Loose, independently supported axle sections can swing under gravity after release.
Articulated sections are combined into their parent when the motion settles.

Run `node src3/tools/test-mechanisms.mjs` with Node 22.15+ for the headless Rapier checks.

## connections.json: kinds and fields

`connections[]` = `{a, b, kind, anchor, axis, source, limits?}`, LDraw frame in LDU (-Y up). `fixed` links weld two instances into
one rigid section; every other kind is a joint between sections.

| kind | axis | limits | notes |
| ---- | ---- | ------ | ----- |
| `fixed` | indicative only | - | studs, axle in axle hole, and the weaker evidence below |
| `revolute` | unit rotation axis | `[lo, hi]` radians of b relative to a, omitted when free | hinges, pins, turntables, clips on bars, wheels' own axles |
| `cylindrical` | unit axis | as revolute | axle in a round hole with bounded axial travel in `slideLimits` (LDU) |
| `prismatic` | unit slide direction (b relative to a) | `[lo, hi]` LDU of slide, always present | roller-door slats in grooved bricks, parallel axles in two holes |
| `magnet` | unit direction a -> b | - | two magnet bodies of different carriers facing across <= 3 LDU; anchor = middle of the gap. Not a section edge: the game decides what attraction does |

| `rope` | unit direction along the rope | - | a ball joint between two consecutive segments of a chain, string or hose (`src3/tools/ropes.mjs`); `stiff: true` on tubes and hoses. The pieces of one segment are welded by `fixed` links with `source: rope` |

Ropes: the pieces of one flexible part are merged into 4 to 10 segments (about 50 LDU each) welded inside and joined by `rope` links
(a handful of bodies with real mass instead of dozens of 0.02 kg links), the rope's two ends are welded to what they plug into, and
links from its middle to other bricks are dropped. At rest all of it is part of the set's one rigid body. When the set is carried on
the gravity gun or a rope segment is grabbed with the hand, the rope's segments become bodies on spherical multibody joints
(`Assemblies.planDangle`, `planArticulation`, `articulate`): a chain or string is limp (damped, stopping at a bend limit), a tube or hose
is sprung back to the bend it had when picked up (`ROPE_*` in `src3/config.ts`). A rope is live whole or not at all, within a
segment budget (`ROPE_MAX_LIVE_SEGMENTS`) because multibody cost grows with the square of the links.

No `spherical` kind is emitted (ball joints that the matcher finds are emitted only where LDCad says so, and the game treats unknown kinds as fixed).

`source` says how sure the link is: `ldcad` (shadow connector data) > `heuristic` (primitive / class rules) > `contact` (two bricks
lie face to face, never for rotors) > `proximity` (an otherwise unattached assembly within 3 LDU of its nearest neighbour).
Cycles are broken at the weakest rigid link before any movable joint is welded.

A revolute link marked `loose` is an axle in a round hole without enough clearance for sliding.
Round Technic pins never slide. Friction pins can pivot when the connected parts share a single
axis. A through-pin stays seated on one side. Offset pins and other rigid attachments brace the
parts. The importer resolves these pivots after processing structural loops and before sweeping
joint limits. Run `node src3/tools/test-mechanisms.mjs` from the repository root with Node 22.15+
to check pin bracing and exercise the generated models in Rapier.

A supported universal joint contributes a `universal` coupling between
shafts with an approximate 1:1 speed ratio. Its `cross` selects the shaft when grabbed. Tread segments
form a rigid belt attached to the undercarriage, with separate sprocket bearings.

Top level also carries `gears` (written by `gears.mjs`) and `wheels` (`wheels.mjs`: `[{instance, hub, axis, radius, width, centre, kind}]`, LDU).
Limits are swept on shrunk boxes by penetration depth (`joint-limits.mjs`); the LDCad library has no rotation limits of its own.

### `closure: true`

A link with `closure: true` closes a mechanism loop (a steering rack plate pinned to an arm that also pivots on the chassis) that the
section tree cannot hold. It keeps its real `kind` (never `fixed`), `anchor`, `axis` and swept `limits`, but it is NOT a tree edge: it
never merges sections or assemblies, and every tool-side graph (sections, assemblies, loops, consistency) ignores it. The game builds its
multibody from the other links and closes each closure softly (impulse joint) next to that tree.
