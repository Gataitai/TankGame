/**
 * Oriented boxes of brick bodies and the 15-axis separating-axis overlap test, shared by the contact links
 * (ldcad-model.mjs: boxes grown by a touch tolerance) and the joint-limit sweep (joint-limits.mjs: boxes shrunk, so
 * that surfaces which merely touch do not count as a collision). Plain Node ESM.
 */

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crossv = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Oriented box of an instance's body bounds in world space, or null when the part has no body.
 * `grow` (LDU) is added to every half extent: positive to make touching boxes overlap, negative to shrink them.
 * The matrix may carry scale or a mirror: the half extents take the column lengths, the axes are normalised.
 * @returns {{centre:number[], axes:number[][], half:number[]}|null}
 */
export function makeObb(inst, grow = 0) {
    if (!inst.hasBody) return null;
    const M = inst.M, b = inst.body;
    const axes = [0, 1, 2].map((j) => [M[j], M[3 + j], M[6 + j]]);
    const half = [0, 1, 2].map((j) => Math.max(0.25, ((b.max[j] - b.min[j]) / 2) * Math.hypot(...axes[j]) + grow));
    const unitAxes = axes.map((a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; });
    const c = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const centre = [
        M[0] * c[0] + M[1] * c[1] + M[2] * c[2] + M[9],
        M[3] * c[0] + M[4] * c[1] + M[5] * c[2] + M[10],
        M[6] * c[0] + M[7] * c[1] + M[8] * c[2] + M[11],
    ];
    return { centre, axes: unitAxes, half };
}

/** 15-axis SAT: do two oriented boxes overlap (touching counts as overlap)? */
export function obbOverlap(A, B) {
    const d = [B.centre[0] - A.centre[0], B.centre[1] - A.centre[1], B.centre[2] - A.centre[2]];
    const test = (L) => {
        const l = Math.hypot(...L);
        if (l < 1e-6) return true; // parallel edges: this axis carries no information
        const u = [L[0] / l, L[1] / l, L[2] / l];
        let ra = 0, rb = 0;
        for (let k = 0; k < 3; k++) { ra += A.half[k] * Math.abs(dotv(A.axes[k], u)); rb += B.half[k] * Math.abs(dotv(B.axes[k], u)); }
        return Math.abs(dotv(d, u)) <= ra + rb;
    };
    for (let k = 0; k < 3; k++) if (!test(A.axes[k]) || !test(B.axes[k])) return false;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (!test(crossv(A.axes[i], B.axes[j]))) return false;
    return true;
}

/**
 * Penetration depth of two oriented boxes: the smallest overlap over the 15 separating axes, LDU. Positive = the boxes
 * interpenetrate by that much along their best escape direction; zero or negative = they are separated (the value is then
 * minus the largest gap along any one axis, a lower bound of the true distance, which is all the callers need). Used by the
 * joint-limit sweep, where "do the boxes overlap at all" is far too jumpy for boxes that are only bounding boxes.
 */
export function obbPenetration(A, B) {
    const d = [B.centre[0] - A.centre[0], B.centre[1] - A.centre[1], B.centre[2] - A.centre[2]];
    let depth = Infinity;
    const test = (L) => {
        const l = Math.hypot(...L);
        if (l < 1e-6) return;
        const u = [L[0] / l, L[1] / l, L[2] / l];
        let ra = 0, rb = 0;
        for (let k = 0; k < 3; k++) { ra += A.half[k] * Math.abs(dotv(A.axes[k], u)); rb += B.half[k] * Math.abs(dotv(B.axes[k], u)); }
        const o = ra + rb - Math.abs(dotv(d, u));
        if (o < depth) depth = o;
    };
    for (let k = 0; k < 3; k++) { test(A.axes[k]); test(B.axes[k]); }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) test(crossv(A.axes[i], B.axes[j]));
    return depth === Infinity ? 0 : depth;
}

/** Shrinks (negative) or grows (positive) an existing box's half extents by `s` LDU, never below `min`. */
export function resizeObb(o, s, min = 0.5) {
    return { centre: o.centre, axes: o.axes, half: o.half.map((h) => Math.max(min, h + s)) };
}

/**
 * Face contact of two oriented boxes (plain, not grown): is this a flat face-to-face touch, and how big is it?
 *
 * Takes the axis of least overlap among the 15 SAT axes. If it is an edge-edge axis the boxes meet at edges / corners
 * (grazing) and null is returned. If it is a face normal of box R, the contact patch is the part of R's face covered by the
 * other box O: O's corners are projected into R's frame and the extents on R's other two axes are intersected with R's face.
 * @returns {{depth:number, normal:number[], area:number, w:number, h:number}|null} depth = overlap along the normal (negative = a gap of that size)
 */
export function faceContact(A, B) {
    const d = [B.centre[0] - A.centre[0], B.centre[1] - A.centre[1], B.centre[2] - A.centre[2]];
    let best = null;
    const test = (L, face, owner, k) => {
        const l = Math.hypot(...L);
        if (l < 1e-6) return;
        const u = [L[0] / l, L[1] / l, L[2] / l];
        let ra = 0, rb = 0;
        for (let j = 0; j < 3; j++) { ra += A.half[j] * Math.abs(dotv(A.axes[j], u)); rb += B.half[j] * Math.abs(dotv(B.axes[j], u)); }
        const o = ra + rb - Math.abs(dotv(d, u));
        if (!best || o < best.depth - 1e-9) best = { depth: o, u, face, owner, k };
    };
    for (let k = 0; k < 3; k++) { test(A.axes[k], true, 'A', k); test(B.axes[k], true, 'B', k); }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) test(crossv(A.axes[i], B.axes[j]), false, null, 0);
    if (!best || !best.face) return null;
    const R = best.owner === 'A' ? A : B, O = best.owner === 'A' ? B : A;
    const others = [0, 1, 2].filter((x) => x !== best.k);
    const ext = others.map(() => [Infinity, -Infinity]);
    for (let c = 0; c < 8; c++) {
        const p = [0, 1, 2].map((j) => O.centre[j] + (c & 1 ? 1 : -1) * O.half[0] * O.axes[0][j] + (c & 2 ? 1 : -1) * O.half[1] * O.axes[1][j] + (c & 4 ? 1 : -1) * O.half[2] * O.axes[2][j]);
        const rel = [p[0] - R.centre[0], p[1] - R.centre[1], p[2] - R.centre[2]];
        others.forEach((j, n) => { const t = dotv(rel, R.axes[j]); if (t < ext[n][0]) ext[n][0] = t; if (t > ext[n][1]) ext[n][1] = t; });
    }
    const sides = others.map((j, n) => Math.max(0, Math.min(R.half[j], ext[n][1]) - Math.max(-R.half[j], ext[n][0])));
    return { depth: best.depth, normal: best.u, area: sides[0] * sides[1], w: Math.min(sides[0], sides[1]), h: Math.max(sides[0], sides[1]) };
}
