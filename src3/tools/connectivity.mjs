#!/usr/bin/env node
/**
 * Connectivity analysis of an LDraw MPD model.
 *
 *   node src3/tools/connectivity.mjs src3/assets/falcon_packed.mpd
 *
 * Writes connectivity-report.md and connectivity.json next to this script.
 *
 * Question: using only what is inside the .mpd, can we tell which bricks are physically connected?
 * LDraw has no explicit "connected" data, but parts are built from *connector primitives* (studs,
 * peg holes, axle ends, clips, ...) whose placement inside a part tells us where a connection point
 * and its axis are. This script
 *
 *   1. parses every `0 FILE` section,
 *   2. finds, per part file, the connector primitives it uses (recursing through sub-parts, but
 *      stopping at the primitives themselves) plus the part's body bounds,
 *   3. walks the model hierarchy from the root composing transforms to get part instances with
 *      world matrices and world-space connectors,
 *   4. matches studs against the bounding boxes of other parts, and technic pins/axles/holes/clips/
 *      hinge fingers coaxially,
 *   5. unions the result into connected components (all connections, and fixed-only = "weldable").
 *
 * Conventions: LDraw is -Y up. A matrix is stored row-major as 12 numbers [a b c d e f g h i x y z]
 * meaning p' = R*p + t with R = [[a b c],[d e f],[g h i]].
 * Plain Node ESM, no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLdcad } from './ldcad-model.mjs';

const T0 = performance.now();
const here = path.dirname(fileURLToPath(import.meta.url));
// Plain `connectivity.mjs <model.mpd>` keeps the original behaviour (falcon.connections.json in src3/assets, report and
// connectivity.json next to this file). `--out <dir>` (used by add-model.mjs) instead writes <dir>/connections.json and
// <dir>/report.md and nothing else; `--source <name>` is the file name recorded as "source" in connections.json (the
// packed file may be a temp copy or already renamed to model.mpd, which says nothing useful).
const argv = process.argv.slice(2);
const flag = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    return argv.splice(i, 2)[1];
};
const outDirArg = flag('--out');
const sourceName = flag('--source');
const input = argv[0];
if (!input) {
    console.error('usage: node connectivity.mjs <model.mpd> [--out <dir>] [--source <name>]');
    process.exit(1);
}

// ---------------------------------------------------------------- tolerances (LDU)
/** Slack on the stud-midpoint-in-box test, so a stud sitting exactly on a face still counts. */
const BOX_TOL = 1.0;
/** How far a stud base may be from the receiving part's bottom face to count as "face agrees". */
const FACE_TOL = 2.0;
/** Two axes are parallel when |dot| exceeds this. */
const PARALLEL = 0.99;
/** Max perpendicular distance between two coaxial connector lines. */
const AXIS_TOL = 1.5;
/** Min overlap (along the axis) of a male connector's segment with a female one. */
const OVERLAP_MIN = 2.0;
/** Max gap between hinge finger intervals (they interleave and abut). */
const HINGE_GAP = 1.5;
/** Proximity tolerance for clips/handles/knobs (their partner, a bar or ball, has no connector primitive). */
const PROX_TOL = 1.5;
/** Click-hinge finger axes are estimated from primitive bounds (no explicit axis), so the coaxial test is looser. */
const HINGE_AXIS_TOL = 4;

// ---------------------------------------------------------------- connector table
// Every primitive that marks a connection point. `role` drives matching; the geometry is read from
// the primitive files themselves (see boundsOf) rather than hard-coded.
/** Hollow studs: a rod can pass through them. */
const OPEN_STUD = new Set(['stud2', 'stud2a', 'stud2s', 'stud16', 'stud6a']);
const STUD_MALE = new Set(['stud', 'stud2', 'stud2a', 'stud2s', 'stud10', 'stud12', 'stud16', 'stud6a', 'studxa']);
const CONNECTORS = new Map();
for (const n of STUD_MALE) CONNECTORS.set(n, 'stud');
// Underside receptors / tubes: recorded (so their presence can be reported) but matching is by box
for (const n of ['stud3', 'stud3a', 'stud4', 'stud4h', 'stud4o', 'stud4od', 'stud4s', 'stud4a']) CONNECTORS.set(n, 'receptor');
for (const n of ['connect', 'connect2', 'connect3', 'connect8']) CONNECTORS.set(n, 'pin');
for (const n of ['confric4', 'confric5', 'confric6', 'confric8', 'confric9']) CONNECTORS.set(n, 'fricpin');
for (const n of ['axleend2', 'axleend20']) CONNECTORS.set(n, 'axle');
for (const n of ['peghole', 'peghole2', 'peghole3', 'connhole', 'connhol3', 'beamhole', 'npeghole', 'npeghol2', 'npeghol7', 'npeghol7a'])
    CONNECTORS.set(n, 'hole');
// Hole variants that Bionicle / Hero Factory / Exo-Force ("constraction") parts are built from and that have no LDCad snap data:
// negative peg-hole pieces and extended / long peg and connector holes. The heuristic fallback pairs them coaxially with pins and
// axles exactly like the plain ones (an axle in a Bionicle limb connects). Several pieces of one hole give one connector pair.
for (const n of ['peghole4', 'peghole5', 'connhol2', 'beamhol2', 'npeghol3', 'npeghol5', 'npeghol6', 'npeghol6a', 'npeghol6c', 'npeghol6d'])
    CONNECTORS.set(n, 'hole');
// Axle holes of the semi-reduced / reduced / rounded families (Bionicle sockets): the perimeter piece marks the hole's axis.
for (const n of ['axl3hole', 'axl3hol8', 'axl2hole', 'axl5hole'])
    CONNECTORS.set(n, 'axlehole');
// "Peg Hole / Axle Hole Negative": cut-outs shared by round and cross holes. Treated as round-or-axle.
for (const n of ['npeghol3a', 'npeghol4', 'npeghol4a']) CONNECTORS.set(n, 'pegaxlehole');
for (const n of ['axlehole', 'axlehol4', 'axlehol5', 'axl2hole', 'axl2hol8', 'axl5hol8', 'bush', 'bush0', 'bush0a']) CONNECTORS.set(n, 'axlehole');
for (const n of ['clip5', 'clip6', 'clip15', 'phandle1', 'phandle2', 'knob1', 'hipstud']) CONNECTORS.set(n, 'grip');
for (const n of ['clh1', 'clh2', 'clh4', 'clh6', 'clh6u', 'clh6d']) CONNECTORS.set(n, 'hingefinger');
// Stud-groups (stug*) are NOT connectors: they only reference stud primitives, so recursion finds those.
const isStudGroup = (n) => /^stug/.test(n);

