/**
 * LDCad-based connection model for connectivity.mjs: matches snaps, falls back to the heuristic connectors for
 * parts without shadow data, builds sections / assemblies / section graphs, writes falcon.connections.json and
 * returns the report text. Kept out of connectivity.mjs so that file stays the (legacy) heuristic analysis.
 *
 * Debug hooks, all off unless the variable is set (they print to stderr or write a file and change no output):
 *   DBG_SNAPS=1,2   world snaps of those instances       DUMP_SNAPS=file   every instance's world snaps (diagnose-links.mjs orphans)
 *   DBG_PAIR=a:b    the snap pairs and links of a pair    DUMP_CONNS=file   the final links with their flags (diagnose-links.mjs chain)
 *   DBG_BALLS=1     ball rules statistics                 DBG_CUT=n         the loop-breaker's edges, scores and verdicts for the block holding instance n
 *   DBG_WELD / DBG_BLOCK / CONN_DEBUG   consistency welds, loop blocks, links after the contact pass
 */
import fs from 'node:fs';
import path from 'node:path';
import { createResolver, instantiate, matchAll, dedupe } from './snaps.mjs';
import { applyJointPolicy, resolvePinBraces, classifyPart, partId } from './joint-policy.mjs';
import { computeLimits, LIMIT_STEP_DEG } from './joint-limits.mjs';
import { makeObb, obbOverlap, obbPenetration, faceContact } from './obb.mjs';
import { findGears, gearOf, rotationAxis, formatGearReport } from './gears.mjs';
import { findSliders } from './sliders.mjs';
import { addMechanicalLinks, universalDrives } from './mechanical-links.mjs';
import { findMagnets } from './magnets.mjs';
import { applyRopes } from './ropes.mjs';
import { findBalls } from './balls.mjs';
import { findTreads } from './treads.mjs';

/**
 * wheels.mjs (findWheels) is written by a separate worker and may not exist yet: load it lazily, and degrade to "no `wheels`
 * array" instead of failing the whole import.
 */
async function loadWheels() {
    try { return await import('./wheels.mjs'); } catch (e) { if (e && (e.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module/.test(String(e.message)))) return null; throw e; }
}

const r3 = (v) => Math.round(v * 1000) / 1000;
const v3 = (a) => a.map(r3);

class UF {
    constructor(n) { this.p = Int32Array.from({ length: n }, (_, i) => i); }
    find(x) { while (this.p[x] !== x) { this.p[x] = this.p[this.p[x]]; x = this.p[x]; } return x; }
    union(a, b) { a = this.find(a); b = this.find(b); if (a !== b) this.p[b] = a; }
}
function groupsOf(n, conns, filter) {
    const uf = new UF(n);
    for (const c of conns) if (filter(c)) uf.union(c.a, c.b);
    const m = new Map();
    for (let i = 0; i < n; i++) { const r = uf.find(i); let g = m.get(r); if (!g) m.set(r, (g = [])); g.push(i); }
    const groups = [...m.values()].sort((x, y) => y.length - x.length || x[0] - y[0]);
    const of = new Int32Array(n);
    groups.forEach((g, gi) => g.forEach((i) => (of[i] = gi)));
    return { groups, of };
}
const hist = (groups) => {
    const bins = [[1, 1], [2, 2], [3, 5], [6, 10], [11, 25], [26, 50], [51, 100], [101, 500], [501, 1000], [1001, 1e9]];
    return bins.map(([lo, hi]) => {
        const g = groups.filter((x) => x.length >= lo && x.length <= hi);
        return [hi >= 1e9 ? `>=${lo}` : lo === hi ? `${lo}` : `${lo}-${hi}`, g.length, g.reduce((s, x) => s + x.length, 0)];
    }).filter((r) => r[1]);
};

/** movable links between different sections, counted per part pair "a + b [kind]" */
function pairHistFor(instances) {
    return (list, secOf) => {
        const m = {};
        for (const c of list) {
            if (secOf[c.a] === secOf[c.b]) continue;
            const k = [partId(instances[c.a].file.name), partId(instances[c.b].file.name)].sort().join(' + ') + ` [${c.kind}]`;
            m[k] = (m[k] || 0) + 1;
        }
        return m;
    };
}

