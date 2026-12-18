import { Quaternion, Vector3 } from "three";
import type System from "@3/ecs/System";
import type { Assembly, Brick, Link } from "@3/physics/Assemblies";
import type { Rigid } from "@3/physics/Rigid";
import { game } from "@3/scene/Game";
import { queueBrickRelease } from "@3/systems/BreakSystem";
import {
    ASSEMBLY_DEBRIS_MAX_BRICKS,
    IMPACT_BREAK_FORCE_PER_SPEED,
    IMPACT_BRAKING_MIN_LOSS,
    IMPACT_HELD_SLACK,
    IMPACT_BRAKING_WINDOW,
    IMPACT_BEND_ARM,
    IMPACT_BREAK_SPEED,
    IMPACT_CHUNK_KICK,
    IMPACT_CONTACT_GAP,
    IMPACT_CONTACT_BAND,
    IMPACT_JOINT_STRENGTH,
    IMPACT_LINK_STRENGTH,
    IMPACT_MAX_STOP_TIME,
    IMPACT_MIN_STOP_TIME,
    IMPACT_COOLDOWN,
    IMPACT_ENERGY_PER_BRICK,
    IMPACT_MAX_BRICKS,
    IMPACT_SPAWN_GRACE,
} from "@3/config";

const _v = new Vector3();
const _dir = new Vector3();
const _p = new Vector3();
const _at = new Vector3();
const _q = new Quaternion();
const _ref = new Vector3();
const _hand = new Vector3();
const _other = new Vector3();

type Track = {
    /** Linear velocity the body had before it began slowing down: the one an impact is measured from. */
    velocity: Vector3;
    /** How long it has been slowing down since `velocity`, seconds. */
    braking: number;
    /** Seconds before this body may break again. */
    cooldown: number;
};

/**
 * Breaks sets that are dropped hard, as a whole structure and not as a crater. It runs right after
 * the physics step and compares each structure's velocity with what it was a frame ago: an impact
 * is a sudden loss of speed that gravity alone (20 tiles/s^2, about 0.3 tiles/s a frame) cannot
 * explain.
 *
 * Only the speed lost counts, and only above IMPACT_BREAK_SPEED. Below it nothing happens at all:
 * no chipping, no trying. That threshold is chosen against the spawn drop (MODEL_HOVER 3 tiles is
 * 11 tiles/s) with a wide margin, so a model landing from its spawn, tumbling, or being set down
 * never breaks, while a set lifted high with the gravity gun and dropped does. IMPACT_SPAWN_GRACE is a
 * second guard for a model whose hover is set higher in its model.json.
 *
 * Above it, two things happen, both once per impact (nothing runs on the frames in between).
 *
 * 1. The structure fails along its weak connections. The ground stops only the bricks that hit it;
 *    everything else is stopped through the links that hold it to them, so each link carries the
 *    mass on its far side times the deceleration (speed lost / the time it took) plus a bending
 *    term for how far sideways that mass hangs (IMPACT_BEND_ARM). The bricks are walked outward from
 *    the contact layer by BFS, which gives every brick a parent on the way to the ground and so a
 *    subtree, "what this brick's link has to carry". Subtree mass, centre and the strength of its
 *    whole cut (every link that crosses from the subtree to the rest, tree or not, so a part
 *    held by many studs is strong and one held by a hinge is weak) are accumulated bottom-up.
 *    Where the load beats the cut the subtree is labelled as a piece of its own, top-down, so nested
 *    failures just make more pieces; Assemblies.fracture then turns the labels into assemblies.
 *    Wings, tower tops and hinged parts therefore go first, big plates and densely studded
 *    sections stay whole, and each chunk keeps the velocity of the body it came off (plus a small
 *    push away from the contact) and carries on as a body that can break again on its own
 *    landing. No brick is removed and none changes.
 * 2. The bricks that took the hit directly crumble. The energy beyond what the threshold takes,
 *    E = m/2 (v^2 - v_break^2), pays for bricks at IMPACT_ENERGY_PER_BRICK each, nearest the contact
 *    point first, released through BreakSystem's queue like a rocket's. Mass is in that sum, so a
 *    heavy set is wrecked more than a light one dropped from the same height.
 *
 * Loose debris (up to ASSEMBLY_DEBRIS_MAX_BRICKS bricks) is ignored: it is already broken, and
 * walking thousands of pieces each frame is not free. A set on the gravity gun's stick is
 * tracked by what the stick did to it (PhysicsWorld.heldMotion): the speed it was swung at against the
 * speed the contact left it, so slamming a held set breaks it exactly as dropping it does, while setting
 * it down, or pressing it against the floor, loses nothing the hand was not swinging. A held set breaks ONLY while
 * it touches something outside itself (PhysicsWorld.touchesOutside, asked at the frame the break is decided),
 * and the speed of the hit is taken relative to what it touched: reversing a swing or scrolling it in the
 * air never breaks it. Its hanging parts
 * are put back on it first (a multibody is not cut), and the gun goes on holding the piece that has
 * the brick it took.
 */
