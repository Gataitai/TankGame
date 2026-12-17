/**
 * Gear / mechanism detection and meshing (offline import pipeline).
 *
 * Everything is derived from the part DESCRIPTION ("Technic Gear 24 Tooth Crown", "Technic Worm Gear 2L", "Technic
 * Steering Rack", "Technic Turntable 28 Tooth Top", "Differential with Gear 16 Tooth and 24 Tooth") plus the part's body box
 * and, for compound parts, its tooth primitives (p/toothNN.dat). No model-specific cases: a new Technic set only needs
 * its parts to follow the same description conventions. Part numbers are used in ONE table (RING_TEETH) for the
 * turntables whose description does not carry a tooth count.
 *
 * Classes (`kind`):
 *   spur    "Gear N Tooth"                       pitch radius 1.25 LDU per tooth (8T = 10 LDU, 24T = 30 LDU)
 *   dbevel  "Gear N Tooth Double Bevel"          meshes as a spur on parallel axes AND as a bevel at 90 degrees
 *   bevel   "Gear N Tooth Bevel", "Differential with One Gear 28 Tooth Bevel"   90 degree bevel, apex on the crossing of the axes
 *   crown   "Gear N Tooth Crown", "Crown Wheel N Tooth" (also the 28T crown wheel of a differential casing)
 *   worm    "Worm Gear"                          one start, right-handed (measured on 4716: lead 8 LDU, helix turns with +z);
 *                                                pitch radius = outer radius - 2.5 (4716: 12.5 -> 10 LDU)
 *   knob    "Gear 4 Knob"                        crossed axes like a bevel pair, APPROXIMATE
 *   ring    "Turntable N Tooth Top" and class-table turntables  external teeth on the top half; behaves as a big spur
 *   rack    "Gear Rack", "Steering Rack", "Rack"  (Rack Winder / Holder excluded) linear
 * A compound part with several tooth counts in its description ("Differential with Gear 16 Tooth and 24 Tooth") yields one
 * ring per count, located along the housing axis by its tooth primitives; both rings belong to the same instance.
 *
 * Meshing (all tests are geometric; tolerances in LDU):
 *   spur-like pairs  parallel axes; axis distance = r1 + r2 within GEAR_CENTRE_TOL (2); slabs overlap along the axis.
 *   bevel pairs      axes perpendicular and crossing (distance <= BEVEL_CROSS_TOL); distance of each gear centre from the
 *                    crossing point = 1.25 * (teeth of the OTHER gear) within BEVEL_APEX_TOL (6.5); that is the pitch-cone apex
 *                    distance for a 90 degree pair and reduces to the pitch radius for equal gears.
 *   crown + pinion   perpendicular, pinion axis aimed at the crown axis (<= 4), pinion centre at the crown's pitch radius from the
 *                    crown axis (+-4 for spur/dbevel, +-8 for a bevel pinion) and about one pinion radius above its face.
 *   worm + wheel     perpendicular, axis distance = worm pitch + wheel pitch within WORM_TOL (3), wheel inside the worm's length.
 *   rack + pinion    pinion axis perpendicular to the slide direction (the rack's longest extent); the pinion centre is within the
 *                    rack's length and its slab overlaps the rack's width; its centre is pitch radius (-3..+8) off the rack's mid
 *                    plane (the tooth side is whichever face the pinion is on).
 *   knob + knob      crossed axes, both centres ~0.4..1.2 outer radius from the crossing point. APPROXIMATE.
 * Pairs between two rings of the SAME instance are never meshes (a differential housing's two rings share one body).
 *
 * Output pair: { a, b, ratio, axisA, axisB, type, reversible? }
 *   omega_b . axisB = ratio * omega_a . axisA (right-handed rotation about each unit axis).
 *   spur/dbevel/ring/bevel/crown/knob  ratio = +-nA/nB (sign from the surface velocities at the contact point).
 *   worm    a = worm, b = wheel, ratio = -sg / teethWheel, reversible: false (the wheel cannot drive the worm).
 *           sg = sign((g x u) . axisWorm), g = wheel axis, u = unit vector from the wheel centre towards the worm. The minus sign:
 *           a right-handed thread turning +omega about +axis makes the groove at a fixed place travel along -axis.
 *   rack    a = pinion, b = rack, axisA = pinion axis, axisB = rack slide direction (unit, the rack's long local axis),
 *           ratio = LDU of rack travel along axisB per radian of the pinion about axisA = pinionPitchRadius * ((axisA x u) . axisB),
 *           u = unit vector from the pinion centre to the rack. Not dimensionless.
 * Pairs also carry `approx: true` for the loosely toleranced crown / bevel / knob meshes.
 *
 * Besides pairs the result has `trains` (connected components of the mesh graph), `conflicts` (loops whose ratio product is
 * inconsistent: a real mechanism would lock), and `rejected` (near misses: right class pair, geometry just outside tolerance).
 *
 * API (backwards compatible with the old call): findGears(instances) where instances carry .file.desc, .file.name, .M (12 numbers:
 * 3x3 row-major rotation then translation, so M[9..11] is the position), .body {min,max} (local body box), .hasBody and, for
 * compound differentials, .file.refs [{file, M}]. Returns
 *   { gears, list, rings, racks, rackList, approx, trains, conflicts, rejected }
 *   gears   mesh pairs (see above)             list    one entry per gear instance {i, kind, teeth, axis, centre, part, ...}
 *   rings   every gear ring (a differential housing has two)    racks   number of racks found (old meaning)
 */

