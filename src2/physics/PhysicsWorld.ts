import * as RAPIER from "@dimforge/rapier3d-compat";
import { Vector3 } from "three";
import type { EntityId } from "@2/ecs/Ecs";
import { Rigid, type BodySpec, type ShapeSpec, type Surface } from "@2/physics/Rigid";
import {
    GRAVITY,
    MAX_PHYSICS_STEPS_PER_FRAME,
    PHYSICS_BUSY_DEBRIS,
    PHYSICS_CATCHUP_BUDGET_MS,
    PHYSICS_SOLVER_ITERATIONS,
    PHYSICS_SOLVER_ITERATIONS_BUSY,
    PHYSICS_STEP,
} from "@2/config";

/**
 * Surface types, as the friction and bounciness each one brings to a contact.
 *
 * Rapier has no equivalent of cannon-es's table of per-pair values. Friction and restitution live
 * on the collider, and a contact combines the two sides by a rule, so the pair behaviour has to be
 * expressed through the choice of rule instead:
 *
 * - *Friction combines by the minimum.* That is what makes the actor work: its own friction is
 *   zero, so every contact it takes part in is frictionless however grippy the other side, which
 *   is what lets the player slide along a wall instead of sticking to it.
 * - *Restitution combines by the maximum*, which is why nothing here has any. Bounce is energy a
 *   contact gives back, and a thing that is supposed to come to rest should only ever lose it.
 *
 * The approximation is close but not exact: prop-on-scenery friction comes out at 0.55 where
 * cannon-es was told 0.6. It is not visible.
 */
const SURFACES: Record<Surface, { friction: number; restitution: number }> = {
    scenery: { friction: 0.6, restitution: 0 },
    prop: { friction: 0.55, restitution: 0 },
    actor: { friction: 0, restitution: 0 },
    // High friction, but combined by the minimum it only tells between two pieces of rubble:
    // against scenery or props the other side's value wins. Piece-on-piece is the one contact
    // that has to be grippy, so a landing piece stops sliding over the pile quickly and
    // qualifies to freeze (see systems/FreezeSystem.ts).
    debris: { friction: 0.85, restitution: 0 },
};

/** Collision groups (bit flags), so rays can ignore the shooter and loose debris. */
export const CollisionGroups = {
    default: 1,
    actor: 2,
    debris: 4,
} as const;

/** Every group there is, for the common case of "collides with anything". */
const ALL_GROUPS = 0xffff;

/**
 * What a shot can hit: everything except whoever fired it.
 *
 * Pieces of broken things are included, so you can shoot a piece to break it down further.
 */
export const WEAPON_MASK = ALL_GROUPS & ~CollisionGroups.actor;

/**
 * What a projectile in flight can hit. Same as WEAPON_MASK, minus the debris: a rocket flies
 * through a cloud of splinters instead of detonating on the first one that drifts into its path.
 */
export const PROJECTILE_MASK = ALL_GROUPS & ~(CollisionGroups.actor | CollisionGroups.debris);

/** What can hold something up: anything but the player, who is not a shelf. */
const SUPPORT_MASK = ALL_GROUPS & ~CollisionGroups.actor;

/**
 * Rapier packs "which groups I am in" and "which groups I interact with" into one number, the
 * membership in the high half and the filter in the low half.
 */
const interactionGroups = (membership: number, filter: number): number =>
    ((membership & 0xffff) << 16) | (filter & 0xffff);

/**
 * A push or a blast never changes a body's speed by more than this. An impulse is shared out by
 * mass, and a splinter of a broken object weighs almost nothing, so without a cap the smallest
 * pieces would be flung off the map by a shot that merely shoves a crate.
 */
const MAX_IMPULSE_SPEED = 10;

/** How long after its last footing a body still counts as standing on something. */
const SUPPORT_GRACE = 0.15;

/** Where a ray hit the world. */
export type RayHit = {
    /** The entity the body belongs to. */
    entity: EntityId | undefined;
    point: Vector3;
    normal: Vector3;
    distance: number;
};

/**
 * What kind of thing a body is resting on — the answer that decides whether it is safe to freeze.
 *
 * "settled" is anything that will not move on its own: the ground, scenery, a streamed brick
 * collider, or a piece of rubble already frozen. "moving" is a live dynamic body — a crate that
 * could be shoved out from underneath at any time. "nothing" means the probe found no footing at
 * all, which for something that is visibly at rest means it is perched on a neighbour's corner
 * the straight-down ray happens to miss.
 */