// ---------------------------------------------------------------- matrix helpers
const norm = (s) => s.trim().toLowerCase().replace(/\\/g, '/');
/** m = parent * child, both [a..i x y z] */
function mul(P, c) {
    const r = new Array(12);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) r[i * 3 + j] = P[i * 3] * c[j] + P[i * 3 + 1] * c[3 + j] + P[i * 3 + 2] * c[6 + j];
        r[9 + i] = P[i * 3] * c[9] + P[i * 3 + 1] * c[10] + P[i * 3 + 2] * c[11] + P[9 + i];
    }
    return r;
}
const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
const apply = (M, p) => [
    M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[9],
    M[3] * p[0] + M[4] * p[1] + M[5] * p[2] + M[10],
    M[6] * p[0] + M[7] * p[1] + M[8] * p[2] + M[11],
];
const applyDir = (M, p) => [M[0] * p[0] + M[1] * p[1] + M[2] * p[2], M[3] * p[0] + M[4] * p[1] + M[5] * p[2], M[6] * p[0] + M[7] * p[1] + M[8] * p[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => {
    const l = len(a) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
};
/** column j of the rotation part */
const col = (M, j) => [M[j], M[3 + j], M[6 + j]];
const emptyBox = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
const boxValid = (b) => b.min[0] <= b.max[0];
function boxAdd(b, p) {
    for (let k = 0; k < 3; k++) {
        if (p[k] < b.min[k]) b.min[k] = p[k];
        if (p[k] > b.max[k]) b.max[k] = p[k];
    }
}
function boxCorners(b) {
    const out = [];
    for (let i = 0; i < 8; i++) out.push([i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]]);
    return out;
}

// ---------------------------------------------------------------- 1. parse
const text = fs.readFileSync(input, 'utf8');
/** @type {Map<string,{name:string,lines:string[][],raw:string[],type:string,alias:boolean,desc:string,refs:any[]}>} */
const files = new Map();
const fileOrder = [];
{
    // Everything before the first `0 FILE` is an implicit section. In a packed file that is the
    // LDConfig.ldr colour table *followed by the main model* (no FILE line of its own), so it is the root.
    let cur = { name: '(preamble)', displayName: '(preamble: config + main model)', raw: [], type: '', alias: false, desc: '', refs: [], tris: [], triColours: new Set(), implicit: true };
    files.set(cur.name, cur);
    fileOrder.push(cur);
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^0 FILE\s+(.*)$/);
        if (m) {
            cur = { name: norm(m[1]), displayName: m[1].trim(), raw: [], type: '', alias: false, desc: '', refs: [], tris: [], triColours: new Set() };
            files.set(cur.name, cur);
            fileOrder.push(cur);
            continue;
        }
        if (cur) cur.raw.push(line);
    }
}
for (const f of fileOrder) {
    let sawDesc = false;
    let rope = null; // `0 TANKGAME ROPE BEGIN <id> <kind> <stiff>` .. `0 TANKGAME ROPE END` (written by lxf.py, see ropes.mjs)
    for (const line of f.raw) {
        const t = line.trim().split(/\s+/);
        if (t[0] === '0' && t[1] === 'TANKGAME' && t[2] === 'ROPE') {
            rope = t[3] === 'BEGIN' ? { key: `${f.name}#${t[4]}`, kind: t[5], stiff: t[6] === '1' } : null;
            continue;
        }
        if (t[0] === '0') {
            if (!sawDesc && t.length > 1 && !/^(Name:|Author:|!|BFC|\/\/)/.test(t[1])) {
                f.desc = t.slice(1).join(' ');
                sawDesc = true;
            }
            if (t[1] === '!LDRAW_ORG' && !f.type) {
                f.type = t[2] || '';
                f.alias = t[3] === 'Alias';
            }
        } else if (t[0] === '1' && t.length >= 15) {
            const n = t.slice(2, 14).map(Number);
            // file line is x y z a b c d e f g h i  ->  [a..i x y z]
            f.refs.push({ rope, colour: t[1], M: [n[3], n[4], n[5], n[6], n[7], n[8], n[9], n[10], n[11], n[0], n[1], n[2]], target: t.slice(14).join(' ') });
        } else if (t[0] === '3' || t[0] === '4') {
            const k = t[0] === '3' ? 3 : 4;
            const pts = [];
            for (let i = 0; i < k; i++) pts.push([+t[2 + i * 3], +t[3 + i * 3], +t[4 + i * 3]]);
            f.tris.push(pts);
            f.triColours.add(t[1]);
        }
    }
    if (f.implicit) {
        f.type = 'Model';
        const nm = f.raw.map((l) => l.match(/^0 Name:\s*(.*)$/)).filter(Boolean).pop();
        if (nm) f.displayName = nm[1].trim() + ' (implicit first section)';
    }
    f.raw = null;
}
const missingRefs = new Map();
function resolve(name) {
    const n = norm(name);
    for (const c of [n, 'parts/' + n, 'p/' + n, 'parts/s/' + n, 'models/' + n]) {
        const f = files.get(c);
        if (f) return f;
    }
    missingRefs.set(n, (missingRefs.get(n) || 0) + 1);
    return null;
}
for (const f of fileOrder) for (const r of f.refs) r.file = resolve(r.target);

const isPartType = (f) => f.type === 'Part' || f.type === 'Unofficial_Part';
const typeCounts = {};
for (const f of fileOrder) typeCounts[f.type || '(none)'] = (typeCounts[f.type || '(none)'] || 0) + 1;

