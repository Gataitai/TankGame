import * as RAPIER from "@dimforge/rapier3d-compat";
import { Quaternion, Vector3 } from "three";
import type { EntityId } from "@2/ecs/Ecs";

/** Where a body was at one physics step. Two of these are kept, to interpolate between. */
type Snapshot = {
    position: Vector3;
    quaternion: Quaternion;
};

const snapshot = (): Snapshot => ({ position: new Vector3(), quaternion: new Quaternion() });

/** For freeze(). Never written to; Rapier copies what it is given. */
const ZERO = { x: 0, y: 0, z: 0 };

/**
 * A body in the simulation, as the rest of the game sees it.
 *
 * Rapier splits what cannon-es called a Body into two objects — a rigid body carrying mass and
 * motion, and a collider carrying shape and surface — and reads its state through calls that
 * return fresh vectors every time. Neither is something the gameplay code should have to know
 * about, so this is the whole of the physics vocabulary outside the physics folder: the shape of
 * what systems and prefabs actually do with a body.
 *
 * Bodies are never constructed directly, because a Rapier body cannot exist without a world to
 * belong to. PhysicsWorld.create() is the way in.
 */
export class Rigid {
    /**
     * Where the body was at the last two steps.
     *
     * The simulation advances in fixed slices that do not line up with frames, so what gets drawn
     * is a blend of these two rather than either one. Kept on the body because that is what owns
     * them and what they die with (see systems/PhysicsSystem.ts).
     */
    public readonly previous: Snapshot = snapshot();
    public readonly current: Snapshot = snapshot();

    /**
     * Whether the body was *made* to be simulated, and how heavy it is.
     *
     * `isDynamic` is the body's nature, not its moment-to-moment type: a piece of rubble frozen
     * solid (see below) still answers true, because it is the kind of thing a blast can move —
     * freeze() and unfreeze() are a state it passes through, where fixed scenery never moves under
     * any circumstances. Both are read off the body once and kept, because reading either is a
     * trip into WebAssembly: `isDynamic` is asked of every body every frame, and `mass` of every
     * body a blast catches. As fields they are free.
     */
    public readonly isDynamic: boolean;
    public readonly mass: number;

    /**
     * Radius of a sphere, centred on the body, that the whole shape fits inside.
     *
     * The honest size for every fuzzy question asked about a body: how far above a vanished body
     * something resting on it could have been, how far below a piece its support can be, how close
     * the player has to come to knock a frozen piece loose. Computed once from the shape at
     * creation (see PhysicsWorld.create), because the shape never changes.
     */
    public readonly boundRadius: number;

    private _frozen = false;

    constructor(
        /** The Rapier body. Reach for this only inside the physics folder. */
        public readonly body: RAPIER.RigidBody,
        /** Its single collider: shape, friction, bounciness, collision group. */
        public readonly collider: RAPIER.Collider,
        /** The entity this belongs to, so a raycast can say what it hit. */
        public readonly entity: EntityId,
        boundRadius: number,
    ) {
        this.isDynamic = body.isDynamic();
        this.mass = body.mass();
        this.boundRadius = boundRadius;

        // Both snapshots start where the body does, so a brand new body draws where it was put
        // rather than blending in from the origin
        this.position(this.current.position);
        this.quaternion(this.current.quaternion);
        this.previous.position.copy(this.current.position);
        this.previous.quaternion.copy(this.current.quaternion);
    }

    /** Rolls the snapshots forward: what was current becomes previous, and the body is read afresh. */
    public advance(): void {
        this.previous.position.copy(this.current.position);
        this.previous.quaternion.copy(this.current.quaternion);
        this.position(this.current.position);
        this.quaternion(this.current.quaternion);
    }

    /** Stable id, and what the physics world keys its bookkeeping by. */
    public get handle(): number {
        return this.body.handle;
    }

    public get isSleeping(): boolean {
        return this.body.isSleeping();
    }

    // ---- Freezing -----------------------------------------------------------------------

    /**
     * Whether the body is currently frozen solid — pinned exactly where it is, immovable, but
     * still collided with, stood on and hit by rays like any other solid thing.
     */
    public get frozen(): boolean {
        return this._frozen;
    }

    /**
     * Pins the body where it is by making it *fixed*, the same thing the scenery is.
     *
     * This is how rubble rests, and it is the load-bearing difference from putting it to sleep.
     * A sleeping body is still dynamic: still in the contact graph, still the solver's to move,
     * woken by any neighbour that touches it — which is why a slept pile could be made to seethe,
     * each piece's correction shoving the next piece awake. A fixed body *cannot* be moved by the
     * solver at all. A pile of frozen pieces is as quiet as a floor, whatever lands on it, for as
     * long as it stands — not because the energy was damped away, but because there is no longer
     * anything there for energy to move.
     *
     * The velocities are zeroed first (without waking anything), so that unfreezing later starts
     * from genuine stillness rather than replaying whatever twitch the piece froze with.
     *
     * The snapshots are pinned to the resting pose, so what is drawn while frozen — and the blend
     * when it next moves — starts exactly where the body stopped, not mid-way through a stale
     * interpolation.
     */
    public freeze(): void {
        if (this._frozen || !this.isDynamic) return;

        this.body.setLinvel(ZERO, false);
        this.body.setAngvel(ZERO, false);
        this.body.setBodyType(RAPIER.RigidBodyType.Fixed, false);
        this._frozen = true;

        this.position(this.current.position);
        this.quaternion(this.current.quaternion);
        this.previous.position.copy(this.current.position);
        this.previous.quaternion.copy(this.current.quaternion);
    }

