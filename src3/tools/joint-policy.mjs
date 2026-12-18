/**
 * Movable-joint policy: decides which of the matched connections may really move.
 *
 * The matcher in snaps.mjs is purely geometric: it finds every coaxial pin / axle / clip / finger pair, whether or not
 * that pair moves in a real set. A model built from it has hundreds of "joints" that are rigid in the box (a friction
 * pin holds a beam still, a stud-on-stud connection of two 1x1 round bricks needs a lot of force to twist, a minifig
 * arm pin looks exactly like a stud), and the player's gravity-gun grabber then swings things that should stay put.
 *
 * Policy, in one sentence: things move only where they move in a real set in normal play.
 *
 *   MOVES     click hinges (finger snaps), hinge bricks / plates, hinge control sticks, ratchet hinges, turntables,
 *             ball joints, minifig joints (arm-torso, hand-arm, head-torso, leg-hips), a clip gripping a bar (about
 *             the BAR's axis), a pin or an axle in a round hole.
 *   RIGID     every stud connection (any number of studs, except a turntable), offset pin braces,
 *             anything detected only by the heuristic fallback that has no real axis.
 *
 * Everything that is data (which part numbers, which description patterns) is in the tables directly below; to teach
 * the tool about a part, add it there. The functions further down only apply the tables.
 *
 * Plain Node ESM, no dependencies.
 */
import { makeObb, obbOverlap } from './obb.mjs';

// ---------------------------------------------------------------- part tables (extend here)

/**
 * Technic pins / axle pins that grip their hole with friction ridges, so they hold a beam still. Matching is by part
 * number OR by an LDraw description containing "friction" on a pin (2780 "Pin with Friction and Slots", 6558 "Pin Long
 * with Friction and Slot", 43093 "Axle Pin with Friction"...). The numbers below are the ones whose description does not
 * say so: 32054 is "Pin Long with Stop Bush" but has friction ridges; 65304, 11214, 15100, 18651 are friction pins /
 * friction axle pins in the current catalogue.
 */
export const FRICTION_PIN_IDS = new Set(['2780', '6558', '32054', '43093', '65304', '11214', '15100', '18651']);
/**
 * Pins that spin freely in a round hole (documentation of the decision; anything that is not friction is free):
 * 3673 Technic Pin, 4274 Technic Pin 1/2, 32002 Technic Pin 3/4 (description says nothing about friction), 3749 Technic
 * Axle Pin (axle end fixed in an axle hole, pin end free; the pair axle-hole is fixed anyway, so only the pin end moves).
 */
export const FRICTIONLESS_PIN_IDS = new Set(['3673', '4274', '32002', '3749']);

/** Turntables: matched by part number or by a description starting with "Turntable" / "Technic Turntable" (a leading "~" is LDraw's "obsolete" mark). */
export const TURNTABLE_IDS = new Set(['3403', '3404', '3680', '3679', '61485', '99009', '99010', '2855', '2856', '30516', '30658', '10179 - 30658', '3403c01', '3404c01']);
export const TURNTABLE_DESC = /^~?(technic )?turntable/i;
/** half of a turntable: "top" / "base" (a "Bottom" half counts as base) */
export const TURNTABLE_TOP = /\btop\b/i;
export const TURNTABLE_BASE = /\b(base|bottom)\b/i;

/** Parts whose own geometry is a hinge. Their links to their partner half are movable whatever the snap kind says. */
export const HINGE_DESC = /hinge|control stick|ratchet|swivel/i;

/**
 * Minifig body parts, by description. Only these four pairings are joints; every other pairing of minifig parts (hips
 * to torso, hair to head...) is a stud connection like any other.
 */
export const MINIFIG_ROLE = [
    ['torso', /^~?minifig torso/i],
    ['arm', /^~?minifig arm\b/i],
    ['hand', /^~?minifig hand\b/i],
    ['head', /^~?minifig head\b/i],
    ['hips', /^~?minifig hips/i],
    ['leg', /^~?minifig leg\b/i],
];
export const MINIFIG_JOINTS = [['arm', 'torso'], ['hand', 'arm'], ['head', 'torso'], ['leg', 'hips']];

/**
 * Door leaves: a door part turns on two pegs (the top one is a stud, the bottom one a stud / ring) at its own local
 * origin along local Y (LDraw door parts 3821/3822/3861/4344 are all modelled that way). The matcher sees those pegs as
 * ordinary studs and welds the leaf shut. Frames, rails and roller doors are not leaves.
 */