/** pitch radius per tooth, LDU (an 8-tooth gear has a 10 LDU pitch radius: 8 * 1.25) */
export const PITCH_PER_TOOTH = 1.25;
/** allowed error of the centre distance of a spur pair, LDU */
export const GEAR_CENTRE_TOL = 2;
/** a crown mesh tolerates this much error in the radial position of a spur/double bevel pinion, LDU (bevel pinion: x2) */
export const GEAR_CROSS_TOL = 4;
/** two bevel axes must cross within this distance, LDU */
export const BEVEL_CROSS_TOL = 4;
/** allowed error of a bevel gear's distance from the axes' crossing point, LDU (bbox centre is not exactly the pitch plane) */
export const BEVEL_APEX_TOL = 6.5;
/** worm pitch radius = outer radius - this (4716: outer 12.5, pitch 10), LDU */
export const WORM_THREAD_DEPTH = 2.5;
/** allowed error of worm + wheel axis distance, LDU */
export const WORM_TOL = 3;
/** rack: allowed window of |pinion centre offset from the rack's mid plane| - pinion pitch radius, LDU */
export const RACK_OFFSET_WINDOW = [-3, 8];
/** axes are parallel / perpendicular within this |cos| */
const PARALLEL = 0.985, PERP = 0.15;
/** turntable halves whose description has no tooth count: part number -> teeth of the toothed (Top) half. */
export const RING_TEETH = { '2855': 56, '48168': 56 };
/** thickness assumed for a tooth ring found by its tooth primitives, LDU */
const RING_THICKNESS = 10;

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const subv = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const addv = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mulv = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const lenv = (a) => Math.hypot(a[0], a[1], a[2]);
const unitv = (a) => mulv(a, 1 / (lenv(a) || 1));
const crossv = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const r3 = (v) => Math.round(v * 1000) / 1000;
const partIdOf = (inst) => inst.file.name.replace(/^parts\//, '').replace(/\.dat$/, '');

/** "Rack Winder", gear holders and monorail pieces are not racks */
function isRackDesc(desc) {
    return /\brack\b/i.test(desc) && !/winder|holder|monorail|track/i.test(desc);
}

/** description -> { kind, teeth } or null. Turntable rings are NOT gears here; see ringOf. */
export function gearOf(desc) {
    if (isRackDesc(desc)) return { kind: 'rack', teeth: 0 };
    if (/\bworm\b/i.test(desc)) return { kind: 'worm', teeth: 1 };
    if (/\b(arm|beam|liftarm)\b/i.test(desc)) return null; // a gear on the end of a link, not a gear part
    let m = desc.match(/\bgear\s+(\d+)\s+knob/i);
    if (m) return { kind: 'knob', teeth: +m[1] };
    if (/differential/i.test(desc)) {
        const t = [...desc.matchAll(/(\d+)\s+tooth/gi)].map((x) => +x[1]);
        if (!t.length) return null;
        // "with One Gear 28 Tooth Bevel" / "Crown Wheel 28 Tooth": the part carries one ring; "Gear 16 Tooth and 24 Tooth": spur rings
        const kind = /crown/i.test(desc) ? 'crown' : /bevel/i.test(desc) ? 'bevel' : 'spur';
        return { kind, teeth: t[0], all: t, compound: true };
    }
    m = desc.match(/\bgear\s+(\d+)\s+tooth/i) || desc.match(/\bcrown\s+wheel\s+(\d+)\s+tooth/i);
    if (!m) return null;
    const kind = /crown/i.test(desc) ? 'crown' : /double\s+bevel/i.test(desc) ? 'dbevel' : /bevel/i.test(desc) ? 'bevel' : 'spur';
    return { kind, teeth: +m[1] };
}
/** turntable description (+ part id) -> { kind:'ring', teeth } for the toothed (Top) half, else null */
export function ringOf(desc, partId) {
    if (!/turntable/i.test(desc)) return null;
    const m = desc.match(/(\d+)\s+tooth/i);
    if (m && /\btop\b/i.test(desc)) return { kind: 'ring', teeth: +m[1] };
    if (partId && RING_TEETH[partId]) return { kind: 'ring', teeth: RING_TEETH[partId] };
    return null;
}

/**
 * Rotation axis of a part that is a disc or rod: the body-box extent that differs from the other two (a wheel, a tyre,
 * a turntable half and a gear are all discs). Returns the world unit axis, the world centre of the body box and the extents.
 */
export function rotationAxis(inst) {
    const M = inst.M, b = inst.body;
    const cols = [0, 1, 2].map((j) => [M[j], M[3 + j], M[6 + j]]);
    const ext = [0, 1, 2].map((j) => (b.max[j] - b.min[j]) * lenv(cols[j]));
    let k = 1, bestGap = Infinity;
    for (let j = 0; j < 3; j++) {
        const o = [0, 1, 2].filter((x) => x !== j);
        const gap = Math.abs(ext[o[0]] - ext[o[1]]);
        if (gap < bestGap - 1e-6) { bestGap = gap; k = j; }
    }
    return boxFrame(inst, k, cols, ext);
}
/** world frame of the body box with local axis k as the axis */
function boxFrame(inst, k, cols, ext) {
    const M = inst.M, b = inst.body;
    const lc = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const centre = [
        M[0] * lc[0] + M[1] * lc[1] + M[2] * lc[2] + M[9],
        M[3] * lc[0] + M[4] * lc[1] + M[5] * lc[2] + M[10],
        M[6] * lc[0] + M[7] * lc[1] + M[8] * lc[2] + M[11],
    ];
    return { axis: unitv(cols[k]), centre, ext, k, cols };
}
/**
 * Axis of a gear disc whose pitch radius is known: the local axis whose two perpendicular extents both look like a gear of that
 * size (2 * (pr + about 1.5)). A part with a clutch sleeve or axle extension has a wrong odd-one-out axis; this is not fooled.
 * Returns the odd-one-out frame when that agrees or nothing fits better.
 */
function discAxis(inst, pr) {
    const base = rotationAxis(inst);
    const want = 2 * (pr + 1.5);
    let best = null;
    for (let k = 0; k < 3; k++) {
        const o = [0, 1, 2].filter((x) => x !== k);
        const score = Math.abs(base.ext[o[0]] - want) + Math.abs(base.ext[o[1]] - want);
        if (!best || score < best.score) best = { k, score };
    }
    if (best.k !== base.k && best.score <= 14) return boxFrame(inst, best.k, base.cols, base.ext);
    return base;
}

/** all p/toothNN.dat placements below a file, in the part's local frame: [{n, p}] */
function toothPlacements(file) {
    const out = [];
    const mul = (P, c) => {
        const r = new Array(12);
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) r[i * 3 + j] = P[i * 3] * c[j] + P[i * 3 + 1] * c[3 + j] + P[i * 3 + 2] * c[6 + j];
            r[9 + i] = P[i * 3] * c[9] + P[i * 3 + 1] * c[10] + P[i * 3 + 2] * c[11] + P[9 + i];
        }
        return r;
    };
    const walk = (f, M, depth) => {
        if (depth > 6) return;
        for (const r of f.refs || []) {
            const g = r.file;
            if (!g) continue;
            const W = mul(M, r.M);
            const t = String(g.name).match(/(?:^|\/)tooth(\d+)\.dat$/i);
            if (t) out.push({ n: +t[1], p: [W[9], W[10], W[11]] });
            else if (!/^(Part|Unofficial_Part)$/.test(g.type || '')) walk(g, W, depth + 1);
        }
    };
    walk(file, [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 0);
    return out;
}

