import { Quaternion, Vector3 } from "three";
import type System from "@3/ecs/System";
import { PhysicsBody } from "@3/components/Spatial";
import type { Brick } from "@3/physics/Assemblies";
import type { Rigid } from "@3/physics/Rigid";
import { game } from "@3/scene/Game";
import {
    BREAK_RELEASE_WINDOW,
    ROCKET_BLAST_RADIUS,
    BRICK_RELEASE_LIFT,
    BRICK_RELEASE_MAX_SPIN,
    BRICK_RELEASE_SPEED_MIN,
} from "@3/config";

/** Scratch for release(): the assembly copies what it is given, so one set serves every brick. */
const _velocity = new Vector3();
const _spin = new Vector3();
const _position = new Vector3();
const _quaternion = new Quaternion();

type BrickJob = {
    impact: Vector3;
    force: number;
    /** performance.now() in ms at which this brick leaves the model; nearer bricks come first. */
    due: number;
};

const direct = new Map<Brick, BrickJob>();
const collateral = new Map<Brick, BrickJob>();
const pendingPushes = new Map<Rigid, Vector3>();

/**
 * Reserves a brick for release while it still sits in its assembly, collider and all: it keeps
 * holding things up until it actually goes.
 */
export function queueBrickRelease(brick: Brick, impact: Vector3, force: number, directHit: boolean): boolean {
    const { assemblies } = game();
    if (!assemblies.isBreakable(brick)) return false;

    // Marking it queued excludes the brick from subsequent blasts, and lets projectiles look through it
    assemblies.setQueued(brick, true);
    const queue = directHit ? direct : collateral;
    // Release time grows with distance from the impact, so the burst reads as a shockwave moving
    // outward and every brick still leaves within BREAK_RELEASE_WINDOW of the hit. Computing it
    // here means nothing ever has to be sorted.
    assemblies.brickWorld(brick, _position, _quaternion);
    const reach = Math.min(1, _position.distanceTo(impact) / ROCKET_BLAST_RADIUS);
    const due = performance.now() + BREAK_RELEASE_WINDOW * 1000 * reach;
    queue.set(brick, { impact: impact.clone(), force, due });
    return true;
}

/** Merge repeated blasts while the brick is waiting to be pushed. */
export function queueFrozenPush(body: Rigid, impulse: Vector3): void {
    const pending = pendingPushes.get(body);
    if (pending) pending.add(impulse);
    else pendingPushes.set(body, impulse.clone());
}

export function breakQueueLength(): number {
    return queuedBrickCount() + pendingPushes.size;
}

export function queuedBrickCount(): number {
    return direct.size + collateral.size;
}

/**
 * Releases every queued brick whose time has come. There is deliberately no load-based throttle:
 * a blast should break all at once, not trickle off as a domino line. The window only spreads
 * body creation over a few frames, nearest-to-impact first.
 *
 * After the releases of a frame, every assembly that lost a brick is split into the pieces that are
 * still connected (Assemblies.commit) — once, however many bricks came out of it.
 */
class BreakSystem implements System {
    public readonly name = "break";

    public update(_deltaT: number): void {
        if (breakQueueLength() === 0) return;

        const { ecs, physics, assemblies } = game();
        const now = performance.now();

        let released = 0;
        for (const queue of [direct, collateral]) {
            for (const [brick, job] of queue) {
                if (job.due > now) continue;
                queue.delete(brick);
                assemblies.setQueued(brick, false);
                if (this.release(brick, job)) released++;
            }
        }
        assemblies.commit();

        // Pushes carry no distance, so they go out on the first frame alongside the nearest bricks.
        let thawed = 0;
        for (const [body, impulse] of pendingPushes) {
            pendingPushes.delete(body);
            if (ecs.isDoomed(body.entity) || ecs.get(body.entity, PhysicsBody)?.body !== body) continue;
            if (impulse.lengthSq() === 0) continue;
            if (body.frozen) thawed++;
            physics.push(body, impulse, impulse.length());
        }

        physics.reportLooseBricks(physics.looseBricks + released + thawed);
    }

    public reset(): void {
        direct.clear();
        collateral.clear();
        pendingPushes.clear();
        game().physics.reportLooseBricks(0);
    }

    private release(brick: Brick, { impact, force }: BrickJob): boolean {
        const { assemblies } = game();
        assemblies.brickWorld(brick, _position, _quaternion);
        const velocity = _velocity.copy(_position).sub(impact);
        velocity.z = Math.max(velocity.z, 0) + BRICK_RELEASE_LIFT;
        velocity.normalize().multiplyScalar(force * (BRICK_RELEASE_SPEED_MIN + Math.random()));
        const spin = _spin.set(randomSpin(), randomSpin(), randomSpin());
        return assemblies.release(brick, velocity, spin) !== null;
    }
}

function randomSpin(): number {
    return (Math.random() * 2 - 1) * BRICK_RELEASE_MAX_SPIN;
}

export default BreakSystem;