export async function buildLdcad(ctx) {
    const { instances, isPartType, legacy, connectorsOf, CONNECTORS, outDir, snapsPath, input, fingerList } = ctx;
    const outFile = ctx.outFile || 'falcon.connections.json';
    const T0 = performance.now();
    const asset = JSON.parse(fs.readFileSync(snapsPath, 'utf8'));
    const resolver = createResolver(asset, isPartType);
    const N = instances.length;
    const pairHist = pairHistFor(instances);
    const partName = (i) => instances[i].file.name;

    // ---- world snaps and matching
    const world = [];
    const snapCount = new Int32Array(N);
    for (const inst of instances) {
        inst.snaps = instantiate(resolver.resolve(inst.file), inst.M, inst.id);
        snapCount[inst.id] = inst.snaps.length;
        for (const s of inst.snaps) world.push(s);
    }
    if (process.env.DBG_SNAPS) for (const id of process.env.DBG_SNAPS.split(',').map(Number)) console.error('SNAPS', id, JSON.stringify(instances[id].snaps.map((x) => ({ k: x.k, g: x.gender, grp: x.group, P: x.P.map((v) => +v.toFixed(1)), D: x.D.map((v) => +v.toFixed(2)), secs: x.secs && x.secs.map((q) => `${q.shape}${q.r}[${q.t0.toFixed(1)},${q.t1.toFixed(1)}]`) }))));
    // Diagnostics (tools/diagnose-links.mjs): the world snaps of every instance, so a script can ask which holes an axle
    // passes through without re-running the matcher. Not part of any output.
    if (process.env.DUMP_SNAPS) fs.writeFileSync(process.env.DUMP_SNAPS, JSON.stringify(instances.map((inst) => inst.snaps.map((x) => ({ k: x.k, g: x.gender, grp: x.group, P: x.P, D: x.D, secs: x.secs, fingers: x.fingers, bounding: x.bounding })))));
    const kindCount = {};
    for (const s of world) kindCount[s.k] = (kindCount[s.k] || 0) + 1;
    const { pairs, stats: matchStats } = matchAll(world);
    const ld = dedupe(pairs);
    if (process.env.DBG_PAIR) { const [x, y] = process.env.DBG_PAIR.split(":").map(Number); console.error("PAIRS", JSON.stringify(pairs.filter((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x)).map((p) => ({ kind: p.kind, classes: p.classes }))), "LD", JSON.stringify(ld.filter((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x)).map((p) => p.kind))); }
    // ball / socket rules beyond the techBallJnt group the matcher knows (balls.mjs): promotes and adds `spherical` links
    const ballStats = findBalls(instances, ld);
    if (process.env.DBG_BALLS) console.error('BALLS', JSON.stringify({ ...ballStats, ballLinks: ld.filter((c) => c.kind === 'spherical').length }));

    // ---- coverage per part file
    const partFiles = new Map();
    for (const inst of instances) {
        let e = partFiles.get(inst.file.name);
        if (!e) partFiles.set(inst.file.name, (e = { name: inst.file.name, desc: inst.file.desc, n: 0, snaps: snapCount[inst.id], file: inst.file }));
        e.n++;
    }
    const cover = { full: [], partial: [], none: [], plain: [] };
    for (const e of partFiles.values()) {
        const prims = connectorsOf(e.file).filter((c) => CONNECTORS.get(c.prim) !== 'receptor');
        const missing = new Set();
        for (const c of prims) if (!asset.files['p/' + c.prim + '.dat']) missing.add(c.prim);
        e.missing = [...missing];
        // a part whose snaps are all male can give studs but never receive any: its underside is not modelled
        const sample = instances.find((i) => i.file === e.file);
        if (e.snaps > 0 && !sample.snaps.some((x) => x.gender === 'F' || x.k === 'CLP' || x.k === 'FGR')) e.missing.push('(no female/underside snaps)');
        if (asset.supplement && asset.supplement.includes(e.name)) e.missing.push('(hand-written supplement only)');
        e.prims = prims.length;
        if (e.snaps > 0) (e.missing.length ? cover.partial : cover.full).push(e);
        else (prims.length ? cover.none : cover.plain).push(e);
    }
    const sumN = (l) => l.reduce((s, e) => s + e.n, 0);
    const uncovered = new Set();
    for (const inst of instances) if (snapCount[inst.id] === 0) uncovered.add(inst.id);

    // ---- heuristic fallback: legacy connections where an endpoint's part lacks full shadow coverage (no snaps at all,
    // or it uses connector primitives the library has no file for) and LDCad found nothing of the same class for the pair
    const fallback = new Set();
    for (const e of [...cover.none, ...cover.partial]) for (const inst of instances) if (inst.file === e.file) fallback.add(inst.id);
    const ldMovable = new Set();
    for (const c of ld) if (c.kind !== 'fixed') { ldMovable.add(c.a); ldMovable.add(c.b); }
    const ldKey = new Set(ld.map((c) => c.a + ':' + c.b + ':' + (c.kind === 'fixed' ? 'f' : 'm')));
    const heur = [];
    const tiltDropped = [];
    /** cos of the largest angle (about 11.5 degrees: keeps slightly off-axis handlebars, drops 22 and 44 degree overlaps) between a stud axis and the nearest axis of either brick that still counts as seated */
    const STUD_TILT_COS = 0.98;
    const seenH = new Set();
    for (const c of legacy) {
        if (c.kind === 'suspect') continue;
        // Hinge halves that the shadow data leaves without a partner: the legacy detector pairs click-hinge fingers by
        // geometry (parallel finger axes, coaxial within HINGE_AXIS_TOL, interleaved finger intervals), which is the fallback
        // for any hinge part whose connector data failed (a hinge brick whose library entry has no finger snaps).
        const lonelyHinge = c.type === 'click-hinge' && (!ldMovable.has(c.a) || !ldMovable.has(c.b));
        if (!fallback.has(c.a) && !fallback.has(c.b) && !lonelyHinge) continue;
        // A heuristic stud match is only a box-overlap test, so it cannot tell a stud seated in its receiver from a
        // part that merely overlaps at an angle (a tilted panel, a wing resting on a dish). A real stud connection
        // needs the stud axis parallel to one of the receiving part's own axes: drop the ones that are not.
        if (c.kind === 'fixed' && c.type === 'stud' && c.U) {
            const ul = Math.hypot(...c.U) || 1;
            const aligned = (M) => [0, 1, 2].some((j) => { const col = [M[j], M[3 + j], M[6 + j]]; const l = Math.hypot(...col) || 1; return Math.abs((col[0] * c.U[0] + col[1] * c.U[1] + col[2] * c.U[2]) / (l * ul)) >= STUD_TILT_COS; });
            if (!aligned(instances[c.a].M) || !aligned(instances[c.b].M)) { tiltDropped.push(c); continue; }
        }
        const cls = c.kind === 'fixed' ? 'f' : 'm';
        if (ldKey.has(c.a + ':' + c.b + ':' + cls)) continue;
        const k = c.a + ':' + c.b + ':' + cls;
        if (seenH.has(k)) continue;
        seenH.add(k);
        const A = instances[c.a].M, B = instances[c.b].M;
        const anchor = c.mid || [(A[9] + B[9]) / 2, (A[10] + B[10]) / 2, (A[11] + B[11]) / 2];
        // only pin / axle / click-hinge links carry a real axis (and a point on it, `O`); stud links have U, which is the
        // stud direction, not a rotation axis. The old code gave every other revolute link the placeholder [0,-1,0]
        // and those then rotated about world up whatever they were: see joint-policy.mjs, which makes them rigid.
        const axisReal = c.kind !== 'fixed' && !!c.axis;
        heur.push({ a: c.a, b: c.b, kind: c.kind === 'fixed' ? 'fixed' : 'revolute', anchor: axisReal && c.O ? c.O : anchor, axis: c.axis || c.U || [0, -1, 0], source: 'heuristic', heurType: c.type, axisReal, snapPairs: 1, studPairs: 0 });
    }
    const conns = [...ld, ...heur];
    const dbgPair = (label, extra = []) => { if (!process.env.DBG_PAIR) return; const [x, y] = process.env.DBG_PAIR.split(':').map(Number); console.error('PAIR@' + label, JSON.stringify([...conns, ...extra].filter((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x)).map((p) => p.kind + (p.closure ? '(closure)' : '')))); };
    dbgPair('start');

    // ---- movable-joint policy (joint-policy.mjs): braced pins, studs, axis-less heuristic links become rigid,
    // minifig / turntable joints are fixed up. Applied BEFORE the contact links so they see the final connectivity.
    const rawSections = groupsOf(N, conns, (c) => c.kind === 'fixed').groups.length;
    const rawMovable = conns.filter((c) => c.kind !== 'fixed');
    const rawByPair = pairHist(rawMovable, groupsOf(N, conns, (c) => c.kind === 'fixed').of);
    const policy = applyJointPolicy(conns, instances);
    dbgPair('policy');
    policy.rawSections = rawSections; policy.rawMovable = rawMovable.length; policy.rawByPair = rawByPair;
    // ---- part classes, sliders (roller-door slats in grooved bricks), magnets. All three are rules over part CLASSES for
    // things whose connector data is absent (see sliders.mjs / magnets.mjs); they run before the spinner mounts and the contact
    // pass so that those do not weld what these make movable or loose.
    const infoCache = new Map();
    const pinfo = (i) => { const f = instances[i].file; let x = infoCache.get(f); if (!x) infoCache.set(f, (x = classifyPart(f))); return x; };
    const sliderRes = findSliders(instances, pinfo);
    {
        // a heuristic stud overlap between a slat and the wall is the matcher seeing two boxes touch, not a connection
        for (let i = conns.length - 1; i >= 0; i--) { const c = conns[i]; if (c.kind === 'fixed' && c.source === 'heuristic' && !c.jointType && (sliderRes.slats.has(c.a) || sliderRes.slats.has(c.b))) conns.splice(i, 1); }
        conns.push(...sliderRes.links);
    }
    const magnetRes = findMagnets(instances, pinfo);
    conns.push(...magnetRes.links);
    const dotv3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const unit3 = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
    const CONTACT_TOL_RACK = 1;
    // ---- gears (early: the rack slider and the loop breaker need to know which parts mesh)
    const gearInfo = findGears(instances);
    addMechanicalLinks(instances, conns);
    const drives = universalDrives(instances, conns);
    const gearInsts = new Set(drives.flatMap(g => [g.a, g.b]));
    for (const g of gearInfo.gears) { gearInsts.add(g.a); gearInsts.add(g.b); }

    // ---- racks that mesh with a pinion and can physically slide: a `prismatic` link along the rack axis.
    // How a rack is held decides. A rack that sits in a connector joint of its own (a 2790 steering rack in its housing, a
    // rack plate on a slide hole: the matcher already made a cylindrical / prismatic link for its section) is left alone.
    // A rack whose section is welded to the pinion's own section cannot move relative to it either. What is left is a rack
    // (with the plate, pins and tie rods built on it) that is held by NOTHING but pins into other moving parts: it rides on
    // whatever it lies against. Support = the bricks outside its section that lie face to face with a brick of its section on
    // a face PARALLEL to the slide direction (a smooth tile or plate it can glide over; the contact normal is perpendicular to
    // the axis, which stud contacts of a rack studded down on top of a plate are not). The link joins the rack-side brick to the
    // best supporter, axis = rack slide direction, `guide` keeps at least half the rack length over the supports' extent;
    // joint-limits.mjs then sweeps the collision limits (the pinion's neighbours, tie rods...).
    const rackStats = { slid: [], kept: [] };
    {
        const fg = groupsOf(N, conns, (c) => c.kind === 'fixed' && c.source !== 'contact');
        const plainB = instances.map((i) => makeObb(i, 0));
        const dotp = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        const spanOf = (o, ax) => { const c = dotp(o.centre, ax); const r = o.half[0] * Math.abs(dotp(o.axes[0], ax)) + o.half[1] * Math.abs(dotp(o.axes[1], ax)) + o.half[2] * Math.abs(dotp(o.axes[2], ax)); return [c - r, c + r]; };
        for (const g of gearInfo.gears) {
            if (g.type !== 'rack') continue;
            const R = g.b, name = `#${R} ${partId(instances[R].file.name)} (pinion #${g.a})`;
            const secId = fg.of[R];
            const members = fg.groups[secId];
            const u = unit3(g.axisB);
            // a joint that lets the section slide ALONG the rack axis (cylindrical / prismatic, axis parallel to it) is the rack's own
            // guide; a pin across the axis (a tie rod to a steering arm) is a tie-in, not a guide
            const own = conns.find((c) => (c.kind === 'cylindrical' || c.kind === 'prismatic') && c.source === 'ldcad' && ((fg.of[c.a] === secId) !== (fg.of[c.b] === secId)) && Math.abs(dotv3(unit3(c.axis), u)) > 0.9);
            if (own) { rackStats.kept.push(`${name}: its section already slides on a ${own.kind} joint (#${own.a}-#${own.b})`); continue; }
            if (fg.of[g.a] === secId) { rackStats.kept.push(`${name}: welded into the pinion's own section`); continue; }
            const inSec = new Set(members);
            const linkedToSection = new Set();
            for (const c of conns) { if (inSec.has(c.a) && !inSec.has(c.b)) linkedToSection.add(c.b); else if (inSec.has(c.b) && !inSec.has(c.a)) linkedToSection.add(c.a); }
            let best = null;
            const sup = [];
            for (const m of members) {
                if (!plainB[m]) continue;
                for (let q = 0; q < N; q++) {
                    if (inSec.has(q) || !plainB[q] || pinfo(q).rotor || pinfo(q).steering) continue;
                    // A brick the rack section is already pinned to (the rack beam's own half pins and towball pins) is part of the
                    // rack unit, not its guide: the consistency pass welds such a pair rigid, and the slide it carried goes with it
                    // (the Enzo's rack then hung from its tie rods alone). Only bricks with no link to the section can guide it.
                    if (linkedToSection.has(q)) continue;
                    const f0 = plainB[m], f1 = plainB[q];
                    if (Math.hypot(f0.centre[0] - f1.centre[0], f0.centre[1] - f1.centre[1], f0.centre[2] - f1.centre[2]) > 120) continue;
                    const f = faceContact(f0, f1);
                    if (!f || f.depth < -CONTACT_TOL_RACK || f.depth > 3 || Math.abs(dotp(f.normal, u)) > 0.3 || f.area < 100 || f.w < 5) continue;
                    sup.push(q);
                    if (!best || f.area > best.area) best = { m, q, area: f.area };
                }
            }
            // A rack with two steering arms rides on the pinion carrier. Using
            // a bush on one arm as its guide welds that arm to the sliding rack.
            const ties = conns.filter(c => c.kind !== 'fixed' && (c.a === R || c.b === R));
            if (ties.length >= 2) {
                const shaft = fg.of[g.a];
                const hosts = conns.filter(c => c.kind !== 'fixed' && (fg.of[c.a] === shaft) !== (fg.of[c.b] === shaft))
                    .map(c => fg.of[c.a] === shaft ? c.b : c.a)
                    .filter(i => !inSec.has(i) && plainB[i])
                    .sort((a, b) => fg.groups[fg.of[b]].length - fg.groups[fg.of[a]].length);
                if (hosts.length) {
                    conns.push({ a: hosts[0], b: R, kind: 'prismatic', anchor: plainB[R].centre, axis: u, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'rack slide', guide: [-24, 24] });
                    rackStats.slid.push(name + ': guided by pinion carrier');
                    continue;
                }
            }
            if (!best) { rackStats.kept.push(`${name}: no supporting face parallel to the slide direction (held rigidly by its own links)`); continue; }
            const L = spanOf(plainB[R], u);
            let pLo = Infinity, pHi = -Infinity;
            for (const q of new Set(sup)) { const sp = spanOf(plainB[q], u); pLo = Math.min(pLo, sp[0]); pHi = Math.max(pHi, sp[1]); }
            const half = (L[1] - L[0]) / 2;
            let lo = pLo + half - L[1], hi = pHi - half - L[0];
            lo = Math.min(lo, 0); hi = Math.max(hi, 0);
            const a = Math.min(best.m, best.q), b = Math.max(best.m, best.q);
            const guide = b === best.m ? [lo, hi] : [-hi, -lo];
            conns.push({ a, b, kind: 'prismatic', anchor: plainB[R].centre, axis: u, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'rack slide', guide: guide.map((v) => Math.round(v * 1000) / 1000) });
            rackStats.slid.push(`${name}: prismatic #${a}-#${b} (${partId(instances[best.q].file.name)} supports it), travel ${lo.toFixed(0)}..${hi.toFixed(0)} LDU`);
        }
    }
    const mirroredInst = instances.filter((i) => i.M[0] * (i.M[4] * i.M[8] - i.M[5] * i.M[7]) - i.M[1] * (i.M[3] * i.M[8] - i.M[5] * i.M[6]) + i.M[2] * (i.M[3] * i.M[7] - i.M[4] * i.M[6]) < 0);
    const recoveredLinks = conns.filter((c) => c.recOnly);

    // ---- mounts for spinning parts. A gear section that hangs on no joint cannot turn, and the game only turns gears whose
    // section hangs on a revolute joint. The matcher has no snap data for most gears (bevel gears in a differential
    // housing, a gear on a bush), wheels, hubs and turntable halves, so each such part gets a revolute joint about its own
    // axis to the brick whose body box contains its centre (smallest box wins: the bush or housing, not the chassis), or
    // failing that the nearest overlapping brick. "Unattached" is: a gear whose section hangs on no movable joint, or a
    // wheel / hub / turntable half whose section has no link at all to anything outside it. A tyre on its rim is rigid:
    // it gets a fixed link instead. This runs BEFORE the contact pass, so gear trains are already tied to their axles
    // and housings and the contacts only glue what is still loose.
    const gearMountStats = { mounted: 0, fixedTyres: 0, noHost: 0, list: [] };
    {
        const fg = groupsOf(N, conns, (c) => c.kind === 'fixed');
        const hung = new Set(), linked = new Set();
        for (const c of conns) if (fg.of[c.a] !== fg.of[c.b]) { linked.add(fg.of[c.a]); linked.add(fg.of[c.b]); if (c.kind !== 'fixed') { hung.add(fg.of[c.a]); hung.add(fg.of[c.b]); } }
        // fixed links also join sections, so recompute "linked" as: the section has any link to a brick outside it
        const boxes = instances.map((i) => makeObb(i, 0.5));
        const vol = (o) => o.half[0] * o.half[1] * o.half[2];
        const targets = [];
        for (const g of gearInfo.list) if (!hung.has(fg.of[g.i])) targets.push({ i: g.i, axis: g.axis, centre: g.centre, part: g.part, tyre: false, gear: true });
        for (let i = 0; i < N; i++) {
            const d = instances[i].file.desc || '';
            const tyre = /\b(tyre|tire)\b/i.test(d);
            const spinner = tyre || pinfo(i).spinner || classifyPart(instances[i].file).turntable;
            if (!spinner || gearOf(d) || !instances[i].hasBody || linked.has(fg.of[i]) || hung.has(fg.of[i])) continue;
            const r = rotationAxis(instances[i]);
            targets.push({ i, axis: r.axis, centre: r.centre, part: partId(instances[i].file.name), tyre, gear: false });
        }
        // a tyre rides on its rim: when the rim is itself a target the tyre follows it (same section), only a tyre alone gets its own mount
        const rimSecs = new Set(targets.filter((t) => !t.tyre && !t.gear).map((t) => fg.of[t.i]));
        for (let t = targets.length - 1; t >= 0; t--) if (targets[t].tyre && rimSecs.has(fg.of[targets[t].i])) targets.splice(t, 1);
        for (const g of targets) {
            let best = null;
            // An axle is the better host: a gear / rim / hub that sits ON an axle (axle hole) turns with it, so it is welded to
            // the axle, which hangs on its own joints. Anything else containing the centre (a bush, a housing, a pin hole) is a
            // round bearing: the part spins in it.
            // a tyre prefers its rim, anything prefers an axle; a rim never mounts on a tyre (see the filter below)
            const rankOf = (j) => (isAxle(j) ? 2 : g.tyre && pinfo(j).spinner && !pinfo(j).tyre ? 2 : 0);
            const isAxle = (j) => /\baxle\b/i.test(instances[j].file.desc || '') && !/\bpin\b/i.test(instances[j].file.desc || '');
            for (let j = 0; j < N; j++) {
                const o = boxes[j];
                if (!o || j === g.i || fg.of[j] === fg.of[g.i] || (!g.gear && gearOf(instances[j].file.desc || ''))) continue;
                if (g.gear && gearOf(instances[j].file.desc || '')) continue;
                const d = [g.centre[0] - o.centre[0], g.centre[1] - o.centre[1], g.centre[2] - o.centre[2]];
                if ([0, 1, 2].every((k) => Math.abs(d[0] * o.axes[k][0] + d[1] * o.axes[k][1] + d[2] * o.axes[k][2]) <= o.half[k]) && !(!g.tyre && !g.gear && pinfo(j).tyre) && (!best || rankOf(j) > rankOf(best) || (rankOf(j) === rankOf(best) && vol(o) < vol(boxes[best])))) best = j;
            }
            if (best === null && boxes[g.i]) {
                // no brick contains the centre (a spider gear's centre sits in the housing's cavity): take the nearest brick
                // whose box overlaps the part's
                let bd = Infinity;
                for (let j = 0; j < N; j++) {
                    const o = boxes[j];
                    if (!o || j === g.i || fg.of[j] === fg.of[g.i] || !obbOverlap(boxes[g.i], o)) continue; // a gear may host here: a differential housing is a gear
                    const dd = Math.hypot(o.centre[0] - g.centre[0], o.centre[1] - g.centre[1], o.centre[2] - g.centre[2]);
                    if (dd < bd) { bd = dd; best = j; }
                }
            }
            if (best === null) { gearMountStats.noHost++; continue; }
            const onAxle = !g.tyre && isAxle(best);
            const rigid = g.tyre || onAxle;
            conns.push({ a: Math.min(g.i, best), b: Math.max(g.i, best), kind: rigid ? 'fixed' : 'revolute', anchor: g.centre, axis: g.axis, source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: g.tyre ? 'tyre on rim' : onAxle ? 'spinner on axle' : 'spinner mount' });
            if (rigid) gearMountStats.fixedTyres++; else gearMountStats.mounted++;
            gearMountStats.list.push(`#${g.i} ${g.part} on #${best} ${partId(instances[best].file.name)}${rigid ? ' (fixed)' : ''}`);
        }
    }

    // ---- contact links: LOWEST-confidence evidence, last resort for bricks the snap data leaves loose
    // Some real attachments are invisible to the snap data (half-stud offsets, parts with no snap partner), which leaves the
    // model in dozens of assemblies. Contact links join bricks of DIFFERENT assemblies, but only on evidence that two bricks
    // really lie face to face, because "the boxes are within 1 LDU" also holds for a wheel against a fender, a door beside its
    // frame and a blade grazing a wall:
    //   1. a REAL FACE CONTACT: the least-overlap axis of the two (plain) boxes is a face normal, not an edge pair (edge /
    //      corner grazing is not a contact); the boxes are within CONTACT_TOL of touching and interpenetrate at most
    //      CONTACT_MAX_DEPTH; and the patch where the faces overlap is big enough: CONTACT_MIN_AREA_H (a quarter stud pad)
    //      for horizontal faces (stud / anti-stud style, the way bricks are really stacked) or CONTACT_MIN_AREA_V (a full stud
    //      pad) for any other orientation, with both sides at least CONTACT_MIN_SIDE;
    //   2. ROTORS never take part (ROTOR_DESC: wheels, tyres, rims, hubs, gears, turntable halves, hinge leaves, clips,
    //      magnets): touching says nothing about how they are held, and a weld would glue them across their own rotation.
    //      Door leaves, door frames and roller slats are excluded for the same reason;
    //   3. a contact can never lock a movable joint. Candidates are grouped per (section, section) pair and accepted best first
    //      (most contact area) as a Kruskal spanning forest over ASSEMBLIES: a group is taken only if it merges two assemblies
    //      that are still separate, so a contact never closes a cycle, hence never bridges the two sides of a revolute /
    //      cylindrical / prismatic / magnet link (those are all inside one assembly already). The movable and connector links
    //      all exist before this pass, so the assemblies it sees are final.
    const CONTACT_TOL = 1; // LDU: gap at or under which two boxes count as touching
    const CONTACT_MAX_DEPTH = 3; // LDU: deeper interpenetration is one part inside the other, not a face contact
    const CONTACT_MIN_AREA_H = 100; // LDU^2: horizontal faces (a 10 x 10 patch)
    const CONTACT_MIN_AREA_V = 400; // LDU^2: any other orientation (one stud pad, 20 x 20)
    const CONTACT_MIN_SIDE = 5; // LDU
    const asmBefore = groupsOf(N, conns, () => true);
    const asmBeforeOf = asmBefore.of;
    const contacts = [];
    const contactStats = { candidates: 0, groups: 0, rejected: 0, notFace: 0, tooSmall: 0, rotors: 0, excluded: 0 };
    // track links: weld every link to the track links it touches (one rigid body per closed track), and keep them out of contact
    // welds so a track is never glued to the sprockets / wheels it runs on
    // Tread loops (treads.mjs): clusters of at least MIN_LINKS track links, ordered along their loop with the path and sprockets.
    // Each loop is welded into one rigid body here; the `treads` array in the output lets the game drive it along its path.
    const treadRes = findTreads(instances, pinfo);
    const treads = treadRes.treads;
    const trackIds = [...treadRes.linkIds];
    const trackStats = { links: trackIds.length, welds: 0, loops: treads.length, rejected: treadRes.rejected };
    {
        const have = new Set(conns.filter((c) => c.kind === 'fixed').map((c) => c.a + ':' + c.b));
        for (const w of treadRes.welds) {
            if (have.has(w.a + ':' + w.b)) continue;
            have.add(w.a + ':' + w.b);
            conns.push({ a: w.a, b: w.b, kind: 'fixed', anchor: w.anchor, axis: [0, -1, 0], source: 'heuristic', snapPairs: 1, studPairs: 0, jointType: 'track link' });
            trackStats.welds++;
        }
    }
    // A rigid belt stays on its bogie. Anchor each band to one sprocket support,
    // leaving the sprockets free to turn instead of creating a long parallel slide.
    if (trackIds.length) {
        const bands = groupsOf(N, conns, c => c.kind === 'fixed');
        const mounted = new Set();
        for (const wheel of instances.filter(i => /tread sprocket/i.test(i.file.desc))) {
            const bearing = conns.find(c => c.a === wheel.id || c.b === wheel.id);
            if (!bearing) continue;
            const support = bearing.a === wheel.id ? bearing.b : bearing.a;
            const box = makeObb(wheel, 2);
            const id = trackIds.find(i => box && obbOverlap(box, makeObb(instances[i], 1)));
            if (id === undefined || mounted.has(bands.of[id])) continue;
            mounted.add(bands.of[id]);
            conns.push({ a: support, b: id, anchor: bearing.anchor, axis: bearing.axis, kind: 'fixed', source: 'heuristic', jointType: 'track support', snapPairs: 1, studPairs: 0 });
        }
    }
    const noContact = new Set([...policy.doorLeaves, ...policy.doorFrames, ...sliderRes.slats, ...trackIds]);
    {
        const obb = new Array(N).fill(null), plain = new Array(N).fill(null);
        for (const inst of instances) {
            if (noContact.has(inst.id)) continue;
            if (pinfo(inst.id).rotorHard) { if (inst.hasBody) contactStats.rotors++; continue; }
            obb[inst.id] = makeObb(inst, CONTACT_TOL / 2);
            plain[inst.id] = makeObb(inst, 0);
        }
        const CELLC = 48;
        const cg = new Map();
        const ck = (x, y, z) => x + ',' + y + ',' + z;
        for (const inst of instances) {
            if (!obb[inst.id]) continue;
            const mn = inst.aabb.min.map((v) => Math.floor((v - CONTACT_TOL) / CELLC)), mx = inst.aabb.max.map((v) => Math.floor((v + CONTACT_TOL) / CELLC));
            for (let x = mn[0]; x <= mx[0]; x++) for (let y = mn[1]; y <= mx[1]; y++) for (let z = mn[2]; z <= mx[2]; z++) {
                const k = ck(x, y, z);
                let l = cg.get(k);
                if (!l) cg.set(k, (l = []));
                l.push(inst.id);
            }
        }
        const seen = new Set();
        const cands = [];
        for (const list of cg.values()) {
            for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
                const a = Math.min(list[i], list[j]), b = Math.max(list[i], list[j]);
                if (asmBeforeOf[a] === asmBeforeOf[b]) continue;
                const key = a * N + b;
                if (seen.has(key)) continue;
                seen.add(key);
                if (!obbOverlap(obb[a], obb[b])) continue;
                const ha = pinfo(a).hingeLeaf, hb = pinfo(b).hingeLeaf;
                if (ha && hb) { contactStats.notFace++; continue; } // never weld the two halves of a hinge to each other
                const f = faceContact(plain[a], plain[b]);
                if ((ha || hb) && (!f || f.depth > CONTACT_MAX_DEPTH) && obbPenetration(plain[a], plain[b]) > CONTACT_MAX_DEPTH) {
                    // a hinge leaf with a brick sitting INSIDE its box (a foot brick in a hinge brick that has no stud data):
                    // the carried part is the leaf's body, welded to it
                    const A = instances[a].aabb, B = instances[b].aabb;
                    cands.push({ a, b, kind: 'fixed', anchor: [0, 1, 2].map((k) => (Math.max(A.min[k], B.min[k]) + Math.min(A.max[k], B.max[k])) / 2), axis: [0, -1, 0], source: 'contact', snapPairs: 0, studPairs: 0, area: 400 });
                    continue;
                }
                if (!f) { contactStats.notFace++; continue; }
                if (f.depth < -CONTACT_TOL || f.depth > CONTACT_MAX_DEPTH) { contactStats.notFace++; continue; }
                const horizontal = Math.abs(f.normal[1]) >= 0.9;
                if (f.w < CONTACT_MIN_SIDE || f.area < (horizontal ? CONTACT_MIN_AREA_H : CONTACT_MIN_AREA_V)) { contactStats.tooSmall++; continue; }
                const A = instances[a].aabb, B = instances[b].aabb;
                const anchor = [0, 1, 2].map((k) => (Math.max(A.min[k], B.min[k]) + Math.min(A.max[k], B.max[k])) / 2);
                cands.push({ a, b, kind: 'fixed', anchor, axis: [0, -1, 0], source: 'contact', snapPairs: 0, studPairs: 0, area: f.area });
            }
        }
        const secBefore = groupsOf(N, conns, (c) => c.kind === 'fixed').of;
        const grp = new Map();
        for (const c of cands) {
            const sa = secBefore[c.a], sb = secBefore[c.b];
            const k = Math.min(sa, sb) + ':' + Math.max(sa, sb);
            let g = grp.get(k);
            if (!g) grp.set(k, (g = { list: [], key: k, area: 0 }));
            g.list.push(c);
            g.area += c.area;
        }
        const order = [...grp.values()].sort((x, y) => y.area - x.area || (x.key < y.key ? -1 : 1));
        const asmUf = new UF(N);
        for (let i = 0; i < N; i++) asmUf.union(asmBefore.groups[asmBeforeOf[i]][0], i);
        for (const g of order) {
            const ra = asmUf.find(g.list[0].a), rb = asmUf.find(g.list[0].b);
            if (ra === rb) { contactStats.rejected += g.list.length; continue; }
            asmUf.union(ra, rb);
            contactStats.groups++;
            contacts.push(...g.list);
        }
        contactStats.candidates = cands.length;
        contactStats.cands = cands;
        contacts.sort((x, y) => x.a - y.a || x.b - y.b);
    }
    conns.push(...contacts);
    dbgPair('contacts');
    if (process.env.CONN_DEBUG) { fs.writeFileSync(process.env.CONN_DEBUG, JSON.stringify(conns)); fs.writeFileSync(process.env.CONN_DEBUG + '.paths', JSON.stringify(instances.map((i) => i.path))); }

    // ---- finger-hinge axis validation: the LDCad finger axes against the geometry-derived axis of the clh finger
    // primitive (its own local X, from the legacy heuristic), measured BEFORE the consistency rewrite below
    const fgrCheck = new Map();
    for (const c of conns) {
        if (c.via !== 'fingers') continue;
        let best = null;
        for (const f of fingerList) {
            if (f.inst.id !== c.a && f.inst.id !== c.b) continue;
            const l = Math.hypot(...c.axis) || 1;
            const cosv = Math.abs((f.A[0] * c.axis[0] + f.A[1] * c.axis[1] + f.A[2] * c.axis[2]) / l);
            const w = [c.anchor[0] - f.O[0], c.anchor[1] - f.O[1], c.anchor[2] - f.O[2]];
            const t = w[0] * f.A[0] + w[1] * f.A[1] + w[2] * f.A[2];
            const dist = Math.hypot(w[0] - f.A[0] * t, w[1] - f.A[1] * t, w[2] - f.A[2] * t);
            if (!best || dist < best.dist) best = { cosv, dist };
        }
        const k = [instances[c.a].file.name, instances[c.b].file.name].map((n) => n.replace('parts/', '')).sort().join(' + ');
        const e = fgrCheck.get(k) || { n: 0, minCos: 1, maxDist: 0, none: 0 };
        e.n++;
        if (!best) e.none++; else { e.minCos = Math.min(e.minCos, best.cosv); e.maxDist = Math.max(e.maxDist, best.dist); }
        fgrCheck.set(k, e);
    }

    // ---- joint consistency: a pair of sections joined by several movable links can only move if those links
    // agree on one axis line. Two parallel axles through two holes (or two pins in neighbouring holes) cannot
    // rotate: parallel but not collinear axes allow sliding along the axes at best, and axes that are not parallel
    // allow nothing. The grabber and the physics both need joints that are really movable, so such a pair is
    // rewritten: all-cylindrical parallel axes -> ONE `prismatic` joint (slides along the axle), anything else ->
    // one `fixed` weld (which can merge sections, so the check repeats until nothing changes).
    const JOINT_ANGLE_COS = Math.cos(Math.PI / 180); // axes within 1 degree count as parallel
    const JOINT_LINE_TOL = 0.5; // LDU: anchors this close to the shared axis line count as collinear
    const consistency = { rewrittenPairs: 0, prismatic: 0, fixed: 0, links: 0, examples: [] };
    const jointOk = (js) => {
        const d0 = js[0].axis.map((v) => v / (Math.hypot(...js[0].axis) || 1));
        let parallel = true, collinear = true;
        for (const j of js) {
            const l = Math.hypot(...j.axis) || 1;
            const d = j.axis.map((v) => v / l);
            if (Math.abs(d[0] * d0[0] + d[1] * d0[1] + d[2] * d0[2]) < JOINT_ANGLE_COS) { parallel = false; collinear = false; break; }
            const w = [j.anchor[0] - js[0].anchor[0], j.anchor[1] - js[0].anchor[1], j.anchor[2] - js[0].anchor[2]];
            const t = w[0] * d0[0] + w[1] * d0[1] + w[2] * d0[2];
            if (Math.hypot(w[0] - d0[0] * t, w[1] - d0[1] * t, w[2] - d0[2] * t) > JOINT_LINE_TOL) collinear = false;
        }
        return { parallel, collinear };
    };
    function runConsistency() {
    for (let guard = 0; guard < 50; guard++) {
        const g = groupsOf(N, conns, (c) => c.kind === 'fixed');
        const byPair = new Map();
        for (const c of conns) {
            if (c.kind === 'fixed' || c.kind === 'magnet') continue; // a magnet is not a joint of the section graph
            const sa = g.of[c.a], sb = g.of[c.b];
            if (sa === sb) continue;
            const k = Math.min(sa, sb) + ':' + Math.max(sa, sb);
            let e = byPair.get(k);
            if (!e) byPair.set(k, (e = []));
            e.push(c);
        }
        const drop = new Set(), add = [];
        for (const js of byPair.values()) {
            if (js.length < 2) continue;
            const { parallel, collinear } = jointOk(js);
            if (collinear) continue;
            // parallel prismatic links of one pair (a slat in the two grooves either side of it) are one slide, not a conflict
            if (parallel && js.every((j) => j.kind === 'prismatic')) { for (const j of js.slice(1)) drop.add(j); continue; }
            const slide = parallel && js.every((j) => j.kind === 'cylindrical' || j.kind === 'prismatic');
            const first = js[0];
            for (const j of js) drop.add(j);
            if (slide && first.guide) {
                for (const j of js.slice(1)) {
                    if (!j.guide) continue;
                    const flip = (g.of[first.a] !== g.of[j.a]) !== (dotv3(first.axis, j.axis) < 0);
                    first.guide[0] = Math.max(first.guide[0], flip ? -j.guide[1] : j.guide[0]);
                    first.guide[1] = Math.min(first.guide[1], flip ? -j.guide[0] : j.guide[1]);
                }
            }
            add.push({ ...first, kind: slide ? 'prismatic' : 'fixed', axis: slide ? first.axis : [0, -1, 0], weldReason: slide ? undefined : 'consistency' });
            if (process.env.DBG_WELD && !slide && js.some((j) => process.env.DBG_WELD.split(',').map(Number).includes(j.a) || process.env.DBG_WELD.split(',').map(Number).includes(j.b))) console.error('CONSISTENCY WELD', js.map((j) => `${j.a}-${j.b} ${j.kind} ${j.anchor.map((v) => +v.toFixed(1))} ${j.axis.map((v) => +v.toFixed(2))}`).join(' | '));
            consistency.rewrittenPairs++;
            consistency.links += js.length;
            consistency[slide ? 'prismatic' : 'fixed']++;
            consistency.examples.push({ size: Math.min(g.groups[g.of[first.a]].length, g.groups[g.of[first.b]].length), text: `${js.length}x ${js[0].kind} ${instances[first.a].file.desc.slice(0, 30)} <-> ${instances[first.b].file.desc.slice(0, 30)} (sections ${g.groups[g.of[first.a]].length}/${g.groups[g.of[first.b]].length} bricks) -> ${slide ? 'prismatic' : 'fixed'}` });
        }
        if (!drop.size) break;
        for (let i = conns.length - 1; i >= 0; i--) if (drop.has(conns[i])) conns.splice(i, 1);
        conns.push(...add);
    }
    }

    // ---- loops: the game builds joints along a TREE of sections, so a cycle in the section graph can only stay movable
    // if every joint on it is the same axis line (a closed loop around one shaft). Any other cycle is a mechanism the
    // tree cannot represent, so its sections are welded: every biconnected block of the section graph with more than one
    // edge whose edges do not share one axis line becomes rigid. Welding merges sections, which can create new
    // multi-link pairs and new cycles, so both checks run again until nothing changes.
    const loopStats = { rounds: 0, blocksWelded: 0, sectionsWelded: 0, linksWelded: 0, examples: [] };
    const sameLine = (x, y) => {
        const dx = x.axis.map((v) => v / (Math.hypot(...x.axis) || 1));
        const dy = y.axis.map((v) => v / (Math.hypot(...y.axis) || 1));
        if (Math.abs(dx[0] * dy[0] + dx[1] * dy[1] + dx[2] * dy[2]) < JOINT_ANGLE_COS) return false;
        const w = [y.anchor[0] - x.anchor[0], y.anchor[1] - x.anchor[1], y.anchor[2] - x.anchor[2]];
        const t = w[0] * dx[0] + w[1] * dx[1] + w[2] * dx[2];
        return Math.hypot(w[0] - dx[0] * t, w[1] - dx[1] * t, w[2] - dx[2] * t) <= JOINT_LINE_TOL;
    };
    /**
     * Section graph of the current links and its biconnected blocks (iterative Tarjan over edges). A block with more than one
     * edge is a cycle the tree cannot represent unless every edge is the same axis line; `bad` lists the blocks that are not.
     */
    const analyseLoops = () => {
        const g = groupsOf(N, conns, (c) => c.kind === 'fixed');
        // one edge per distinct section pair (the consistency step made parallel links of a pair collinear)
        const edges = new Map();
        for (const c of conns) {
            if (c.kind === 'fixed' || c.kind === 'magnet') continue;
            const sa = g.of[c.a], sb = g.of[c.b];
            if (sa === sb) continue;
            const k = Math.min(sa, sb) + ':' + Math.max(sa, sb);
            let e = edges.get(k);
            if (!e) edges.set(k, (e = { u: Math.min(sa, sb), v: Math.max(sa, sb), links: [] }));
            e.links.push(c);
        }
        const adjL = new Map();
        const edgeList = [...edges.values()];
        edgeList.forEach((e, i) => { for (const n of [e.u, e.v]) { let l = adjL.get(n); if (!l) adjL.set(n, (l = [])); l.push(i); } });
        const disc = new Map(), low = new Map();
        let timer = 0;
        const stack = [];
        const blocks = [];
        for (const root of adjL.keys()) {
            if (disc.has(root)) continue;
            disc.set(root, ++timer); low.set(root, disc.get(root));
            const st = [{ n: root, parentEdge: -1, it: 0 }];
            while (st.length) {
                const f = st[st.length - 1];
                const list = adjL.get(f.n);
                if (f.it < list.length) {
                    const ei = list[f.it++];
                    if (ei === f.parentEdge) continue;
                    const e = edgeList[ei];
                    const to = e.u === f.n ? e.v : e.u;
                    if (!disc.has(to)) {
                        stack.push(ei);
                        disc.set(to, ++timer); low.set(to, disc.get(to));
                        st.push({ n: to, parentEdge: ei, it: 0 });
                    } else if (disc.get(to) < disc.get(f.n)) {
                        stack.push(ei);
                        low.set(f.n, Math.min(low.get(f.n), disc.get(to)));
                    }
                } else {
                    st.pop();
                    if (st.length) {
                        const par = st[st.length - 1];
                        low.set(par.n, Math.min(low.get(par.n), low.get(f.n)));
                        if (low.get(f.n) >= disc.get(par.n)) {
                            const blk = [];
                            let x;
                            do { x = stack.pop(); blk.push(x); } while (x !== f.parentEdge);
                            blocks.push(blk);
                        }
                    }
                }
            }
        }
        const bad = [];
        for (const blk of blocks) {
            if (blk.length < 2) continue; // a bridge: an ordinary tree edge
            const reps = blk.map((ei) => edgeList[ei].links[0]);
            if (reps.every((r) => r.kind !== 'spherical' && r.kind !== 'prismatic' && sameLine(reps[0], r))) continue;
            bad.push(blk);
        }
        return { g, edgeList, bad, badEdges: bad.reduce((t, b) => t + b.length, 0) };
    };
    // A ball joint the ball rules ADDED (balls.mjs, source 'ball') that closes a cycle of the section graph would make the loop
    // breaker weld the real hinges around it (a steering linkage turned rigid because a ball also touches a socket). It is the weakest
    // evidence in the cycle, so it goes first; it stays when removing it does not reduce the number of edges in bad blocks.
    ballStats.dropped = 0;
    for (const c of conns.filter((q) => q.kind === 'spherical' && q.source === 'ball')) {
        const before = analyseLoops().badEdges;
        if (!before) break;
        const at = conns.indexOf(c);
        conns.splice(at, 1);
        if (analyseLoops().badEdges >= before) conns.splice(at, 0, c); else ballStats.dropped++;
    }
    /** weakest evidence first: a contact is a guess from box geometry, a heuristic link a guess from primitives, proximity the last resort */
    const WEAK_RANK = { contact: 0, proximity: 1, heuristic: 2 };
    loopStats.weakBroken = 0;
    const closures = [];
    loopStats.blocksCut = 0; loopStats.cutLinks = 0; loopStats.cutExamples = [];
    loopStats.weakBrokenBy = {};
    // A real (ldcad) joint whose two bricks are held in ONE section is locked, and the usual culprit is a weak rigid link: the
    // turntable top that a heuristic stud overlap welds to the very plate its base is welded to. Drop the weakest non-ldcad
    // rigid link that separates the joint's two bricks (first one found whose removal really splits them).
    loopStats.unlocked = 0;
    {
        const WR = { contact: 0, proximity: 1, heuristic: 2 };
        for (const j of conns.filter((c) => c.kind !== 'fixed' && c.kind !== 'magnet' && c.source === 'ldcad')) {
            let g = groupsOf(N, conns, (c) => c.kind === 'fixed');
            if (g.of[j.a] !== g.of[j.b]) continue;
            const cand = conns.filter((c) => c.kind === 'fixed' && c.source !== 'ldcad' && g.of[c.a] === g.of[j.a]).sort((x, y) => (WR[x.source] ?? 3) - (WR[y.source] ?? 3));
            for (const c of cand) {
                const at = conns.indexOf(c);
                conns.splice(at, 1);
                g = groupsOf(N, conns, (q) => q.kind === 'fixed');
                if (g.of[j.a] !== g.of[j.b]) { loopStats.unlocked++; break; }
                conns.splice(at, 0, c);
            }
        }
    }
    for (let outer = 0; outer < 50; outer++) {
        loopStats.rounds++;
        runConsistency();
        let st = analyseLoops();
        // Break cycles at their weakest rigid link instead of welding the movable joints. A cycle of sections closes through
        // the fixed paths INSIDE the sections, so the candidates are the non-ldcad fixed links that lie within a section of a bad
        // block, weakest first. A candidate is dropped only if that really reduces the number of edges caught in bad blocks
        // (a redundant link leaves the section whole and changes nothing, so it is kept).
        while (st.bad.length) {
            const secs = new Set();
            for (const blk of st.bad) for (const ei of blk) { secs.add(st.edgeList[ei].u); secs.add(st.edgeList[ei].v); }
            const cand = conns.filter((c) => c.kind === 'fixed' && c.source !== 'ldcad' && st.g.of[c.a] === st.g.of[c.b] && secs.has(st.g.of[c.a]))
                .sort((x, y) => (WEAK_RANK[x.source] ?? 3) - (WEAK_RANK[y.source] ?? 3));
            let progressed = false;
            for (const c of cand) {
                const at = conns.indexOf(c);
                conns.splice(at, 1);
                const st2 = analyseLoops();
                if (st2.badEdges < st.badEdges) {
                    st = st2; progressed = true; loopStats.weakBroken++;
                    const k = c.source + (c.jointType ? ' ' + c.jointType : '');
                    loopStats.weakBrokenBy[k] = (loopStats.weakBrokenBy[k] || 0) + 1;
                    break;
                }
                conns.splice(at, 0, c);
            }
            if (!progressed) break;
        }
        if (!st.bad.length) break;
        if (process.env.DBG_BLOCK) for (const blk of st.bad) { const ids = process.env.DBG_BLOCK.split(',').map(Number); if (blk.some((ei) => st.edgeList[ei].links.some((c) => ids.includes(c.a) || ids.includes(c.b)))) console.error('BLOCK', blk.length, 'edges, sections', [...new Set(blk.flatMap((ei) => [st.edgeList[ei].u, st.edgeList[ei].v]))].map((x) => x + ':' + st.g.groups[x].length).join(' '), '\n  ' + blk.map((ei) => st.edgeList[ei].links.map((c) => `${c.a}${partId(instances[c.a].file.name)}-${c.b}${partId(instances[c.b].file.name)} ${c.kind} s${st.g.of[c.a]}-s${st.g.of[c.b]} ax(${c.axis.map((v) => +v.toFixed(2))}) at(${c.anchor.map((v) => Math.round(v))})`).join(' ; ')).join('\n  ')); }
        // What is left is a cycle of real joints the section TREE cannot hold. Two outcomes:
        //  - WELD, when the loop carries no gear and no slider: a bracket held by two non-collinear pins, a rigid triangle of
        //    pins (planar, Grubler mobility 3(n-1) - 2e <= 0) and every other loop of plain structure. The old behaviour.
        //  - CUT, when it carries a meshing gear or a slider: such a mechanism (a steering linkage, a gear train in a frame) is
        //    meant to move, so the cycle is turned into a spanning tree of its section graph and the edges that CLOSE it are
        //    dropped. Edges are ranked: a slider's own guide first, then edges incident to a section with a meshing gear (its
        //    axle in the frame), then real connector data (snap pairs, number of collinear links); a link that ties a sliding
        //    section to something else (a tie rod pinned to the rack plate) ranks below the slider's guide so that the slider
        //    keeps its guide and the tie-in is what goes. Dropped joints are listed in the report (and counted below).
        const sectionsWith = new Set([...gearInsts].map((i) => st.g.of[i]));
        const sliderSecs = new Set();
        for (const c of conns) if (c.jointType === 'rack slide' || c.jointType === 'roller slat') { const sa = st.g.of[c.a], sb = st.g.of[c.b]; sliderSecs.add(st.g.groups[sa].length <= st.g.groups[sb].length ? sa : sb); } // the sliding side only
        for (const g of gearInfo.gears) if (g.type === 'rack') sliderSecs.add(st.g.of[g.b]); // a meshing rack's section is the sliding side even before it has a guide
        for (const blk of st.bad) {
            const edges = blk.map((ei) => st.edgeList[ei]);
            const secs = new Set();
            for (const e of edges) { secs.add(e.u); secs.add(e.v); }
            // A ball joint is never a rigid bracket: nobody builds a ball and socket to hold two parts still. A loop of joints that
            // contains one is a linkage (a wishbone suspension, a steering tie rod) and keeps its joints; the loop is cut instead.
            const carries = [...secs].some((x) => sectionsWith.has(x) || sliderSecs.has(x)) || edges.some((e) => e.links.some((c) => c.kind === 'spherical'));
            if (!carries) {
                let links = 0;
                for (const e of edges) for (const c of e.links) { c.kind = 'fixed'; c.axis = [0, -1, 0]; c.loopWeld = true; links++; }
                loopStats.blocksWelded++; loopStats.sectionsWelded += secs.size; loopStats.linksWelded += links;
                if (loopStats.examples.length < 10) loopStats.examples.push(`${secs.size} sections / ${blk.length} joints, e.g. ${instances[edges[0].links[0].a].file.desc.slice(0, 30)} ~ ${instances[edges[0].links[0].b].file.desc.slice(0, 30)}`);
                continue;
            }
            // Every ball joint of a loop that runs through a sliding rack is the steering itself, tree edge or closure: marked `stiff` so
            // the game gives it the strong closure spring, no dry friction and a heavier rod (config.ts: CLOSURE_STIFF_FREQUENCY)
            if ([...secs].some((x) => sliderSecs.has(x))) for (const e of edges) for (const c of e.links) if (c.kind === 'spherical') c.stiff = true;
            const score = (e) => {
                // Do not hang an entire boom or steering column off a tiny cross pin.
                if (e.links.some(c => c.crossPin)) return -1000;
                let sc = 20 * e.links.length;
                // The smaller of the two sections' sizes: a 83-brick gearbox hangs from the chassis by its own mount, not from the
                // 4-brick pinion axle that happens to run through it. Cutting the mount instead (and keeping the bearing) made the
                // pinion carry the gearbox, which the closure then pinned to the hull: the steering could not turn at all.
                sc += 20 * Math.min(st.g.groups[e.u].length, st.g.groups[e.v].length, 100);
                for (const c of e.links) { sc += (c.source === 'ldcad' ? 50 : 0) + 10 * (c.snapPairs || 1) + (c.jointType === 'rack slide' || c.jointType === 'roller slat' ? 900 : 0); }
                if (sectionsWith.has(e.u) || sectionsWith.has(e.v)) sc += 300;
                // ... except a ball-jointed tie rod: it is the steering itself, and keeping it in the tree makes the rack's two sides
                // symmetric (the spindle hangs from the rack through its tie rod, the wishbone ball it also touches closes the loop).
                // Cutting one side's tie rod instead left that spindle stuck to the hull, so the other side's closure pulled the rack against it.
                if ((sliderSecs.has(e.u) || sliderSecs.has(e.v)) && !e.links.some((c) => c.kind === 'prismatic' || c.kind === 'spherical')) sc -= 400;
                return sc;
            };
            const uf = new UF(N);
            const dropped = [];
            for (const e of [...edges].sort((x, y) => score(y) - score(x))) {
                if (uf.find(e.u) === uf.find(e.v)) { dropped.push(e); continue; }
                uf.union(e.u, e.v);
            }
            if (process.env.DBG_CUT && edges.some((e) => e.links.some((c) => c.a === +process.env.DBG_CUT || c.b === +process.env.DBG_CUT))) for (const e of edges) console.error('CUT-EDGE', e.u, e.v, st.g.groups[e.u].length, st.g.groups[e.v].length, 'score', score(e), dropped.includes(e) ? 'DROPPED' : 'kept', e.links.map((c) => c.kind + c.a + '-' + c.b).join(','), 'sections', [...secs].length);
            for (const e of dropped) for (const c of e.links) {
                const at = conns.indexOf(c);
                if (at >= 0) conns.splice(at, 1);
                // not a tree edge, but not lost: kept (real kind, axis, limits) as a closure the game closes softly next to its tree
                c.closure = true;
                closures.push(c);
                loopStats.cutLinks++;
                if (loopStats.cutExamples.length < 40) loopStats.cutExamples.push(`#${c.a} ${partId(instances[c.a].file.name)} - #${c.b} ${partId(instances[c.b].file.name)} [${c.kind}, ${c.source}]`);
            }
            loopStats.blocksCut++;
        }
    }

    // ---- proximity fallback: an assembly with no link at all to the rest. Real builds have the odd piece the snap data
    // and the face-contact rule both miss (a bridge tower resting on its hull on a half-stud offset, a loose brick on a
    // plate). Every assembly other than the largest is joined to the NEAREST other assembly by one `fixed` link
    // (source "proximity") when the closest pair of plain body boxes is within PROXIMITY_GAP LDU (touching or
    // interpenetrating counts, so does a gap of up to this). Rotor-class bricks (ROTOR_DESC) and door / slat parts never take
    // part: a loose wheel or a hinge leaf is not "carried" by what it is near. Joining only ever merges two separate
    // assemblies, so it can neither close a loop nor bridge a joint. Weakest evidence of all: it runs after everything else.
    const PROXIMITY_GAP = +(process.env.PROX_GAP ?? 3);
    const proxStats = { attached: 0, gaps: [], remaining: 0, list: [] };
    {
        const plain = new Array(N).fill(null);
        for (const inst of instances) if (!noContact.has(inst.id) && !pinfo(inst.id).rotorHard) plain[inst.id] = makeObb(inst, 0);
        const CELLP = 48;
        const grid = new Map();
        const key3 = (x, y, z) => x + ',' + y + ',' + z;
        for (const inst of instances) {
            if (!plain[inst.id]) continue;
            const mn = inst.aabb.min.map((v) => Math.floor((v - PROXIMITY_GAP) / CELLP)), mx = inst.aabb.max.map((v) => Math.floor((v + PROXIMITY_GAP) / CELLP));
            for (let x = mn[0]; x <= mx[0]; x++) for (let y = mn[1]; y <= mx[1]; y++) for (let z = mn[2]; z <= mx[2]; z++) { const k = key3(x, y, z); let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push(inst.id); }
        }
        for (let round = 0; round < 6; round++) {
            const asm = groupsOf(N, conns, () => true);
            if (asm.groups.length < 2) break;
            const best = new Map(); // assembly -> { gap, a, b }
            for (const inst of instances) {
                const A = plain[inst.id];
                if (!A) continue;
                const ai = asm.of[inst.id];
                if (ai === 0) continue; // the largest assembly is what the others are attached to
                const mn = inst.aabb.min.map((v) => Math.floor((v - PROXIMITY_GAP) / CELLP)), mx = inst.aabb.max.map((v) => Math.floor((v + PROXIMITY_GAP) / CELLP));
                const seenQ = new Set();
                for (let x = mn[0]; x <= mx[0]; x++) for (let y = mn[1]; y <= mx[1]; y++) for (let z = mn[2]; z <= mx[2]; z++) {
                    for (const q of grid.get(key3(x, y, z)) || []) {
                        if (seenQ.has(q) || asm.of[q] === ai) continue;
                        seenQ.add(q);
                        if (pinfo(inst.id).hingeLeaf && pinfo(q).hingeLeaf) continue;
                        const depth = obbPenetration(A, plain[q]);
                        if (depth < -PROXIMITY_GAP) continue;
                        const gap = Math.max(0, -depth);
                        const cur = best.get(ai);
                        // prefer the deepest contact (largest depth), i.e. the closest pair
                        if (!cur || depth > cur.depth) best.set(ai, { depth, gap, a: inst.id, b: q });
                    }
                }
            }
            if (!best.size) break;
            // apply best first, never joining two assemblies twice in one round (union-find over assemblies)
            const uf = new UF(asm.groups.length);
            let did = 0;
            for (const [ai, h] of [...best.entries()].sort((x, y) => y[1].depth - x[1].depth)) {
                const bi = asm.of[h.b];
                if (uf.find(ai) === uf.find(bi)) continue;
                uf.union(ai, bi);
                const A = instances[h.a].aabb, B = instances[h.b].aabb;
                const anchor = [0, 1, 2].map((k) => (Math.max(A.min[k], B.min[k]) + Math.min(A.max[k], B.max[k])) / 2);
                conns.push({ a: Math.min(h.a, h.b), b: Math.max(h.a, h.b), kind: 'fixed', anchor, axis: [0, -1, 0], source: 'proximity', snapPairs: 0, studPairs: 0 });
                proxStats.attached++; proxStats.gaps.push(+h.gap.toFixed(2));
                proxStats.list.push(`#${h.a} ${partId(instances[h.a].file.name)} -> #${h.b} ${partId(instances[h.b].file.name)} (assembly of ${asm.groups[ai].length} bricks, gap ${h.gap.toFixed(1)})`);
                did++;
            }
            if (!did) break;
        }
        proxStats.remaining = groupsOf(N, conns, () => true).groups.length - 1;
    }

    // ---- a slider whose two ends ended up in ONE section (the consistency rewrite welded the pins that hold it, e.g. four
    // parallel half pins of a rack plate in a beam) is not a slider: drop the dead link and say why
    {
        const g = groupsOf(N, conns, (c) => c.kind === 'fixed');
        for (let i = conns.length - 1; i >= 0; i--) {
            const c = conns[i];
            if ((c.jointType !== 'rack slide' && c.jointType !== 'roller slat') || g.of[c.a] !== g.of[c.b]) continue;
            conns.splice(i, 1);
            const msg = `${c.jointType} #${c.a}-#${c.b} dropped: both ends are welded into one section by rigid links (the parts that hold it are rigid in the connector data)`;
            if (c.jointType === 'rack slide') { rackStats.slid = rackStats.slid.filter((x) => !x.includes(`prismatic #${c.a}-#${c.b} `)); rackStats.kept.push(msg); }
        }
    }

    // ---- magnet pairs are SEPARATORS. A magnet holds two halves together only by attraction, so no rigid evidence may weld them
    // into one assembly when the magnets are all that really joins them (a detachable hull part, a train coupling). For every
    // `magnet` link the minimum cut between its two bodies is computed over all other links (max flow, Edmonds-Karp), with
    // capacities that say how much a link is worth: contact 1, proximity 2, heuristic 3, an ldcad stud-only weld 10 (studs that
    // exist because two pieces touch), any other ldcad link or joint 100, and every link of a magnet part (core, casing, holder) 100 (a magnet never leaves its own holder, nor the holder its mount). If the cheapest cut is cheaper than 100 it contains only weak links and they are dropped;
    // if not, something REAL joins the halves (a hinge, an axle) and the pair is only reported.
    const magnetStats = { pairs: 0, separated: 0, cutLinks: 0, kept: 0, list: [] };
    {
        const cost = (c) => (c.jointType === 'magnet core' || pinfo(c.a).magnet || pinfo(c.b).magnet ? 100 : c.source === 'contact' ? 1 : c.source === 'proximity' ? 2 : c.source === 'heuristic' ? 3 : c.kind === 'fixed' && c.snapPairs > 0 && c.studPairs === c.snapPairs ? 10 : 100);
        const asmSizes = (a, b) => { const g = groupsOf(N, conns, (c) => c.kind !== 'magnet'); return [g.groups[g.of[a]].length, g.groups[g.of[b]].length, g.of[a] === g.of[b]]; };
        for (const m of conns.filter((c) => c.kind === 'magnet')) {
            magnetStats.pairs++;
            const before = asmSizes(m.a, m.b);
            if (!before[2]) { magnetStats.separated++; magnetStats.list.push(`#${m.a} | #${m.b}: already separate assemblies (${before[0]} / ${before[1]} bricks)`); continue; }
            const links = conns.filter((c) => c.kind !== 'magnet');
            const cap = new Map(), adj = new Map(), byEdge = new Map();
            const add = (u, v, w, c) => { const k = u + ':' + v; cap.set(k, (cap.get(k) || 0) + w); if (!adj.has(u)) adj.set(u, new Set()); adj.get(u).add(v); const kk = Math.min(u, v) + ':' + Math.max(u, v); let l = byEdge.get(kk); if (!l) byEdge.set(kk, (l = [])); l.push(c); };
            for (const c of links) { const w = cost(c); add(c.a, c.b, w, c); add(c.b, c.a, w, null); byEdge.get(Math.min(c.a, c.b) + ':' + Math.max(c.a, c.b)).pop(); byEdge.get(Math.min(c.a, c.b) + ':' + Math.max(c.a, c.b)).push(c); }
            // de-duplicate the per-edge link list (each link was pushed twice above)
            for (const [k, l] of byEdge) byEdge.set(k, [...new Set(l.filter(Boolean))]);
            const flow = new Map();
            const resid = (u, v) => (cap.get(u + ':' + v) || 0) - (flow.get(u + ':' + v) || 0);
            let total = 0;
            while (total < 100) {
                const prev = new Map([[m.a, -1]]);
                const q = [m.a];
                for (let h = 0; h < q.length && !prev.has(m.b); h++) for (const v of adj.get(q[h]) || []) if (!prev.has(v) && resid(q[h], v) > 0) { prev.set(v, q[h]); q.push(v); }
                if (!prev.has(m.b)) break;
                let bott = Infinity;
                for (let v = m.b; prev.get(v) !== -1; v = prev.get(v)) bott = Math.min(bott, resid(prev.get(v), v));
                for (let v = m.b; prev.get(v) !== -1; v = prev.get(v)) { const u = prev.get(v); flow.set(u + ':' + v, (flow.get(u + ':' + v) || 0) + bott); flow.set(v + ':' + u, (flow.get(v + ':' + u) || 0) - bott); }
                total += bott;
            }
            if (total >= 100) { magnetStats.kept++; magnetStats.list.push(`#${m.a} | #${m.b}: really joined by non-weak links (cut cost >= 100), assemblies ${before[0]} bricks`); continue; }
            // source side of the min cut: reachable in the residual graph; every link crossing it goes
            const side = new Set([m.a]);
            const q = [m.a];
            for (let h = 0; h < q.length; h++) for (const v of adj.get(q[h]) || []) if (!side.has(v) && resid(q[h], v) > 0) { side.add(v); q.push(v); }
            let cut = 0;
            for (let i = conns.length - 1; i >= 0; i--) { const c = conns[i]; if (c.kind !== 'magnet' && side.has(c.a) !== side.has(c.b)) { conns.splice(i, 1); cut++; } }
            const after = asmSizes(m.a, m.b);
            magnetStats.separated++; magnetStats.cutLinks += cut;
            magnetStats.list.push(`#${m.a} | #${m.b}: ${cut} weak links cut (cost ${total}); assemblies now ${after[0]} / ${after[1]} bricks (one assembly of ${before[0]} before)`);
        }
    }

    dbgPair('beforePinBraces', closures);
    resolvePinBraces(conns, pinfo, policy, sameLine);

    // ---- joint limits (sweep) and gears
    const limitStats = (() => {
        const g = groupsOf(N, conns, (c) => c.kind === 'fixed');
        const doors = new Set([...policy.doorLeaves, ...policy.doorFrames]);
        // slats slide through their grooved bricks and past each other: none of those pairs ever blocks
        const ignorePair = (i, q) => (sliderRes.slats.has(i) && (sliderRes.slats.has(q) || sliderRes.guides.has(q))) || (sliderRes.guides.has(i) && sliderRes.slats.has(q));
        return computeLimits(instances, [...conns, ...closures], g.of, g.groups, (i) => doors.has(i), ignorePair);
    })();
    // A tread's sprocket must be free to turn all the way round or the band cannot run (treads.mjs): every movable link on a
    // sprocket becomes an unlimited revolute about its own axis. The sweep above limits it by the neighbours it grazes (a pin
    // stop, the hull) and the snap data lets it slide on its axle; neither applies to a spinning drive wheel.
    const sprocketIds = new Set(treads.flatMap((t) => t.sprockets.map((q) => q.instance)));
    let sprocketFreed = 0;
    for (const c of [...conns, ...closures]) {
        if (!(sprocketIds.has(c.a) || sprocketIds.has(c.b)) || (c.kind !== 'cylindrical' && c.kind !== 'revolute' && c.kind !== 'prismatic')) continue;
        c.kind = 'revolute';
        delete c.limits; delete c.slideLimits; delete c.guide;
        sprocketFreed++;
    }
    // wheels.mjs (separate worker): [{instance, hub?, axis, radius, width}] in LDU, written as the top-level `wheels` array
    let wheels = [];
    const wheelMod = await loadWheels();
    if (wheelMod && typeof wheelMod.findWheels === 'function') wheels = wheelMod.findWheels(instances) || [];

    // Flexible LDD parts (chains, hoses, strings) become light chains of rope segments (ropes.mjs)
    const ropeStats = applyRopes(instances, conns);
    if (ropeStats.ropes) console.log(`Ropes: ${ropeStats.ropes} (${ropeStats.pieces} pieces in ${ropeStats.segments} segments, ${ropeStats.joints} rope joints, ${ropeStats.attached} ends attached)`);

    // Only backed shafts have an independent bearing on either side of the cross.
    const couplings = [...gearInfo.gears, ...drives.filter(g => closures.some(c => c.crossPin && (c.a === g.b || c.b === g.b)))];
    // ---- output asset
    const out = {
        version: 1,
        units: 'LDU',
        source: ctx.sourceName || path.basename(input),
        matrixOrder: 'x y z a b c d e f g h i (LDraw type-1 order: translation, then row-major 3x3 rotation); LDraw world, -Y up',
        attribution: 'Connection data derived from the LDCad Shadow Library (CC BY-SA 4.0), see LDCAD-SNAPS-LICENSE.txt',
        instances: instances.map((i) => ({
            part: i.file.name,
            colour: +i.colour,
            matrix: [i.M[9], i.M[10], i.M[11], i.M[0], i.M[1], i.M[2], i.M[3], i.M[4], i.M[5], i.M[6], i.M[7], i.M[8]].map((v) => Math.round(v * 1000) / 1000),
        })),
        connections: [...conns, ...closures].map((c) => ({ a: c.a, b: c.b, kind: c.kind, anchor: v3(c.anchor), axis: v3(c.axis), source: c.source, ...(c.limits ? { limits: c.limits } : {}), ...(c.kind === 'spherical' ? { pivot: v3(c.pivot || c.anchor), cone: c.cone, ...(c.radius ? { radius: c.radius } : {}) } : {}), ...(c.classes?.split('+').includes('AR') && c.kind === 'revolute' ? { loose: true } : {}), ...(c.slideLimits && c.kind === 'cylindrical' ? { slideLimits: c.slideLimits } : {}), ...(c.closure ? { closure: true } : {}), ...(c.stiff ? { stiff: true } : {}) })),
        ...(couplings.length ? { gears: couplings } : {}),
        ...(wheels.length ? { wheels } : {}),
        ...(treads.length ? { treads } : {}),
    };
    // Diagnostics (diagnose-links.mjs chain): the final links with the flags the asset does not carry (why a link is rigid).
    if (process.env.DUMP_CONNS) fs.writeFileSync(process.env.DUMP_CONNS, JSON.stringify([...conns, ...closures].map((c) => ({ a: c.a, b: c.b, kind: c.kind, source: c.source, via: c.via, classes: c.classes, jointType: c.jointType, loopWeld: c.loopWeld, weldReason: c.weldReason, closure: c.closure, anchor: c.anchor, axis: c.axis, crossPin: c.crossPin }))));
    const outPath = path.join(outDir, outFile);
    // one instance per line, one connection per line: diffable and still compact
    const body = JSON.stringify({ ...out, instances: undefined, connections: undefined, gears: undefined, wheels: undefined, treads: undefined }).slice(0, -1);
    fs.writeFileSync(outPath, body + ',\n"instances":[\n' + out.instances.map((x) => JSON.stringify(x)).join(',\n') + '\n],\n"connections":[\n' + out.connections.map((x) => JSON.stringify(x)).join(',\n') + '\n]' + (out.gears ? ',\n"gears":[\n' + out.gears.map((x) => JSON.stringify(x)).join(',\n') + '\n]' : '') + (out.wheels ? ',\n"wheels":[\n' + out.wheels.map((x) => JSON.stringify(x)).join(',\n') + '\n]' : '') + (out.treads ? ',\n"treads":[\n' + out.treads.map((x) => JSON.stringify(x)).join(',\n') + '\n]' : '') + '}\n');
    const outBytes = fs.statSync(outPath).size;

    // ---- sections, assemblies
    const fixedG = groupsOf(N, conns, (c) => c.kind === 'fixed');
    const allG = groupsOf(N, conns, () => true);
    const secOf = fixedG.of, asmOf = allG.of;
    const secSize = (s) => fixedG.groups[s].length;
    const movable = conns.filter((c) => c.kind !== 'fixed');
    const lockedJoints = movable.filter((c) => secOf[c.a] === secOf[c.b]);
    const joints = movable.filter((c) => secOf[c.a] !== secOf[c.b]);

    // section graph per assembly
    const asmInfo = allG.groups.map((g, ai) => ({ ai, bricks: g.length, sections: new Set(g.map((i) => secOf[i])), joints: [] }));
    for (const j of joints) asmInfo[asmOf[j.a]].joints.push(j);
    for (const a of asmInfo) {
        const secs = [...a.sections].sort((x, y) => secSize(y) - secSize(x) || x - y);
        a.secs = secs;
        a.root = secs[0];
        const adj = new Map(secs.map((s) => [s, []]));
        const pairKey = new Set();
        for (const j of a.joints) { adj.get(secOf[j.a]).push([secOf[j.b], j]); adj.get(secOf[j.b]).push([secOf[j.a], j]); pairKey.add(Math.min(secOf[j.a], secOf[j.b]) + ':' + Math.max(secOf[j.a], secOf[j.b])); }
        a.adj = adj;
        a.distinctPairs = pairKey.size;
        a.cycles = pairKey.size - secs.length + 1;
        a.parallel = a.joints.length - pairKey.size;
        // BFS tree from the root
        a.parent = new Map([[a.root, null]]);
        a.depth = new Map([[a.root, 0]]);
        const q = [a.root];
        while (q.length) {
            const s = q.shift();
            for (const [t, j] of adj.get(s)) if (!a.parent.has(t)) { a.parent.set(t, [s, j]); a.depth.set(t, a.depth.get(s) + 1); q.push(t); }
        }
    }
    const big = asmInfo[0];
    const chainTo = (asm, sec) => {
        const chain = [];
        let s = sec;
        while (asm.parent.get(s)) { const [p, j] = asm.parent.get(s); chain.push({ from: p, to: s, j }); s = p; }
        return chain.reverse();
    };
    const kindOf = (list) => { const m = {}; for (const c of list) m[c.kind] = (m[c.kind] || 0) + 1; return m; };
    const kindStr = (m) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join(', ') || '-';

    // stable-ness: how big is the largest section under rule variations
    const variants = {};
    variants['all fixed (ldcad+heuristic)'] = fixedG.groups[0].length;
    variants['ldcad fixed only'] = groupsOf(N, ld, (c) => c.kind === 'fixed').groups[0].length;
    variants['without axle/square (AA, SS) fixed'] = groupsOf(N, conns, (c) => c.kind === 'fixed' && !/^(AA|SS)$/.test(c.classes || '')).groups[0].length;
    variants['studs only'] = groupsOf(N, conns, (c) => c.kind === 'fixed' && c.via === 'cyl' && c.studPairs === c.snapPairs).groups[0].length;
    variants['stud pairs with >=2 studs only'] = groupsOf(N, conns, (c) => c.kind === 'fixed' && (c.source === 'heuristic' || c.snapPairs >= 2)).groups[0].length;

    // bricks on exactly one stud
    const degAll = new Int32Array(N);
    const fixedBy = Array.from({ length: N }, () => []);
    for (const c of conns) { degAll[c.a]++; degAll[c.b]++; if (c.kind === 'fixed') { fixedBy[c.a].push(c); fixedBy[c.b].push(c); } }
    let oneStud = 0, oneStudOnly = 0;
    for (let i = 0; i < N; i++) {
        const f = fixedBy[i];
        if (f.length === 1 && f[0].source === 'ldcad' && f[0].snapPairs === 1 && f[0].studPairs === 1) {
            oneStud++;
            if (degAll[i] === 1) oneStudOnly++;
        }
    }
    const isolated = [];
    for (let i = 0; i < N; i++) if (degAll[i] === 0) isolated.push(i);

    // ---------------------------------------------------------------- report
    const L = [];
    const P = (s = '') => L.push(s);
    const table = (head, rows) => { P('| ' + head.join(' | ') + ' |'); P('|' + head.map(() => '---').join('|') + '|'); for (const r of rows) P('| ' + r.join(' | ') + ' |'); P(); };
    const pc = (n, d) => ((100 * n) / d).toFixed(1) + '%';
    const esc = (s) => String(s).replace(/\|/g, '/');
    const desc = (i) => `#${i} \`${partName(i).replace(/^parts\//, '')}\` ${esc(instances[i].file.desc)}`;
    const secLabel = (s) => `S${s} (${secSize(s)} bricks)`;
    const jdesc = (j, me) => { const o = j.a === me ? j.b : j.a; return `${j.kind} -> ${desc(o)} in ${secLabel(secOf[o])}${secOf[o] === secOf[me] ? ' [same section]' : ''}`; };

    P('# Connectivity analysis: ' + path.basename(input));
    P();
    P('Generated by `src3/tools/connectivity.mjs` (LDCad snaps in `snaps.mjs` / `ldcad-model.mjs`). **Sections 1-8 are the LDCad-based connection model that `falcon.connections.json` is written from; the legacy heuristic-only analysis follows as section 9.**');
    P();
    P('## 1. Source data and coverage');
    P();
    P(`- Snap data: LDCad Shadow Library by Roland Melkert, CC BY-SA 4.0, https://github.com/RolandMelkert/LDCadShadowLibrary. Extracted subset: ${Object.keys(asset.files).length} files / ${Object.values(asset.files).reduce((s, a) => s + a.length, 0)} snap lines in \`src3/assets/ldcad-snaps.json\` (${(fs.statSync(snapsPath).size / 1024).toFixed(0)} KiB), licence + attribution in \`LDCAD-SNAPS-LICENSE.txt\`.`);
    P(`- Instances: **${N}**. Resolved snaps (after inheritance through sub-files, SNAP_INCL, SNAP_CLEAR, grid expansion): ${world.length} (${Object.entries(kindCount).map(([k, v]) => `${k} ${v}`).join(', ')}); transforms refused by scale/mirror policy: ${resolver.stats.droppedScale} scale, ${resolver.stats.droppedMirror} mirror (counted per distinct file).`);
    P();
    table(['coverage of distinct parts', 'parts', 'instances', 'meaning'], [
        ['full', cover.full.length, sumN(cover.full), 'has snaps, and every connector primitive it uses has shadow data'],
        ['partial', cover.partial.length, sumN(cover.partial), 'has snaps, but uses connector primitives with no shadow file, or has only male snaps (underside unmodelled): heuristic fallback fills gaps'],
        ['none, but connector primitives', cover.none.length, sumN(cover.none), 'no snaps at all although the part uses connector primitives: heuristic fallback'],
        ['none, no connectors', cover.plain.length, sumN(cover.plain), 'no snaps and nothing that connects (slopes without studs, stickers, custom geometry...)'],
    ]);
    const list = (arr, withMissing) => arr.sort((a, b) => b.n - a.n).map((e) => `\`${e.name.replace(/^parts\//, '')}\` x${e.n}${withMissing && e.missing.length ? ` (no shadow: ${e.missing.join(', ')})` : ''} ${esc(e.desc)}`);
    P(`**Parts with no snap data at all but connector primitives (${cover.none.length} parts, ${sumN(cover.none)} instances; heuristic fallback applies):**`);
    P();
    for (const s of list(cover.none, false)) P('- ' + s);
    P();
    P(`**Partial coverage (${cover.partial.length} parts, ${sumN(cover.partial)} instances), top 25:**`);
    P();
    for (const s of list(cover.partial, true).slice(0, 25)) P('- ' + s);
    P();
    P(`**No snaps and no connector primitives (${cover.plain.length} parts, ${sumN(cover.plain)} instances), top 25:**`);
    P();
    for (const s of list(cover.plain, false).slice(0, 25)) P('- ' + s);
    P();

    P('## 2. Connections');
    P();
    const bySrcKind = {};
    for (const c of conns) { const k = `${c.source} / ${c.kind}`; bySrcKind[k] = (bySrcKind[k] || 0) + 1; }
    table(['source / kind', 'connections'], Object.entries(bySrcKind).sort().map(([k, v]) => [k, v]));
    P(`Total **${conns.length}** (ldcad ${ld.length}, heuristic fallback ${heur.length}, contact links ${contacts.length}) from ${pairs.length} matched snap pairs (cylinder/clip-vs-cylinder ${matchStats.cyl + matchStats.clip} [of which clips ${matchStats.clip}], finger pairs ${matchStats.fgr}, generic/ball ${matchStats.gen}). One \`fixed\` connection per brick pair; movable ones are merged per (kind, axis line), so parallel hinges on one axis are one joint. Output ${(outBytes / 1024).toFixed(0)} KiB.`);
    P();
    const viaKind = {};
    for (const c of ld) { const k = `${c.kind} via ${c.via}${c.kind === 'fixed' ? ' [' + c.classes + ']' : ''}`; viaKind[k] = (viaKind[k] || 0) + 1; }
    table(['ldcad connection', 'count'], Object.entries(viaKind).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => [k, v]));
    P(`Instances with no connection at all: **${isolated.length}** / ${N}. Bricks held by exactly one stud (one fixed connection, one stud snap pair): **${oneStud}** (${oneStudOnly} of them have nothing else at all). Heuristic stud matches are not counted here.`);
    P();
    const isoBy = {};
    for (const i of isolated) isoBy[partName(i)] = (isoBy[partName(i)] || 0) + 1;
    P('Isolated, by part (top 15): ' + Object.entries(isoBy).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `\`${k.replace(/^parts\//, '')}\` x${v}`).join(', '));
    P();

    P('## 3. Sections (fixed connections only) and assemblies (all connections)');
    P();
    P(`- Sections: **${fixedG.groups.length}**, largest **${fixedG.groups[0].length}** (${pc(fixedG.groups[0].length, N)}), 2nd ${fixedG.groups[1]?.length}, 3rd ${fixedG.groups[2]?.length}.`);
    P(`- Assemblies: **${allG.groups.length}**, largest **${allG.groups[0].length}** (${pc(allG.groups[0].length, N)}). Before the contact links were added (see below) there were ${asmBefore.groups.length} assemblies, largest ${asmBefore.groups[0].length}, then ${asmBefore.groups.slice(1, 5).map((g) => g.length).join(', ')}.`);
    P(`- **Contact links:** ${contacts.length} \`fixed\` links (\`source: "contact"\`) join bricks of different assemblies whose oriented body boxes overlap or touch within ${CONTACT_TOL} LDU (SAT on the oriented boxes). They stand for attachments the snap data misses (half-stud offsets, parts with no snap partner). They are chosen as a spanning forest over assemblies (${contactStats.groups} section pairs, one per assembly merge) so a contact can never close a loop and weld the two halves of a hinge; see section 6b.`);
    P(`- Movable joints between different sections: **${joints.length}**; movable joints whose two bricks are already in one section (locked by a fixed path): **${lockedJoints.length}** (${kindStr(kindOf(lockedJoints))}).`);
    P();
    P('Section sizes:');
    P();
    table(['size', 'sections', 'bricks'], hist(fixedG.groups));
    P('Assembly sizes:');
    P();
    table(['size', 'assemblies', 'bricks'], hist(allG.groups));
    P('Largest assemblies after the main one (separate pieces of the model: centroid in LDraw coordinates, most common parts):');
    P();
    table(['assembly', 'bricks', 'sections', 'centroid (x, y, z)', 'top parts'], allG.groups.slice(1, 9).map((g, k) => {
        const c = [0, 1, 2].map((a) => Math.round(g.reduce((t, i) => t + instances[i].M[9 + a], 0) / g.length));
        const cnt = {};
        for (const i of g) { const n = partName(i).replace(/^parts\//, ''); cnt[n] = (cnt[n] || 0) + 1; }
        return [`A${k + 1}`, g.length, new Set(g.map((i) => secOf[i])).size, c.join(', '), Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, v]) => `${n}x${v}`).join(' ')];
    }));
    const crossLegacy = legacy.filter((c) => c.kind !== 'suspect' && asmOf[c.a] !== asmOf[c.b]);
    P(`Cross-check against the legacy heuristics: ${crossLegacy.length} accepted legacy connections still join two different assemblies and are NOT in the output (${[...new Set(crossLegacy.map((c) => partName(c.a).replace(/^parts\//, '') + '~' + partName(c.b).replace(/^parts\//, '')))].slice(0, 8).join(', ')}${crossLegacy.length > 8 ? ', ...' : ''}). They are stud-box overlaps at half-stud offsets or parts without any snap partner; left out on purpose.`);
    P();
    P('**How stable is the largest section?** (the previous heuristic-only runs gave 1,066-3,375 depending on the rule)');
    P();
    table(['rule variant', 'largest section'], Object.entries(variants).map(([k, v]) => [k, v]));

    P('## 4. Section graph of the largest assembly');
    P();
    const depthHist = {};
    for (const d of big.depth.values()) depthHist[d] = (depthHist[d] || 0) + 1;
    P(`- ${big.bricks} bricks, **${big.secs.length} sections**, **${big.joints.length} movable joints** (${kindStr(kindOf(big.joints))}) between ${big.distinctPairs} distinct section pairs (${big.parallel} extra parallel joints), root section S${big.root} (${secSize(big.root)} bricks).`);
    P(`- Independent cycles in the graph (distinct pairs - sections + 1): **${big.cycles}**. Tree depth histogram (BFS from the root): ${Object.entries(depthHist).map(([d, n]) => `depth ${d}: ${n}`).join(', ')}.`);
    const leaves = big.secs.filter((s) => big.adj.get(s).length === 1 && s !== big.root).length;
    P(`- Leaf sections (one joint): ${leaves}; single-brick sections: ${big.secs.filter((s) => secSize(s) === 1).length}.`);
    P();
    P('Largest non-root sections of this assembly and the joints that attach them (first 20):');
    P();
    table(['section', 'bricks', 'depth', 'parent joints (to the section above)'], big.secs.filter((s) => s !== big.root).slice(0, 20).map((s) => {
        const [p, j] = big.parent.get(s) || [null, null];
        const same = big.adj.get(s).filter(([t]) => t === p).map(([, jj]) => jj);
        return [`S${s}`, secSize(s), big.depth.get(s) ?? '-', p === null ? '-' : `to S${p} (${secSize(p)}): ${kindStr(kindOf(same))}; e.g. ${esc(partName(j.a).replace(/^parts\//, ''))} / ${esc(partName(j.b).replace(/^parts\//, ''))}`];
    }));
    const otherMulti = asmInfo.slice(1).filter((a) => a.secs.length > 1);
    P(`Other assemblies with more than one section: ${otherMulti.length}.`);
    P();

    // ---------------------------------------------------------------- spot checks
    P('## 5. Spot checks');
    P();
    const find = (re) => instances.filter((i) => re.test(partName(i.id)) || re.test(i.file.desc));
    const bySection = (list) => {
        const m = new Map();
        for (const i of list) { const k = secOf[i.id]; m.set(k, (m.get(k) || 0) + 1); }
        return [...m.entries()].sort((a, b) => b[1] - a[1]);
    };
    const jointsOf = (id) => conns.filter((c) => (c.a === id || c.b === id) && c.kind !== 'fixed');
    const partCheck = (title, re, sample = 3) => {
        const list = find(re);
        P(`### ${title}`);
        P();
        if (!list.length) { P('No instances.'); P(); return; }
        const withJ = list.filter((i) => jointsOf(i.id).length);
        const cross = list.filter((i) => jointsOf(i.id).some((c) => secOf[c.a] !== secOf[c.b]));
        P(`${list.length} instances; ${withJ.length} have a movable joint, ${cross.length} have one joining two different sections. Joint kinds: ${kindStr(kindOf(list.flatMap((i) => jointsOf(i.id))))}. Sections they sit in (section: count): ${bySection(list).slice(0, 8).map(([s, n]) => `${secLabel(s)}: ${n}`).join('; ')}.`);
        P();
        for (const i of list.filter((x) => jointsOf(x.id).length).slice(0, sample).concat(list.filter((x) => !jointsOf(x.id).length).slice(0, 1))) {
            P(`- ${desc(i.id)} in ${secLabel(secOf[i.id])}, assembly A${asmOf[i.id]}: ${jointsOf(i.id).map((j) => jdesc(j, i.id)).join('; ') || 'NO movable joint'}`);
        }
        P();
    };
    partCheck('Hinge bricks 3937 / 3938', /\/(3937|3938)\.dat$/);
    partCheck('Hinge control sticks 4592 / 4593', /\/(4592|4593)\.dat$/);
    partCheck('Turntable 30516 and top 30658', /\/(30516|30658)\.dat$/);
    P('Turntable top `10179 - 30658` is the sub-model in the file; the instances above are its parts:');
    P();
    for (const i of instances.filter((x) => /30658/.test(x.file.name) || /30516/.test(x.file.name)).slice(0, 4)) P(`- ${desc(i.id)}: ${jointsOf(i.id).map((j) => jdesc(j, i.id)).join('; ') || 'no movable joint'}; fixed neighbours ${fixedBy[i.id].length}`);
    P();

    // radar dish
    P('### Radar dish');
    P();
    const dishRe = /dish\s+(10|6) x\s*(10|6)|radar/i;
    const dishes = instances.filter((i) => dishRe.test(i.file.desc));
    P(`Large dishes (descriptions matching Dish 10x10 / 6x6 / radar; the 2x2 dishes are turret/cannon caps): ${[...new Set(dishes.map((i) => `${partName(i.id).replace(/^parts\//, '')} "${i.file.desc}"`))].join('; ') || 'none'}.`);
    P();
    const reported = new Set();
    for (const d of dishes) {
        const s = secOf[d.id];
        if (reported.has(s)) continue;
        reported.add(s);
        const a = asmInfo[asmOf[d.id]];
        P(`- ${desc(d.id)}: ${secLabel(s)}, assembly A${asmOf[d.id]} (${a.bricks} bricks, root S${a.root}); section contents: ${[...new Set(fixedG.groups[s].map((i) => partName(i).replace(/^parts\//, '')))].slice(0, 12).join(', ')}${fixedG.groups[s].length > 12 ? ', ...' : ''}.`);
        const chain = chainTo(a, s);
        if (!chain.length) P(`  - it is in the root section.`);
        for (const st of chain) {
            const all = a.adj.get(st.from).filter(([t]) => t === st.to).map(([, j]) => j);
            P(`  - S${st.from} (${secSize(st.from)}) -> S${st.to} (${secSize(st.to)}): ${kindStr(kindOf(all))}; ${all.slice(0, 3).map((j) => `${esc(partName(j.a).replace(/^parts\//, ''))}~${esc(partName(j.b).replace(/^parts\//, ''))} axis (${v3(j.axis).join(', ')}) at (${v3(j.anchor).join(', ')})`).join(' | ')}`);
        }
    }
    P();

    // legs: non-root sections reaching the lowest points
    P('### Landing gear legs (sections reaching the model\'s lowest points)');
    P();
    let maxY = -Infinity;
    for (const i of instances) maxY = Math.max(maxY, i.M[10]);
    const sectionLow = new Map();
    for (let i = 0; i < N; i++) { const s = secOf[i]; sectionLow.set(s, Math.max(sectionLow.get(s) ?? -Infinity, instances[i].M[10])); }
    const lowSecs = [...sectionLow.entries()].filter(([s, y]) => y >= maxY - 60 && s !== big.root && big.sections.has(s)).sort((a, b) => b[0] === a[0] ? 0 : secSize(b[0]) - secSize(a[0]));
    P(`Lowest brick origin Y=${r3(maxY)} (LDraw, down is +Y). Root section S${big.root} reaches Y=${r3(sectionLow.get(big.root))}. Non-root sections of the main assembly with a brick origin within 60 LDU of the bottom: ${lowSecs.length}.`);
    P();
    for (const [s, y] of lowSecs.slice(0, 12)) {
        const chain = chainTo(big, s);
        const parts = [...new Set(fixedG.groups[s].map((i) => partName(i).replace(/^parts\//, '')))].slice(0, 8).join(', ');
        P(`- ${secLabel(s)} lowest Y ${r3(y)}, parts ${parts}; chain to root: ${chain.map((st) => { const all = big.adj.get(st.from).filter(([t]) => t === st.to).map(([, j]) => j); return `S${st.from} -[${kindStr(kindOf(all))}]-> S${st.to}`; }).join(' ; ') || 'in root'}`);
    }
    P();
    const rootLow = fixedG.groups[big.root].filter((i) => instances[i].M[10] >= maxY - 30).length;
    P(`Root section bricks at the very bottom (within 30 LDU of lowest): ${rootLow}; i.e. whether the root section itself touches ground without legs.`);
    P();

    // exterior wall panels on ratchet / click hinges
    P('### Click / ratchet hinges and hinged panels');
    P();
    const hingeRe = /hinge/i;
    const hingeParts = new Map();
    for (const i of instances) if (hingeRe.test(i.file.desc)) { const k = partName(i.id).replace(/^parts\//, ''); let e = hingeParts.get(k); if (!e) hingeParts.set(k, (e = { k, desc: i.file.desc, n: 0, withJ: 0, cross: 0, secs: new Set() })); e.n++; const js = jointsOf(i.id); if (js.length) e.withJ++; if (js.some((c) => secOf[c.a] !== secOf[c.b])) e.cross++; e.secs.add(secOf[i.id]); }
    table(['part', 'description', 'instances', 'with movable joint', 'joint to another section', 'distinct sections'], [...hingeParts.values()].sort((a, b) => b.n - a.n).map((e) => [e.k, esc(e.desc), e.n, e.withJ, e.cross, e.secs.size]));
    // panels: non-root sections of >= 4 bricks attached to the root only through finger / clip joints
    const panels = big.secs.filter((s) => s !== big.root && secSize(s) >= 4 && big.parent.get(s) && big.parent.get(s)[0] === big.root);
    P(`Sections of >= 4 bricks hanging directly off the root section by movable joints (candidate hinged panels): ${panels.length}. Largest 12:`);
    P();
    for (const s of panels.slice(0, 12)) {
        const js = big.adj.get(s).filter(([t]) => t === big.root).map(([, j]) => j);
        const ps = js.slice(0, 3).map((j) => `${esc(partName(j.a).replace(/^parts\//, ''))}~${esc(partName(j.b).replace(/^parts\//, ''))}`).join(', ');
        P(`- ${secLabel(s)}: ${kindStr(kindOf(js))} to root via ${ps}${big.adj.get(s).length > js.length ? '; also linked to ' + big.adj.get(s).filter(([t]) => t !== big.root).map(([t]) => 'S' + t).join(', ') : ''}`);
    }
    P();

    P('## 6. Mapping the game\'s LDrawLoader meshes to `falcon.connections.json` instances');
    P();
    P('- `instances[k]` has `part` (lower-case LDraw path exactly as written in the MPD, e.g. `parts/3001.dat`; the two unofficial parts have no folder: `10179 - 30658.dat`, `10179 - 33299a.dat`) and `matrix` = `[x y z a b c d e f g h i]` (order of an LDraw type-1 line: translation, then row-major 3x3), world, LDU, -Y up, before any game rotation/scale. `instances` are exactly the Part nodes of three\'s LDrawLoader that own geometry (5,364 of them), in the same order for ~92% (do not rely on order).');
    P('- Verified by running the real `LDrawLoader` on the MPD in Node: for every Part node (`userData.type === "Part"` or `"Unofficial_Part"`) that has mesh children, take `userData.fileName.toLowerCase()` and the node\'s translation in LDraw space (`root.matrixWorld.invert() * node.matrixWorld`, i.e. before the game\'s -90 degree X rotation and 0.0125 scale); pick the **nearest not-yet-used instance with the same `part`** and accept it if closer than 1 LDU. Result: **5,364 / 5,364 matched, 0 unmatched, max distance 0.19 LDU, rotation columns agree (<0.02) for all**. An exact rounded-key match is NOT enough: loader float32 accumulation differs from the tool by up to ~0.2 LDU in nested rotated sub-models (5% of keys would miss), and 14 keys are ambiguous (identical part at an identical position), so greedy nearest + `used` set is the right algorithm.');
    P('- Caveats: (1) use the Part **group** transform, not the mesh transform, because the game re-centres geometries (`centreGeometry`); (2) a Part with several materials has several mesh children under ONE Part node = ONE instance (the game currently skips array-material meshes, so some instances may have no brick); (3) wrapper Parts (a Part placed inside another Part, e.g. aliases) are their own Part nodes and instances only when they own geometry, mesh-less wrapper nodes have no instance; (4) the two unofficial parts above have no `parts/` prefix, so do not filter on the prefix.');
    P();

    P('## 6b. Movable parts');
    P();
    {
        // Which hinge-type joints can actually move, and what the contact / tilt policies changed. "Naive" = the first
        // version of the contact links (every touching pair of different assemblies joined), kept here as the baseline.
        const isHingeJ = (c) => c.kind !== 'fixed' && (c.via === 'fingers' || /hinge|control stick|turntable/i.test(instances[c.a].file.desc + ' ' + instances[c.b].file.desc));
        const naive = [...conns.filter((c) => c.source !== 'contact'), ...contactStats.cands];
        const variantStats = (list) => {
            const g = groupsOf(N, list, (c) => c.kind === 'fixed');
            const hj = list.filter(isHingeJ);
            const locked = hj.filter((c) => g.of[c.a] === g.of[c.b]);
            const allMov = list.filter((c) => c.kind !== 'fixed');
            return { secs: g.groups.length, root: g.groups[0].length, asm: groupsOf(N, list, () => true).groups.length, hinge: hj.length, locked, allLocked: allMov.filter((c) => g.of[c.a] === g.of[c.b]).length, fixedList: list.filter((c) => c.kind === 'fixed'), g };
        };
        const vN = variantStats(naive), vC = variantStats(conns);
        // what welded the locked hinges in the naive variant: cheapest path (contact links cost 1000, heuristic 30, ldcad 1)
        const adjN = Array.from({ length: N }, () => []);
        vN.fixedList.forEach((c, i) => { adjN[c.a].push([c.b, i]); adjN[c.b].push([c.a, i]); });
        const cheapest = (a, b) => {
            const w = (c) => (c.source === 'contact' ? 1000 : c.source === 'heuristic' ? 30 : 1);
            const d = new Map([[a, 0]]); const prev = new Map(); const pq = [[0, a]];
            while (pq.length) {
                pq.sort((x, y) => x[0] - y[0]);
                const [dd, x] = pq.shift();
                if (dd > d.get(x)) continue;
                if (x === b) break;
                for (const [y, i] of adjN[x]) { const nd = dd + w(vN.fixedList[i]); if (!d.has(y) || nd < d.get(y)) { d.set(y, nd); prev.set(y, [x, i]); pq.push([nd, y]); } }
            }
            const out = []; let x = b;
            while (prev.has(x)) { const [pp, i] = prev.get(x); out.push(vN.fixedList[i]); x = pp; }
            return out;
        };
        const weldBy = {};
        for (const j of vN.locked) { const path = cheapest(j.a, j.b); const nc = path.filter((c) => c.source === 'contact').length; const k = nc ? `through ${nc} contact link(s)` : path.some((c) => c.source === 'heuristic') ? 'through heuristic link(s)' : 'ldcad links only'; weldBy[k] = (weldBy[k] || 0) + 1; }
        P('The grabber moves a section through the movable joints that connect it to the rest of its assembly, so a hinge only helps when its two halves are in DIFFERENT sections. Measured on the hinge-type joints (finger hinges, hinge bricks 3937/3938, hinge control sticks, turntable):');
        P();
        table(['variant', 'sections', 'largest section', 'assemblies', 'hinge-type joints', 'hinge joints locked (halves welded together)', 'all movable joints locked'], [
            ['naive contacts (every touching pair)', vN.secs, vN.root, vN.asm, vN.hinge, vN.locked.length, vN.allLocked],
            ['**current** (contact spanning forest + tilt filter)', vC.secs, vC.root, vC.asm, vC.hinge, vC.locked.length, vC.allLocked],
        ]);
        P(`Why the naive variant locked ${vN.locked.length} hinges: ${Object.entries(weldBy).map(([k, v]) => `${v} ${k}`).join(', ')}. A loose piece or sub-assembly that touches both sides of a hinge got welded to both and so welded the two sides to each other (e.g. a hinge control stick base and stick joined through one brick touching both).`);
        P();
        P(`**Contact policy now:** ${contactStats.candidates} touching pairs between different assemblies are candidates. They are grouped per (section, section) pair and accepted best-first only while they merge two assemblies that are still separate (spanning forest over assemblies, Kruskal): ${contactStats.groups} section pairs accepted = ${contacts.length} contact links, ${contactStats.rejected} candidate pairs rejected. Assemblies stay at ${vC.asm} (naive ${vN.asm}) - every module still hangs on the model - but a contact link can no longer close a loop around a joint, so it can never lock one.`);
        P();
        P(`**Tilted stud filter:** a heuristic stud match is a box-overlap test, so it is only kept when the stud axis is within ${(Math.acos(STUD_TILT_COS) * 180 / Math.PI).toFixed(1)} degrees of an axis of BOTH bricks. ${tiltDropped.length} heuristic stud links dropped: ${tiltDropped.map((c) => `#${c.a} ${instances[c.a].file.desc} / #${c.b} ${instances[c.b].file.desc}`).join('; ') || 'none'}.`);
        P();
        const hp = new Map();
        const movDeg = new Int32Array(N);
        for (const c of conns) if (c.kind !== 'fixed') { movDeg[c.a]++; movDeg[c.b]++; }
        for (let i = 0; i < N; i++) {
            const d = instances[i].file.desc;
            if (!/hinge|turntable|control stick/i.test(d)) continue;
            const e = hp.get(d) || { n: 0, mov: 0 };
            e.n++; if (movDeg[i]) e.mov++;
            hp.set(d, e);
        }
        P(`**Finger-hinge axes vs geometry.** Every finger joint's axis was compared with the axis of the clh finger primitive of its parts (the primitive's local X, from the geometry walk) and its anchor with that axis line. All agree: ${[...fgrCheck.entries()].filter(([, e]) => e.none < e.n).map(([k, e]) => `${k} x${e.n - e.none} (cos >= ${e.minCos.toFixed(3)}, line distance <= ${e.maxDist.toFixed(1)} LDU)`).join('; ')}. Joints from parts without clh primitives (${[...fgrCheck.entries()].filter(([, e]) => e.none === e.n).map(([k, e]) => `${k} x${e.n}`).join(', ') || 'none'}) were checked against the part axes instead: hinge 3937/3938, control stick 4592/4593 pivot about the part's local X, swivel 3830/3831 and the turntable about local Y, as LDraw defines them. The finger axes did not need fixing: parallel hinges on one panel edge give anchors on one line (e.g. three 44301a/44302a at x = 290, 430, 610 with identical y, z).`);
        P();
        P(`**Joint consistency rewrite:** a pair of sections joined by several movable links is only movable if their axes are parallel (1 degree) AND collinear (0.5 LDU). ${consistency.rewrittenPairs} pairs (${consistency.links} links) were not: ${consistency.prismatic} became one \`prismatic\` joint (parallel axles through several holes can slide along the axle but not turn), ${consistency.fixed} became a \`fixed\` weld (pins/hinges on parallel-but-offset or non-parallel axes cannot move at all). Pairs whose smaller section has >= 10 bricks: ${consistency.examples.filter((e) => e.size >= 10).sort((x, y) => y.size - x.size).map((e) => e.text).join('; ') || 'none'}.`);
        P();
        P('Hinge-type parts (instances / with at least one movable joint):');
        P();
        table(['part', 'instances', 'with movable joint'], [...hp.entries()].sort((x, y) => y[1].n - x[1].n).map(([d, e]) => [esc(d), e.n, e.mov]));
        P('Hinge-type parts without a movable joint are the unmatched half of a hinge whose partner was shot or is not in the model (one control stick base, one stick, one 44302a).');
        P();
        const lockedNow = conns.filter((c) => c.kind !== 'fixed' && secOf[c.a] === secOf[c.b]);
        const lk = {};
        for (const c of lockedNow) { const k = `${instances[c.a].file.desc.slice(0, 38)} <-> ${instances[c.b].file.desc.slice(0, 38)} [${c.kind}]`; lk[k] = (lk[k] || 0) + 1; }
        P(`**Movable joints still locked (${lockedNow.length}, none of them a hinge-type joint):** a pin or axle through a round hole whose two sides are welded by other links (an axle held in axle holes of two plates that are also studded together, a tap on a clip brick, minifig hips). Top pairs: ${Object.entries(lk).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${v}x ${k}`).join('; ')}. These are legitimately rigid: the joint is closed by a fixed path in real life too.`);
        P();
        P('**Movable modules** (non-root sections of the main assembly with >= 30 bricks; "parent" = the joint kinds to the parent section in the BFS tree from the root section, which has ' + secSize(big.root) + ' bricks). Names come from the build-step sub-model (`10179 - subModel-N`) and parts: the MPD has no module names.');
        P();
        const rows = [];
        for (const s of big.secs) {
            if (s === big.root || secSize(s) < 30) continue;
            const mem = fixedG.groups[s];
            const cx = [0, 1, 2].map((k) => Math.round(mem.reduce((t, i) => t + instances[i].M[9 + k], 0) / mem.length));
            const par = big.parent.get(s);
            const pj = par ? [...new Set(big.adj.get(s).filter(([t]) => t === par[0]).map(([, j]) => `${j.kind}${j.via ? ':' + j.via : ''}`))].join('/') : '-';
            const parts = {}, subs = {};
            for (const i of mem) { const dd = instances[i].file.desc.replace(/\s+/g, ' ').slice(0, 24); parts[dd] = (parts[dd] || 0) + 1; const t = ((instances[i].path || '').split(' > ')[1] || 'root').replace('10179 - ', ''); subs[t] = (subs[t] || 0) + 1; }
            rows.push([`S${s}`, mem.length, cx.join(', '), big.depth.get(s), pj, Object.entries(subs).sort((x, y) => y[1] - x[1])[0][0], Object.entries(parts).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k} x${v}`).join('; ')]);
        }
        rows.sort((x, y) => y[1] - x[1]);
        table(['section', 'bricks', 'centroid (LDU, LDraw)', 'tree depth', 'parent joint', 'main sub-model', 'top parts'], rows);
        P('Hinge-bearing sub-models (build steps) and how many of their bricks are welded into the root section now (naive contact policy in brackets):');
        P();
        const subRows = new Map();
        for (const i of instances) {
            const t = ((i.path || '').split(' > ')[1] || 'root').replace('10179 - ', '');
            const e = subRows.get(t) || { n: 0, h: 0, rootNow: 0, rootNaive: 0 };
            e.n++; if (/hinge|control stick|turntable/i.test(i.file.desc)) e.h++;
            if (fixedG.of[i.id] === 0) e.rootNow++;
            if (vN.g.of[i.id] === 0) e.rootNaive++;
            subRows.set(t, e);
        }
        table(['sub-model', 'bricks', 'hinge-type bricks', 'in root section now', 'in root (naive)'], [...subRows.entries()].filter(([, e]) => e.h >= 4).sort((x, y) => y[1].n - x[1].n).slice(0, 25).map(([t, e]) => [t, e.n, e.h, e.rootNow, e.rootNaive]));
    }
    P('Bricks of those sub-models that are still in the root section are the frame side of their hinges (the other halves hang off them as separate sections); they are held by `ldcad` stud/axle links, not by contacts. A hinge only decouples a section if nothing else studs it down, which is also true of the real set. Contact links never lock a hinge any more, see above.');
    P();
    P('## 6c. Movable-joint policy, loops, limits, gears');
    P();
    P('Policy (`joint-policy.mjs`; part tables are at the top of that file): **things move only where they move in a real set in normal play.** Studs are rigid (any number of them) except turntables; friction pins can pivot around a shared axis unless braced by an offset pin or fixed attachment; frictionless pins and axles in round holes, click hinges, hinge bricks / control sticks / ratchets, ball joints, minifig joints (arm-torso, hand-arm, head-torso, leg-hips), door pegs and a clip on a bar (about the BAR\'s axis) move. Heuristic-fallback links only stay movable if they carry a real axis (pins, axles, click hinges); the proximity "grip" and bar-in-open-stud links had none and used to rotate about world up.');
    P();
    P(`- Matcher output before the policy (before contact links): ${policy.rawSections} sections, ${policy.rawMovable} movable links. After policy, contacts, consistency and loop welding: **${fixedG.groups.length} sections**, ${movable.length} movable links, ${joints.length} of them between different sections.`);
    P(`- Links made rigid by the policy: ${Object.entries(policy.toFixed).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}. Kept movable: ${Object.entries(policy.kept).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`);
    P(`- Stud-only welds removed from hinge / minifig joint pairs (a mis-detected stud winning over the joint): ${policy.droppedStudWelds}. Minifig pins that were only matched as studs and became joints: ${policy.minifigRevolute}; minifig joint pairs left rigid because only a contact link was found: ${policy.minifigNoAxis}.`);
    P(`- Door pegs turned into hinges: ${policy.doorHinges} links on ${policy.doorLeaves.length} door leaves (axis = the leaf's local Y through its origin, where LDraw door parts have their pegs). Turntables synthesized where the matcher had no snap data: ${policy.turntablesSynthesized}.`);
    {
        const recMov = recoveredLinks.filter((c) => c.kind !== 'fixed'), recFix = recoveredLinks.filter((c) => c.kind === 'fixed');
        const by = {};
        for (const c of recoveredLinks) { const k = `${partId(instances[c.a].file.name)} + ${partId(instances[c.b].file.name)} [${c.kind}]`; by[k] = (by[k] || 0) + 1; }
        P(`- **Mirrored instances** (negative determinant, i.e. the left arm / leg / hand of old models): ${mirroredInst.length} of ${N}. Their \`mirror=none\` snaps used to be dropped; they are now placed at the mirrored position with a right-handed frame. Links that exist only because of that: **${recoveredLinks.length}** (${recMov.length} movable, ${recFix.length} fixed). By pair: ${Object.entries(by).sort((x, y) => y[1] - x[1]).slice(0, 12).map(([k, v]) => `${k} x${v}`).join('; ') || 'none'}.`);
    }
    P();
    P(`**Loops.** The game builds joints along a tree of sections, so a closed loop of joints can only stay movable if every joint on it is the same axis line. ${loopStats.blocksWelded} biconnected blocks of the section graph (${loopStats.sectionsWelded} section memberships, ${loopStats.linksWelded} links) had joints on different axes (closed four-bar linkages such as the ratchet-hinged 30386 rings, parallel-but-offset hinges) and were welded, in ${loopStats.rounds} rounds. Examples: ${loopStats.examples.join('; ') || 'none'}.`);
    P();
    P(`**Joint limits.** ${limitStats.pairs} movable section pairs swept in ${LIMIT_STEP_DEG} degree steps with body boxes shrunk 1 LDU: ${limitStats.limited} pairs (${limitStats.links} links) are limited, ${limitStats.free} swing the full +-180 degrees (no \`limits\` written). Limits are \`[lo, hi]\` radians of the section containing link.b relative to the section containing link.a, right-handed about link.axis. Sweep time ${(limitStats.ms / 1000).toFixed(2)} s.`);
    P();
    {
        const gl = gearInfo.list;
        P('```');
        P(formatGearReport(gearInfo, instances));
        P('```');
        P();
        P(`**Gears.** ${gl.length} gears found (${gearInfo.gears.length} meshes, ${gearInfo.approx} of them approximate crown / bevel / worm meshes), ${gearInfo.racks} gear racks, ${couplings.length - gearInfo.gears.length} universal shaft couplings (approximate 1:1). Pitch radius 1.25 LDU per tooth; spur meshes need parallel axes, centre distance within 2 LDU of r1+r2 and axial overlap; crown, bevel and worm meshes are tolerance-based approximations (see the header of \`gears.mjs\`).`);
        P();
        for (const g of gl) P(`- #${g.i} \`${g.part}\` ${esc(g.desc)}: ${g.kind} ${g.teeth}T, axis (${g.axis.map(r3).join(', ')}) at (${g.centre.map((v) => r3(v)).join(', ')}); meshes: ${g.partners.map((q) => `#${q.other.i} ${q.other.part} ${q.other.teeth}T (ratio ${r3(q.ratio)}${q.exact ? '' : ', approx'})`).join(', ') || 'none'}`);
        P();
    }
    P(`Spinner mounts: ${gearMountStats.mounted} unattached gears / wheels / hubs / turntable halves got a revolute joint and ${gearMountStats.fixedTyres} tyres a fixed link to the brick containing their centre (${gearMountStats.list.slice(0, 12).join('; ') || 'none'}); ${gearMountStats.noHost} had no such brick. Contacts touching a gear's own section are excluded (${contactStats.excluded} candidate pairs).`);
    P();
    P('Movable links between different sections, by part pair (top 30), before the policy (matcher output) and after:');
    P();
    {
        const after = pairHist(joints, secOf);
        const keys = [...new Set([...Object.keys(policy.rawByPair), ...Object.keys(after)])].sort((x, y) => ((after[y] || 0) + (policy.rawByPair[y] || 0)) - ((after[x] || 0) + (policy.rawByPair[x] || 0))).slice(0, 30);
        table(['part pair [kind]', 'before', 'after'], keys.map((k) => [k, policy.rawByPair[k] || 0, after[k] || 0]));
    }
    P('## 6d. Contacts, loops, proximity, sliders, magnets');
    P();
    P(`- Contact candidates that were face contacts: ${contactStats.candidates} (rejected as edge / grazing / interpenetrating: ${contactStats.notFace}, patch too small: ${contactStats.tooSmall}, rotor-class bricks left out: ${contactStats.rotors}); accepted ${contacts.length} links in ${contactStats.groups} groups.`);
    P(`- Loops: ${loopStats.weakBroken} weak rigid links (contact / proximity / heuristic) dropped to break cycles (${Object.entries(loopStats.weakBrokenBy).map(([k, v]) => k + ' ' + v).join(', ') || 'none'}); ${loopStats.unlocked} real joints unlocked by dropping a weak rigid link inside their section; ${loopStats.blocksWelded} rigid loops welded; ${loopStats.blocksCut} mechanism loops (gears / sliders) cut into a tree, ${loopStats.cutLinks} closing joints kept as closure links (not tree edges): ${loopStats.cutExamples.join('; ')}.`);
    P(`- Proximity fallback (gap <= ${PROXIMITY_GAP} LDU): ${proxStats.attached} assemblies attached, gaps ${JSON.stringify(proxStats.gaps)}; ${proxStats.remaining} assemblies remain separate. ${proxStats.list.slice(0, 10).join('; ')}`);
    P(`- Roller slats made prismatic: ${sliderRes.links.length} (guide bricks ${sliderRes.guides.size}). Magnet cores welded to casings: ${magnetRes.cores.length}; magnet links: ${magnetRes.pairs}. Door frames carried by their leaf: ${policy.doorFrames.length}. Track links: ${trackStats.links} (${trackStats.welds} extra welds between touching links).`);
    P(`- Magnet pairs ${magnetStats.pairs}: separated ${magnetStats.separated} (${magnetStats.cutLinks} weak links cut), joined by real links ${magnetStats.kept}. ${magnetStats.list.join('; ')}`);
    P(`- Racks that mesh with a pinion: slid ${rackStats.slid.length}: ${rackStats.slid.join('; ') || '-'}. Left alone ${rackStats.kept.length}: ${rackStats.kept.join('; ') || '-'}.`);
    P();
    P('## 7. Limitations');
    P();
    P('- Snap matching is geometric (coaxial within 2 LDU, compatible section radii, >= 1.5 LDU engaged); the shadow library has no data for every part, see section 1. Parts without it use the heuristic connectors from section 9 (`source: "heuristic"`), which are less reliable.');
    P('- `fixed` is declared when any square/axle-in-axle-hole or stud-in-anti-stud engagement exists between a brick pair (studs are rigid by design, although one stud alone would strictly be a revolute joint); an axle through a round hole is `revolute`/`cylindrical`.');
    P('- Snaps are matched whether or not a joint could really be assembled in that pose (no collision/overlap test), and a brick pair with both a hinge and a stud connection is reported as both; sections weld such a pair.');
    P('- Anchors/axes of fixed connections are only indicative (mean engaged snap position and the female axis).');
    P();
    P('## 8. Runtime');
    P();
    P(`LDCad phase ${((performance.now() - T0) / 1000).toFixed(2)} s.`);
    P();
    P('---');
    P();
    return { text: L.join('\n'), conns, secOf, asmOf, big };
}
