import * as RAPIER from "@dimforge/rapier3d-compat";
import { Quaternion, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { PHYSICS_STEP } from "@3/config";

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
 * Rapier splits a body into two objects — a rigid body carrying mass and motion, and a collider
 * carrying shape and surface — and reads its state through calls that return fresh vectors every
 * time. Neither is something the gameplay code should have to know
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
    /** Mutable because an assembly loses mass as bricks are taken out of it (see refreshMass). */
    public mass: number;

    /**
     * Radius of a sphere, centred on the body, that the whole shape fits inside.
     *
     * The honest size for every fuzzy question asked about a body: how far above a vanished body
     * something resting on it could have been, how far below a piece its support can be, how close
     * the player has to come to knock a frozen piece loose. Computed once from the shape at
     * creation (see PhysicsWorld.create), because the shape never changes — except for an assembly,
     * whose shape is its bricks and whose bound is worked out again whenever they change.
     */
    public boundRadius: number;

    /**
     * Whether something outside the rules of the simulation is driving this body: a grabbed
     * assembly, or the fixed root an articulation hangs from. A held body is never frozen, thawed
     * or pushed by FreezeSystem, blasts or shots (see Assemblies.articulate).
     */
    public held = false;

    private _frozen = false;
    private _collides = true;
    /** Whether the body is switched off for the step after freezing. See sitOut. */
    private _sitting = false;
    /**
     * Whether Rapier had the body asleep as of the last step. A cache, refreshed by
     * refreshSleep() once per step, because asking is a trip into WebAssembly and the answer
     * cannot change between steps.
     */
    private _asleep = false;

    constructor(
        /** The Rapier body. Reach for this only inside the physics folder. */
        public readonly body: RAPIER.RigidBody,
        /**
         * Its single collider: shape, friction, bounciness, collision group. Null for an assembly,
         * whose many colliders are the Assemblies class's to look after.
         */
        public readonly collider: RAPIER.Collider | null,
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

    /** Reads the body's mass again, after colliders came or went. */
    public refreshMass(): void {
        this.mass = this.body.mass();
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

    /** Reads whether Rapier has put the body to sleep. PhysicsSystem calls this after each step. */
    public refreshSleep(): boolean {
        this._asleep = this.body.isSleeping();
        return this._asleep;
    }

    /**
     * Whether the body will not move this frame: frozen solid, or asleep in Rapier's own way (the
     * stragglers freezing cannot take). The one name for the rule every per-frame system uses to
     * skip a body. The sleep half is as of the last step.
     */
    public get atRest(): boolean {
        return this._frozen || this._asleep;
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
     * Call it through PhysicsWorld.freeze, which also sheds the contacts the piece made while it
     * was moving.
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
        this._asleep = false;
        this.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    }

    /**
     * Switches the whole body off, which makes Rapier drop every contact pair and per-step record
     * it holds for it. PhysicsWorld does this for the one step after a freeze (see its freeze()).
     */
    public sitOut(): void {
        this._sitting = true;
        this.body.setEnabled(false);
    }

    /** Switches the body back on after sitOut. A no-op when it is not sitting out. */
    public rejoin(): void {
        if (!this._sitting) return;
        this._sitting = false;
        this.body.setEnabled(true);
    }

    /**
     * Copies the pose the body last rested or stepped at into a Transform, with no trip into
     * WebAssembly. What a piece that has just come to rest snaps its drawn pose to, because the
     * Transform holds a blend that can trail the body by a step.
     */
    public snapTo(transform: { position: Vector3; quaternion: Quaternion }): void {
        transform.position.copy(this.current.position);
        transform.quaternion.copy(this.current.quaternion);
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
     * speed but plenty of spin, and one sliding flat across the floor has the opposite. Judged
     * from how far the last physics step moved and turned the body, which is the same speed
     * averaged over one step — and costs nothing, where reading Rapier's velocities is two trips
     * into WebAssembly and two fresh objects, for every piece of rubble every frame.
     */
    public isNearlyStill(maxSpeed: number, maxSpin: number): boolean {
        if (this._asleep) return true;

        const reach = maxSpeed * PHYSICS_STEP;
        if (this.current.position.distanceToSquared(this.previous.position) > reach * reach) return false;

        // The angle between two orientations is 2·acos(|dot|); comparing the dot avoids the acos
        const dot = Math.abs(this.current.quaternion.dot(this.previous.quaternion));
        return dot >= Math.cos((maxSpin * PHYSICS_STEP) / 2);
    }

    // ---- Writing ------------------------------------------------------------------------

    public setVelocity(x: number, y: number, z: number): void {
        this.body.setLinvel({ x, y, z }, true);
    }

    public setAngularVelocity(x: number, y: number, z: number): void {
        this.body.setAngvel({ x, y, z }, true);
    }

    public wakeUp(): void {
        this._asleep = false;
        this.body.wakeUp();
    }

    /**
     * Whether the body's collider takes part in contacts. Off makes it a sensor: it still exists
     * (and keeps its place in the world) but nothing pushes against it and it pushes nothing, so
     * whatever drives the body passes straight through geometry. This is noclip. Turning it back
     * on while inside something leaves the solver to push the body out, which is acceptable.
     * Does nothing for a body with no collider of its own (an assembly).
     */
    public setCollides(on: boolean): void {
        if (!this.collider || this._collides === on) return;
        this._collides = on;
        this.collider.setSensor(!on);
    }

    /** Whether the collider is solid (see setCollides). */
    public get collides(): boolean {
        return this._collides;
    }
}

/**
 * How a body's surface behaves. Friction and bounciness are per-collider in Rapier and combined
 * pairwise by a rule, so these are the values a surface brings to any contact it takes part in —
 * see PhysicsWorld's SURFACES table for what each one is and why.
 */
export type Surface = "scenery" | "prop" | "actor" | "brick";

/** What shape a body collides as. */
export type ShapeSpec =
    | { kind: "box"; half: Vector3 }
    | { kind: "sphere"; radius: number }
    /** Rapier works the hull out from the points. */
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
     * How far ahead of itself the body watches for things to hit, in world units. 0 or left out for
     * off.
     *
     * Soft CCD prevents tunnelling with predictive constraints rather than the sweeps and
     * substeps of full CCD, which a blast's worth of rubble cannot afford. The cost lands on the
     * broad-phase (which has to grow the body's bounds by this distance) rather than on the
     * solver. Good enough for anything that merely falls fast.
     */
    softCcd?: number;
};