/** every gear ring of an instance: [{ kind, teeth, pr, axis, centre, axial, ... }] (empty when it is no gear) */
function ringsOfInstance(inst, i) {
    const desc = inst.file.desc || '';
    if (!inst.hasBody) return [];
    const part = partIdOf(inst);
    const base = { i, part, desc, partners: [] };
    const ring = ringOf(desc, part);
    if (ring) {
        // a turntable half is a thin disc: the smallest extent is its axis
        const b = rotationAxis(inst);
        let k = 0;
        for (let j = 1; j < 3; j++) if (b.ext[j] < b.ext[k]) k = j;
        const f = boxFrame(inst, k, b.cols, b.ext);
        return [{ ...base, kind: 'ring', teeth: ring.teeth, pr: PITCH_PER_TOOTH * ring.teeth, axis: f.axis, centre: f.centre, axial: f.ext[k], ext: f.ext }];
    }
    const g = gearOf(desc);
    if (!g || g.kind === 'rack') return [];
    if (g.kind === 'worm' || g.kind === 'knob') {
        const f = rotationAxis(inst);
        const R = Math.max(f.ext[(f.k + 1) % 3], f.ext[(f.k + 2) % 3]) / 2;
        const pr = g.kind === 'worm' ? Math.max(5, R - WORM_THREAD_DEPTH) : R * 0.8;
        return [{ ...base, kind: g.kind, teeth: g.teeth, pr, axis: f.axis, centre: f.centre, axial: f.ext[f.k], ext: f.ext, outer: R }];
    }
    if (!g.compound) {
        const pr = PITCH_PER_TOOTH * g.teeth;
        const f = discAxis(inst, pr);
        return [{ ...base, kind: g.kind, teeth: g.teeth, pr, axis: f.axis, centre: f.centre, axial: f.ext[f.k], ext: f.ext }];
    }
    const f0 = rotationAxis(inst);
    if (g.all.length === 1) {
        const pr = PITCH_PER_TOOTH * g.teeth;
        return [{ ...base, kind: g.kind, teeth: g.teeth, pr, axis: f0.axis, centre: f0.centre, axial: f0.ext[f0.k], ext: f0.ext }];
    }
    // several rings (differential housing): place each along the housing axis by its tooth primitives
    const placements = toothPlacements(inst.file);
    const out = [];
    for (const n of g.all) {
        const mine = placements.filter((p) => p.n === n);
        if (!mine.length) continue;
        const c = mine.reduce((s, p) => addv(s, p.p), [0, 0, 0]).map((v) => v / mine.length);
        const b = inst.body, M = inst.M;
        const lc = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
        lc[f0.k] = c[f0.k]; // the ring's own position along the housing axis
        const centre = [M[0] * lc[0] + M[1] * lc[1] + M[2] * lc[2] + M[9], M[3] * lc[0] + M[4] * lc[1] + M[5] * lc[2] + M[10], M[6] * lc[0] + M[7] * lc[1] + M[8] * lc[2] + M[11]];
        out.push({ ...base, kind: 'spur', teeth: n, pr: PITCH_PER_TOOTH * n, axis: f0.axis, centre, axial: RING_THICKNESS, ext: f0.ext, compound: true });
    }
    return out;
}

