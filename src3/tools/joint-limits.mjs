/**
 * Joint limits by sweeping.
 *
 * Every remaining movable section pair (child = the smaller section) is swung about its joint axis in LIMIT_STEP steps,
 * both ways, up to half a turn (a prismatic pair is slid along its axis instead), using oriented boxes of each brick's
 * body bounds. Those boxes are BOUNDING boxes: a round, sloped or hollow part fills only part of its box, and real bricks
 * have clearance, so a sweep that treats the boxes as solid stops hinges at 0 degrees for no physical reason. The sweep
 * therefore works on SHRUNK boxes and on penetration DEPTH, not on "do they overlap":
 *
 *   - every box is shrunk by LIMIT_SHRINK plus a fraction of its smallest half extent (thin plates and tiles lose more
 *     than they can afford in relative terms, thick bricks lose proportionally more), round / hollow part classes by a
 *     further LIMIT_SHRINK_ROUND, door leaves by LIMIT_SHRINK_DOOR;
 *   - a (child brick, other brick) pair that overlaps or nearly touches ANYWHERE in the window of +-LIMIT_NEAR_DEG around
 *     the rest pose is "in contact at rest": the joint partner's own fingers, the stud it is pressed on, a blade lying
 *     against a wall. It is never an obstacle by itself; it only blocks when its penetration depth grows more than
 *     LIMIT_DEEP_MARGIN beyond the depth it already had in that window, i.e. when the child really starts to ram it;
 *   - a pair that is clear at rest blocks once it penetrates deeper than LIMIT_PEN_TOL;
 *   - inside the first LIMIT_MIN_DEG degrees only a HARD penetration (LIMIT_HARD_DEPTH) blocks, so a grazing contact
 *     never turns a hinge into a lock; a hinge with a real obstacle right next to it still gets a small limit.
 *
 * Written to `link.limits = [lo, hi]`: radians for revolute / cylindrical (the rotation of the section containing link.b
 * RELATIVE to the section containing link.a, right-handed about link.axis, so lo <= 0 <= hi, omitted when the full +-180
 * degrees are free), LDU for prismatic (the travel of b relative to a along link.axis, always written: a slider with no
 * limit would leave its guide).
 *
 * Connector limits: the LDCad shadow library carries no rotation limits (a SNAP_FGR hinge turns freely as far as the
 * geometry lets it), so there is nothing to fall back to; a link that already carries `limits` (set by an earlier stage,
 * e.g. a slider's guide extent) keeps the intersection of that and the sweep.
 *
 * Plain Node ESM.
 */
import { makeObb, obbPenetration, resizeObb } from './obb.mjs';

/** sweep resolution, degrees (a 1x1 plate swung through a wall is caught at 3; thinner things are not worth the time) */
export const LIMIT_STEP_DEG = 3;
/** sweep range each way, degrees */
export const LIMIT_MAX_DEG = 180;
/** each box half-extent is reduced by this much, LDU, before the fraction below (a stud is 4 high: well above) */
export const LIMIT_SHRINK = 1.5;
/** ... plus this fraction of the box's smallest half extent (real bricks are not solid boxes: their edges are chamfered, their cavities hollow) */
export const LIMIT_SHRINK_FRAC = 0.12;
/** round / hollow part classes (wheels, domes, dishes, hubs, tubes, cones...) lose this much more, LDU: their body box is mostly air at the corners */
export const LIMIT_SHRINK_ROUND = 3;
export const LIMIT_ROUND_DESC = /\b(wheel|tyre|tire|dish|dome|cone|round|cylinder|hub|ball|tube|pipe|hose|sphere|rim|windscreen|canopy|cockpit)\b/i;
/**
 * Door leaves (and the frame that swings with them) are shrunk by this much instead, LDU. A leaf's body box includes the
 * hinge ear that reaches 6 LDU past the peg into the wall (and the paper-thin chamfers a real door clears the frame with),
 * so the plain box would hit the wall brick it sits flush against after a few degrees and a door could never open.
 */