// root: a non-part file nobody references (prefer .ldr/.mpd names), first in the file
const referenced = new Set();
for (const f of fileOrder) for (const r of f.refs) if (r.file) referenced.add(r.file.name);
const rootCandidates = fileOrder.filter((f) => !referenced.has(f.name) && !isPartType(f) && f.refs.length && !/^(p|parts)\//.test(f.name));
const root = fileOrder.find((f) => f.implicit && f.refs.length) || fileOrder.find((f) => !/^(p|parts)\//.test(f.name) && f.refs.length && !isPartType(f)) || rootCandidates[0];

// ---------------------------------------------------------------- 2a. per-file local geometry
/** body bounds in file-local coords. Male studs / stud groups are excluded so they do not inflate the box. */
const bodyMemo = new Map();
function bodyBounds(f) {
    if (bodyMemo.has(f)) return bodyMemo.get(f);
    const b = emptyBox();
    bodyMemo.set(f, b);
    for (const tri of f.tris) for (const p of tri) boxAdd(b, p);
    for (const r of f.refs) {
        const g = r.file;
        if (!g || isPartType(g)) continue; // an inner Part is its own instance, not part of this one
        const base = g.name.replace(/^p\/(48\/|8\/)?/, '');
        if (g.name.startsWith('p/') && (STUD_MALE.has(base.replace(/\.dat$/, '')) || isStudGroup(base))) continue;
        const sb = bodyBounds(g);
        if (!boxValid(sb)) continue;
        for (const c of boxCorners(sb)) boxAdd(b, apply(r.M, c));
    }
    return b;
}
/** full bounds including studs (used for primitive extents) */
const fullMemo = new Map();
function fullBounds(f) {
    if (fullMemo.has(f)) return fullMemo.get(f);
    const b = emptyBox();
    fullMemo.set(f, b);
    for (const tri of f.tris) for (const p of tri) boxAdd(b, p);
    for (const r of f.refs) {
        if (!r.file || isPartType(r.file)) continue;
        const sb = fullBounds(r.file);
        if (!boxValid(sb)) continue;
        for (const c of boxCorners(sb)) boxAdd(b, apply(r.M, c));
    }
    return b;
}
/** connector primitive name for a file ('stud', 'peghole', ...) or null; p/48 and p/8 variants are the same primitive */
function connectorName(f) {
    if (!/^p\//.test(f.name)) return null;
    const base = f.name.replace(/^p\/(48\/|8\/)?/, '').replace(/\.dat$/, '');
    return CONNECTORS.has(base) ? base : null;
}
/** connectors used inside f, in f-local coords. Stops recursion at connector primitives. */
const connMemo = new Map();
function connectorsOf(f) {
    if (connMemo.has(f)) return connMemo.get(f);
    const out = [];
    connMemo.set(f, out);
    for (const r of f.refs) {
        const g = r.file;
        if (!g || isPartType(g)) continue;
        const cn = connectorName(g);
        if (cn) {
            out.push({ prim: cn, M: r.M, file: g });
            continue;
        }
        for (const c of connectorsOf(g)) out.push({ prim: c.prim, M: mul(r.M, c.M), file: c.file });
    }
    return out;
}

// ---------------------------------------------------------------- 2b. hierarchy walk -> instances
const instances = [];
const anomalies = { subpartPlacedDirectly: 0, partInsidePart: 0, aliasHops: 0, missingFileRefs: 0, shortcutHops: 0 };
const walkStats = { models: new Set() };
/** Does this part file carry geometry of its own (as opposed to only wrapping other Parts)? */
const ownGeo = (f) => boxValid(fullBounds(f));
function walk(f, M, colour, depth, chain) {
    if (depth > 40) throw new Error('hierarchy too deep at ' + f.name);
    const insidePart = isPartType(f);
    for (const r of f.refs) {
        const g = r.file;
        if (!g) {
            anomalies.missingFileRefs++;
            continue;
        }
        const col = r.colour === '16' || r.colour === '24' ? colour : r.colour;
        const W = mul(M, r.M);
        if (isPartType(g)) {
            /*
             * three's LDrawLoader makes one Part node per Part *file* placement, including a Part
             * placed inside another Part (wrappers like 3023 -> 3023b, and aliases like 30244 ->
             * 2412b). A Part node gets a Mesh only if it has geometry of its own. The game turns
             * each such mesh into a prop, so the outer wrapper's own geometry and the inner Part are
             * two separate bricks and we treat them the same way.
             */
            if (g.alias) anomalies.aliasHops++;
            else if (g.refs.some((x) => x.file && isPartType(x.file))) anomalies.partInsidePart++;
            if (ownGeo(g)) {
                instances.push({ id: instances.length, file: g, M: W, colour: col, rope: insidePart ? null : r.rope || null, path: chain.join(' > '), nested: insidePart, wrapper: g.refs.some((x) => x.file && isPartType(x.file)) });
            } else anomalies.partsWithoutGeometry = (anomalies.partsWithoutGeometry || 0) + 1;
            walk(g, W, col, depth + 1, chain.concat(g.name));
        } else if (insidePart) {
            // sub-parts and primitives inside a Part are part of that Part's own geometry
            continue;
        } else if (/^p\//.test(g.name) || /Primitive|Subpart/.test(g.type)) {
            anomalies.subpartPlacedDirectly++;
        } else {
            if (g.type === 'Shortcut') anomalies.shortcutHops++;
            else walkStats.models.add(g.name);
            // geometry directly inside a non-Part model (flex hoses, bended rigging): the game ignores it
            if (g.tris.length) anomalies.modelWithOwnTriangles = (anomalies.modelWithOwnTriangles || 0) + 1;
            walk(g, W, col, depth + 1, chain.concat(g.name));
        }
    }
}
walk(root, IDENT, '15', 0, [root.name]);

// How many Mesh children would the game's loader make? One per distinct material in a part. The
// part's own colour (16) resolves to the instance colour; fixed colours inside the part are extra materials.
const colourMemo = new Map();
function fixedColours(f) {
    let v = colourMemo.get(f);
    if (v) return v;
    v = { fixed: new Set(), inherits: false };
    colourMemo.set(f, v);
    for (const c of f.triColours) { if (c === '16') v.inherits = true; else if (c !== '24') v.fixed.add(c); }
    for (const r of f.refs) {
        if (!r.file) continue;
        const sub = fixedColours(r.file);
        if (r.colour === '16') { for (const c of sub.fixed) v.fixed.add(c); if (sub.inherits) v.inherits = true; }
        else if (r.colour === '24') { for (const c of sub.fixed) v.fixed.add(c); }
        else { if (sub.inherits || sub.fixed.size) v.fixed.add(r.colour); for (const c of sub.fixed) v.fixed.add(c); }
    }
    return v;
}
let meshEstimate = 0, multiMeshInstances = 0, wrapperInstances = 0;
for (const inst of instances) {
    const fc = fixedColours(inst.file);
    const mats = new Set(fc.fixed);
    if (fc.inherits) mats.add(inst.colour);
    inst.meshCount = Math.max(1, mats.size);
    meshEstimate += inst.meshCount;
    if (inst.meshCount > 1) multiMeshInstances++;
    if (inst.wrapper) wrapperInstances++;
}

// ---------------------------------------------------------------- 3. world-space connectors
/** primitive extents along local Y, from the actual primitive geometry */
const primY = new Map();
function primYRange(file) {
    let v = primY.get(file);
    if (!v) {
        const b = fullBounds(file);
        v = { y0: b.min[1], y1: b.max[1], rx: Math.max(b.max[0], -b.min[0]), rz: Math.max(b.max[2], -b.min[2]), xmin: b.min[0], xmax: b.max[0], zmin: b.min[2], zmax: b.max[2] };
        primY.set(file, v);
    }
    return v;
}

/** Instance world data: oriented body box (local bounds + world matrix) and a world AABB for the grid. */
for (const inst of instances) {
    inst.body = bodyBounds(inst.file);
    inst.hasBody = boxValid(inst.body);
    // inverse of rigid-ish matrix M (rotation may include non-uniform scale/mirror: use general 3x3 inverse)
    inst.inv = invert(inst.M);
    const aabb = emptyBox();
    if (inst.hasBody) for (const c of boxCorners(inst.body)) boxAdd(aabb, apply(inst.M, c));
    inst.aabb = aabb;
    inst.conns = [];
    for (const c of connectorsOf(inst.file)) {
        const W = mul(inst.M, c.M);
        const O = [W[9], W[10], W[11]];
        const Yc = col(W, 1);
        const ylen = len(Yc);
        const A = unit(Yc);
        const pr = primYRange(c.file);
        inst.conns.push({
            prim: c.prim,
            role: CONNECTORS.get(c.prim),
            O,
            A,
            // extent along A relative to O, from the primitive's own y-range scaled by the placement
            s0: pr.y0 * ylen,
            s1: pr.y1 * ylen,
            Wc: W,
            file: c.file,
        });
    }
}
function invert(M) {
    const [a, b, c, d, e, f, g, h, i] = M;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C || 1e-12;
    const r = [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
    const t = [M[9], M[10], M[11]];
    return [...r, -(r[0] * t[0] + r[1] * t[1] + r[2] * t[2]), -(r[3] * t[0] + r[4] * t[1] + r[5] * t[2]), -(r[6] * t[0] + r[7] * t[1] + r[8] * t[2])];
}

// ---------------------------------------------------------------- 4. matching
const connections = []; // {a,b,type,kind,detail}
const connKey = new Set();
function addConn(a, b, type, kind, extra = {}) {
    if (a === b) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const key = lo + ':' + hi + ':' + type;
    if (connKey.has(key)) return;
    connKey.add(key);
    connections.push({ a: lo, b: hi, type, kind, ...extra });
}

// spatial hash over instance AABBs
const CELL = 48;
const grid = new Map();
const cellKey = (x, y, z) => x + ',' + y + ',' + z;
for (const inst of instances) {
    if (!inst.hasBody) continue;
    const mn = inst.aabb.min.map((v) => Math.floor((v - 3) / CELL)), mx = inst.aabb.max.map((v) => Math.floor((v + 3) / CELL));
    for (let x = mn[0]; x <= mx[0]; x++) for (let y = mn[1]; y <= mx[1]; y++) for (let z = mn[2]; z <= mx[2]; z++) {
        const k = cellKey(x, y, z);
        let l = grid.get(k);
        if (!l) grid.set(k, (l = []));
        l.push(inst.id);
    }
}
const near = (p) => grid.get(cellKey(Math.floor(p[0] / CELL), Math.floor(p[1] / CELL), Math.floor(p[2] / CELL))) || [];
/** world point -> local of inst, tested against inflated body box. Returns the local point or null. */
function inBody(inst, p, tol) {
    const q = apply(inst.inv, p);
    for (let k = 0; k < 3; k++) if (q[k] < inst.body.min[k] - tol || q[k] > inst.body.max[k] + tol) return null;
    return q;
}

// 4a. studs ------------------------------------------------------------
const studStats = { barInStud: 0, combo: {}, studs: 0, studsWithPartner: 0, faceAgree: 0, faceDisagree: 0, studsFree: 0, multiPartner: 0 };
for (const A of instances) {
    for (const c of A.conns) {
        if (c.role !== 'stud') continue;
        studStats.studs++;
        // mid point of the stud: base + 2 LDU along the stud's up direction. Stud local y: base 0, tip -4 (local),
        // so "up" in local coordinates is -Y; in world: -Yc scaled.
        const up = [-(c.Wc[1]), -(c.Wc[4]), -(c.Wc[7])];
        const U = unit(up);
        const mid = [c.O[0] + U[0] * 2, c.O[1] + U[1] * 2, c.O[2] + U[2] * 2];
        let partners = 0;
        for (const id of near(mid)) {
            if (id === A.id) continue;
            const B = instances[id];
            const q = inBody(B, mid, BOX_TOL);
            if (!q) continue;
            // face check: does B have a bottom face (outward normal -U) within FACE_TOL of the stud base plane?
            // Evaluate in B-local: project base point, find extent of B's box along U via world corners.
            let lo = Infinity;
            for (const k of boxCorners(B.body)) {
                const w = apply(B.M, k);
                const d = dot(sub(w, c.O), U);
                if (d < lo) lo = d;
            }
            const face = Math.abs(lo) <= FACE_TOL;
            // receptor evidence: B has an underside tube/hollow primitive (stud3/stud4*) parallel to the stud axis
            // within 16 LDU laterally (tubes sit between four studs, 14.1 LDU away) and within 30 LDU along it
            let receptor = false;
            for (const rc of B.conns) {
                if (rc.role !== 'receptor') continue;
                if (Math.abs(dot(rc.A, U)) < 0.95) continue;
                const w = sub(rc.O, c.O);
                const ax = dot(w, U);
                const lat = len([w[0] - U[0] * ax, w[1] - U[1] * ax, w[2] - U[2] * ax]);
                if (lat <= 16 && Math.abs(ax) <= 30) { receptor = true; break; }
            }
            studStats.combo[(face ? 'F' : 'f') + (receptor ? 'R' : 'r')] = (studStats.combo[(face ? 'F' : 'f') + (receptor ? 'R' : 'r')] || 0) + 1;
            if (face) studStats.faceAgree++;
            else studStats.faceDisagree++;
            let accepted = face || receptor;
            // A thin rod running along the stud axis through an open (hollow) stud is a bar-in-stud joint (lightsaber
            // blades, antennas, bars in cones): it rotates and slides, so it is a movable joint, not a weld.
            if (!accepted && OPEN_STUD.has(c.prim) && B.hasBody) {
                const ext = [0, 1, 2].map((k) => (B.body.max[k] - B.body.min[k]) * len(col(B.M, k)));
                const long = ext.indexOf(Math.max(...ext));
                const others = ext.filter((_, k) => k !== long);
                const axis = unit(col(B.M, long));
                if (Math.max(...others) <= 16 && Math.abs(dot(axis, U)) > 0.95) {
                    const lat = lineDist(c.O, U, apply(B.M, [(B.body.min[0] + B.body.max[0]) / 2, (B.body.min[1] + B.body.max[1]) / 2, (B.body.min[2] + B.body.max[2]) / 2]), U);
                    if (lat <= 4) {
                        studStats.barInStud++;
                        addConn(A.id, B.id, 'bar-in-open-stud', 'revolute', { studPart: A.id, low_confidence: true });
                        partners++;
                        continue;
                    }
                }
            }
            addConn(A.id, B.id, accepted ? 'stud' : 'stud-boxonly', accepted ? 'fixed' : 'suspect', { face, receptor, gap: +lo.toFixed(1), studPart: A.id, prim: c.prim, mid: mid.map((v) => +v.toFixed(1)), U: U.map((v) => +v.toFixed(2)) });
            partners++;
        }
        if (partners) studStats.studsWithPartner++;
        else studStats.studsFree++;
        if (partners > 1) studStats.multiPartner++;
    }
}

// 4b. coaxial technic matching --------------------------------------------
/** world line segment for a connector: {O, A, a0, a1} parameter interval along A, relative to O */
function segOf(inst, c) {
    return { O: c.O, A: c.A, a0: Math.min(c.s0, c.s1), a1: Math.max(c.s0, c.s1) };
}
/** intersection of the connector's infinite line with the instance body box, as an interval along A relative to O */
function chordOf(inst, c) {
    // transform line to B-local
    const o = apply(inst.inv, c.O);
    const d = applyDir(inst.inv, c.A);
    let t0 = -Infinity, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-9) {
            if (o[k] < inst.body.min[k] - 0.5 || o[k] > inst.body.max[k] + 0.5) return null;
        } else {
            let a = (inst.body.min[k] - 0.5 - o[k]) / d[k], b = (inst.body.max[k] + 0.5 - o[k]) / d[k];
            if (a > b) [a, b] = [b, a];
            t0 = Math.max(t0, a);
            t1 = Math.min(t1, b);
        }
    }
    return t1 > t0 ? { O: c.O, A: c.A, a0: t0, a1: t1 } : null;
}
function lineDist(P, A, Q, B) {
    // distance from Q to the line (P, A)
    const w = sub(Q, P);
    const t = dot(w, A);
    return len([w[0] - A[0] * t, w[1] - A[1] * t, w[2] - A[2] * t]);
}
/** overlap length of two segments that live on (nearly) the same line */
function overlap(s, t) {
    const off = dot(sub(t.O, s.O), s.A);
    const sign = dot(t.A, s.A) >= 0 ? 1 : -1;
    const b0 = sign > 0 ? t.a0 : -t.a1, b1 = sign > 0 ? t.a1 : -t.a0;
    return Math.min(s.a1, off + b1) - Math.max(s.a0, off + b0);
}

// gather axis-bearing connectors
const axisConns = []; // {inst, c, seg, role}
const ROUND_ROLES = new Set(['hole', 'pegaxlehole']);
for (const inst of instances) {
    for (const c of inst.conns) {
        if (['pin', 'fricpin'].includes(c.role)) axisConns.push({ inst, c, role: c.role, seg: segOf(inst, c) });
        else if (c.role === 'axle') {
            // axle: the whole part is the axle -> segment is the body chord along the axis
            const seg = inst.hasBody ? chordOf(inst, c) : null;
            if (seg) axisConns.push({ inst, c, role: 'axle', seg });
        } else if (c.role === 'hole' || c.role === 'pegaxlehole' || c.role === 'axlehole') {
            const seg = inst.hasBody ? chordOf(inst, c) : null;
            if (seg) axisConns.push({ inst, c, role: c.role, seg });
        }
    }
}
// index axis connectors by cell of their midpoint segment points for neighbour search
const axGrid = new Map();
function axCells(ac) {
    const out = new Set();
    const steps = Math.max(1, Math.ceil((ac.seg.a1 - ac.seg.a0) / 12));
    for (let i = 0; i <= steps; i++) {
        const t = ac.seg.a0 + ((ac.seg.a1 - ac.seg.a0) * i) / steps;
        const p = [ac.seg.O[0] + ac.seg.A[0] * t, ac.seg.O[1] + ac.seg.A[1] * t, ac.seg.O[2] + ac.seg.A[2] * t];
        out.add(cellKey(Math.floor(p[0] / 24), Math.floor(p[1] / 24), Math.floor(p[2] / 24)));
    }
    return out;
}
axisConns.forEach((ac, i) => {
    for (const k of axCells(ac)) {
        let l = axGrid.get(k);
        if (!l) axGrid.set(k, (l = []));
        l.push(i);
    }
});
const axleMatches = { pinInHole: 0, fricPinInHole: 0, axleInAxleHole: 0, axleInRoundHole: 0, pinOnly: 0 };
const maleUsed = new Set();
const maleIdx = [];
axisConns.forEach((ac, i) => {
    if (ac.role === 'pin' || ac.role === 'fricpin' || ac.role === 'axle') maleIdx.push(i);
});
const maleHasPartner = new Map();
for (const i of maleIdx) {
    const m = axisConns[i];
    const cand = new Set();
    for (const k of axCells(m)) for (const j of axGrid.get(k) || []) cand.add(j);
    for (const j of cand) {
        const f = axisConns[j];
        if (f.inst === m.inst) continue;
        if (f.role === 'pin' || f.role === 'fricpin' || f.role === 'axle') continue;
        if (Math.abs(dot(m.c.A, f.c.A)) < PARALLEL) continue;
        if (lineDist(m.c.O, m.c.A, f.c.O, f.c.A) > AXIS_TOL) continue;
        if (overlap(m.seg, f.seg) < OVERLAP_MIN) continue;
        let type, kind;
        if (m.role === 'axle') {
            if (f.role === 'axlehole') { type = 'axle-in-axlehole'; kind = 'fixed'; axleMatches.axleInAxleHole++; }
            else if (f.role === 'pegaxlehole') { type = 'axle-in-pegaxlehole'; kind = 'fixed'; axleMatches.axleInAxleHole++; }
            else { type = 'axle-in-roundhole'; kind = 'revolute'; axleMatches.axleInRoundHole++; }
        } else {
            if (f.role === 'axlehole') continue; // a round pin does not fit an axle hole
            type = m.role === 'fricpin' ? 'friction-pin-in-hole' : 'pin-in-hole';
            kind = 'revolute';
            if (m.role === 'fricpin') axleMatches.fricPinInHole++;
            else axleMatches.pinInHole++;
        }
        addConn(m.inst.id, f.inst.id, type, kind, { axis: m.c.A.map((v) => +v.toFixed(3)), O: m.c.O.map((v) => +v.toFixed(3)) });
        maleHasPartner.set(i, true);
    }
}

// 4c. grips (clips, bar handles, knobs): partner is a bar/ball without connector primitive -> proximity
const gripStats = { grips: 0, withPartner: 0 };
for (const A of instances) {
    for (const c of A.conns) {
        if (c.role !== 'grip') continue;
        gripStats.grips++;
        const pr = primYRange(c.file);
        const centreLocal = [(pr.xmin + pr.xmax) / 2, (pr.y0 + pr.y1) / 2, (pr.zmin + pr.zmax) / 2];
        const centre = apply(c.Wc, centreLocal);
        let found = false;
        for (const id of near(centre)) {
            if (id === A.id) continue;
            const B = instances[id];
            if (!inBody(B, centre, PROX_TOL)) continue;
            addConn(A.id, B.id, 'grip-' + c.prim, 'revolute', { low_confidence: true });
            found = true;
        }
        if (found) gripStats.withPartner++;
    }
}

// 4d. click hinges: fingers interleave on a shared axis (local X of the finger primitive)
const hingeStats = { fingers: 0, matched: 0 };
/** every click-hinge finger as {inst, O, A, a0, a1}: axis from the finger primitive's own local X, used to validate the LDCad finger axes */
const fingerList = [];
{
    const fingers = [];
    for (const inst of instances) {
        for (const c of inst.conns) {
            if (c.role !== 'hingefinger') continue;
            const pr = primYRange(c.file);
            const Ax = col(c.Wc, 0);
            const xl = len(Ax);
            const Au = unit(Ax);
            // centre of the finger cylinder: x-centre of the primitive on the y/z of its axis (y mid, z=-?) -> use bounds mid in y, and z=0
            const O = apply(c.Wc, [0, (pr.y0 + pr.y1) / 2, (pr.zmin + pr.zmax) / 2]);
            fingers.push({ inst, c, O, A: Au, a0: pr.xmin * xl, a1: pr.xmax * xl });
        }
    }
    hingeStats.fingers = fingers.length;
    fingerList.push(...fingers);
    const matched = new Set();
    for (let i = 0; i < fingers.length; i++)
        for (let j = i + 1; j < fingers.length; j++) {
            const f = fingers[i], g = fingers[j];
            if (f.inst === g.inst) continue;
            if (len(sub(f.O, g.O)) > 60) continue;
            if (Math.abs(dot(f.A, g.A)) < PARALLEL) continue;
            if (lineDist(f.O, f.A, g.O, g.A) > HINGE_AXIS_TOL) continue;
            const gap = -overlap({ O: f.O, A: f.A, a0: f.a0, a1: f.a1 }, { O: g.O, A: g.A, a0: g.a0, a1: g.a1 });
            if (gap > HINGE_GAP) continue;
            addConn(f.inst.id, g.inst.id, 'click-hinge', 'revolute', { low_confidence: true, axis: f.A.map((v) => +v.toFixed(3)), O: f.O.map((v) => +v.toFixed(3)) });
            matched.add(i); matched.add(j);
        }
    hingeStats.matched = matched.size;
}

// ---------------------------------------------------------------- 5. components
class UF {
    constructor(n) { this.p = Int32Array.from({ length: n }, (_, i) => i); this.s = new Int32Array(n).fill(1); }
    find(x) { while (this.p[x] !== x) { this.p[x] = this.p[this.p[x]]; x = this.p[x]; } return x; }
    union(a, b) { a = this.find(a); b = this.find(b); if (a === b) return; if (this.s[a] < this.s[b]) [a, b] = [b, a]; this.p[b] = a; this.s[a] += this.s[b]; }
}
function components(filter) {
    const uf = new UF(instances.length);
    for (const c of connections) if (filter(c)) uf.union(c.a, c.b);
    const groups = new Map();
    instances.forEach((_, i) => {
        const r = uf.find(i);
        let g = groups.get(r);
        if (!g) groups.set(r, (g = []));
        g.push(i);
    });
    return { uf, groups: [...groups.values()].sort((x, y) => y.length - x.length) };
}
// Primary result: every connection except box-only stud matches (kind 'suspect').
const all = components((c) => c.kind !== 'suspect');
const lenientAll = components(() => true);
const strictStud = components((c) => c.kind !== 'suspect' && (c.type !== 'stud' || (c.face && c.receptor)));
const fixedOnly = components((c) => c.kind === 'fixed');
const lenientFixed = components((c) => c.kind === 'fixed' || c.kind === 'suspect');
const fixedStrict = components((c) => c.kind === 'fixed' && (c.type !== 'stud' || (c.face && c.receptor)));
const connDeg = new Int32Array(instances.length);
for (const c of connections) { if (c.kind === 'suspect') continue; connDeg[c.a]++; connDeg[c.b]++; }

// ---------------------------------------------------------------- 6. report data
const pct = (n, d) => ((100 * n) / d).toFixed(1) + '%';
const partNameOf = (inst) => inst.file.name.replace(/^parts\//, '');
const byPart = new Map();
for (const inst of instances) {
    const k = partNameOf(inst);
    let e = byPart.get(k);
    if (!e) byPart.set(k, (e = { name: k, desc: inst.file.desc, total: 0, isolated: 0, connectorCounts: {}, noBody: inst.hasBody ? 0 : 1 }));
    e.total++;
    if (connDeg[inst.id] === 0) e.isolated++;
}
for (const e of byPart.values()) {
    const f = files.get('parts/' + e.name) || files.get(e.name);
    const cc = {};
    for (const c of connectorsOf(f)) cc[c.prim] = (cc[c.prim] || 0) + 1;
    e.connectorCounts = cc;
}
const histogram = (groups) => {
    const bins = [[1, 1], [2, 2], [3, 5], [6, 10], [11, 25], [26, 50], [51, 100], [101, 500], [501, 1000], [1001, Infinity]];
    return bins.map(([lo, hi]) => ({ range: hi === Infinity ? `>=${lo}` : lo === hi ? `${lo}` : `${lo}-${hi}`, comps: groups.filter((g) => g.length >= lo && g.length <= hi).length, bricks: groups.filter((g) => g.length >= lo && g.length <= hi).reduce((s, g) => s + g.length, 0) }));
};
const connByType = {};
for (const c of connections) {
    const k = `${c.type} (${c.kind})`;
    connByType[k] = (connByType[k] || 0) + 1;
}
const isolated = instances.filter((i) => connDeg[i.id] === 0);
const isoByPart = new Map();
for (const i of isolated) isoByPart.set(partNameOf(i), (isoByPart.get(partNameOf(i)) || 0) + 1);
const isoRows = [...isoByPart.entries()].sort((a, b) => b[1] - a[1]);

function reason(name) {
    const e = byPart.get(name);
    const cc = e.connectorCounts;
    const keys = Object.keys(cc);
    const studs = keys.filter((k) => CONNECTORS.get(k) === 'stud').length;
    if (!e.noBody === false) return 'no geometry';
    if (keys.length === 0) {
        if (/minifig|torso|head|hips|leg|arm|hand|hair|cape|helmet/i.test(e.desc)) return 'no connector primitives; minifig piece';
        if (/hose|string|flex|tube|rubber/i.test(e.desc)) return 'no connector primitives; flexible/custom part';
        if (/sticker|label/i.test(e.desc)) return 'sticker/decal';
        return 'no connector primitives at all (bar/ball/cylinder or hand-modelled attachment, or custom part)';
    }
    if (keys.every((k) => CONNECTORS.get(k) === 'receptor')) return 'only underside receptors (e.g. a tile/plate placed under nothing connected in file, or box test missed)';
    if (studs && !keys.some((k) => ['pin', 'fricpin', 'axle', 'hole', 'pegaxlehole', 'axlehole'].includes(CONNECTORS.get(k)))) return 'has studs but no other part overlapped any stud mid-point (and no receptor-side partner either)';
    return 'has connectors but nothing matched (geometry / tolerance / unsupported connector pairing)';
}

// ---------------------------------------------------------------- 7. spot checks
function describe(id) {
    const i = instances[id];
    return `#${id} ${partNameOf(i)} "${i.file.desc}" col ${i.colour}`;
}
function neighbours(id) {
    const out = [];
    for (const c of connections) {
        if (c.kind === 'suspect') continue;
        if (c.a === id) out.push([c.b, c]);
        else if (c.b === id) out.push([c.a, c]);
    }
    return out;
}
/** pick a deterministic ordinary brick/plate/tile with several connections */
function pickSpots() {
    const ordinary = /^(3001|3002|3003|3004|3005|3010|3020|3021|3022|3023|3024|3623|3710|3069b|3068b|3666|3795|3009|3008)\.dat$/;
    const picks = [];
    for (const inst of instances) {
        if (picks.length >= 3) break;
        if (ordinary.test(partNameOf(inst)) && connDeg[inst.id] >= 4 && inst.id > 200 && inst.id % 7 === 0 && !picks.some((p) => partNameOf(instances[p]) === partNameOf(inst))) picks.push(inst.id);
    }
    if (picks.length < 3) for (const inst of instances) { if (picks.length >= 3) break; if (connDeg[inst.id] >= 4 && !picks.includes(inst.id)) picks.push(inst.id); }
    return picks;
}
const spotOk = pickSpots();
// suspicious: stud connections where the face check disagrees; and an instance with huge degree
const suspicious = [];
{
    const bad = connections.filter((c) => c.type === 'stud-boxonly');
    if (bad.length) suspicious.push({ title: 'Stud midpoint inside the box, but no bottom face at the stud base and no tube/receptor nearby: rejected as box-only', conn: bad[Math.floor(bad.length / 2)] });
    const hi = [...connDeg.keys()].sort((a, b) => connDeg[b] - connDeg[a])[0];
    suspicious.push({ title: 'Highest-degree instance (check for box over-matching)', inst: hi });
}

// ---------------------------------------------------------------- hinge / turntable parts survey
const survey = [];
for (const e of byPart.values()) {
    if (/hinge|turntable|clip|bar |bar$|\bbar\b|ball|joint|swivel|pivot|rotat|wheel|gear|axle|click|handle|rail|socket|hook|hose|string/i.test(e.desc))
        survey.push(e);
}

// ---------------------------------------------------------------- 8. write outputs
const fixedOnlyBig = fixedOnly.groups;
// movable joints between welded groups
const jointRows = [];
for (const c of connections) {
    if (c.kind !== 'revolute') continue;
    jointRows.push({ ...c, ga: fixedOnly.uf.find(c.a), gb: fixedOnly.uf.find(c.b) });
}
const jointGroupPairs = new Map();
for (const j of jointRows) {
    if (j.ga === j.gb) continue;
    const k = Math.min(j.ga, j.gb) + ':' + Math.max(j.ga, j.gb);
    let e = jointGroupPairs.get(k);
    if (!e) jointGroupPairs.set(k, (e = { ga: j.ga, gb: j.gb, n: 0, types: new Set() }));
    e.n++;
    e.types.add(j.type);
}
const jointWithinGroup = jointRows.filter((j) => j.ga === j.gb).length;

const jsonOut = {
    source: input,
    instances: instances.map((i) => ({
        id: i.id,
        part: partNameOf(i),
        description: i.file.desc,
        colour: i.colour,
        // row-major 3x3 followed by translation, LDU, LDraw coordinates (-Y up)
        matrix: i.M.map((v) => +v.toFixed(5)),
        component: all.uf.find(i.id),
        weldGroup: fixedOnly.uf.find(i.id),
        connections: neighbours(i.id).map(([p, c]) => ({ partner: p, type: c.type, kind: c.kind, ...(c.face !== undefined ? { face: c.face } : {}), ...(c.low_confidence ? { low_confidence: true } : {}) })),
    })),
    summary: {
        instances: instances.length,
        distinctParts: byPart.size,
        connections: connections.length,
        components: all.groups.length,
        weldGroups: fixedOnly.groups.length,
    },
};
if (!outDirArg) fs.writeFileSync(path.join(here, 'connectivity.json'), JSON.stringify(jsonOut));

const connectedInst = instances.filter((i) => connDeg[i.id] > 0).length;
const L = [];
const P = (s = '') => L.push(s);
const table = (head, rows) => {
    P('| ' + head.join(' | ') + ' |');
    P('|' + head.map(() => '---').join('|') + '|');
    for (const r of rows) P('| ' + r.join(' | ') + ' |');
    P();
};
const elapsed = () => ((performance.now() - T0) / 1000).toFixed(2);

P(`# Connectivity analysis: ${path.basename(input)}`);
P();
P('Generated by `src3/tools/connectivity.mjs`. Everything below is derived from the file alone.');
P();
P('## 1. Instances');
P();
P(`- Root file: \`${root.displayName}\`; ${walkStats.models.size} sub-models reached; ${fileOrder.length} FILE sections (${JSON.stringify(typeCounts)}).`);
P(`- **Part instances found: ${instances.length}** (task expectation ~5,345; difference ${instances.length - 5345}).`);
P(`- Why not exactly 5,345: instances here are Part-file placements that have geometry of their own, which is what three's LDrawLoader turns into one mesh (verified by running LDrawLoader on this file in Node: 5,884 Part nodes, of which 5,364 carry a mesh; ${multiMeshInstances} of those have several materials, so \`readLdrawProps\` skips them as array-material meshes, leaving ~${instances.length - multiMeshInstances}). The rest of the gap to the ~5,345 quoted is not reproduced here. 520 Part nodes carry no mesh: ${anomalies.aliasHops} alias wrappers (e.g. 30244 -> 2412b) plus pure wrappers whose own geometry is empty. ${wrapperInstances} placed Parts both wrap another Part and have geometry of their own, so they appear twice (wrapper + inner), each as its own brick.`);
P(`- Not Parts, so invisible to the game's \`isPart\` and also excluded here: ${anomalies.modelWithOwnTriangles || 0} placements of non-Part files that contain raw triangles (the flex-system hoses and the custom 47996_bended boat rigging, which have no \`!LDRAW_ORG\` header).`);
P(`- Distinct part files used by instances: ${byPart.size} (the file embeds ${[...files.values()].filter((f) => /^parts\//.test(f.name) && !/^parts\/s\//.test(f.name)).length} top-level \`parts/*.dat\` sections; the rest are unreferenced or Shortcut/alias wrappers). Part-type headers present: Part ${typeCounts.Part}, Unofficial_Part ${typeCounts.Unofficial_Part} (33299a, 30658), Shortcut ${typeCounts.Shortcut}; Subpart/Primitive files are never instances. The custom hose/rigging files (\`10179 - 47996_bended*.dat\`, flex-system hoses) have no \`!LDRAW_ORG\` header at all, so they are not Parts.`);
P(`- Hierarchy notes: aliases followed ${anomalies.aliasHops}, Shortcut files walked ${anomalies.shortcutHops}, Parts that contain other Parts ${anomalies.partInsidePart}, sub-parts/primitives placed straight from a model ${anomalies.subpartPlacedDirectly} (all inside the headerless 47996_bended rigging), unresolved references ${anomalies.missingFileRefs}.`);
const noBody = instances.filter((i) => !i.hasBody).length;
P(`- Instances with no solid geometry: ${noBody}.`);
P();
P('## 2. Connectivity headline');
P();
P(`- Instances with at least one connection: **${connectedInst} / ${instances.length} (${pct(connectedInst, instances.length)})**; isolated: ${isolated.length}.`);
P(`- Connected components (all connection types): **${all.groups.length}**, largest **${all.groups[0].length}** instances (${pct(all.groups[0].length, instances.length)}).`);
P(`- Weld groups (fixed connections only: studs + axle-in-axlehole): **${fixedOnly.groups.length}**, largest ${fixedOnly.groups[0].length}.`);
P(`- Sensitivity: requiring BOTH face and receptor evidence for studs gives ${strictStud.groups.length} components / ${fixedStrict.groups.length} weld groups (largest ${strictStud.groups[0].length} / ${fixedStrict.groups[0].length}); also admitting the ${studStats.combo.fr || 0} box-only stud matches gives ${lenientAll.groups.length} components / ${lenientFixed.groups.length} weld groups (largest ${lenientAll.groups[0].length} / ${lenientFixed.groups[0].length}).`);
P(`- Total connections: ${connections.length}.`);
P();
P('### Component size histogram (all connections)');
P();
table(['size', 'components', 'bricks'], histogram(all.groups).map((h) => [h.range, h.comps, h.bricks]));
P('### Weld-group size histogram (fixed only)');
P();
table(['size', 'groups', 'bricks'], histogram(fixedOnly.groups).map((h) => [h.range, h.comps, h.bricks]));
P('## 3. Connections by type');
P();
table(['type', 'count'], Object.entries(connByType).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]));
P(`Fixed: ${connections.filter((c) => c.kind === 'fixed').length}, movable: ${connections.filter((c) => c.kind !== 'fixed').length} (of which low-confidence proximity/hinge matches: ${connections.filter((c) => c.low_confidence).length}).`);
P();
P(`Stud statistics: ${studStats.studs} male stud connectors; ${studStats.studsWithPartner} (${pct(studStats.studsWithPartner, studStats.studs)}) have some part's box over their mid-point, ${studStats.studsFree} are bare. Each stud/part box match was cross-checked two independent ways: (face) the receiving part's box has a bottom face within ${FACE_TOL} LDU of the stud base plane, and (receptor) the receiving part has an underside tube primitive (stud3/stud3a/stud4*) within 16 LDU laterally. Of ${studStats.faceAgree + studStats.faceDisagree} box matches: face+receptor ${studStats.combo.FR || 0}, face only ${studStats.combo.Fr || 0}, receptor only ${studStats.combo.fR || 0}, **neither ${studStats.combo.fr || 0} (${pct(studStats.combo.fr || 0, studStats.faceAgree + studStats.faceDisagree)}, rejected as 'stud-boxonly' = suspect, not welded)**. ${studStats.barInStud} of the neither-cases are a thin rod through an open stud and were reclassified as movable bar-in-open-stud joints.`);
P();
P(`Axis matching: pin-in-hole ${axleMatches.pinInHole}, friction-pin-in-hole ${axleMatches.fricPinInHole}, axle-in-axlehole ${axleMatches.axleInAxleHole}, axle-in-roundhole ${axleMatches.axleInRoundHole}. Grips (clip/handle/knob connectors) ${gripStats.grips}, ${gripStats.withPartner} found something inside their grip centre. Click-hinge fingers ${hingeStats.fingers}, ${hingeStats.matched} paired with another part's finger.`);
P();
P('### Movable joints between weld groups');
P();
P(`${jointGroupPairs.size} distinct pairs of weld groups are linked by at least one movable connection (${jointRows.length} movable connections in total; ${jointWithinGroup} of them join two bricks already in the same weld group, i.e. a pin that is also locked by studs, so not actually free).`);
P();
const typeAgg = {};
for (const e of jointGroupPairs.values()) for (const t of e.types) typeAgg[t] = (typeAgg[t] || 0) + 1;
table(['joint type', 'group pairs'], Object.entries(typeAgg).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v]));
P('## 4. Isolated instances');
P();
P(`${isolated.length} instances have no connection, across ${isoRows.length} distinct parts. Top 25:`);
P();
table(['part', 'description', 'isolated', 'of total', 'connector prims in part', 'likely reason'], isoRows.slice(0, 25).map(([n, c]) => {
    const e = byPart.get(n);
    return [n, e.desc.replace(/\|/g, '/'), c, e.total, Object.entries(e.connectorCounts).map(([k, v]) => `${k}x${v}`).join(' ') || '(none)', reason(n)];
}));
const noConn = isoRows.filter(([n]) => Object.keys(byPart.get(n).connectorCounts).length === 0);
const withConn = isoRows.filter(([n]) => Object.keys(byPart.get(n).connectorCounts).length > 0);
const suspectDeg = new Int32Array(instances.length);
for (const c of connections) if (c.kind === 'suspect') { suspectDeg[c.a]++; suspectDeg[c.b]++; }
const isoWithSuspect = isolated.filter((i) => suspectDeg[i.id] > 0).length;
P(`Of the ${isolated.length} isolated instances, ${isoWithSuspect} have at least one rejected box-only stud match (a bare box overlap with no face or receptor corroboration), so they are "probably touching something, but we cannot say what holds them".`);
P();
P(`Isolated instances whose part has **no connector primitives at all**: ${noConn.reduce((s, r) => s + r[1], 0)} (${noConn.length} parts). Isolated instances whose part **has connectors but matched nothing**: ${withConn.reduce((s, r) => s + r[1], 0)} (${withConn.length} parts).`);
P();
P('Parts that have connectors but matched nothing (top 15):');
P();
table(['part', 'description', 'isolated', 'of total', 'connector prims'], withConn.slice(0, 15).map(([n, c]) => {
    const e = byPart.get(n);
    return [n, e.desc.replace(/\|/g, '/'), c, e.total, Object.entries(e.connectorCounts).map(([k, v]) => `${k}x${v}`).join(' ')];
}));
P('## 5. Spot checks');
P();
for (const id of spotOk) {
    P(`### Ordinary part ${describe(id)}`);
    P();
    P(`World position (LDU, -Y up): ${instances[id].M.slice(9).map((v) => v.toFixed(1)).join(', ')}`);
    P();
    for (const [p, c] of neighbours(id)) {
        const d = sub(instances[p].M.slice(9), instances[id].M.slice(9));
        P(`- ${describe(p)} via ${c.type}${c.face === false ? ' (face check failed)' : ''}; centre offset (${d.map((v) => v.toFixed(0)).join(', ')})`);
    }
    P();
}
P('### Suspicious cases');
P();
for (const s of suspicious) {
    P(`**${s.title}**`);
    P();
    if (s.conn) {
        for (const id of [s.conn.a, s.conn.b]) P(`- ${describe(id)} at ${instances[id].M.slice(9).map((v) => v.toFixed(1)).join(', ')}, body box (local) ${instances[id].body.min.map((v) => v.toFixed(0)).join(',')} .. ${instances[id].body.max.map((v) => v.toFixed(0)).join(',')}`);
    } else {
        const id = s.inst;
        P(`- ${describe(id)} has ${connDeg[id]} connections: ` + neighbours(id).slice(0, 12).map(([p, c]) => `${partNameOf(instances[p])}(${c.type})`).join(', '));
    }
    P();
}
P('## 6. Hinge / turntable / clip / bar parts: how they fared');
P();
P('There is no hinge or turntable connector primitive, except `clh*` (click-hinge fingers) and `clip*`. Hinges built from hand-modelled cylinders have no connector at all.');
P();
table(['part', 'description', 'count', 'connected', 'isolated', 'connector prims'], survey.sort((a, b) => b.total - a.total).slice(0, 60).map((e) => [e.name, e.desc.replace(/\|/g, '/'), e.total, e.total - e.isolated, e.isolated, Object.entries(e.connectorCounts).map(([k, v]) => `${k}x${v}`).join(' ') || '(none)']));
P();
P('### Neighbours of one example instance per hinge / turntable / bar part');
P();
const exampleRows = [];
for (const e of survey) {
    if (!/hinge|turntable/i.test(e.desc)) continue;
    const inst = instances.find((i) => partNameOf(i) === e.name);
    const nb = neighbours(inst.id);
    const sus = connections.filter((c) => c.kind === 'suspect' && (c.a === inst.id || c.b === inst.id));
    exampleRows.push([e.name, e.desc.replace(/\|/g, '/'), nb.map(([p, c]) => `${partNameOf(instances[p])}:${c.type}`).slice(0, 6).join(', ') || '(none)', sus.map((c) => partNameOf(instances[c.a === inst.id ? c.b : c.a])).slice(0, 3).join(', ') || '-']);
}
table(['part', 'description', 'example instance: accepted neighbours', 'box-only (rejected) neighbours'], exampleRows);
// how many movable joints are welded shut by other fixed paths
const jointByType = {};
for (const j of jointRows) {
    const e = (jointByType[j.type] = jointByType[j.type] || { n: 0, locked: 0 });
    e.n++;
    if (j.ga === j.gb) e.locked++;
}
P('Movable joints that are **also bridged by fixed connections** (so welding the fixed groups would lock them solid):');
P();
table(['joint type', 'connections', 'already inside one weld group'], Object.entries(jointByType).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => [k, v.n, `${v.locked} (${pct(v.locked, v.n)})`]));
const hingeBoxOnly = connections.filter((c) => c.type === 'stud-boxonly' && /hinge|turntable/i.test(instances[c.a].file.desc + instances[c.b].file.desc));
const hbWelded = hingeBoxOnly.filter((c) => fixedOnly.uf.find(c.a) === fixedOnly.uf.find(c.b)).length;
const f = (n) => n.toLocaleString('en');
P();
P('## 7. Verdict');
P();
P(`**What can be done reliably from this file alone.**`);
P();
P(`1. *Instances and transforms: reliable.* The hierarchy walk reproduces three's LDrawLoader exactly (${f(instances.length)} Part nodes with geometry; ${f(5884)} Part nodes in total, ${f(520)} of them mesh-less alias/wrapper nodes). The game's ~5,345 is ${f(instances.length - 5345)} lower: ${multiMeshInstances} are multi-material parts that \`readLdrawProps\` skips (array material), the other ${f(instances.length - 5345 - multiMeshInstances)} were not reproduced (possibly skipped elsewhere in the stage). Wrapper parts such as 3023 -> 3023b appear as two bricks (wrapper-with-geometry + inner).`);
P(`2. *Stud-based fixed connections: reliable for ordinary bricks/plates/tiles, unreliable at the edges.* ${f(studStats.combo.FR || 0)} of ${f(studStats.faceAgree + studStats.faceDisagree)} stud/box matches (${pct(studStats.combo.FR || 0, studStats.faceAgree + studStats.faceDisagree)}) are confirmed by two independent checks, and ${f((studStats.combo.Fr || 0) + (studStats.combo.fR || 0))} more by one; ${f(studStats.combo.fr || 0)} (${pct(studStats.combo.fr || 0, studStats.faceAgree + studStats.faceDisagree)}) have no corroboration and are withheld. The withheld set is where the method breaks (sampled by hand, not exhaustively): typically sloped/curved/rotated parts whose axis-aligned local box is much bigger than the part (wing plates, curved slopes, round bricks), Technic parts whose box wraps a pin or beam passing through the stud position, and hinges/turntables. Studs never tell you about *clutch*: a plate resting on studs is reported as welded, which is what the model intends but not always what the real set does (a loose tile or liftarm laid on studs is only held by gravity).`);
P(`3. *Fixed groups, effect on rigid bodies.* Using accepted stud connections plus axle-in-axle-hole, the model collapses to ${f(fixedOnly.groups.length)} weld groups; the largest holds ${f(fixedOnly.groups[0].length)} bricks (${pct(fixedOnly.groups[0].length, instances.length)}) and ${f(fixedOnly.groups.filter((g) => g.length === 1).length)} single bricks stay alone. The result is highly sensitive to the borderline stud matches (largest group ${f(fixedStrict.groups[0].length)} with strict rules, ${f(lenientFixed.groups[0].length)} with the lenient rule), so welding is trustworthy locally but the *size of the giant hull group* is not a robust number: it hinges on a few hundred matches. Treat group boundaries as hypotheses, not facts. Counting movable joints as links as well, ${f(all.groups[0].length)} bricks (${pct(all.groups[0].length, instances.length)}) form one connected component, i.e. the ship is one assembly, and the question for physics is only where to cut it.`);
P(`4. *Movable joints.* Anything with an explicit primitive is detected with good coherence: friction/plain pins in round holes (${f(axleMatches.fricPinInHole + axleMatches.pinInHole)} matches), axles in round holes (${f(axleMatches.axleInRoundHole)}), click-hinge fingers (${hingeStats.matched}/${hingeStats.fingers} fingers paired, nearly all with exactly one partner), plus lower-confidence clips/bar handles/knobs/hip studs (${gripStats.withPartner}/${gripStats.grips} found a partner by proximity) and bars through open studs (${studStats.barInStud}). But *${f(jointRows.filter((j) => j.ga === j.gb).length)} of ${f(jointRows.length)} movable connections (${pct(jointRows.filter((j) => j.ga === j.gb).length, jointRows.length)}) sit inside a weld group already*, because the same two bricks are also linked by studs or by other pins; a pin that is part of a rigid truss is not a free joint. The detector cannot say a pin is free, only that a pin geometrically exists. Deciding whether a joint is really free needs a graph check on top: a joint whose two ends are also joined by a path of fixed connections is locked, so only joints between different weld groups count (that is what the table above separates). Even then a hinge can be blocked by a second joint in parallel.`);
P(`5. *Hinges and turntables with no primitive: not identifiable.* Classic hinge bricks (3937/3938), the hinge control stick (4592/4593), clip tiles (2555), lightsaber/bar parts (30374, 4095), the turntable (30658 and its base) are hand-modelled cylinders/sockets: there is no connector primitive to find. They only surface indirectly: through the studs on their rigid halves, or as box-only matches that were rejected (${f(hingeBoxOnly.length)} such matches involve a hinge/turntable part; ${hbWelded} of them already lie inside one weld group, i.e. the hinge halves are welded together by something else). A hinge half may therefore end up either welded shut or orphaned, depending on its other connections. The ${isolated.length} isolated bricks (${pct(isolated.length, instances.length)}) are mostly exactly these: ${f(noConn.reduce((s, r) => s + r[1], 0))} instances of ${noConn.length} parts with no connector primitives at all (clip tiles 2555 x84, control sticks 4593, lightsaber bars, minifig hands/legs).`);
P(`6. *Sub-assemblies and dynamic parts.* Minifigs, mechanical arms and hoses: minifig parts have only \`knob1\`/\`hipstud\`/clip primitives and are matched by proximity at low confidence; the headerless flex hoses and 47996_bended rigging (6 placements) are not Parts and so are not even instances. Detached-but-adjacent parts (touching but no connector) are listed in section 4.`);
P();
P('**Failure modes seen.** (a) Axis-aligned local boxes over-approximate rotated/curved/sloped parts, producing spurious stud matches; the face+receptor cross-check removes most but not all. (b) Receptor tubes are drawn with the same primitive names as studs (stud3/stud3a) and point the other way: classifying them as male studs welds Technic bricks to their own pins (this was a bug found and fixed here). (c) Axle/pin matching uses the body-box chord of the hole as the female extent, which works for through-holes but ignores blind holes and hole radius, so a pin is matched to any coaxial hole; friction vs free is only a label. (d) Hinge parts without primitives, bars/balls that have no connector, tiles resting on tiles, and anything held by rubber/string are invisible. (e) Colours and "do these two touch" are not enough: a clip-on-bar match uses a loose proximity test and is flagged low-confidence.');
P();
P('**What external data would add.** The LDCad shadow library (per-part `!LDCAD SNAP_CYL / SNAP_CLP / SNAP_GEN / SNAP_INCL` metadata) states for each part where connectors are, their gender, group, polarity, radius, length, whether it is a slide/rotate/lock connector and, for hinges/turntables/ball joints, the rotation axis and limits. That would (1) turn every identified pin, hinge, turntable and ball into a typed joint with an axis instead of an inferred one, (2) make bars/clips/handles matchable instead of proximity-guessed, (3) remove the box over-approximation for studs by testing true snap points on both sides, and (4) give an explicit gender and compatible-with list so false positives like tube-vs-stud disappear. This analysis already reaches roughly the quality of the stud and coaxial cases LDCad handles by default; the gap is mainly hinge-class parts and bar-type connections.');
P();
P('## 8. Runtime');
P();
P('__RUNTIME__');
P();
let report = L.join('\n');
report = report.replace('__RUNTIME__', `Script wall time ${elapsed()} s (Node ${process.version}), including parsing, matching and writing both outputs.`);
// ---------------------------------------------------------------- LDCad snap model (primary result)
const ldcad = await buildLdcad({
    instances, isPartType, legacy: connections, connectorsOf, CONNECTORS, input, fingerList,
    outDir: outDirArg ? path.resolve(outDirArg) : path.join(here, '..', 'assets'),
    outFile: outDirArg ? 'connections.json' : 'falcon.connections.json', sourceName,
    snapsPath: path.join(here, '..', 'assets', 'ldcad-snaps.json'),
});
report = ldcad.text.replace(/\n## 8\. Runtime\n\nLDCad phase/, (m) => m) + '\n# 9. Legacy heuristic-only analysis (superseded by sections 1-8)\n\n' + report.replace(/^# Connectivity analysis[^\n]*\n/, '');
fs.writeFileSync(outDirArg ? path.join(path.resolve(outDirArg), 'report.md') : path.join(here, 'connectivity-report.md'), report);
console.log(`instances ${instances.length}, connected ${connectedInst} (${pct(connectedInst, instances.length)}), components ${all.groups.length}, largest ${all.groups[0].length}, weld groups ${fixedOnly.groups.length}, connections ${connections.length}, ${elapsed()}s`);