/** rack record of an instance: slide direction = the longest extent */
function rackOfInstance(inst, i) {
    if (!inst.hasBody || !isRackDesc(inst.file.desc || '')) return null;
    const b = rotationAxis(inst);
    let L = 0;
    for (let j = 1; j < 3; j++) if (b.ext[j] > b.ext[L]) L = j;
    const dirs = [0, 1, 2].map((j) => unitv(b.cols[j]));
    return { i, part: partIdOf(inst), desc: inst.file.desc, slide: dirs[L], centre: b.centre, half: b.ext.map((e) => e / 2), dirs, length: b.ext[L], partners: [] };
}

/** distance between the two axis LINES and closest-approach parameters (skew lines; parallel: tA = offset of B along A) */
function lineDist(A, B) {
    const n = crossv(A.axis, B.axis);
    const w = subv(B.centre, A.centre);
    const nl = lenv(n);
    if (nl < 1e-6) {
        const t = dotv(w, A.axis);
        return { dist: lenv(subv(w, mulv(A.axis, t))), tA: t, tB: 0 };
    }
    const d = Math.abs(dotv(w, n)) / nl;
    const aa = dotv(A.axis, A.axis), ab = dotv(A.axis, B.axis), bb = dotv(B.axis, B.axis), aw = dotv(A.axis, w), bw = dotv(B.axis, w);
    const den = aa * bb - ab * ab;
    return { dist: d, tA: (aw * bb - ab * bw) / den, tB: (aw * ab - bw * aa) / den };
}
const overlapAxial = (A, B) => {
    const ca = dotv(A.centre, A.axis), cb = dotv(B.centre, A.axis);
    return Math.min(ca + A.axial / 2, cb + B.axial / 2) - Math.max(ca - A.axial / 2, cb - B.axial / 2);
};

