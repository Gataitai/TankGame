/**
 * LDCad snap data: parsing, inheritance through the LDraw part hierarchy, world-space instantiation
 * and pair matching. Used by connectivity.mjs; the data comes from src3/assets/ldcad-snaps.json
 * (extracted by ldcad-snaps.mjs, CC BY-SA 4.0, see LDCAD-SNAPS-LICENSE.txt). Plain Node ESM.
 *
 * Syntax recap (learned from the library and https://www.melkert.net/LDCad/tech/meta):
 *  - Every snap has a frame: `pos` and `ori` (3x3, LDraw type-1 order, columns are the frame's axes).
 *    A shape extends along the frame's NEGATIVE Y axis, so `dir = -column1(ori)`; `center=true` centres it on pos.
 *  - SNAP_CYL: `secs` = triples `shape radius length` stacked along dir. Shapes R round, A axle (cross), S square;
 *    `_L`/`L_` are flexible-radius round extensions. gender M(pen) / F(hole), `caps`, `slide`, `group`, `id`.
 *  - SNAP_CLP: always female, `radius` + `length` of the clip's hole (a bar goes through it).
 *  - SNAP_FGR: hinge fingers: `seq` = widths along dir, alternating gender starting with `genderOfs`.
 *  - SNAP_GEN: generic, matched by `group` + opposite gender; `bounding=sph r` + `placement=free` is a ball joint.
 *  - `grid=[C]nx [C]nz sx sz` (4 values) or `[C]nx [C]ny [C]nz sx sy sz` (6 values) replicates a snap in its own
 *    frame ("the grid follows ori"); `C` centres that axis on pos.
 *  - SNAP_INCL pulls in another shadow file's own snaps through pos/ori/grid. SNAP_CLEAR [id=x] drops inherited and
 *    earlier snaps with that id, no id drops all of them.
 *  - Inheritance: a part inherits the snaps of every sub-file / primitive it references (matrix applied) unless
 *    `scale`/`mirror` policies refuse the transform; its own metas come after and may clear.
 */

// ---------------------------------------------------------------- small math (matrices are 12 numbers [a..i x y z])
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mulS = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => mulS(a, 1 / (len(a) || 1));
const apply = (M, p) => [
    M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[9],
    M[3] * p[0] + M[4] * p[1] + M[5] * p[2] + M[10],
    M[6] * p[0] + M[7] * p[1] + M[8] * p[2] + M[11],
];
/** 3x3 (row-major 9) times 3x3 */
function mul3(A, B) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
    return r;
}
const col3 = (R, j) => [R[j], R[3 + j], R[6 + j]];
const det3 = (R) => R[0] * (R[4] * R[8] - R[5] * R[7]) - R[1] * (R[3] * R[8] - R[5] * R[6]) + R[2] * (R[3] * R[7] - R[4] * R[6]);
const IDENT3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

// ---------------------------------------------------------------- tolerances (LDU)
/** max perpendicular distance between two axes that should be coaxial */
const LAT_TOL = 2.0;
/** two axes are parallel when |dot| exceeds this */
const PARALLEL = 0.985;
/** minimum compatible overlap along the axis for a cylinder pair to count as engaged */
const MIN_ENGAGE = 1.5;
/** a clip only has to grip a bar over this much of its length */
const MIN_CLIP_GRIP = 2.0;
/** a male radius may exceed a round female's by this much (pins have collars / flex) ... */
const R_OVER = 0.7;
/** ... and fall short of it by this much (a pin in a counter-bored beam hole) */
const R_UNDER = 2.6;
/** snap centres of ball / generic joints must agree this closely */
const GEN_TOL = 2.5;
/** two revolute axes are the same joint when parallel and this close */
const MERGE_LAT = 2.5;
const MERGE_DOT = 0.995;
/** finger interval overlap rules */
const FGR_MIN_OPPOSITE = 2.0;
const FGR_MAX_SAME_RATIO = 0.35;

// ---------------------------------------------------------------- parse
const normName = (s) => s.trim().toLowerCase().replace(/\\/g, '/').replace(/^p\/(48|8)\//, 'p/');
const nums = (s) => s.trim().split(/\s+/).map(Number);

/** `SNAP_CYL [a=b] [c=d e]` -> { type:'CYL', p:{a:'b', c:'d e'} } */
export function parseMeta(line) {
    const m = line.match(/^SNAP_(\w+)/);
    if (!m) return null;
    const p = {};
    for (const x of line.matchAll(/\[(\w+)=([^\]]*)\]/g)) p[x[1].toLowerCase()] = x[2].trim();
    return { type: m[1], p };
}

