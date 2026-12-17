import { Quaternion, Vector3 } from "three";
import type System from "@3/ecs/System";
import type { Assembly, Brick } from "@3/physics/Assemblies";
import { game } from "@3/scene/Game";
import { queueBrickRelease } from "@3/systems/BreakSystem";
import {
    ASSEMBLY_DEBRIS_MAX_BRICKS,
    IMPACT_BREAK_FORCE_PER_SPEED,
    IMPACT_BRAKING_MIN_LOSS,
    IMPACT_BRAKING_WINDOW,
    IMPACT_BREAK_SPEED,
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

type Track = {
    /** Linear velocity the body had before it began slowing down: the one an impact is measured from. */
    velocity: Vector3;
    /** How long it has been slowing down since `velocity`, seconds. */
    braking: number;
    /** Seconds before this body may break again. */
    cooldown: number;
};

/**
 * Breaks sets that are dropped hard. It runs right after the physics step and compares each
 * structure's velocity with what it was a frame ago: an impact is a sudden loss of speed that
 * gravity alone (20 tiles/s^2, about 0.3 tiles/s a frame) cannot explain.
 *
 * Only the speed lost counts, and only above IMPACT_BREAK_SPEED. Below it nothing happens at all:
 * no chipping, no trying. That threshold is chosen against the spawn drop (MODEL_HOVER 3 tiles is
 * 11 tiles/s) with a wide margin, so a model landing from its spawn, tumbling, or being set down
 * never breaks, while a set lifted high with the grabber and dropped does. IMPACT_SPAWN_GRACE is a
 * second guard for a model whose hover is set higher in its model.json.
 *
 * Above it, the energy beyond what the threshold already takes, E = m/2 (v^2 - v_break^2), pays
 * for bricks at IMPACT_ENERGY_PER_BRICK each. Mass is in that sum, so a heavy set is wrecked more
 * than a light one dropped from the same height. The bricks that go are the ones nearest the
 * contact point (the extreme point of the set along its travel), so a big structure breaks up
 * locally and keeps its shape elsewhere, and they leave through the same BreakSystem queue as a
 * rocket's, thrown outward at a speed proportional to the impact.
 *
 * Loose debris (up to ASSEMBLY_DEBRIS_MAX_BRICKS bricks) is ignored: it is already broken, and
 * walking thousands of pieces each frame is not free. A grabbed set is not tracked either, and
 * starts fresh when let go, so the beam's own movement is never read as an impact.
 */
class ImpactSystem implements System {
    public readonly name = "impact";

    private readonly _tracks = new Map<Assembly, Track>();
    private _grace = IMPACT_SPAWN_GRACE;

    public update(deltaT: number): void {
        const { assemblies } = game();

        // Counts down only once there is something to protect: a stage is built asynchronously
        // after reset(), so the clock is held at full until the bricks exist
        if (assemblies.all.size === 0) this._grace = IMPACT_SPAWN_GRACE;
        else this._grace = Math.max(0, this._grace - deltaT);

        for (const assembly of this._tracks.keys()) {
            if (!assemblies.all.has(assembly)) this._tracks.delete(assembly);
        }

        for (const assembly of assemblies.all) {
            const rigid = assembly.rigid;
            if (assembly.size <= ASSEMBLY_DEBRIS_MAX_BRICKS || rigid.held || rigid.frozen) {
                this._tracks.delete(assembly);
                continue;
            }
            let track = this._tracks.get(assembly);
            if (!track) {
                // First sight of it: nothing to compare with yet
                this._tracks.set(assembly, (track = { velocity: new Vector3(), braking: 0, cooldown: 0 }));
                rigid.velocity(track.velocity);
                continue;
            }
            track.cooldown = Math.max(0, track.cooldown - deltaT);

            const before = track.velocity;
            const speed = before.length();
            rigid.velocity(_v);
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
            track.velocity.copy(_v);
            track.braking = 0;
            track.cooldown = IMPACT_COOLDOWN;
            this.shatter(assembly, _dir, lost);
        }
    }

    public reset(): void {
        this._tracks.clear();
        this._grace = IMPACT_SPAWN_GRACE;
    }

    /** Queues the bricks nearest the contact point of an impact of `speed` while travelling along `dir`. */
    private shatter(assembly: Assembly, dir: Vector3, speed: number): void {
        const { assemblies } = game();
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

        const nearest: { brick: Brick; distanceSq: number }[] = [];
        for (const brick of assembly.bricks) {
            if (!assemblies.isBreakable(brick)) continue;
            assemblies.brickWorld(brick, _p, _q);
            nearest.push({ brick, distanceSq: _p.distanceToSquared(_at) });
        }
        nearest.sort((a, b) => a.distanceSq - b.distanceSq);
        const force = IMPACT_BREAK_FORCE_PER_SPEED * speed;
        const impact = _at.clone();
        for (let i = 0; i < Math.min(count, nearest.length); i++) {
            queueBrickRelease(nearest[i].brick, impact, force, i === 0);
        }
    }
}

export default ImpactSystem;