const SPURLIKE = new Set(['spur', 'dbevel', 'ring']);
const BEVELISH = new Set(['bevel', 'dbevel']);

/** contact point of a crossed pair: on the common pitch-cone line, which lies between the two axes' directions from the apex */
function apexMesh(A, B, ld) {
    const P = addv(A.centre, mulv(A.axis, ld.tA));
    const ua = unitv(subv(A.centre, P)), ub = unitv(subv(B.centre, P));
    return { C: addv(P, mulv(unitv(addv(ua, ub)), 10)), exact: false };
}

/**
 * Test one ring pair. Returns null when the pair is not of a meshable class/orientation, otherwise
 * { ok, type, err, tol, why, mesh } where err is the geometric error (LDU) and mesh the data the sign computation needs.
 */
function meshTest(A, B) {
    const c = Math.abs(dotv(A.axis, B.axis));
    if (c >= PARALLEL) {
        if (!SPURLIKE.has(A.kind) || !SPURLIKE.has(B.kind)) return null;
        const w = subv(B.centre, A.centre);
        const t = dotv(w, A.axis);
        const perp = subv(w, mulv(A.axis, t));
        const d = lenv(perp);
        if (d < 1e-6) return null; // coaxial
        const err = Math.abs(d - (A.pr + B.pr));
        const ov = overlapAxial(A, B);
        const ok = err <= GEAR_CENTRE_TOL && ov > 1;
        return { ok, type: 'spur', err, tol: GEAR_CENTRE_TOL, why: ok ? '' : err > GEAR_CENTRE_TOL ? `axis distance ${d.toFixed(1)} vs ${(A.pr + B.pr).toFixed(1)}` : `no axial overlap (${ov.toFixed(1)})`, mesh: { C: addv(A.centre, mulv(unitv(perp), A.pr)), exact: true } };
    }
    if (c > PERP) return null;
    const ld = lineDist(A, B);
    const has = (k) => A.kind === k || B.kind === k;
    if (has('crown')) {
        const crown = A.kind === 'crown' ? A : B, s = crown === A ? B : A;
        if (!(s.kind === 'spur' || s.kind === 'dbevel' || s.kind === 'bevel')) return null;
        const w = subv(s.centre, crown.centre);
        const ax = dotv(w, crown.axis);
        const rad = lenv(subv(w, mulv(crown.axis, ax)));
        const tol = GEAR_CROSS_TOL * (s.kind === 'bevel' ? 2 : 1);
        const eRad = Math.abs(rad - crown.pr);
        const eHeight = Math.max(0, Math.abs(ax) - (s.pr + 12), (s.pr - 8) - Math.abs(ax));
        const err = Math.max(eRad, eHeight, Math.max(0, ld.dist - 4));
        const ok = eRad <= tol && ld.dist <= 4 && eHeight === 0;
        const toward = ax >= 0 ? -1 : 1;
        return { ok, type: 'crown', err, tol, why: ok ? '' : `radial ${rad.toFixed(1)} vs ${crown.pr.toFixed(1)}, aim ${ld.dist.toFixed(1)}, height ${ax.toFixed(1)}`, mesh: { C: addv(s.centre, mulv(crown.axis, toward * s.pr)), exact: false } };
    }
    if (has('worm')) {
        const wm = A.kind === 'worm' ? A : B, s = wm === A ? B : A;
        if (!SPURLIKE.has(s.kind)) return null;
        const err = Math.abs(ld.dist - (wm.pr + s.pr));
        const tw = wm === A ? ld.tA : ld.tB;
        const inside = Math.abs(tw) <= wm.axial / 2 + 5;
        const ok = err <= WORM_TOL && inside;
        return { ok, type: 'worm', err, tol: WORM_TOL, why: ok ? '' : !inside ? `wheel beyond the worm's length (${tw.toFixed(1)})` : `axis distance ${ld.dist.toFixed(1)} vs ${(wm.pr + s.pr).toFixed(1)}`, mesh: { C: null, exact: false, worm: wm, wheel: s } };
    }
    if (BEVELISH.has(A.kind) && BEVELISH.has(B.kind)) {
        const eA = Math.abs(Math.abs(ld.tA) - PITCH_PER_TOOTH * B.teeth), eB = Math.abs(Math.abs(ld.tB) - PITCH_PER_TOOTH * A.teeth);
        const err = Math.max(eA, eB, Math.max(0, ld.dist - BEVEL_CROSS_TOL));
        const ok = ld.dist <= BEVEL_CROSS_TOL && eA <= BEVEL_APEX_TOL && eB <= BEVEL_APEX_TOL;
        return { ok, type: 'bevel', err, tol: BEVEL_APEX_TOL, why: ok ? '' : `cross ${ld.dist.toFixed(1)}, apex distances ${Math.abs(ld.tA).toFixed(1)}/${Math.abs(ld.tB).toFixed(1)} vs ${(PITCH_PER_TOOTH * B.teeth).toFixed(1)}/${(PITCH_PER_TOOTH * A.teeth).toFixed(1)}`, mesh: apexMesh(A, B, ld) };
    }
    if (A.kind === 'knob' && B.kind === 'knob') {
        const R = (A.outer + B.outer) / 2;
        const inBand = (t) => Math.abs(t) >= 0.4 * R && Math.abs(t) <= 1.2 * R;
        const ok = ld.dist <= BEVEL_CROSS_TOL && inBand(ld.tA) && inBand(ld.tB);
        return { ok, type: 'knob', err: Math.max(ld.dist, Math.abs(Math.abs(ld.tA) - 0.8 * R), Math.abs(Math.abs(ld.tB) - 0.8 * R)), tol: 0.4 * R, why: ok ? '' : `cross ${ld.dist.toFixed(1)}, apex distances ${Math.abs(ld.tA).toFixed(1)}/${Math.abs(ld.tB).toFixed(1)}`, mesh: apexMesh(A, B, ld) };
    }
    return null;
}