/** grid string -> list of offsets in the snap frame */
export function gridOffsets(str) {
    if (!str) return [[0, 0, 0]];
    const tok = str.trim().split(/\s+/);
    const counts = [], centred = [];
    const values = [];
    for (let i = 0; i < tok.length; i++) {
        if (tok[i] === 'C') { centred.push(values.length); continue; }
        values.push(+tok[i]);
    }
    // 4 values: nx nz sx sz ; 6 values: nx ny nz sx sy sz
    let n, s, cen;
    if (values.length === 4) { n = [values[0], 1, values[1]]; s = [values[2], 0, values[3]]; cen = (k) => centred.includes(k === 0 ? 0 : k === 2 ? 1 : -1); }
    else if (values.length === 6) { n = values.slice(0, 3); s = values.slice(3); cen = (k) => centred.includes(k); }
    else return [[0, 0, 0]];
    const axisVals = [0, 1, 2].map((k) => {
        const c = Math.max(1, Math.round(n[k]));
        const o = cen(k) ? -((c - 1) * s[k]) / 2 : 0;
        return Array.from({ length: c }, (_, i) => o + i * s[k]);
    });
    const out = [];
    for (const x of axisVals[0]) for (const y of axisVals[1]) for (const z of axisVals[2]) out.push([x, y, z]);
    return out;
}

function parseSecs(str) {
    const t = str.trim().split(/\s+/);
    const out = [];
    for (let i = 0; i + 2 < t.length; i += 3) {
        const raw = t[i];
        out.push({ s: raw === 'A' || raw === 'S' ? raw : 'R', r: +t[i + 1], l: +t[i + 2], flex: raw.includes('_') });
    }
    return out;
}

/** local snap from one meta (no grid expansion yet): frame = pos/ori */
function snapFromMeta(meta) {
    const { type, p } = meta;
    const s = {
        k: type, id: (p.id || '').toLowerCase(), group: p.group || '',
        pos: p.pos ? nums(p.pos) : [0, 0, 0], ori: p.ori ? nums(p.ori) : IDENT3.slice(),
        center: p.center === 'true', slide: p.slide === 'true',
        scale: (p.scale || 'none').toLowerCase(), mirror: (p.mirror || (type === 'CYL' ? 'cor' : 'none')).toLowerCase(),
    };
    if (type === 'CYL') {
        s.gender = (p.gender || 'M').toUpperCase();
        s.caps = p.caps || 'one';
        s.secs = parseSecs(p.secs || 'R 6 4');
    } else if (type === 'CLP') {
        s.gender = 'F';
        s.secs = [{ s: 'R', r: p.radius ? +p.radius : 4, l: p.length ? +p.length : 8, flex: false }];
        s.caps = 'none';
    } else if (type === 'FGR') {
        s.seq = nums(p.seq || '0');
        s.genderOfs = (p.genderofs || 'M').toUpperCase();
        s.radius = p.radius ? +p.radius : 4;
        // fingers are centred on pos unless the file says otherwise (verified against the Falcon, see report)
        s.center = p.center ? p.center === 'true' : FGR_CENTRED;
    } else if (type === 'GEN') {
        s.gender = (p.gender || 'M').toUpperCase();
        const b = (p.bounding || 'pnt').trim().split(/\s+/);
        s.bounding = { shape: b[0], v: b.slice(1).map(Number) };
        s.placement = p.placement || '';
        s.match = p.match || '';
    } else if (type === 'SPH') {
        s.k = 'GEN';
        s.gender = (p.gender || 'M').toUpperCase();
        s.bounding = { shape: 'sph', v: [p.radius ? +p.radius : 8] };
        s.placement = 'free';
        s.match = '';
    } else return null;
    return s;
}
export let FGR_CENTRED = process.env.LDCAD_FGR_CENTER !== '0';
export const setFgrCentred = (v) => { FGR_CENTRED = v; };