export type SupportKind = "settled" | "moving" | "nothing";

/**
 * A spot where a body left the world, and how big that body was.
 *
 * Anything frozen that was resting on or near the vanished body has just lost its support, and
 * FreezeSystem drains these every frame to wake exactly those pieces (see drainRemovals).
 */
export type Removal = { x: number; y: number; z: number; reach: number };

const _point = new Vector3();
const _offset = new Vector3();

/**
 * Wraps the Rapier world. PhysicsSystem steps the simulation once per frame; everything else uses
 * this to make bodies, ask questions (raycasts) or apply forces.
 *
 * Rapier is WebAssembly and has to be compiled before a world can exist, so unlike the rest of the
 * game this cannot simply be constructed — await PhysicsWorld.create().
 */
class PhysicsWorld {
    public readonly world: RAPIER.World;

    /** Keyed by body handle: Rapier hands out fresh wrappers for the same body. */
    private readonly _rigids = new Map<number, Rigid>();
    /**
     * The bodies whose footing is worth probing — in practice the player and nothing else, which
     * is why this is a map on the side rather than two more fields on all five thousand Rigids.
     */
    private readonly _support = new Map<number, { probe: number; lastSeen: number }>();
    private _time = 0;
    /** Time that has passed but not yet been simulated, always under one PHYSICS_STEP. */
    private _banked = 0;
    private _alpha = 0;
    /** Loose pieces of rubble, from FreezeSystem. See reportLooseDebris. */
    private _loose = 0;
    /** Of those, the ones Rapier has not put to sleep. See awakeDebris. */
    private _awake = 0;
    /** What numSolverIterations was last set to, so a step that needs no change pays nothing. */
    private _iterations = PHYSICS_SOLVER_ITERATIONS;

    /** Where bodies have been removed since FreezeSystem last asked. See drainRemovals. */
    private _removals: Removal[] = [];

    /** Bodies frozen since the last step, which sit that step out. See freeze(). */
    private _rejoining: Rigid[] = [];

    /** Frozen bodies a shot or blast has knocked loose since FreezeSystem last asked. */
    private _loosened: Rigid[] = [];

    private readonly _ray: RAPIER.Ray;

