/**
 * Sliding parts that the snap data does not describe: roller-door slats in grooved bricks.
 *
 * A roller door is a stack of loose slats ("~Roller Door Normal", 4218a / 4219a) standing in a vertical channel made of
 * "Brick 1 x N with Groove" bricks. LDCad has snaps for the bricks (their studs) but none for the slat or the groove, and
 * a contact weld would nail every slat to the wall. What the geometry does say: a slat whose box lies in the groove brick's
 * box can move along the groove, and the groove runs along the brick's own height (its local Y). So each slat gets ONE
 * `prismatic` link to the nearest groove brick, axis = that brick's height axis (pointing up where it is vertical),
 * `guide` = the travel range, LDU, that keeps the slat at least SLIDE_ENGAGE inside the contiguous column of groove bricks
 * it stands in (joint-limits.mjs intersects that with its collision sweep: the floor below, the lintel above).
 *
 * This is a part CLASS rule (descriptions in joint-policy.mjs: SLAT_DESC, GROOVE_GUIDE), used only because the connector data is
 * absent; any set with roller doors gets it. Gear racks and door-rail plates are not handled here: in the nine models every
 * rack is studded or pinned rigidly (nothing to slide in), and a door rail has no sliding partner part to pair with.
 *
 * Plain Node ESM.
 */
import { makeObb, obbOverlap } from './obb.mjs';
import { SLIDE_ENGAGE } from './joint-limits.mjs';

/** boxes are grown by this much (LDU) when looking for the groove a slat stands in */
const GUIDE_REACH = 1.5;
/** two groove bricks continue the same channel when their axes are this parallel ... */
const COLUMN_PARALLEL = 0.98;
/** ... their centres are this close to one line (LDU) ... */
const COLUMN_LATERAL = 6;
/** ... and the gap between them along the axis is at most this (LDU) */
const COLUMN_GAP = 1;

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const subv = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unitv = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** projection interval of an oriented box on a unit axis */
function span(o, axis) {
    const c = dotv(o.centre, axis);
    const r = o.half[0] * Math.abs(dotv(o.axes[0], axis)) + o.half[1] * Math.abs(dotv(o.axes[1], axis)) + o.half[2] * Math.abs(dotv(o.axes[2], axis));
    return [c - r, c + r];
}

/**
 * @param instances instances (.M, .body, .hasBody)
 * @param info (id) -> part class info (joint-policy classifyPart)
 * @returns {{links:object[], slats:Set<number>, guides:Set<number>}}
 */
export function findSliders(instances, info) {
    const slats = [], grooves = [];
    for (let i = 0; i < instances.length; i++) {
        const c = info(i);
        if (c.slat) slats.push(i);
        else if (c.groove) grooves.push(i);
    }
    const links = [], slatSet = new Set(), guideSet = new Set();
    if (!slats.length || !grooves.length) return { links, slats: slatSet, guides: guideSet };
    const gBox = new Map(grooves.map((g) => [g, makeObb(instances[g], GUIDE_REACH)]));
    const gAxis = new Map(grooves.map((g) => { const M = instances[g].M; return [g, unitv([M[1], M[4], M[7]])]; }));
    for (const s of slats) {
        const sb = makeObb(instances[s], GUIDE_REACH);
        if (!sb) continue;
        let near = null;
        const hit = [];
        for (const g of grooves) {
            const gb = gBox.get(g);
            if (!gb || !obbOverlap(sb, gb)) continue;
            hit.push(g);
            const d = Math.hypot(...subv(gb.centre, sb.centre));
            if (!near || d < near.d) near = { g, d };
        }
        if (!near) continue;
        let axis = gAxis.get(near.g);
        if (axis[1] > 0.5) axis = axis.map((v) => -v); // point "up" (-Y) where the groove is vertical, for a stable sign
        // contiguous column of groove bricks continuing the ones the slat stands in
        const col = new Set(hit);
        const lat = (a, b) => { const d = subv(a, b); const t = dotv(d, axis); return Math.hypot(d[0] - axis[0] * t, d[1] - axis[1] * t, d[2] - axis[2] * t); };
        let grew = true;
        while (grew) {
            grew = false;
            for (const g of grooves) {
                if (col.has(g) || Math.abs(dotv(gAxis.get(g), axis)) < COLUMN_PARALLEL) continue;
                const gs = span(gBox.get(g), axis);
                for (const m of col) {
                    if (lat(gBox.get(g).centre, gBox.get(m).centre) > COLUMN_LATERAL) continue;
                    const ms = span(gBox.get(m), axis);
                    if (gs[0] <= ms[1] + COLUMN_GAP + 2 * GUIDE_REACH && gs[1] >= ms[0] - COLUMN_GAP - 2 * GUIDE_REACH) { col.add(g); grew = true; break; }
                }
            }
        }
        let g0 = Infinity, g1 = -Infinity;
        for (const g of col) { const sp = span(gBox.get(g), axis); g0 = Math.min(g0, sp[0] + GUIDE_REACH); g1 = Math.max(g1, sp[1] - GUIDE_REACH); }
        const ss = span(makeObb(instances[s], 0), axis);
        let lo = g0 + SLIDE_ENGAGE - ss[1], hi = g1 - SLIDE_ENGAGE - ss[0];
        lo = Math.min(lo, 0); hi = Math.max(hi, 0);
        // a < b like every other link; `guide` is the travel of b relative to a along `axis`
        const a = Math.min(s, near.g), b = Math.max(s, near.g);
        const guide = b === s ? [lo, hi] : [-hi, -lo];
        links.push({ a, b, kind: 'prismatic', anchor: sb.centre, axis, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'roller slat', guide: guide.map((v) => Math.round(v * 1000) / 1000) });
        slatSet.add(s);
        for (const g of col) guideSet.add(g);
    }
    return { links, slats: slatSet, guides: guideSet };
}