/** replicate over a grid: offsets are in the snap's own frame */
function expandGrid(s, gridStr) {
    const offs = gridOffsets(gridStr);
    if (offs.length === 1 && !offs[0][0] && !offs[0][1] && !offs[0][2]) return [s];
    return offs.map((o) => {
        const d = [dot(o, [s.ori[0], s.ori[1], s.ori[2]]), dot(o, [s.ori[3], s.ori[4], s.ori[5]]), dot(o, [s.ori[6], s.ori[7], s.ori[8]])];
        // offset in frame coords -> parent coords is ori * o
        const w = [s.ori[0] * o[0] + s.ori[1] * o[1] + s.ori[2] * o[2], s.ori[3] * o[0] + s.ori[4] * o[1] + s.ori[5] * o[2], s.ori[6] * o[0] + s.ori[7] * o[1] + s.ori[8] * o[2]];
        void d;
        return { ...s, pos: add(s.pos, w) };
    });
}

// ---------------------------------------------------------------- inheritance
/**
 * Transform a local snap by a 12-matrix (child file -> parent frame), honouring scale / mirror policy.
 * Returns null when the policy says the snap is not inherited.
 */
function transformSnap(s, M, stats, recover = false) {
    const R = [M[0], M[1], M[2], M[3], M[4], M[5], M[6], M[7], M[8]];
    const ori2 = mul3(R, s.ori);
    const c0 = len(col3(ori2, 0)), c1 = len(col3(ori2, 1)), c2 = len(col3(ori2, 2));
    const sY = c1, sR = (c0 + c2) / 2;
    const near1 = (v) => Math.abs(v - 1) < 0.02;
    const uniformR = Math.abs(c0 - c2) < 0.02 * Math.max(c0, c2);
    let ok;
    switch (s.scale) {
        case 'yonly': ok = near1(sR) && uniformR; break; // length may scale, radius must not
        case 'ronly': ok = near1(sY); break;
        case 'yandr': ok = uniformR; break;
        default: ok = near1(sY) && near1(sR) && uniformR;
    }
    if (!ok) { if (stats) stats.droppedScale++; return null; }
    const ori = [...ori2];
    let recovered = false;
    if (det3(ori2) < 0 && s.mirror === 'none') {
        // The library says this snap cannot be mirrored (its shape is chiral: a hinge finger, a keyed clip). Inside a
        // part that is right: the mirrored sub-file really is a different shape. But an INSTANCE with a negative
        // determinant is how old LDraw models build the left half of a symmetric pair (a "left arm" is a mirrored 3818),
        // and the real part is physically the same, so its connector exists at the mirrored position. We place it
        // there with a right-handed frame: negating the frame's X column flips the handedness and keeps the extension
        // axis (column 1) untouched. The cylinder / clip shapes are rotationally symmetric about that axis, so nothing
        // else about them changes.
        // Old two/three-finger hinge primitives use a reflected subfile
        // transform. Their symmetric alternating fingers are unchanged.
        const symmetric = s.k === 'FGR' && s.center && s.seq.length % 2 === 1 &&
            s.seq.every((width, j) => width === s.seq[s.seq.length - 1 - j]);
        if (!recover && !symmetric) { if (stats) stats.droppedMirror++; return null; }
        for (let r = 0; r < 3; r++) ori[r * 3] = -ori[r * 3];
        recovered = true;
    }
    const n = { ...s, pos: apply(M, s.pos), rec: recovered };
    // normalise the frame axes (scale folded into radius / length)
    for (let j = 0; j < 3; j++) {
        const c = [ori[j], ori[3 + j], ori[6 + j]];
        const l = len(c) || 1;
        ori[j] = c[0] / l; ori[3 + j] = c[1] / l; ori[6 + j] = c[2] / l;
    }
    n.ori = ori;
    if (s.secs && (sY !== 1 || sR !== 1)) n.secs = s.secs.map((x) => ({ ...x, r: x.r * sR, l: x.l * sY }));
    if (s.seq && sY !== 1) n.seq = s.seq.map((x) => x * sY);
    if (s.radius !== undefined && sR !== 1) n.radius = s.radius * sR;
    if (s.bounding && sR !== 1) n.bounding = { shape: s.bounding.shape, v: s.bounding.v.map((v) => v * sR) };
    return n;
}