class ImpactSystem implements System {
    public readonly name = "impact";

    private readonly _tracks = new Map<Assembly, Track>();
    private _grace = IMPACT_SPAWN_GRACE;

    public update(deltaT: number): void {
        const { assemblies, physics } = game();

        // Counts down only once there is something to protect: a stage is built asynchronously
        // after reset(), so the clock is held at full until the bricks exist
        if (assemblies.all.size === 0) this._grace = IMPACT_SPAWN_GRACE;
        else this._grace = Math.max(0, this._grace - deltaT);

        for (const assembly of this._tracks.keys()) {
            if (!assemblies.all.has(assembly)) this._tracks.delete(assembly);
        }

        for (const assembly of assemblies.all) {
            const rigid = assembly.rigid;
            // A set on the gravity gun's stick is tracked too (its velocity is the stick's: see heldMotion); one
            // held any other way (the fixed root of a hand-worked articulation) is not
            const stick = rigid.held && physics.heldMotion(rigid, _v, _hand);
            if (assembly.size <= ASSEMBLY_DEBRIS_MAX_BRICKS || (rigid.held && !stick) || rigid.frozen) {
                this._tracks.delete(assembly);
                continue;
            }
            let track = this._tracks.get(assembly);
            if (!track) {
                // First sight of it: nothing to compare with yet
                this._tracks.set(assembly, (track = { velocity: new Vector3(), braking: 0, cooldown: 0 }));
                if (stick) track.velocity.copy(_v);
                else rigid.velocity(track.velocity);
                continue;
            }
            track.cooldown = Math.max(0, track.cooldown - deltaT);

            // A held set's momentum is the hand's swing, not whatever speed the stick last gave the body: a stick
            // closing a gap (a piece just taken, a target far under the floor) drives the body at speeds no hand
            // ever moved at, and pressing a set against the floor must not break it. So the reference is the swing
            // velocity, but never more than the body was observed doing before the contact plus IMPACT_HELD_SLACK
            // (a body held back by something was not carrying that momentum), which also keeps the first frames of a grab quiet
            const before = _ref.copy(track.velocity);
            if (stick) {
                const swing = Math.min(_hand.length(), before.length() + IMPACT_HELD_SLACK);
                if (_hand.lengthSq() > 1e-8) before.copy(_hand).setLength(swing);
                else before.set(0, 0, 0);
            } else {
                rigid.velocity(_v);
            }
            const speed = before.length();
            if (this._grace > 0 || track.cooldown > 0 || speed <= IMPACT_BREAK_SPEED) {
                track.velocity.copy(_v);
                track.braking = 0;
                continue;
            }
            // Speed lost along the way it was going. A landing is not one frame's loss: the
            // contact takes the speed off over two or three frames (measured: 19.6 -> 8.7 -> -2.5
            // tiles/s), so the reference is kept for as long as the body keeps slowing down, up to
            // IMPACT_BRAKING_WINDOW, and the loss is summed over it. A body that is not slowing
            // (falling faster, steady) simply moves the reference along.
            _dir.copy(before).divideScalar(speed);
            const lost = Math.min(speed - _v.dot(_dir), speed);
            if (lost < IMPACT_BRAKING_MIN_LOSS) {
                track.velocity.copy(_v);
                track.braking = 0;
                continue;
            }
            track.braking += deltaT;
            if (lost <= IMPACT_BREAK_SPEED) {
                if (track.braking > IMPACT_BRAKING_WINDOW) {
                    track.velocity.copy(_v);
                    track.braking = 0;
                }
                continue;
            }
            // A set on the stick breaks only against something: in the air its speed is the hand's business (a
            // swing reversed, the wheel pushing it away) and nothing it did can have hit anything. Touching the
            // ground or another body is looked for here, at the one frame it matters (asking costs a call per
            // collider of the set), and the speed of the hit is judged against what it touched.
            let impact = lost;
            if (stick) {
                if (!physics.touchesOutside(this.ownRigids(assembly), IMPACT_CONTACT_GAP, _other)) {
                    track.velocity.copy(_v);
                    track.braking = 0;
                    continue;
                }
                impact = Math.min(lost, before.dot(_dir) - _other.dot(_dir));
                if (impact <= IMPACT_BREAK_SPEED) {
                    track.velocity.copy(_v);
                    track.braking = 0;
                    continue;
                }
            }
            const stopTime = Math.min(Math.max(track.braking, IMPACT_MIN_STOP_TIME), IMPACT_MAX_STOP_TIME);
            track.velocity.copy(_v);
            track.braking = 0;
            track.cooldown = IMPACT_COOLDOWN;
            this.shatter(assembly, _dir, impact, stopTime);
        }
    }