/** rack + pinion test. Returns null for a non-candidate, else { ok, err, why, u } (u: unit vector from the pinion towards the rack) */
function rackTest(P, R) {
    if (!(P.kind === 'spur' || P.kind === 'dbevel')) return null;
    if (Math.abs(dotv(P.axis, R.slide)) > PERP) return null;
    const w = subv(P.centre, R.centre);
    if (lenv(w) > R.length / 2 + P.pr + 40) return null;
    const along = dotv(w, R.slide);
    const n = unitv(crossv(P.axis, R.slide)); // tooth-normal direction (up to sign)
    const h = dotv(w, n);
    // the rack's half width along the pinion axis: its box half-extents projected on that axis
    const halfOnAxis = R.dirs.reduce((s, d, j) => s + Math.abs(dotv(d, P.axis)) * R.half[j], 0);
    const pa = dotv(w, P.axis);
    const axialOverlap = Math.min(pa + P.axial / 2, halfOnAxis) - Math.max(pa - P.axial / 2, -halfOnAxis);
    const off = Math.abs(h) - P.pr;
    const inside = Math.abs(along) <= R.length / 2 + 2;
    const err = off < RACK_OFFSET_WINDOW[0] ? RACK_OFFSET_WINDOW[0] - off : off > RACK_OFFSET_WINDOW[1] ? off - RACK_OFFSET_WINDOW[1] : 0;
    const ok = err === 0 && inside && axialOverlap > 2;
    return { ok, err, why: ok ? '' : !inside ? `pinion beyond the rack's length (${along.toFixed(1)})` : axialOverlap <= 2 ? `no axial overlap (${axialOverlap.toFixed(1)})` : `offset ${Math.abs(h).toFixed(1)} vs pitch radius ${P.pr.toFixed(1)}`, u: mulv(n, h > 0 ? -1 : 1) };
}