/** matrix 12 from a snap's pos/ori (for INCL) */
const frameMatrix = (pos, ori) => [...ori, ...pos];
const mul12 = (P, c) => {
    const r = new Array(12);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) r[i * 3 + j] = P[i * 3] * c[j] + P[i * 3 + 1] * c[3 + j] + P[i * 3 + 2] * c[6 + j];
        r[9 + i] = P[i * 3] * c[9] + P[i * 3 + 1] * c[10] + P[i * 3 + 2] * c[11] + P[9 + i];
    }
    return r;
};
const IDENT12 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/**
 * Builds a resolver over the extracted asset.
 * @param asset  parsed ldcad-snaps.json
 * @param getFileInfo (fileName) => { refs:[{M, file}], isPart } for the model's own LDraw files
 */
export function createResolver(asset, isPartFile) {
    const stats = { droppedScale: 0, droppedMirror: 0, filesWithOwn: 0 };
    const own = new Map(); // shadow path -> parsed metas (cached)
    function ownMetas(path) {
        let v = own.get(path);
        if (!v) {
            v = (asset.files[path] || []).map((l) => ({ meta: parseMeta(l), line: l })).filter((x) => x.meta);
            own.set(path, v);
        }
        return v;
    }
    /** own metas of a shadow file expanded to snaps in that file's frame (INCL/CLEAR skipped: INCL is non-recursive) */
    function ownSnaps(path) {
        const out = [];
        for (const { meta } of ownMetas(path)) {
            const s = snapFromMeta(meta);
            if (s) out.push(...expandGrid(s, meta.p.grid));
        }
        return out;
    }
    const memo = new Map();
    /** snaps of a model file in ITS local frame, inherited + own */
    function resolve(f) {
        if (memo.has(f)) return memo.get(f);
        const out = [];
        memo.set(f, out);
        const insidePart = isPartFile(f);
        for (const r of f.refs) {
            const g = r.file;
            if (!g) continue;
            if (insidePart && isPartFile(g)) continue; // an inner Part is its own instance
            for (const s of resolve(g)) {
                const t = transformSnap(s, r.M, stats);
                if (t) out.push(t);
            }
        }
        const path = normName(f.name);
        const metas = ownMetas(path);
        if (metas.length) stats.filesWithOwn++;
        for (const { meta } of metas) {
            if (meta.type === 'CLEAR') {
                const id = (meta.p.id || '').toLowerCase();
                if (!id) out.length = 0;
                else for (let i = out.length - 1; i >= 0; i--) if (out[i].id === id) out.splice(i, 1);
            } else if (meta.type === 'INCL') {
                const target = meta.p.resolved;
                if (!target) continue;
                const frame = snapFromMeta({ type: 'GEN', p: { pos: meta.p.pos, ori: meta.p.ori } });
                for (const gp of expandGrid(frame, meta.p.grid)) {
                    const T = frameMatrix(gp.pos, gp.ori);
                    for (const s of ownSnaps(target)) {
                        // INCL has no scale policy of its own; the included snap's policy applies to the include matrix
                        const t = transformSnap(s, T, stats);
                        if (t) out.push(t);
                    }
                }
            } else {
                const s = snapFromMeta(meta);
                if (s) out.push(...expandGrid(s, meta.p.grid));
            }
        }
        return out;
    }
    return { resolve, stats };
}

// ---------------------------------------------------------------- world snaps
/**
 * Instantiates a part's local snaps in world space.
 * Returns records with a start point P, extension direction D and section / finger intervals along D.
 */
export function instantiate(localSnaps, M, instId) {
    const out = [];
    for (const s0 of localSnaps) {
        const s = transformSnap(s0, M, null, true);
        if (!s) continue;
        const D = unit(mulS(col3(s.ori, 1), -1));
        const w = { inst: instId, k: s.k, gender: s.gender, group: s.group, id: s.id, slide: s.slide, caps: s.caps, D, P: s.pos, local: s0, rec: !!s.rec };
        if (s.secs) {
            let t = 0;
            w.secs = s.secs.map((x) => { const a = { shape: x.s, r: x.r, t0: t, t1: t + x.l }; t += x.l; return a; });
            w.total = t;
            if (s.center) { const sh = -t / 2; for (const x of w.secs) { x.t0 += sh; x.t1 += sh; } }
        } else if (s.k === 'FGR') {
            let t = 0;
            const total = s.seq.reduce((a, b) => a + b, 0);
            const base = s.center ? -total / 2 : 0;
            w.fingers = s.seq.map((l, i) => {
                const g = (i % 2 === 0) === (s.genderOfs === 'M') ? 'M' : 'F';
                const f = { g, t0: base + t, t1: base + t + l };
                t += l;
                return f;
            });
            w.total = total;
            w.radius = s.radius;
        } else if (s.k === 'GEN') {
            w.bounding = s.bounding; w.placement = s.placement; w.match = s.match;
            w.total = 0;
        }
        out.push(w);
    }
    return out;
}