    /**
     * Hands the body back to the simulation, awake, with no velocity.
     *
     * It simply starts to fall (or to be pushed) from exactly where it was pinned. Whoever calls
     * this is disturbing the piece on purpose — a blast, a shot, the ground vanishing from under
     * it — and any speed it should have is applied by the caller afterwards.
     */
    public unfreeze(): void {
        if (!this._frozen) return;

        this._frozen = false;
        this.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        // Knocked loose before PhysicsWorld.freeze had switched the body back on: a moving body has
        // to collide straight away, and its stale pairs only matter once it is fixed again
        this.body.setEnabled(true);
    }

    // ---- Reading ------------------------------------------------------------------------

    public position(out: Vector3): Vector3 {
        const { x, y, z } = this.body.translation();
        return out.set(x, y, z);
    }

    public quaternion(out: Quaternion): Quaternion {
        const { x, y, z, w } = this.body.rotation();
        return out.set(x, y, z, w);
    }

    public velocity(out: Vector3): Vector3 {
        const { x, y, z } = this.body.linvel();
        return out.set(x, y, z);
    }

    /**
     * Whether the body is moving so slowly that it has, for all visible purposes, stopped.
     *
     * Both speeds, because either alone is misleading: a piece at the top of its arc has almost no
     * speed but plenty of spin, and one sliding flat across the floor has the opposite. Compared
     * squared, and without allocating, because this is asked of every piece of rubble every frame.
     */
    public isNearlyStill(maxSpeed: number, maxSpin: number): boolean {
        const v = this.body.linvel();
        if (v.x * v.x + v.y * v.y + v.z * v.z > maxSpeed * maxSpeed) return false;
        const w = this.body.angvel();
        return w.x * w.x + w.y * w.y + w.z * w.z <= maxSpin * maxSpin;
    }

    // ---- Writing ------------------------------------------------------------------------

    public setVelocity(x: number, y: number, z: number): void {
        this.body.setLinvel({ x, y, z }, true);
    }

    public wakeUp(): void {
        this.body.wakeUp();
    }
}

/**
 * How a body's surface behaves. Friction and bounciness are per-collider in Rapier and combined
 * pairwise by a rule, so these are the values a surface brings to any contact it takes part in —
 * see PhysicsWorld's SURFACES table for what each one is and why.
 */
export type Surface = "scenery" | "prop" | "actor" | "debris";

/** What shape a body collides as. */
export type ShapeSpec =
    | { kind: "box"; half: Vector3 }
    | { kind: "sphere"; radius: number }
    /** Rapier works the hull out from the points; the faces cannon-es needed are not wanted. */
    | { kind: "hull"; points: Vector3[] };

/** Everything needed to put a body in the world. */
export type BodySpec = {
    shape: ShapeSpec;
    /**
     * Leave out, or pass 0, for fixed scenery that can never move.
     *
     * Rapier takes mass from the collider rather than the body, so this is handed to the collider;
     * what makes a body fixed is its type, which is chosen from this.
     */
    mass?: number;
    position?: Vector3;
    quaternion?: Quaternion;
    /** Defaults to "scenery". */
    surface?: Surface;
    /** Which collision group it belongs to. CollisionGroups.default when left out. */
    group?: number;
    /** Which groups it collides with. All of them when left out, which is almost always right. */
    collidesWith?: number;
    linearDamping?: number;
    angularDamping?: number;
    /** Keeps it upright. The player is a ball that must not roll. */
    lockRotation?: boolean;
    /** False for anything that must stay responsive however long it has stood still. */
    canSleep?: boolean;
    velocity?: Vector3;
    angularVelocity?: Vector3;
    /**
     * A thin shell around the shape that contacts are resolved against, in world units.
     *
     * What keeps the brief dynamic part of a piece's life calm. Without it, boxes resting on each
     * other oscillate: the solver only acts once they already overlap, pushes them apart, gravity
     * drives them back in, every step. With it they come to rest separated by the skin — the
     * contact exists before the shapes themselves touch, so nothing has to keep being corrected.
     * The gap is visible if made large; a centimetre or two at this scale is not.
     */
    contactSkin?: number;
    /**
     * Full continuous collision detection: the body is swept along its path instead of teleported a
     * step at a time, so it cannot pass through anything however fast it goes.
     *
     * Rapier pays for this with a shape-cast per fast body and *substeps* for the ones that hit
     * something, which makes it far too expensive to grant to a crowd — a blast's worth of rubble
     * all moving fast at once is the exact case it bankrupts. Reserve it for the handful of things
     * that are genuinely small and genuinely fast; rubble uses `softCcd` instead.
     */
    ccd?: boolean;
    /**
     * How far ahead of itself the body watches for things to hit, in world units. 0 or left out for
     * off.
     *
     * The cheap half of the trade above: soft CCD prevents the same tunnelling with predictive
     * constraints instead of sweeps and substeps, so the cost lands on the broad-phase (which has
     * to grow the body's bounds by this distance) rather than on the solver. Good enough for
     * anything that merely falls fast, which is everything that used to need `ccd` here.
     */
    softCcd?: number;
    /**
     * Where the shape sits relative to the body's origin.
     *
     * A piece of broken mesh is centred on its own middle rather than on the body, so its box has
     * to be shifted to cover the piece you can actually see (see prefabs/debris.ts).
     */
    shapeOffset?: Vector3;
};