export const DOOR_LEAF = /^~?door\b/i;
export const DOOR_NOT_LEAF = /frame|rail|roller|handle/i;
/**
 * A door FRAME ("Door 1 x 4 x 5 Frame", 4343): the shell around a leaf. Whether it is the wall's frame or the leaf's own shell
 * is decided by its connectors, not by its name: a frame whose own snaps engage something (its pegs sit in the wall) is
 * the wall's and stays where it is; a frame with no engaged connector at all (nothing holds it but the box of the wall it
 * stands in) can only be carried by the leaf it surrounds, so it is welded to that leaf and swings with it.
 */
export const DOOR_FRAME = /^~?door\b.*\bframe\b/i;

/**
 * Parts that ROTATE or whose connection is purposely loose: wheels, tyres, rims, hubs, gears, worms, turntable halves, hinge
 * leaves, swivels, ball joints, clips, magnets. A touch (a contact link, a proximity fallback) says nothing about how such a
 * part is attached, only that it is near something, and welding it would glue the part across its own rotation. The
 * connector data (and the spinner-mount pass for the unattached ones) is the only evidence accepted for them.
 */
export const ROTOR_DESC = /\b(wheel|tyre|tire|rim|hub|gear|worm|turntable|hinge|swivel|magnet|ball joint)\b|\bwith clip\b|\bclip\b/i;

/**
 * Magnet parts. The magnet BODY (a cylinder, a train coupler) is what attracts; the casing and the holder are what carry it.
 * Matched by description because LDCad's data for them is hinge-like fingers between casing and holder, never a magnet-to-magnet
 * connector (and 70023, the cylinder, has none at all): a part CLASS, not a model's part list.
 */
/**
 * The rotors that stay out of EVERY fallback (contact, proximity): hinge leaves are not in this list. A hinge half is the body of
 * the part built on it (a foot brick sitting in a hinge brick, a plate on a hinge plate), so the part it carries may be welded to
 * it by touch; what must never happen is a weld between the two halves of a hinge, which the callers check separately.
 */
export const ROTOR_HARD = /\b(wheel|tyre|tire|rim|hub|gear|worm|turntable|swivel|magnet|ball joint)\b|\bwith clip\b|\bclip\b/i;
export const NOT_A_WHEEL = /\b(bike|motorcycle|cycle|forks?|frame|chassis|arch|holder|bearing|barrow|guard|mudguard|fender|fairing|vehicle|base)\b|\d\s*wheel\b|wheel\s*(arch|holder|bearing)/i;
/**
 * Track links of caterpillar / tank treads ("Technic Tread Segment", "Track Link", "Chain Link"). A closed track is hundreds of
 * hinged links; as joints they are a ring of dozens of tiny sections that cannot move as a tree anyway. A track is one rigid body
 * here: every link welded to its neighbours, and never contact-welded to the sprockets it runs on.
 */
export const TRACK_DESC = /\b(tread|track)\s+(segment|link|section|piece)\b|\bchain link\b|\btread\b|\btrack link/i;
export const MAGNET_ANY = /\bmagnet\b/i;
export const MAGNET_CARRIER = /\b(casing|holder)\b/i;

/**
 * Roller-door slats and the grooved bricks that guide them ("Brick 1 x 2 with Groove": the groove runs along the brick's own
 * height). No snap data exists for either: the slat is a loose panel in a channel, so this class pair is the only evidence.
 */
export const SLAT_DESC = /roller door/i;
export const GROOVE_GUIDE = /^~?brick\b.*\bwith groove\b/i;

/** steering linkage: arms, racks, tie rods and knuckles hold a wheel that turns about a (roughly vertical) kingpin */
export const STEERING_DESC = /steering|kingpin|knuckle/i;
/** a peg link counts as the hinge when it lies this close to the leaf's hinge line, LDU */
export const DOOR_PEG_TOL = 4;

/** A heuristic link only keeps a movable kind if it carries a real axis AND is one of these legacy types. */
export const HEURISTIC_MOVABLE_TYPES = /^(friction-pin-in-hole|pin-in-hole|axle-in-roundhole|click-hinge)$/;

// ---------------------------------------------------------------- part info