// ---------------------------------------------------------------- matching
/** distance of point Q from the line (P, A) */
function lineDist(P, A, Q) {
    const w = sub(Q, P);
    const t = dot(w, A);
    return len(sub(w, mulS(A, t)));
}
/** a snap's interval [t0,t1] (along its own D) as coordinates along U with origin O */
function toU(sn, t0, t1, O, U) {
    const base = dot(sub(sn.P, O), U), k = dot(sn.D, U);
    const a = base + k * t0, b = base + k * t1;
    return a < b ? [a, b] : [b, a];
}
const sliceLen = (a, b) => Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));

/** compatibility class of a male section in a female section, or null */
function fit(ms, mr, fs, fr) {
    if (ms === 'R' && fs === 'R') return mr <= fr + R_OVER && mr >= fr - R_UNDER ? 'RR' : null;
    if (ms === 'R' && fs === 'S') return Math.abs(mr - fr) <= 1.2 ? 'RS' : null;
    if (ms === 'S' && fs === 'S') return Math.abs(mr - fr) <= 1.0 ? 'SS' : null;
    if (ms === 'A' && fs === 'A') return Math.abs(mr - fr) <= 1.0 ? 'AA' : null;
    if (ms === 'A' && fs === 'R') return fr >= mr - 0.8 && fr <= mr + R_UNDER ? 'AR' : null;
    return null;
}
const FIXED_CLASSES = new Set(['RS', 'SS', 'AA']);

/**
 * a stud: a short round peg of ordinary stud size. Collars wider than STUD_SKIRT (the 1x1 round plate's stud sits in a
 * R 10 skirt, `R 10 3  R 6 4`) are not part of the peg, so that a round stud is still a stud; an OPEN stud that is
 * modelled as two stacked round sections counts as well. A pin is never a stud: it is much longer (a Technic pin
 * is `R 6 16`) and an axle is not round.
 */
const STUD_SKIRT = 8.5;
export const isStudLike = (m) => {
    // a snap with a `group` is a purpose-built connection with its own mate (the turntable pin `turnTablePin`, a magnet's
    // fingers...), however short and round it is: ordinary studs carry no group. Without this the turntable's pin
    // (R 4 / _L 4.5, 4 long) was taken for a stud and the two turntable halves were welded.
    if (!m.secs || m.group) return false;
    const core = m.secs.filter((x) => x.r <= STUD_SKIRT);
    return core.length >= 1 && core.every((x) => x.shape === 'R' && x.r >= 3.5) && core.reduce((t, x) => t + (x.t1 - x.t0), 0) <= 5.5;
};