    /** The bodies of a set: its own, and the parts that hang from it on joints while it is held (they are the set too). */
    private ownRigids(assembly: Assembly): Rigid[] {
        const art = assembly.articulation;
        if (!art || art.ended) return [assembly.rigid];
        return [art.root.rigid, ...art.bodies.map((body) => body.rigid)];
    }

    public reset(): void {
        this._tracks.clear();
        this._grace = IMPACT_SPAWN_GRACE;
    }

    /** Queues the bricks nearest the contact point of an impact of `speed` while travelling along `dir`. */
    private shatter(assembly: Assembly, dir: Vector3, speed: number, stopTime: number): void {
        const { assemblies } = game();
        // A multibody cannot be cut: the parts that hang from a held set are put back on it first (the gun
        // is told, and carries on with one rigid set)
        if (assembly.articulation && !assembly.articulation.ended) assemblies.consolidate(assembly.articulation, "thaw");
        const energy = 0.5 * assembly.rigid.mass * (speed * speed - IMPACT_BREAK_SPEED * IMPACT_BREAK_SPEED);
        const count = Math.min(IMPACT_MAX_BRICKS, Math.max(1, Math.floor(energy / IMPACT_ENERGY_PER_BRICK)));

        // The contact point: the brick furthest along the direction of travel
        let best = -Infinity;
        for (const brick of assembly.bricks) {
            assemblies.brickWorld(brick, _p, _q);
            const reach = _p.dot(dir);
            if (reach > best) {
                best = reach;
                _at.copy(_p);
            }
        }

        // Whole-structure failure first: the pieces it makes are the assemblies the crumble below
        // then picks its bricks from, and each starts a cooldown of its own
        const whole = [...assembly.bricks];
        this.fracture(assembly, dir, speed, stopTime);

        // Only the `count` nearest are wanted, of thousands: the cut-off distance comes from a native
        // typed-array sort, and only what is inside it is sorted (a sort of the whole set was ~3 ms)
        const candidates: Brick[] = [];
        const distances: number[] = [];
        for (const brick of whole) {
            if (!assemblies.isBreakable(brick)) continue;
            assemblies.brickWorld(brick, _p, _q);
            candidates.push(brick);
            distances.push(_p.distanceToSquared(_at));
        }
        const wanted = Math.min(count, candidates.length);
        const cutoff = wanted > 0 ? Float64Array.from(distances).sort()[wanted - 1] : -1;
        const nearest: { brick: Brick; distanceSq: number }[] = [];
        for (let i = 0; i < candidates.length; i++) {
            if (distances[i] <= cutoff) nearest.push({ brick: candidates[i], distanceSq: distances[i] });
        }
        nearest.sort((a, b) => a.distanceSq - b.distanceSq);
        const force = IMPACT_BREAK_FORCE_PER_SPEED * speed;
        const impact = _at.clone();
        for (let i = 0; i < Math.min(count, nearest.length); i++) {
            queueBrickRelease(nearest[i].brick, impact, force, i === 0);
        }
    }

    /**
     * Fails the weak connections of `assembly` under an impact that took `speed` tiles/s off it in
     * `stopTime` seconds while it travelled along `dir`, and returns the new pieces. `_at` is the
     * contact point (set by shatter). See the header for the model.
     */
    private fracture(assembly: Assembly, dir: Vector3, speed: number, stopTime: number): void {
        const { assemblies } = game();
        const bricks = [...assembly.bricks];
        const n = bricks.length;
        const pos = new Float64Array(n * 3);
        const reach = new Float64Array(n);
        let best = -Infinity;
        for (let i = 0; i < n; i++) {
            // Numbered on the brick itself: a Map keyed by brick was five thousand insertions and
            // some twenty thousand lookups for the Falcon, in the frame of the impact
            bricks[i].slot = i;
            assemblies.brickWorld(bricks[i], _p, _q);
            pos[i * 3] = _p.x;
            pos[i * 3 + 1] = _p.y;
            pos[i * 3 + 2] = _p.z;
            reach[i] = _p.dot(dir);
            if (reach[i] > best) best = reach[i];
        }

        // Adjacency (CSR) with link strengths; a pair joined by several links is several entries
        const start = new Int32Array(n + 1);
        const indexOf = (brick: Brick): number | undefined => (brick.assembly === assembly ? brick.slot : undefined);
        const weightOf = (link: Link): number => (link.kind === "fixed" ? IMPACT_LINK_STRENGTH : IMPACT_JOINT_STRENGTH);
        for (let i = 0; i < n; i++) {
            for (const link of bricks[i].links) {
                const other = indexOf(link.a === bricks[i] ? link.b : link.a);
                if (other !== undefined) start[i + 1]++;
            }
        }
        for (let i = 0; i < n; i++) start[i + 1] += start[i];
        const to = new Int32Array(start[n]);
        const weight = new Float64Array(start[n]);
        const fill = start.slice(0, n);
        const total = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            for (const link of bricks[i].links) {
                const other = indexOf(link.a === bricks[i] ? link.b : link.a);
                if (other === undefined) continue;
                const k = fill[i]++;
                to[k] = other;
                weight[k] = weightOf(link);
                total[i] += weight[k];
            }
        }