/** `parts/3001.dat` -> `3001`; unofficial parts keep their whole name without extension */
export const partId = (name) => name.replace(/^parts\//, '').replace(/\.dat$/, '');

/** Per distinct part file: what the tables above say about it. */
export function classifyPart(file) {
    const id = partId(file.name);
    const desc = file.desc || '';
    const info = { id, desc };
    info.friction = FRICTION_PIN_IDS.has(id) || (/friction/i.test(desc) && /\bpin\b/i.test(desc));
    info.turntable = TURNTABLE_IDS.has(id) || TURNTABLE_DESC.test(desc) ? (TURNTABLE_TOP.test(desc) ? 'top' : TURNTABLE_BASE.test(desc) ? 'base' : 'part') : null;
    info.hinge = HINGE_DESC.test(desc);
    info.door = DOOR_LEAF.test(desc) && !DOOR_NOT_LEAF.test(desc);
    info.doorFrame = DOOR_FRAME.test(desc);
    // "Bike 2 Wheel Motorcycle Forks", "Wheel Arch", "Wheel Holder": the word "wheel" there names what the part is FOR, not that it spins
    const adj = NOT_A_WHEEL.test(desc) ? desc.replace(/\bwheels?\b/gi, ' ') : desc;
    info.spinner = /\b(wheel|hub|tyre|tire)\b/i.test(adj) && !/\btyre|tire\b/i.test('') ;
    // minifig chains (30104k02, 60169k02: "Minifig Chain Link") are ropes, not tank tracks
    info.track = TRACK_DESC.test(desc) && !/\btrain\b|\brail|sprocket|tyre|tire|minifig|\bhose\b|\bstring\b/i.test(desc);
    info.tyre = /\b(tyre|tire)\b/i.test(adj);
    info.rotor = ROTOR_DESC.test(adj);
    info.rotorHard = ROTOR_HARD.test(adj);
    info.hingeLeaf = info.rotor && !info.rotorHard && /hinge|control stick|ratchet/i.test(desc);
    info.magnet = MAGNET_ANY.test(desc) ? (MAGNET_CARRIER.test(desc) ? 'carrier' : 'body') : null;
    info.slat = SLAT_DESC.test(desc);
    info.groove = GROOVE_GUIDE.test(desc);
    info.steering = STEERING_DESC.test(desc);
    info.minifig = null;
    for (const [role, re] of MINIFIG_ROLE) if (re.test(desc)) info.minifig = role;
    return info;
}

const isGear = (i) => /\bgear\b|\bworm\b/i.test(i.desc) && !/\brack\b/i.test(i.desc);

/** is (roleA, roleB) one of the minifig joints? */
export const isMinifigJoint = (ra, rb) => !!ra && !!rb && MINIFIG_JOINTS.some(([x, y]) => (x === ra && y === rb) || (x === rb && y === ra));

// ---------------------------------------------------------------- policy

const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
const lenv = (a) => Math.hypot(a[0], a[1], a[2]);

/**
 * Applies the policy to `conns` IN PLACE (links are rewritten or removed, synthesized joints are appended).
 * `instances[i]` needs `.file` (name, desc), `.M` (12 matrix, LDraw order a..i x y z).
 * Returns statistics for the report.
 */
export function applyJointPolicy(conns, instances) {
    const infoOf = new Map();
    const info = (i) => {
        const f = instances[i].file;
        let x = infoOf.get(f);
        if (!x) infoOf.set(f, (x = classifyPart(f)));
        return x;
    };
    const stats = {
        movableIn: conns.filter((c) => c.kind !== 'fixed').length,
        toFixed: {}, // reason -> links turned rigid
        kept: {}, // reason -> links that stay movable
        droppedStudWelds: 0, // stud-only fixed links removed from a hinge / minifig joint pair
        minifigRevolute: 0, // fixed minifig links turned into joints (the arm pin that looked like a stud)
        minifigNoAxis: 0, // minifig joint pairs that stay rigid (only a contact link was found)
        turntablesSynthesized: 0,
    };

    // ---- group links per instance pair
    const byPair = new Map();
    for (const c of conns) {
        const k = Math.min(c.a, c.b) + ':' + Math.max(c.a, c.b);
        let l = byPair.get(k);
        if (!l) byPair.set(k, (l = []));
        l.push(c);
    }

    const remove = new Set();
    for (const links of byPair.values()) {
        const ia = info(links[0].a), ib = info(links[0].b);
        const mini = isMinifigJoint(ia.minifig, ib.minifig);
        const moving = links.filter((c) => c.kind !== 'fixed');
        const rigid = links.filter((c) => c.kind === 'fixed');

        if (mini) {
            // A minifig joint is a joint. Its pin (arm: `R 5 2`) looks like a stud to the matcher, which is how the arm
            // used to be welded to the torso AND hinged to it. Keep the movable link(s), drop the weld that is only a stud.
            if (moving.length) {
                for (const c of moving) bump(stats.kept, 'minifig joint');
                for (const c of rigid) if (c.source !== 'contact') { remove.add(c); stats.droppedStudWelds++; }
            } else {
                // no movable link at all: the pin was matched as a stud only. Its link carries the pin axis, so reuse it.
                const stud = rigid.find((c) => c.source === 'ldcad' && c.via === 'cyl');
                if (stud) {
                    stud.kind = 'revolute';
                    stats.minifigRevolute++;
                    bump(stats.kept, 'minifig joint');
                    for (const c of rigid) if (c !== stud && c.source !== 'contact') { remove.add(c); stats.droppedStudWelds++; }
                } else stats.minifigNoAxis++;
            }
            for (const c of moving) c.jointType = 'minifig';
            continue;
        }

        if (ia.minifig && ib.minifig) {
            // two minifig parts that are not one of the four joints (hips on torso, hair on head, arm near hips...):
            // an ordinary stud connection. A proximity "grip" between them is just two parts being close: drop it,
            // welding it would nail an arm to the hips.
            for (const c of moving) {
                if (c.source === 'heuristic' && !c.axisReal) { remove.add(c); bump(stats.toFixed, 'minifig neighbours (dropped)'); }
                else { c.kind = 'fixed'; bump(stats.toFixed, 'minifig stud'); }
            }
            continue;
        }

        if (ia.track && ib.track) {
            // two links of a track: rigid (the track is one body); a movable pin between them becomes a weld
            for (const c of moving) { c.kind = 'fixed'; c.axis = c.axis || [0, -1, 0]; bump(stats.toFixed, 'track link'); }
            continue;
        }
        if (ia.tyre !== ib.tyre && ia.spinner && ib.spinner && rigid.length && moving.length) {
            // a tyre sits on its rim: rigid. A second, movable link between the same two parts is the matcher seeing the rim's axle in the tyre's bore
            for (const c of moving) { remove.add(c); bump(stats.toFixed, 'tyre on rim (movable duplicate dropped)'); }
            continue;
        }
        if (rigid.length && (isGear(ia) || isGear(ib))) {
            // A gear has no studs and sits on its axle. A heuristic box-overlap "stud" link to a beam or plate (crown
            // gear 3650c on a 3738) is a gear lying against a part, not an attachment; the axle link is what holds it.
            for (const c of rigid) if (c.source === 'heuristic') { remove.add(c); bump(stats.toFixed, 'gear heuristic weld (dropped)'); }
        }
        let keptJoint = false;
        for (const c of moving) {
            const why = decide(c, ia, ib);
            if (why.keep) { bump(stats.kept, why.reason); keptJoint = keptJoint || why.designed; c.jointType = why.reason; }
            else { c.kind = 'fixed'; c.axis = c.axis || [0, -1, 0]; bump(stats.toFixed, why.reason); }
        }
        // a hinge / control-stick pair is held together by its own joint; a stud-only weld between the same two parts is
        // the matcher seeing the stud on a hinge part, not a second connection
        if (keptJoint) for (const c of rigid) if (c.source === 'ldcad' && c.snapPairs > 0 && c.studPairs === c.snapPairs) { remove.add(c); stats.droppedStudWelds++; }
        // A REAL movable connector between two parts outranks weaker rigid evidence between the same two parts:
        //  - a heuristic box-overlap "stud" link (the matcher saw a bar lying in a plate's open stud), always;
        //  - a stud-only ldcad link when the movable one is a clip on a bar. The clip hole and the bar coincide, and the same
        //    two parts also match through a stud of the clip part (2555 / 4081b / 61252 carry a stud under the clip): for THIS
        //    pair the clip-on-bar revolute wins, while the clip part stays welded to whatever else it is studded on
        //    (those are other pairs, untouched here).
        const realMoving = moving.filter((c) => c.kind !== 'fixed' && c.source === 'ldcad');
        if (realMoving.length) {
            const clipWins = realMoving.some((c) => c.via === 'clip');
            for (const c of rigid) {
                if (remove.has(c)) continue;
                if (c.source === 'heuristic' || (clipWins && c.source === 'ldcad' && c.snapPairs > 0 && c.studPairs === c.snapPairs)) { remove.add(c); bump(stats.toFixed, clipWins && c.source === 'ldcad' ? 'stud weld dropped (clip on bar wins)' : 'heuristic weld dropped (real joint on the pair)'); }
            }
        }
    }
    for (let i = conns.length - 1; i >= 0; i--) if (remove.has(conns[i])) conns.splice(i, 1);

    // ---- doors: pegs of a door leaf are its hinge
    stats.doorHinges = 0;
    stats.doorLeaves = new Set();
    for (const c of conns) {
        if (c.kind !== 'fixed' || c.source === 'contact') continue;
        const ia = info(c.a), ib = info(c.b);
        if (ia.door === ib.door) continue; // leaf <-> non-leaf only
        const leaf = ia.door ? c.a : c.b;
        const M = instances[leaf].M;
        const ay = [M[1], M[4], M[7]], l = lenv(ay) || 1;
        const axis = ay.map((v) => v / l), O = [M[9], M[10], M[11]];
        const w = [c.anchor[0] - O[0], c.anchor[1] - O[1], c.anchor[2] - O[2]];
        const t = dotv(w, axis);
        if (Math.hypot(w[0] - axis[0] * t, w[1] - axis[1] * t, w[2] - axis[2] * t) > DOOR_PEG_TOL) continue;
        c.kind = 'revolute';
        c.axis = axis;
        c.anchor = O;
        c.jointType = 'door';
        stats.doorHinges++;
        stats.doorLeaves.add(leaf);
        bump(stats.kept, 'door peg');
    }

    // ---- door frames: the shell that swings with the leaf (see DOOR_FRAME). A frame with no connector engaged at all can only
    // be carried by the leaf it surrounds; welding it there also keeps contact links from gluing it to the wall.
    stats.doorFrames = new Set();
    {
        const engaged = new Set();
        for (const c of conns) if (c.source !== 'contact') { engaged.add(c.a); engaged.add(c.b); }
        const leafBox = new Map();
        for (const l of stats.doorLeaves) leafBox.set(l, makeObb(instances[l], 2));
        for (let i = 0; i < instances.length; i++) {
            if (!info(i).doorFrame || engaged.has(i)) continue;
            const fb = makeObb(instances[i], 2);
            if (!fb) continue;
            let best = null;
            for (const [l, lb] of leafBox) {
                if (!lb || !obbOverlap(fb, lb)) continue;
                const d = Math.hypot(lb.centre[0] - fb.centre[0], lb.centre[1] - fb.centre[1], lb.centre[2] - fb.centre[2]);
                if (!best || d < best.d) best = { l, d };
            }
            if (!best) continue;
            conns.push({ a: Math.min(i, best.l), b: Math.max(i, best.l), kind: 'fixed', anchor: leafBox.get(best.l).centre, axis: [0, -1, 0], source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'door frame' });
            stats.doorFrames.add(i);
            bump(stats.kept, 'door frame carried by its leaf');
        }
    }

    // ---- turntables: the matcher has no snap data for most of them (only 30516 / 30658 in the Falcon), so pair every
    // "top" with the "base" it sits on, about the base's own Y axis (LDraw turntable parts are modelled around local Y)
    const tt = [];
    for (let i = 0; i < instances.length; i++) if (info(i).turntable) tt.push(i);
    const col = (M, j) => [M[j], M[3 + j], M[6 + j]];
    for (const t of tt) {
        if (info(t).turntable !== 'top') continue;
        let best = null;
        for (const b of tt) {
            if (info(b).turntable !== 'base') continue;
            const Mt = instances[t].M, Mb = instances[b].M;
            const ay = col(Mb, 1), l = lenv(ay) || 1;
            const axis = ay.map((v) => v / l);
            const ty = col(Mt, 1), lt = lenv(ty) || 1;
            if (Math.abs(dotv(axis, ty) / lt) < 0.98) continue;
            const d = [Mt[9] - Mb[9], Mt[10] - Mb[10], Mt[11] - Mb[11]];
            const ax = dotv(d, axis);
            const lat = Math.hypot(d[0] - axis[0] * ax, d[1] - axis[1] * ax, d[2] - axis[2] * ax);
            if (lat > 6 || Math.abs(ax) > 40) continue;
            if (!best || lat + Math.abs(ax) < best.score) best = { b, axis, score: lat + Math.abs(ax), anchor: [Mb[9], Mb[10], Mb[11]] };
        }
        if (!best) continue;
        const k = (x, y) => Math.min(x, y) + ':' + Math.max(x, y);
        void k;
        const existing = conns.filter((c) => (c.a === t && c.b === best.b) || (c.a === best.b && c.b === t));
        if (existing.some((c) => c.kind !== 'fixed')) continue;
        for (const c of existing) conns.splice(conns.indexOf(c), 1);
        conns.push({ a: Math.min(t, best.b), b: Math.max(t, best.b), kind: 'revolute', anchor: best.anchor, axis: best.axis, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'turntable' });
        stats.turntablesSynthesized++;
        bump(stats.kept, 'turntable (synthesized)');
    }
    stats.doorLeaves = [...stats.doorLeaves];
    stats.doorFrames = [...stats.doorFrames];

    stats.movableOut = conns.filter((c) => c.kind !== 'fixed').length;
    return stats;
}

/** keep this movable link movable? { keep, reason, designed } (designed: the link is a purpose-built joint) */
function decide(c, ia, ib) {
    if (c.via === 'fingers') return { keep: true, reason: 'click hinge', designed: true };
    if (c.source === 'heuristic') {
        // the heuristic fallback only knows pins, axles and click hinges by their primitives; its other "revolute"
        // links (grips on bars by proximity, bars in open studs) have no axis at all and used to get [0,-1,0]
        if (!c.axisReal) return { keep: false, reason: 'heuristic without axis' };
        if (!HEURISTIC_MOVABLE_TYPES.test(c.heurType || '')) return { keep: false, reason: 'heuristic type ' + c.heurType };
        if (c.heurType === 'click-hinge') return { keep: true, reason: 'click hinge (heuristic)', designed: true };
    }
    if (c.kind === 'spherical') return { keep: true, reason: 'ball joint', designed: true };
    if (ia.turntable && ib.turntable) return { keep: true, reason: 'turntable', designed: true };
    if (ia.hinge || ib.hinge) return { keep: true, reason: 'hinge part', designed: true };
    if (c.maleStudAll) return { keep: false, reason: 'stud' };
    if (c.via === 'clip' || c.clipAll) return { keep: true, reason: 'clip on bar' };
    // Resolve these after the structural loops. Treating every pin as a
    // separate rotor during loop reduction can weld nearby free axles shut.
    if ((ia.friction || ib.friction) && c.kind === 'revolute') {
        c.pinPivot = true;
        return { keep: false, reason: 'friction pin' };
    }
    return { keep: true, reason: 'pin / axle in round hole' };
}

// A friction fit resists rotation but still makes a usable pivot. Seat a
// through-pin on one side so the solver sees a single hinge between beams.
// An axle pin already seated in a cross hole needs no additional seat.
export function resolvePinBraces(conns, info, stats, sameLine) {
    const pins = new Map(), fixed = new Set();
    const candidates = conns.filter(c => c.pinPivot);
    if (!candidates.length) return;
    for (const c of conns) {
        if (c.kind === 'fixed' && !c.pinPivot) { fixed.add(c.a); fixed.add(c.b); }
    }
    for (const c of candidates) {
        for (const i of [c.a, c.b]) {
            if (!info(i).friction || fixed.has(i)) continue;
            if (!pins.has(i)) pins.set(i, []);
            pins.get(i).push(c);
        }
    }
    const seated = new Set();
    for (const links of pins.values()) {
        if (links.length > 1 && !links.some(c => seated.has(c))) seated.add(links[0]);
    }

    // Test the whole pivot line together. Two pins facing each other
    // support a hinge, while two parallel pins in different holes brace it.
    const adjacency = new Map();
    for (const c of conns) {
        for (const i of [c.a, c.b]) {
            if (!adjacency.has(i)) adjacency.set(i, []);
            adjacency.get(i).push(c);
        }
    }
    for (const pivot of candidates) {
        if (seated.has(pivot)) continue;
        const seen = new Set([pivot.a]);
        for (const i of seen) {
            for (const c of adjacency.get(i)) {
                if (c.pinPivot && !seated.has(c) && sameLine(pivot, c)) continue;
                seen.add(c.a === i ? c.b : c.a);
            }
            if (seen.has(pivot.b)) break;
        }
        if (seen.has(pivot.b)) continue;
        pivot.kind = 'revolute';
        pivot.jointType = 'friction pin';
        stats.toFixed['friction pin']--;
        bump(stats.kept, 'friction pin');
        stats.movableOut++;
    }
}