export const LIMIT_SHRINK_DOOR = 7;
/** the pose window around the rest angle in which a touching or overlapping pair counts as "in contact at rest", degrees */
export const LIMIT_NEAR_DEG = 12;
/** boxes (already shrunk) that are this close, LDU, count as nearly touching: the real surfaces are then within a few LDU */
export const LIMIT_NEAR_GAP = 1.5;
/** a pair clear at rest blocks beyond this penetration depth, LDU */
export const LIMIT_PEN_TOL = 1;
/** a pair in contact at rest blocks when its depth exceeds the rest-window depth by this much, LDU */
export const LIMIT_DEEP_MARGIN = 5;
/** below LIMIT_MIN_DEG only a penetration deeper than this (plus the rest depth) blocks, LDU */
export const LIMIT_HARD_DEPTH = 5;
/** the sensible minimum travel of a joint with only grazing blockers, degrees */
export const LIMIT_MIN_DEG = 9;
/** slide step and range, LDU (a groove or rail rarely exceeds 8 studs; a gear rack in its slot is 80 long) */
export const SLIDE_STEP = 2;
export const SLIDE_MAX = 200;
/** a slider keeps at least this much of itself inside its guide, LDU */
export const SLIDE_ENGAGE = 4;
/** an axle (cylindrical link) with less than this much slide room in total, LDU, is held between bushes / beams and becomes a revolute */
export const SLIDE_MIN_ROOM = 6;
/** a sliding axle may penetrate the part it passes through by this much more than at rest, LDU (tighter than a hinge: it should only slide where there is air) */
export const SLIDE_DEEP_MARGIN = 1.5;
const CELL = 48;

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crossv = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unitv = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Rodrigues rotation of vector v about unit axis k by (cos c, sin s) */
function rot(v, k, c, s) {
    const kv = dotv(k, v) * (1 - c);
    const x = crossv(k, v);
    return [v[0] * c + x[0] * s + k[0] * kv, v[1] * c + x[1] * s + k[1] * kv, v[2] * c + x[2] * s + k[2] * kv];
}

/**
 * @param instances instance list (needs .M, .body, .hasBody, .file.desc)
 * @param conns     connection list; movable cross-section links get `.limits`
 * @param secOf     section index per instance
 * @param secMembers section index -> instance ids
 * @param isDoor    (instance) -> bool: shrunk by LIMIT_SHRINK_DOOR
 * @param ignorePair (a, b) -> bool: these two instances never block each other (slider peers: slats of one roller door)
 * @returns statistics
 */