        // BFS from the contact layer: parent[i] is the way to the ground, -1 for a root, -2 unreached
        const parent = new Int32Array(n).fill(-2);
        const depth = new Int32Array(n);
        const order: number[] = [];
        for (let i = 0; i < n; i++) {
            if (reach[i] >= best - IMPACT_CONTACT_BAND) {
                parent[i] = -1;
                depth[i] = 1;
                order.push(i);
            }
        }
        for (let h = 0; h < order.length; h++) {
            const i = order[h];
            for (let k = start[i]; k < start[i + 1]; k++) {
                const j = to[k];
                if (parent[j] !== -2) continue;
                parent[j] = i;
                depth[j] = depth[i] + 1;
                order.push(j);
            }
        }

        // Weight of links whose two ends meet first (tree-wise) at a brick: they are internal to
        // that brick's subtree and so do not cross its cut
        const inner = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            if (parent[i] === -2) continue;
            for (let k = start[i]; k < start[i + 1]; k++) {
                const j = to[k];
                if (j < i || parent[j] === -2) continue;
                let a = i;
                let b = j;
                while (a !== b && a >= 0 && b >= 0) {
                    if (depth[a] >= depth[b]) a = parent[a];
                    else b = parent[b];
                }
                if (a === b && a >= 0) inner[a] += weight[k];
            }
        }

        // Subtrees bottom-up: mass, mass-weighted position, link weight at it, internal link weight
        const mass = new Float64Array(n);
        const moment = new Float64Array(n * 3);
        const links = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const m = bricks[i].mass;
            mass[i] = m;
            moment[i * 3] = pos[i * 3] * m;
            moment[i * 3 + 1] = pos[i * 3 + 1] * m;
            moment[i * 3 + 2] = pos[i * 3 + 2] * m;
            links[i] = total[i];
        }
        for (let h = order.length - 1; h >= 0; h--) {
            const i = order[h];
            const p = parent[i];
            if (p < 0) continue;
            mass[p] += mass[i];
            moment[p * 3] += moment[i * 3];
            moment[p * 3 + 1] += moment[i * 3 + 1];
            moment[p * 3 + 2] += moment[i * 3 + 2];
            links[p] += links[i];
            inner[p] += inner[i];
        }

        // Top-down: a brick whose subtree's load beats the strength of its cut starts a new piece
        const decel = speed / stopTime;
        const label = new Int32Array(n);
        let pieces = 1;
        const group = new Map<Brick, number>();
        for (const i of order) {
            const p = parent[i];
            if (p < 0) {
                label[i] = 0;
            } else {
                const m = mass[i];
                const rx = moment[i * 3] / m - pos[i * 3];
                const ry = moment[i * 3 + 1] / m - pos[i * 3 + 1];
                const rz = moment[i * 3 + 2] / m - pos[i * 3 + 2];
                const along = rx * dir.x + ry * dir.y + rz * dir.z;
                const lever = Math.sqrt(Math.max(0, rx * rx + ry * ry + rz * rz - along * along));
                const load = m * decel * (1 + lever / IMPACT_BEND_ARM);
                const strength = links[i] - 2 * inner[i];
                label[i] = load > strength ? pieces++ : label[p];
            }
            group.set(bricks[i], label[i]);
        }
        if (pieces === 1) return;
        // Pieces are cut loose over several frames (see FRACTURE_COLLIDER_BUDGET), so each is given
        // its cooldown as it appears: it is stopped by the same landing, and must not shatter again for it
        assemblies.fracture(assembly, group, _at, IMPACT_CHUNK_KICK * speed, (chunk) => {
            const track = { velocity: new Vector3(), braking: 0, cooldown: IMPACT_COOLDOWN };
            chunk.rigid.velocity(track.velocity);
            this._tracks.set(chunk, track);
        });
    }
}

export default ImpactSystem;