/** male cylinder (or clip's male counterpart) against a female cylinder / clip. Returns a match or null. */
function matchCyl(m, f) {
    if (m.group !== f.group) return null;
    if (Math.abs(dot(m.D, f.D)) < PARALLEL) return null;
    if (lineDist(f.P, f.D, m.P) > LAT_TOL) return null;
    const U = f.D, O = f.P;
    let compat = 0, bad = 0;
    const classLen = {};
    let guide;
    let lo = Infinity, hi = -Infinity;
    for (const ms of m.secs) {
        const mi = toU(m, ms.t0, ms.t1, O, U);
        for (const fs of f.secs) {
            const fi = toU(f, fs.t0, fs.t1, O, U);
            const ov = sliceLen(mi, fi);
            if (ov <= 0.05) continue;
            const c = fit(ms.shape, ms.r, fs.shape, fs.r);
            if (c) {
                // Relative travel of the round hole along U while it still covers
                // at least four LDU of this cross axle.
                if (c === 'AR' && ov >= 4) guide = [mi[0] + 4 - fi[1], mi[1] - 4 - fi[0]];
                compat += ov;
                classLen[c] = (classLen[c] || 0) + ov;
                lo = Math.min(lo, Math.max(mi[0], fi[0]));
                hi = Math.max(hi, Math.min(mi[1], fi[1]));
            } else bad += ov;
        }
    }
    const need = f.k === 'CLP' ? MIN_CLIP_GRIP : MIN_ENGAGE;
    if (compat < need || bad > 0.5 * compat) return null;
    const mid = (lo + hi) / 2;
    // The anchor lies on the MALE's axis line (the pin / axle / bar is what turns), at the middle of the engaged
    // stretch. Using the male line for every joint of a chain makes a pin through three holes exactly collinear,
    // so the consistency check below does not mistake a straight pin for three different axes. (It used to be
    // halfway between the two axes, which put the pivot of a clip up to 1 LDU beside its bar.)
    const lat = sub(m.P, add(O, mulS(U, dot(sub(m.P, O), U))));
    const anchor = add(add(O, mulS(U, mid)), lat);
    // a clip turns about the BAR: take the bar's own direction (parallel to the clip hole within PARALLEL), not the clip's
    const axis = f.k === 'CLP' ? (dot(m.D, U) >= 0 ? m.D : mulS(m.D, -1)) : U;
    return { classLen, compat, anchor, axis, guide };
}

function matchFingers(a, b) {
    if (a.group !== b.group) return null;
    if (Math.abs(dot(a.D, b.D)) < PARALLEL) return null;
    // Older MPDs sometimes approximate the pivot of the classic brick hinge.
    // Keep the wider tolerance exclusive to complementary fingers of this family.
    if (lineDist(b.P, b.D, a.P) > (a.group === 'hgBrC' ? 6 : LAT_TOL + 0.5)) return null;
    const U = b.D, O = b.P;
    let opp = 0, same = 0, lo = Infinity, hi = -Infinity;
    for (const fa of a.fingers) {
        const ia = toU(a, fa.t0, fa.t1, O, U);
        for (const fb of b.fingers) {
            const ov = sliceLen(ia, toU(b, fb.t0, fb.t1, O, U));
            if (ov <= 0.05) continue;
            if (fa.g !== fb.g) {
                opp += ov;
                const ib = toU(b, fb.t0, fb.t1, O, U);
                lo = Math.min(lo, Math.max(ia[0], ib[0]));
                hi = Math.max(hi, Math.min(ia[1], ib[1]));
            } else same += ov;
        }
    }
    if (opp < FGR_MIN_OPPOSITE || same > FGR_MAX_SAME_RATIO * opp) return null;
    return { compat: opp, anchor: add(O, mulS(U, (lo + hi) / 2)), axis: U };
}

/**
 * Finds every engaged snap pair among all instances' world snaps.
 * @returns { pairs: [{a,b,kind,anchor,axis,slide,stud,detail}] }  (one record per snap pair; deduplicated later)
 */
