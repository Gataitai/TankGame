/**
 * Magnets (train couplers, the 2959 casing + 70023 cylinder in a 2607 / 30159 holder, ...).
 *
 * The snap data knows the casing hangs in its holder (hinge-like fingers) but nothing about the magnet itself: the cylinder
 * 70023 has no snaps at all, and no part says "I attract that one". So two things are derived from geometry and the part CLASS
 * (descriptions with "magnet", classified in joint-policy.mjs):
 *   1. a magnet BODY that lies inside a magnet CASING is welded to that casing (`heuristic`, jointType "magnet core"): the
 *      core travels with whatever carries the casing. Without this the cylinder would be left loose, because magnets are
 *      never contact-welded (see ROTOR_DESC);
 *   2. two bodies of DIFFERENT carriers that face each other across a gap of at most MAGNET_GAP LDU (boxes nearly touching, long
 *      axes parallel and roughly collinear) get a `magnet` link: a = the lower instance index, b = the other, anchor = the
 *      middle of the gap, axis = unit vector a -> b. It is NOT a section edge: it welds nothing and is ignored by the joint
 *      graph (consistency, loops, limits); the game decides what attraction does.
 *
 * Plain Node ESM.
 */
import { makeObb, obbOverlap } from './obb.mjs';

/** bodies this close (LDU, box surface to box surface) attract */
export const MAGNET_GAP = 3;
/** the long axes of two magnets are parallel at least this much (|cos|) ... */
const MAGNET_PARALLEL = 0.9;
/** ... and the line between their centres makes at most this angle with that axis (cos) */
const MAGNET_COLLINEAR = 0.8;

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unitv = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** the long (or, for a flat disc, the odd-one-out) axis of a part's body box, world frame; null without a body */
function magnetAxis(inst, o) {
    const ext = o.half.map((h) => h * 2);
    let k = 0;
    // the axis whose extent differs most from the other two (a cylinder: two equal diameters and a length)
    let bestGap = -1;
    for (let j = 0; j < 3; j++) {
        const others = [0, 1, 2].filter((x) => x !== j);
        const gap = Math.abs(ext[j] - (ext[others[0]] + ext[others[1]]) / 2);
        if (gap > bestGap) { bestGap = gap; k = j; }
    }
    return o.axes[k];
}

/**
 * @param instances instances
 * @param info (id) -> classifyPart info (.magnet: 'body' | 'carrier' | null)
 * @returns {{links:object[], cores:object[], bodies:number[]}} links: weld links (`fixed`, heuristic) for cores in casings and `magnet` links
 */
export function findMagnets(instances, info) {
    const bodies = [], carriers = [];
    for (let i = 0; i < instances.length; i++) {
        const m = info(i).magnet;
        if (m === 'body') bodies.push(i);
        else if (m === 'carrier') carriers.push(i);
    }
    const links = [];
    const carrierOf = new Map();
    // 1. cores into casings (the casing whose box overlaps the body's, nearest centre first; holders only if there is no casing)
    for (const b of bodies) {
        const bb = makeObb(instances[b], 0.5);
        if (!bb) continue;
        let best = null;
        for (const c of carriers) {
            const cb = makeObb(instances[c], 0.5);
            if (!cb || !obbOverlap(bb, cb)) continue;
            const isCasing = /casing/i.test(instances[c].file.desc || '');
            const d = Math.hypot(bb.centre[0] - cb.centre[0], bb.centre[1] - cb.centre[1], bb.centre[2] - cb.centre[2]) + (isCasing ? 0 : 1000);
            if (!best || d < best.d) best = { c, d };
        }
        if (!best) continue;
        carrierOf.set(b, best.c);
        links.push({ a: Math.min(b, best.c), b: Math.max(b, best.c), kind: 'fixed', anchor: bb.centre, axis: [0, -1, 0], source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'magnet core' });
    }
    // 2. facing bodies of different carriers
    const boxes = new Map(bodies.map((b) => [b, makeObb(instances[b], MAGNET_GAP / 2)]));
    const plain = new Map(bodies.map((b) => [b, makeObb(instances[b], 0)]));
    const pairs = [];
    for (let x = 0; x < bodies.length; x++) {
        for (let y = x + 1; y < bodies.length; y++) {
            const a = bodies[x], b = bodies[y];
            if (!boxes.get(a) || !boxes.get(b) || !obbOverlap(boxes.get(a), boxes.get(b))) continue;
            if ((carrierOf.get(a) ?? a) === (carrierOf.get(b) ?? b)) continue;
            const A = plain.get(a), B = plain.get(b);
            const ax = magnetAxis(instances[a], A), bx = magnetAxis(instances[b], B);
            if (Math.abs(dotv(ax, bx)) < MAGNET_PARALLEL) continue;
            const d = [B.centre[0] - A.centre[0], B.centre[1] - A.centre[1], B.centre[2] - A.centre[2]];
            const dl = Math.hypot(...d);
            if (dl < 1e-6 || Math.abs(dotv(d, ax)) / dl < MAGNET_COLLINEAR) continue;
            pairs.push({ a, b, anchor: A.centre.map((v, k) => (v + B.centre[k]) / 2), axis: unitv(d) });
        }
    }
    for (const p of pairs) links.push({ a: p.a, b: p.b, kind: 'magnet', anchor: p.anchor, axis: p.axis, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'magnet' });
    return { links, cores: [...carrierOf.keys()], bodies, pairs: pairs.length };
}