    private constructor() {
        this.world = new RAPIER.World({ x: 0, y: 0, z: -GRAVITY });
        this.world.numSolverIterations = PHYSICS_SOLVER_ITERATIONS;
        // Fixed for the life of the world; step() decides how many of these to run, not how long
        this.world.timestep = PHYSICS_STEP;
        this._ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 });
    }

    /** Compiles Rapier's WebAssembly, then builds the world. Awaited once, at startup. */
    public static async create(): Promise<PhysicsWorld> {
        await RAPIER.init();
        return new PhysicsWorld();
    }

    // ---- Making and unmaking bodies ------------------------------------------------------

    /** Puts a body in the world on an entity's behalf. */
    public create(entity: EntityId, spec: BodySpec): Rigid {
        const mass = spec.mass ?? 0;
        const desc = mass > 0 ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.fixed();

        if (spec.position) desc.setTranslation(spec.position.x, spec.position.y, spec.position.z);
        if (spec.quaternion) desc.setRotation(spec.quaternion);
        if (spec.velocity) desc.setLinvel(spec.velocity.x, spec.velocity.y, spec.velocity.z);
        if (spec.angularVelocity) desc.setAngvel(spec.angularVelocity);
        if (spec.linearDamping !== undefined) desc.setLinearDamping(spec.linearDamping);
        if (spec.angularDamping !== undefined) desc.setAngularDamping(spec.angularDamping);
        if (spec.lockRotation) desc.lockRotations();
        if (spec.canSleep === false) desc.setCanSleep(false);
        if (spec.ccd) desc.setCcdEnabled(true);
        if (spec.softCcd) desc.setSoftCcdPrediction(spec.softCcd);

        const body = this.world.createRigidBody(desc);

        const surface = SURFACES[spec.surface ?? "scenery"];
        const colliderDesc = shapeOf(spec.shape)
            .setFriction(surface.friction)
            .setRestitution(surface.restitution)
            // The rules that stand in for cannon-es's per-pair table — see SURFACES
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max)
            .setCollisionGroups(
                interactionGroups(spec.group ?? CollisionGroups.default, spec.collidesWith ?? ALL_GROUPS),
            );
        if (mass > 0) colliderDesc.setMass(mass);
        if (spec.contactSkin) colliderDesc.setContactSkin(spec.contactSkin);
        if (spec.shapeOffset) {
            const { x, y, z } = spec.shapeOffset;
            colliderDesc.setTranslation(x, y, z);
        }

        const collider = this.world.createCollider(colliderDesc, body);
        const rigid = new Rigid(body, collider, entity, boundRadiusOf(spec.shape));
        this._rigids.set(rigid.handle, rigid);
        return rigid;
    }

    /**
     * Takes a body out of the world, and remembers where it was.
     *
     * The spot is kept because a body leaving the world is how a pile loses its footing: the brick
     * under a heap of rubble is broken, or the bottom piece of the heap ages out. Nothing frozen
     * above the gap would ever notice on its own — a fixed body is not told anything by the
     * simulation — so the spot is queued for FreezeSystem, which wakes whatever was resting there
     * (see drainRemovals).
     */
    public remove(rigid: Rigid): void {
        rigid.position(_point);
        this._removals.push({ x: _point.x, y: _point.y, z: _point.z, reach: rigid.boundRadius });

        this._rigids.delete(rigid.handle);
        this._support.delete(rigid.handle);
        this.world.removeRigidBody(rigid.body);
    }

    /**
     * Where bodies have been removed since the last drain. FreezeSystem empties this every frame;
     * the array handed back is the caller's, and a fresh one starts filling.
     */
    public drainRemovals(): Removal[] {
        if (this._removals.length === 0) return this._removals;
        const drained = this._removals;
        this._removals = [];
        return drained;
    }

    public get bodyCount(): number {
        return this.world.bodies.len();
    }

    // ---- Flight --------------------------------------------------------------------------

    /**
     * Takes a body out of gravity's reach, or puts it back. What creative-style flight is made of.
     *
     * The body stays fully simulated and keeps colliding with everything — only its weight goes
     * away, so you can fly into a wall and be stopped by it.
     */
    public setWeightless(rigid: Rigid, weightless: boolean): void {
        const scale = weightless ? 0 : 1;
        if (rigid.body.gravityScale() === scale) return;

        rigid.body.setGravityScale(scale, true);
        // A body that fell asleep while weightless is *not* woken by the flag above, and would
        // hang in the air once its weight came back. Verified: without this it never falls.
        if (!weightless) rigid.wakeUp();
    }

    // ---- Stepping ------------------------------------------------------------------------

    /**
     * Advances the simulation in fixed slices, and says whether anything moved.
     *
     * `deltaT` is banked rather than simulated directly. The simulation then advances in whole
     * PHYSICS_STEP slices for as long as there is time banked to pay for them — which, on a screen
     * faster than the step rate, means most frames run no steps at all and cost nothing. What is
     * left over in the bank is `alpha`, and PhysicsSystem uses it to blend between the last two
     * steps so that motion is still smooth at any frame rate.
     */
    public step(deltaT: number): boolean {
        if (deltaT <= 0) return false;

        this._banked += deltaT;
        const deadline = performance.now() + PHYSICS_CATCHUP_BUDGET_MS;
        let steps = 0;
        while (this._banked >= PHYSICS_STEP && steps < MAX_PHYSICS_STEPS_PER_FRAME) {
            this.simulate();
            this._time += PHYSICS_STEP;
            this._banked -= PHYSICS_STEP;
            steps++;
            // The first step of a frame is never optional — the simulation has to advance — but
            // every step after it is a choice, and catching up is not worth making a frame that is
            // already late later still. See PHYSICS_CATCHUP_BUDGET_MS.
            if (performance.now() >= deadline) break;
        }

        // Too far behind to catch up: drop the backlog rather than chase it into a spiral
        if (this._banked >= PHYSICS_STEP) this._banked = 0;

        this._alpha = this._banked / PHYSICS_STEP;
        return steps > 0;
    }

    /**
     * How many pieces of rubble are loose, as counted by FreezeSystem on its last pass.
     *
     * The one number that says whether the world is busy: everything else with a body is either
     * scenery or frozen rubble, and neither costs the solver anything. It arrives a frame stale,
     * because FreezeSystem runs after the step that used it — which does not matter in the least
     * for choosing how hard to solve.
     */
    public reportLooseDebris(count: number, awake: number): void {
        this._loose = count;
        this._awake = awake;
    }

    /**
     * Loose pieces of rubble that are awake, as of FreezeSystem's last pass. Zero means no rubble
     * can be moving: all of it is frozen, or asleep in Rapier's own way (see FreezeSystem on
     * pieces resting on something that could move).
     */
    public get awakeDebris(): number {
        return this._awake;
    }

    /**
     * The frozen bodies a shot or a blast has knocked loose since the last call. FreezeSystem no
     * longer looks at a frozen piece every frame, so this is how it hears about one being shoved:
     * the array handed back is the caller's, and a fresh one starts filling.
     */
    public drainLoosened(): Rigid[] {
        if (this._loosened.length === 0) return this._loosened;
        const drained = this._loosened;
        this._loosened = [];
        return drained;
    }

    /** How far past the last step the clock has got, from 0 to 1. What to draw between. */
    public get alpha(): number {
        return this._alpha;
    }

    /**
     * One slice of simulation — Rapier's own step, and deliberately not `World.step()`.
     *
     * `World.step()` is the wrapper around it, and in rapier 0.21 the wrapper does this afterwards:
     * walk *every* rigid body handle and *every* collider handle in the world to wrap anything the
     * engine created behind JavaScript's back, then walk every wrapper that already exists and ask
     * the engine whether it still has it. Four passes over the whole world, each crossing into
     * WebAssembly once per object, every single step.
     *
     * Over five thousand bodies that dominates everything: measured at 1.55 ms a step, of which
     * Rapier's own profiler accounts for 0.05 ms. Stepping the pipeline directly is the same
     * simulation for a thirtieth of the cost — 93 ms a second of physics becomes 3 ms. It also
     * explains the odd result that made PHYSICS_STEP look free at any size: the cost never was the
     * integration, it was a per-body pass that runs once per step whatever the step.
     *
     * What is skipped is only the bookkeeping for objects *the engine* makes or destroys on its
     * own, which in this version means soft-body tears and nothing else. Bodies and colliders that
     * this class creates and removes are mapped eagerly by `createRigidBody` and `removeRigidBody`,
     * so the maps stay correct. Should soft bodies ever be used here, this has to go back to
     * `World.step()`.
     */
    private simulate(): void {
        const world = this.world;
        this.tuneSolver();
        world.physicsPipeline.step(
            world.gravity,
            world.integrationParameters,
            world.islands,
            world.broadPhase,
            world.narrowPhase,
            world.bodies,
            world.colliders,
            world.softBodies,
            world.impulseJoints,
            world.multibodyJoints,
            world.ccdSolver,
            undefined,
            undefined,
        );

        // The step just dropped every pair the bodies frozen since the last one were holding (see
        // freeze()), so they can come back as the immovable things they now are
        if (this._rejoining.length > 0) {
            for (const rigid of this._rejoining) {
                // Removed while it sat out — its collider is gone with it. Identity, not the handle
                // alone, because Rapier reuses handles.
                if (this._rigids.get(rigid.handle) === rigid) rigid.body.setEnabled(true);
            }
            this._rejoining.length = 0;
        }
    }

    /**
     * Freezes a body solid (see Rigid.freeze), and clears out the contacts it made while moving.
     *
     * Rapier never pairs two fixed colliders — but it decides that only when a pair is *created*.
     * A piece that lands on a pile forms pairs with every neighbour while it is still dynamic, and
     * those pairs outlive the freeze: nothing in them is ever solved again, yet the narrow phase
     * walks every one of them on every step, for as long as the pile lies there. A heap of a few
     * thousand frozen pieces carried over twenty thousand of these dead pairs, and they cost more
     * than everything actually moving — measured on the Falcon at 5 ms a step with all but six
     * pieces frozen. The same boxes created fixed cost 0.002 ms and hold no pairs at all.
     *
     * Switching the body off for one step is what makes Rapier let go of them; switched back on,
     * it is paired afresh, and as a fixed body it now pairs only with things that move. It has to
     * be the body and not just its collider: the body, too, keeps a place in Rapier's per-step
     * bookkeeping from its dynamic days that the type change alone does not give up. Measured on
     * 4500 frozen boxes: 1.4 ms a step as plain setBodyType, 0.65 ms with the collider switched
     * off for a step, 0.02 ms with the body. A piece resting on this one goes without its support
     * for that one step, which at rest is a fall of a few millimetres the contact skin absorbs.
     */
    public freeze(rigid: Rigid): void {
        if (rigid.frozen || !rigid.isDynamic) return;
        rigid.freeze();
        rigid.body.setEnabled(false);
        this._rejoining.push(rigid);
    }

    /**
     * Spends solver passes where they are worth something.
     *
     * A world holding one settled heap and a world holding a tower that has just come apart are the
     * same world as far as the solver's *settings* are concerned, and wildly different as far as its
     * bill is concerned: the cost of a pass is per contact being solved, and a blast makes hundreds
     * of them at once out of the most expensive contact there is (box on box, see prefabs/debris.ts).
     *
     * Rubble in flight is also the one thing in the world that does not need the passes. So they are
     * spent against how much is loose: full accuracy for the pile settling at the end, when it is
     * cheap and visible, and a single pass at the peak of a blast, when it is dear and nobody can
     * tell. Ramped rather than switched, so there is no threshold for the eye to find.
     */
    private tuneSolver(): void {
        const busyness = Math.min(1, this._loose / PHYSICS_BUSY_DEBRIS);
        const wanted = Math.round(
            PHYSICS_SOLVER_ITERATIONS
                + (PHYSICS_SOLVER_ITERATIONS_BUSY - PHYSICS_SOLVER_ITERATIONS) * busyness,
        );
        if (wanted === this._iterations) return;

        this._iterations = wanted;
        this.world.numSolverIterations = wanted;
    }

    /**
     * Whether the body is standing on something (the ground, a block, a crate...).
     *
     * Answered by looking straight down rather than by reading contacts. A short ray is exact for a
     * ball — the only thing that asks — and sidesteps having to reason about which way round a
     * contact manifold's normal points. The grace period is what lets you still jump for a moment
     * after walking off a ledge.
     */
    public isSupported(rigid: Rigid): boolean {
        const support = this._support.get(rigid.handle);
        if (!support) return false;

        const from = rigid.position(_point);
        if (this.raycast(from, DOWN, support.probe, SUPPORT_MASK)) {
            support.lastSeen = this._time;
            return true;
        }

        return this._time - support.lastSeen <= SUPPORT_GRACE;
    }

    /** Starts answering isSupported() for this body, looking `probe` units below its middle. */
    public trackSupport(rigid: Rigid, probe: number): void {
        this._support.set(rigid.handle, { probe, lastSeen: -Infinity });
    }

    /**
     * What a body is resting on, looking `probe` units straight down from its middle and through
     * its own shape. This is the question a piece of rubble asks before it is allowed to freeze:
     * footing that is "settled" cannot be moved out from under it, where footing that is "moving"
     * might walk off and leave it frozen in mid-air (see systems/FreezeSystem.ts).
     */
    public supportOf(rigid: Rigid, probe: number): SupportKind {
        const from = rigid.position(_point);
        const ray = this._ray;
        ray.origin.x = from.x;
        ray.origin.y = from.y;
        ray.origin.z = from.z;
        ray.dir.x = 0;
        ray.dir.y = 0;
        ray.dir.z = -1;

        const found = this.world.castRayAndGetNormal(
            ray,
            probe,
            true,
            undefined,
            interactionGroups(ALL_GROUPS, SUPPORT_MASK),
            undefined,
            rigid.body,
        );
        if (!found) return "nothing";

        const owner = found.collider.parent();
        const other = owner ? this._rigids.get(owner.handle) : undefined;
        // A body this class has no record of is engine-made scenery, which never moves
        if (!other) return "settled";
        return other.isDynamic && !other.frozen ? "moving" : "settled";
    }

    // ---- Questions -----------------------------------------------------------------------

    /**
     * The first thing hit by a ray from `from` along `direction` (any length), at most
     * `maxDistance` away. `mask` selects which collision groups can be hit.
     */
    public raycast(
        from: Vector3,
        direction: Vector3,
        maxDistance: number,
        mask = WEAPON_MASK,
    ): RayHit | null {
        const length = direction.length();
        if (length === 0 || maxDistance <= 0) return null;

        const ray = this._ray;
        ray.origin.x = from.x;
        ray.origin.y = from.y;
        ray.origin.z = from.z;
        ray.dir.x = direction.x / length;
        ray.dir.y = direction.y / length;
        ray.dir.z = direction.z / length;

        const found = this.world.castRayAndGetNormal(
            ray,
            maxDistance,
            true,
            undefined,
            interactionGroups(ALL_GROUPS, mask),
        );

        if (!found) return null;

        const distance = found.timeOfImpact;
        const owner = found.collider.parent();
        return {
            entity: owner ? this._rigids.get(owner.handle)?.entity : undefined,
            point: new Vector3(
                ray.origin.x + ray.dir.x * distance,
                ray.origin.y + ray.dir.y * distance,
                ray.origin.z + ray.dir.z * distance,
            ),
            normal: new Vector3(found.normal.x, found.normal.y, found.normal.z),
            distance,
        };
    }

    // ---- Forces --------------------------------------------------------------------------

    /**
     * Gives a body a kick in `direction` (any length) with the given impulse.
     *
     * A piece of rubble frozen into a pile is knocked loose by it first, so shooting a pile shoves
     * the piece you hit instead of pinging off it — and whatever was stacked on that piece follows
     * it down a moment later (FreezeSystem notices the departure).
     */
    public push(rigid: Rigid, direction: Vector3, impulse: number): void {
        if (!rigid.isDynamic) return;

        _offset.copy(direction);
        if (_offset.lengthSq() === 0) return;

        this.loosen(rigid);
        this.kick(rigid, _offset.normalize(), impulse);
    }

    /**
     * Blows bodies away from `center`. The impulse is `strength` at the centre and falls off to
     * nothing at `radius`. Things are thrown slightly upwards.
     *
     * Rubble frozen into piles inside the blast is knocked loose and scattered with everything
     * else, so a pile that settled long ago still erupts. It settles and freezes again afterwards,
     * piece by piece, the same way it did the first time.
     */
    public explode(center: Vector3, radius: number, strength: number): void {
        // Walks the bodies this class knows about rather than asking Rapier to walk its own, and
        // tests what a body *is* before asking where it is: reading a position is a trip into
        // WebAssembly, and a blast cannot move fixed scenery anyway. (isDynamic is a body's
        // nature, so frozen rubble passes — it is exactly the thing a blast must reach.) The
        // distance is kept rather than worked out again below, for the same reason.
        //
        // What a blast does to scenery that has no body at all is decided elsewhere, by the box
        // query that finds what to break (see physics/AreaQuery.ts).
        const caught: { rigid: Rigid; distance: number }[] = [];
        for (const rigid of this._rigids.values()) {
            if (!rigid.isDynamic) continue;
            const distance = rigid.position(_point).distanceTo(center);
            if (distance < radius) caught.push({ rigid, distance });
        }

        for (const { rigid, distance } of caught) {
            if (distance < 1e-6) _offset.set(0, 0, 1);
            else rigid.position(_offset).sub(center).divideScalar(distance);
            _offset.z += 0.5;

            this.loosen(rigid);
            this.kick(rigid, _offset.normalize(), strength * (1 - distance / radius));
        }
    }

    /** Unfreezes a body for a shot or a blast, and remembers it for FreezeSystem. */
    private loosen(rigid: Rigid): void {
        if (!rigid.frozen) return;
        rigid.unfreeze();
        this._loosened.push(rigid);
    }

    /**
     * Wakes a body and sends it off along `unit` with the given impulse, capped.
     *
     * The cap is what keeps a splinter from being flung off the map: an impulse is shared out by
     * mass, and the lightest piece of a broken object weighs almost nothing. `unit` is scaled in
     * place, so it must be a scratch vector rather than anything the caller still needs.
     */
    private kick(rigid: Rigid, unit: Vector3, impulse: number): void {
        unit.multiplyScalar(Math.min(impulse, MAX_IMPULSE_SPEED * rigid.mass));
        rigid.wakeUp();
        rigid.body.applyImpulse(unit, true);
    }
}

/** Straight down, for the support probes. */
const DOWN = new Vector3(0, 0, -1);

function shapeOf(shape: ShapeSpec): RAPIER.ColliderDesc {
    switch (shape.kind) {
        case "box":
            return RAPIER.ColliderDesc.cuboid(shape.half.x, shape.half.y, shape.half.z);
        case "sphere":
            return RAPIER.ColliderDesc.ball(shape.radius);
        case "hull": {
            const points = new Float32Array(shape.points.length * 3);
            shape.points.forEach((corner, i) => corner.toArray(points, i * 3));
            const hull = RAPIER.ColliderDesc.convexHull(points);
            if (!hull) throw new Error("Could not build a convex hull from those points");
            return hull;
        }
    }
}

/** Radius of a sphere centred on the body that the shape fits inside. See Rigid.boundRadius. */
function boundRadiusOf(shape: ShapeSpec): number {
    switch (shape.kind) {
        case "box":
            return shape.half.length();
        case "sphere":
            return shape.radius;
        case "hull": {
            let largest = 0;
            for (const point of shape.points) largest = Math.max(largest, point.lengthSq());
            return Math.sqrt(largest);
        }
    }
}

export default PhysicsWorld;