export function matchAll(worldSnaps) {
    const CELL = 24;
    const key = (x, y, z) => x + ',' + y + ',' + z;
    const cellOf = (p) => [Math.floor(p[0] / CELL), Math.floor(p[1] / CELL), Math.floor(p[2] / CELL)];
    /** sample points along a snap's axis */
    const samples = (sn) => {
        const out = [];
        const t0 = sn.secs ? Math.min(...sn.secs.map((s) => s.t0)) : sn.fingers ? Math.min(...sn.fingers.map((s) => s.t0)) : 0;
        const t1 = sn.secs ? Math.max(...sn.secs.map((s) => s.t1)) : sn.fingers ? Math.max(...sn.fingers.map((s) => s.t1)) : 0;
        const n = Math.max(1, Math.ceil((t1 - t0) / 10));
        for (let i = 0; i <= n; i++) out.push(add(sn.P, mulS(sn.D, t0 + ((t1 - t0) * i) / n)));
        return out;
    };
    const index = (list) => {
        const g = new Map();
        for (const sn of list) {
            const seen = new Set();
            for (const p of samples(sn)) {
                const c = cellOf(p);
                const k = key(c[0], c[1], c[2]);
                if (seen.has(k)) continue;
                seen.add(k);
                let l = g.get(k);
                if (!l) g.set(k, (l = []));
                l.push(sn);
            }
        }
        return g;
    };
    const near = (g, sn) => {
        const out = new Set();
        for (const p of samples(sn)) {
            const c = cellOf(p);
            for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
                const l = g.get(key(c[0] + x, c[1] + y, c[2] + z));
                if (l) for (const q of l) out.add(q);
            }
        }
        return out;
    };
    const pairs = [];
    const males = worldSnaps.filter((s) => s.k === 'CYL' && s.gender === 'M');
    const females = worldSnaps.filter((s) => (s.k === 'CYL' && s.gender === 'F') || s.k === 'CLP');
    const fgrs = worldSnaps.filter((s) => s.k === 'FGR');
    const gens = worldSnaps.filter((s) => s.k === 'GEN');
    const fIdx = index(females);
    const stats = { cyl: 0, clip: 0, fgr: 0, gen: 0 };
    for (const m of males) {
        const stud = isStudLike(m);
        for (const f of near(fIdx, m)) {
            if (f.inst === m.inst) continue;
            const r = matchCyl(m, f);
            if (!r) continue;
            let kind, studPair = false;
            if (f.k === 'CLP') {
                // clip on bar: revolute, axially captured by the clip; a clip around a stud-sized male is just a grip
                kind = stud ? 'fixed' : 'revolute';
                studPair = stud;
                stats.clip++;
            } else {
                const fixedLen = Object.entries(r.classLen).filter(([c]) => FIXED_CLASSES.has(c)).reduce((s, [, v]) => s + v, 0);
                const anyFixed = fixedLen >= MIN_ENGAGE * 0.99;
                const studLikePair = stud && (r.classLen.RS || r.classLen.RR);
                if (anyFixed || studLikePair) { kind = 'fixed'; studPair = !!studLikePair && Object.keys(r.classLen).every((c) => c === 'RR' || c === 'RS'); }
                // Only an AXLE in a round hole may slide (cylindrical, and joint-limits.mjs turns it back into a revolute if it has no
                // room to). A pin, friction or not, half or long, never slides out of its hole: revolute only.
                else kind = (m.slide || f.slide) && r.guide ? 'cylindrical' : 'revolute';
                stats.cyl++;
            }
            pairs.push({ a: m.inst, b: f.inst, kind, guide: r.guide, anchor: r.anchor, axis: r.axis, stud: studPair, maleStud: stud, rec: !!(m.rec || f.rec), via: f.k === 'CLP' ? 'clip' : 'cyl', classes: Object.keys(r.classLen).join('+'), snapM: m, snapF: f });
        }
    }
    const gIdx = index(fgrs);
    const done = new Set();
    for (const a of fgrs) {
        for (const b of near(gIdx, a)) {
            if (a === b || a.inst === b.inst) continue;
            const kk = [a, b].sort((x, y) => (x.P[0] - y.P[0]) || (x.P[1] - y.P[1]) || (x.P[2] - y.P[2]));
            const dk = a.inst + ':' + b.inst + ':' + a.P.join() + ':' + b.P.join();
            if (done.has(dk) || done.has(b.inst + ':' + a.inst + ':' + b.P.join() + ':' + a.P.join())) continue;
            done.add(dk);
            void kk;
            const r = matchFingers(a, b);
            if (!r) continue;
            stats.fgr++;
            pairs.push({ a: a.inst, b: b.inst, kind: 'revolute', anchor: r.anchor, axis: r.axis, via: 'fingers', classes: 'fgr', rec: !!(a.rec || b.rec) });
        }
    }
    // generic: group + opposite gender + coincident centres
    const gensG = new Map();
    // An UNGROUPED free sphere is still a ball or a socket: the towball parts (2736, 6572, 6628), the wheel spindle 32495 and the
    // suspension arm / ball-socket parts (32195, 32293, 2739...) carry `SNAP_GEN [bounding=sph 8] [placement=free]` with no `group`.
    // Left unmatched they never met, so a Ferrari's spindles hung on nothing. Other ungrouped generics (boxes) stay unmatched.
    const isFreeBall = (g) => g.bounding.shape === 'sph' && g.placement === 'free';
    for (const g of gens) if (g.group || isFreeBall(g)) { const key = g.group || '(ball)'; let l = gensG.get(key); if (!l) gensG.set(key, (l = [])); l.push(g); }
    for (const list of gensG.values()) {
        const ms = list.filter((g) => g.gender === 'M'), fs = list.filter((g) => g.gender === 'F');
        if (!ms.length || !fs.length) continue;
        const idx = new Map();
        for (const f of fs) { const c = cellOf(f.P); const k = key(c[0], c[1], c[2]); let l = idx.get(k); if (!l) idx.set(k, (l = [])); l.push(f); }
        for (const m of ms) {
            const c = cellOf(m.P);
            for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++)
                for (const f of idx.get(key(c[0] + x, c[1] + y, c[2] + z)) || []) {
                    if (f.inst === m.inst || len(sub(f.P, m.P)) > GEN_TOL) continue;
                    if (m.bounding.shape === 'sph' && f.bounding.shape === 'sph' && (m.match === 'size' || f.match === 'size') && Math.abs(m.bounding.v[0] - f.bounding.v[0]) > 0.7) continue;
                    const ball = m.bounding.shape === 'sph' && (m.placement === 'free' || f.placement === 'free');
                    stats.gen++;
                    pairs.push({ a: m.inst, b: f.inst, kind: ball ? 'spherical' : 'fixed', anchor: m.P, axis: m.D, via: 'gen', classes: 'gen:' + m.group, rec: !!(m.rec || f.rec) });
                }
        }
    }
    return { pairs, stats };
}