/**
 * @param instances instance list (.file.desc, .M, .body, .hasBody)
 * @returns {{gears:object[], list:object[], rings:object[], racks:number, rackList:object[], approx:number, trains:object[], conflicts:object[], rejected:object[]}}
 */
export function findGears(instances) {
    const rings = [], rackList = [];
    for (let i = 0; i < instances.length; i++) {
        for (const r of ringsOfInstance(instances[i], i)) rings.push(r);
        const rk = rackOfInstance(instances[i], i);
        if (rk) rackList.push(rk);
    }
    // one list entry per gear instance (its first ring): what the mounting-spinners caller expects; turntable rings excluded
    const list = [];
    const seen = new Set();
    for (const r of rings) if (r.kind !== 'ring' && !seen.has(r.i)) { seen.add(r.i); list.push(r); }

    const rejected = [];
    const best = new Map(); // "lo:hi" -> best pair entry between two instances
    const signOf = (A, B, mesh) => {
        if (mesh.worm) {
            const wm = mesh.worm, s = mesh.wheel;
            const w = subv(wm.centre, s.centre);
            const u = unitv(subv(w, mulv(s.axis, dotv(w, s.axis)))); // from the wheel centre towards the worm
            return -(Math.sign(dotv(crossv(s.axis, u), wm.axis)) || 1);
        }
        const va = crossv(A.axis, subv(mesh.C, A.centre)), vb = crossv(B.axis, subv(mesh.C, B.centre));
        return dotv(va, vb) >= 0 ? 1 : -1; // equal surface velocities at the contact
    };
    for (let x = 0; x < rings.length; x++) {
        for (let y = x + 1; y < rings.length; y++) {
            let A = rings[x], B = rings[y];
            if (A.i === B.i) continue;
            if (lenv(subv(A.centre, B.centre)) > A.pr + B.pr + 120) continue;
            const t = meshTest(A, B);
            if (!t) continue;
            if (!t.ok) {
                if (t.err <= t.tol * 3 + 4) rejected.push({ a: A.i, b: B.i, partA: A.part, partB: B.part, type: t.type, err: t.err, tol: t.tol, why: t.why });
                continue;
            }
            if (t.mesh.worm && B === t.mesh.worm) [A, B] = [B, A]; // a = worm
            const ratio = signOf(A, B, t.mesh) * (A.teeth / B.teeth);
            const entry = {
                a: A.i, b: B.i, ratio: r3(ratio), axisA: A.axis.map(r3), axisB: B.axis.map(r3), type: t.type,
                ...(t.type === 'worm' ? { reversible: false } : {}),
                ...(t.mesh.exact ? {} : { approx: true }),
            };
            const key = Math.min(A.i, B.i) + ':' + Math.max(A.i, B.i);
            const prev = best.get(key);
            if (!prev || t.err < prev.err) best.set(key, { err: t.err, entry, A, B });
        }
    }
    const gears = [];
    let approx = 0;
    for (const { entry, A, B } of best.values()) {
        gears.push(entry);
        if (entry.approx) approx++;
        A.partners.push({ other: B, ratio: entry.ratio, exact: !entry.approx });
        B.partners.push({ other: A, ratio: 1 / entry.ratio, exact: !entry.approx });
    }
    // ---- racks: pinion -> rack
    const rackBest = new Map();
    for (const R of rackList) {
        for (const P of rings) {
            const t = rackTest(P, R);
            if (!t) continue;
            if (!t.ok) {
                if (t.err <= 6 || /axial/.test(t.why)) rejected.push({ a: P.i, b: R.i, partA: P.part, partB: R.part, type: 'rack', err: t.err, tol: 0, why: t.why });
                continue;
            }
            // surface velocity at the contact along the slide direction, per unit pinion angular speed
            const ratio = P.pr * dotv(crossv(P.axis, t.u), R.slide);
            const key = P.i + ':' + R.i;
            const prev = rackBest.get(key);
            if (!prev || t.err < prev.err) rackBest.set(key, { err: t.err, entry: { a: P.i, b: R.i, ratio: r3(ratio), axisA: P.axis.map(r3), axisB: R.slide.map(r3), type: 'rack' }, P, R });
        }
    }
    for (const { entry, P, R } of rackBest.values()) {
        gears.push(entry);
        P.partners.push({ other: R, ratio: entry.ratio, exact: true });
        R.partners.push({ other: P, ratio: 1 / entry.ratio, exact: true });
    }

    const { trains, conflicts } = analyseTrains(gears, instances);
    return { gears, list, rings, racks: rackList.length, rackList, approx, trains, conflicts, rejected };
}