export function computeLimits(instances, conns, secOf, secMembers, isDoor = () => false, ignorePair = () => false) {
    const N = instances.length;
    const obbs = instances.map((inst, k) => {
        const o = makeObb(inst, 0);
        if (!o) return null;
        const minHalf = Math.min(...o.half);
        const s = isDoor(k) ? LIMIT_SHRINK_DOOR : LIMIT_SHRINK + LIMIT_SHRINK_FRAC * minHalf + (LIMIT_ROUND_DESC.test(inst.file?.desc || '') ? LIMIT_SHRINK_ROUND : 0);
        return resizeObb(o, -s);
    });
    // spatial hash of every brick's world AABB (inflated by nothing: the swept boxes are queried by their own AABB)
    const grid = new Map();
    const key = (x, y, z) => x + ',' + y + ',' + z;
    const aabbOf = (o) => {
        const lo = [0, 0, 0], hi = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
            const r = o.half[0] * Math.abs(o.axes[0][k]) + o.half[1] * Math.abs(o.axes[1][k]) + o.half[2] * Math.abs(o.axes[2][k]);
            lo[k] = o.centre[k] - r; hi[k] = o.centre[k] + r;
        }
        return { lo, hi };
    };
    for (let i = 0; i < N; i++) {
        if (!obbs[i]) continue;
        const { lo, hi } = aabbOf(obbs[i]);
        for (let x = Math.floor(lo[0] / CELL); x <= Math.floor(hi[0] / CELL); x++)
            for (let y = Math.floor(lo[1] / CELL); y <= Math.floor(hi[1] / CELL); y++)
                for (let z = Math.floor(lo[2] / CELL); z <= Math.floor(hi[2] / CELL); z++) {
                    const k = key(x, y, z);
                    let l = grid.get(k);
                    if (!l) grid.set(k, (l = []));
                    l.push(i);
                }
    }
    const candidates = (o, out) => {
        out.clear();
        const { lo, hi } = aabbOf(o);
        for (let x = Math.floor((lo[0] - 3) / CELL); x <= Math.floor((hi[0] + 3) / CELL); x++)
            for (let y = Math.floor((lo[1] - 3) / CELL); y <= Math.floor((hi[1] + 3) / CELL); y++)
                for (let z = Math.floor((lo[2] - 3) / CELL); z <= Math.floor((hi[2] + 3) / CELL); z++) {
                    const l = grid.get(key(x, y, z));
                    if (l) for (const q of l) out.add(q);
                }
    };

    // ---- movable section pairs
    const pairs = new Map();
    for (const c of conns) {
        if ((c.kind !== 'revolute' && c.kind !== 'cylindrical' && c.kind !== 'prismatic') || secOf[c.a] === secOf[c.b]) continue;
        const sa = secOf[c.a], sb = secOf[c.b];
        const k = Math.min(sa, sb) + ':' + Math.max(sa, sb) + (c.kind === 'prismatic' ? 'p' : 'r');
        let p = pairs.get(k);
        if (!p) pairs.set(k, (p = { sa, sb, links: [], slide: c.kind === 'prismatic' }));
        p.links.push(c);
        if (c.kind === 'cylindrical') {
            // its SLIDE travel is swept separately (a cylindrical joint turns AND slides)
            const k2 = Math.min(sa, sb) + ':' + Math.max(sa, sb) + 's';
            let p2 = pairs.get(k2);
            if (!p2) pairs.set(k2, (p2 = { sa, sb, links: [], slide: true, cyl: true }));
            p2.links.push(c);
        }
    }

    const stats = { pairs: pairs.size, limited: 0, links: 0, free: 0, ms: 0, boxesTested: 0, slidePairs: 0 };
    const T0 = performance.now();
    const inChild = new Uint8Array(N);
    const near = new Set();
    const steps = Math.round(LIMIT_MAX_DEG / LIMIT_STEP_DEG);
    const nearSteps = Math.round(LIMIT_NEAR_DEG / LIMIT_STEP_DEG);
    const r3 = (v) => Math.round(v * 1000) / 1000;

    for (const p of pairs.values()) {
        const ref = p.links[0];
        // child = the smaller section; a tie takes the side of link.b so that "child rotates" == "b rotates relative to a"
        const childSec = secMembers[p.sa].length < secMembers[p.sb].length ? p.sa : secMembers[p.sb].length < secMembers[p.sa].length ? p.sb : secOf[ref.b];
        const childIds = secMembers[childSec].filter((i) => obbs[i]);
        if (!childIds.length) continue;
        for (const i of secMembers[childSec]) inChild[i] = 1;
        const axis = unitv(ref.axis), P = ref.anchor;

        /** the box of child brick i moved by parameter t: a rotation of t radians about the joint, or a slide of t LDU */
        const moveBox = p.slide
            ? (o, t) => ({ centre: [o.centre[0] + axis[0] * t, o.centre[1] + axis[1] * t, o.centre[2] + axis[2] * t], axes: o.axes, half: o.half })
            : (o, t) => {
                const c = Math.cos(t), s = Math.sin(t);
                const rel = [o.centre[0] - P[0], o.centre[1] - P[1], o.centre[2] - P[2]];
                const r = rot(rel, axis, c, s);
                return { centre: [P[0] + r[0], P[1] + r[1], P[2] + r[2]], axes: o.axes.map((a) => rot(a, axis, c, s)), half: o.half };
            };
        const stepOf = p.slide ? SLIDE_STEP : (LIMIT_STEP_DEG * Math.PI) / 180;
        const nSteps = p.slide ? Math.round(SLIDE_MAX / SLIDE_STEP) : steps;
        const nWin = p.cyl ? 0 : p.slide ? 3 : nearSteps; // the rest window, in steps each way
        const minSteps = p.slide ? 0 : Math.round(LIMIT_MIN_DEG / LIMIT_STEP_DEG);

        // ---- rest window: how deep does each (child brick, other brick) pair penetrate within +-window of the rest pose?
        // A pair that is in the window at all (even only nearly touching) is "in contact at rest" with that baseline depth.
        const rest = new Map(); // i -> Map(q -> depth)
        for (const i of childIds) {
            const m = new Map();
            for (let k = -nWin; k <= nWin; k++) {
                const moved = moveBox(obbs[i], k * stepOf);
                candidates(moved, near);
                for (const q of near) {
                    if (inChild[q] || ignorePair(i, q)) continue;
                    const d = obbPenetration(moved, obbs[q]);
                    if (d >= -LIMIT_NEAR_GAP) m.set(q, Math.max(m.get(q) ?? -Infinity, d));
                }
            }
            rest.set(i, m);
        }

        const sweep = (dir) => {
            for (let k = 1; k <= nSteps; k++) {
                const t = dir * k * stepOf;
                for (const i of childIds) {
                    const moved = moveBox(obbs[i], t);
                    candidates(moved, near);
                    const rm = rest.get(i);
                    for (const q of near) {
                        if (inChild[q] || ignorePair(i, q)) continue;
                        stats.boxesTested++;
                        const d = obbPenetration(moved, obbs[q]);
                        if (d <= 0) continue;
                        const base = rm.get(q);
                        let tol = base === undefined ? LIMIT_PEN_TOL : Math.max(base, 0) + (p.cyl ? SLIDE_DEEP_MARGIN : LIMIT_DEEP_MARGIN);
                        if (k <= minSteps) tol = Math.max(tol, (base === undefined ? 0 : Math.max(base, 0)) + LIMIT_HARD_DEPTH);
                        if (d > tol) return (k - 1) * stepOf;
                    }
                }
            }
            return nSteps * stepOf;
        };
        let hi = sweep(1), lo = -sweep(-1);
        for (const i of secMembers[childSec]) inChild[i] = 0;

        if (p.slide) {
            // a slider must stay in its guide: `link.guide` (set by sliders.mjs) is the travel of b relative to a along
            // link.axis that keeps it engaged; in the child's own travel that is the same range when the child is b's side
            // and the mirrored one when it is a's side
            stats.slidePairs++;
            // All bearings must remain engaged, even after parallel axes have
            // been combined into a single prismatic link.
            for (const l of p.links) {
                if (!l.guide) continue;
                const flip = (secOf[l.b] !== childSec) !== (dotv(unitv(l.axis), axis) < 0);
                const [low, high] = l.guide;
                lo = Math.max(lo, flip ? -high : low);
                hi = Math.min(hi, flip ? -low : high);
            }
            if (p.cyl) {
                hi = Math.max(hi, 0); lo = Math.min(lo, 0);
                for (const l of p.links) {
                    const f = (secOf[l.b] === childSec ? 1 : -1) * (dotv(unitv(l.axis), axis) >= 0 ? 1 : -1);
                    if (hi - lo < SLIDE_MIN_ROOM) { l.kind = 'revolute'; delete l.slideLimits; stats.slideToRevolute = (stats.slideToRevolute || 0) + 1; }
                    else { l.slideLimits = (f > 0 ? [lo, hi] : [-hi, -lo]).map(r3); stats.slideKept = (stats.slideKept || 0) + 1; }
                }
                continue;
            }
            hi = Math.max(hi, 0); lo = Math.min(lo, 0);
            stats.limited++;
            for (const l of p.links) {
                const s = dotv(unitv(l.axis), axis) >= 0 ? 1 : -1;
                const f = (secOf[l.b] === childSec ? 1 : -1) * s;
                l.limits = f > 0 ? [r3(lo), r3(hi)] : [r3(-hi), r3(-lo)];
                stats.links++;
            }
            continue;
        }

        // limits [lo, hi] (radians) are the CHILD's rotation about `axis`; express per link as b relative to a about link.axis
        if (-lo >= (LIMIT_MAX_DEG * Math.PI) / 180 - 1e-6 && hi >= (LIMIT_MAX_DEG * Math.PI) / 180 - 1e-6) { stats.free++; continue; }
        stats.limited++;
        for (const l of p.links) {
            const s = dotv(unitv(l.axis), axis) >= 0 ? 1 : -1; // l.axis = s * axis
            // child is b's section: phi(b rel a about l.axis) = s * theta ; child is a's section: phi = -s * theta
            const f = (secOf[l.b] === childSec ? 1 : -1) * s;
            l.limits = f > 0 ? [r3(lo), r3(hi)] : [r3(-hi), r3(-lo)];
            stats.links++;
        }
    }
    stats.ms = performance.now() - T0;
    return stats;
}