/**
 * Collapses snap pairs into connections: one fixed connection per instance pair, one movable connection per
 * distinct (kind, axis line) per pair.
 */
export function dedupe(pairs) {
    const byPair = new Map();
    for (const p of pairs) {
        const a = Math.min(p.a, p.b), b = Math.max(p.a, p.b);
        const k = a + ':' + b;
        let l = byPair.get(k);
        if (!l) byPair.set(k, (l = []));
        l.push(p);
    }
    const out = [];
    for (const [k, list] of byPair) {
        const [a, b] = k.split(':').map(Number);
        const fixed = list.filter((p) => p.kind === 'fixed');
        if (fixed.length) {
            const c = fixed.reduce((s, p) => add(s, p.anchor), [0, 0, 0]);
            out.push({ a, b, kind: 'fixed', anchor: mulS(c, 1 / fixed.length), axis: fixed[0].axis, source: 'ldcad', snapPairs: fixed.length, studPairs: fixed.filter((p) => p.stud).length, recOnly: fixed.every((p) => p.rec), via: [...new Set(fixed.map((p) => p.via))].join('+'), classes: [...new Set(fixed.map((p) => p.classes))].join(',') });
        }
        const mov = [];
        for (const p of list) {
            if (p.kind === 'fixed') continue;
            let hit = mov.find((q) => q.kind === p.kind && Math.abs(dot(q.axis, p.axis)) >= MERGE_DOT && lineDist(q.anchor, q.axis, p.anchor) <= MERGE_LAT);
            if (!hit) {
                hit = { a, b, kind: p.kind, anchor: p.anchor, axis: p.axis, source: 'ldcad', snapPairs: 0, studPairs: 0, via: p.via, classes: p.classes, _sum: [0, 0, 0], _n: 0, recOnly: true, maleStudAll: true, clipAll: true };
                mov.push(hit);
            }
            if (p.kind === 'cylindrical' && p.guide) {
                const flip = (a !== p.a) !== (dot(hit.axis, p.axis) < 0);
                const [lo, hi] = flip ? [-p.guide[1], -p.guide[0]] : p.guide;
                hit.guide = [Math.max(hit.guide?.[0] ?? -Infinity, lo), Math.min(hit.guide?.[1] ?? Infinity, hi)];
            }
            hit.snapPairs++;
            hit.recOnly = hit.recOnly && !!p.rec;
            hit.maleStudAll = hit.maleStudAll && !!p.maleStud;
            hit.clipAll = hit.clipAll && p.via === 'clip';
            hit._sum = add(hit._sum, p.anchor);
            hit._n++;
        }
        // a cylindrical joint stays cylindrical when any merged pair slides: kinds differ only by flag, keep the more general
        for (const h of mov) { h.anchor = mulS(h._sum, 1 / h._n); delete h._sum; delete h._n; out.push(h); }
    }
    return out;
}