/**
 * Connected components of the mesh graph and loop consistency. Each node carries a signed angular speed about its own
 * axis (a rack: linear speed along its slide direction); crossing an edge multiplies by `ratio` (worm and rack included).
 * A closed loop whose ratio product is not 1 cannot turn: it is reported in `conflicts`.
 */
export function analyseTrains(gears, instances = null) {
    const adj = new Map();
    for (const g of gears) {
        if (!adj.has(g.a)) adj.set(g.a, []);
        if (!adj.has(g.b)) adj.set(g.b, []);
        adj.get(g.a).push({ to: g.b, k: g.ratio, g });
        adj.get(g.b).push({ to: g.a, k: 1 / g.ratio, g });
    }
    const speed = new Map();
    const trains = [], conflicts = [];
    const name = (i) => (instances ? `${i}:${partIdOf(instances[i])}` : String(i));
    for (const start of [...adj.keys()].sort((p, q) => p - q)) {
        if (speed.has(start)) continue;
        const members = [];
        speed.set(start, 1);
        const stack = [start];
        while (stack.length) {
            const v = stack.pop();
            members.push(v);
            for (const e of adj.get(v)) {
                const w = speed.get(v) * e.k;
                if (!speed.has(e.to)) { speed.set(e.to, w); stack.push(e.to); }
                else if (Math.abs(speed.get(e.to) - w) > 1e-3 * Math.max(1, Math.abs(w))) {
                    conflicts.push({ a: e.g.a, b: e.g.b, note: `loop through ${name(v)} -> ${name(e.to)}: ratio product ${(speed.get(e.to) / w).toFixed(3)} instead of 1` });
                }
            }
        }
        members.sort((p, q) => p - q);
        trains.push({ members, speeds: Object.fromEntries(members.map((m) => [m, r3(speed.get(m))])) });
    }
    trains.sort((p, q) => q.members.length - p.members.length);
    return { trains, conflicts };
}

/** Human-readable debug report: pairs by type, trains, conflicts and the near-miss table. */
export function formatGearReport(res, instances) {
    const L = [];
    const nm = (i) => `${i}:${partIdOf(instances[i])}`;
    const byType = {};
    for (const g of res.gears) byType[g.type] = (byType[g.type] || 0) + 1;
    L.push(`gear rings ${res.rings.length} (gear instances ${res.list.length}), racks ${res.racks}, pairs ${res.gears.length} ${JSON.stringify(byType)}`);
    for (const g of res.gears) L.push(`  ${g.type.padEnd(6)} ${nm(g.a)} -> ${nm(g.b)} ratio ${g.ratio}${g.reversible === false ? ' (one-way)' : ''}${g.approx ? ' ~' : ''}`);
    L.push(`trains ${res.trains.length}: ` + res.trains.map((t) => `[${t.members.map(nm).join(' ')}]`).join(' '));
    for (const c of res.conflicts) L.push(`  CONFLICT ${c.note}`);
    if (res.rejected.length) {
        L.push('near misses:');
        for (const r of res.rejected) L.push(`  ${r.type.padEnd(6)} ${nm(r.a)} ~ ${nm(r.b)} err ${r.err.toFixed(1)} (tol ${r.tol}) ${r.why}`);
    }
    return L.join('\n');
}
