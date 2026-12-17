import * as RAPIER from "@dimforge/rapier3d-compat";
import { Quaternion, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { Rigid, type BodySpec, type ShapeSpec, type Surface } from "@3/physics/Rigid";
import {
    ARTICULATION_SOLVER_ITERATIONS,
    FREEZE_CONTACT_GAP,
    FREEZE_SUPPORT_NORMAL,
    DRIVE_LEVER_AMPLIFY,
    GRAB_PULL_GAIN,
    GRAB_PULL_MAX_ACCEL,
    GRAB_PULL_MAX_SPEED,
    GRAB_PULL_RELAX,
    GRAVITY,
    MAX_PHYSICS_STEPS_PER_FRAME,
    PHYSICS_BUSY_BRICKS,
    PHYSICS_CATCHUP_BUDGET_MS,
    PHYSICS_MAX_IMPULSE_SPEED,
    PHYSICS_PUSH_MAX_BOUND,
    PHYSICS_SOLVER_ITERATIONS,
    PHYSICS_SOLVER_ITERATIONS_BUSY,
    PHYSICS_STEP,
    PLAYER_SUPPORT_GRACE,
} from "@3/config";

/**
 * Surface types, as the friction and bounciness each one brings to a contact.
 *
 * Rapier has no table of per-pair values. Friction and restitution live on the collider, and a
 * contact combines the two sides by a rule, so the pair behaviour has to be expressed through the
 * choice of rule instead:
 *
 * - *Friction combines by the minimum.* That is what makes the actor work: its own friction is
 *   zero, so every contact it takes part in is frictionless however grippy the other side, which
 *   is what lets the player slide along a wall instead of sticking to it.
 * - *Restitution combines by the maximum*, which is why nothing here has any. Bounce is energy a
 *   contact gives back, and a thing that is supposed to come to rest should only ever lose it.
 *
 * The approximation is close but not exact: prop-on-scenery friction comes out at 0.55 where a
 * pair table would say 0.6. It is not visible.
 */
const SURFACES: Record<Surface, { friction: number; restitution: number }> = {
    scenery: { friction: 0.6, restitution: 0 },
    prop: { friction: 0.55, restitution: 0 },
    actor: { friction: 0, restitution: 0 },
    // High friction, but combined by the minimum it only tells between two pieces of rubble:
    // against scenery or props the other side's value wins. Piece-on-piece is the one contact
    // that has to be grippy, so a landing piece stops sliding over the pile quickly and
    // qualifies to freeze (see systems/FreezeSystem.ts).
    brick: { friction: 0.85, restitution: 0 },
};

/** Collision groups (bit flags), so rays can ignore the shooter and detached bricks. */
export const CollisionGroups = {
    default: 1,
    actor: 2,
    /** Loose debris: single bricks and the odd knot of two or three. Rockets fly through it. */
    brick: 4,
    /** The bricks of a structure (an assembly of more than a few). Solid to rockets. */
    assembly: 8,
    /** A piece that has only just been split off a structure; see BREAK_FRESH_GRACE. */
    fresh: 16,
    /** A piece moved by hand while articulated; it touches only the world, see Assemblies.articulate. */
    articulated: 32,
} as const;

/** Every group there is, for the common case of "collides with anything". */
export const ALL_GROUPS = 0xffff;

/**
 * What a shot can hit: everything except whoever fired it.
 *
 * Detached bricks can be shot to move them again.
 */
export const WEAPON_MASK = ALL_GROUPS & ~CollisionGroups.actor;

/**
 * Projectiles can reach the mounted model through bricks that have already detached.
 */
export const PROJECTILE_MASK = ALL_GROUPS & ~(CollisionGroups.actor | CollisionGroups.brick);

/** What can hold something up: anything but the player, who is not a shelf. */
const SUPPORT_MASK = ALL_GROUPS & ~CollisionGroups.actor;

/**
 * Rapier packs "which groups I am in" and "which groups I interact with" into one number, the
 * membership in the high half and the filter in the low half.
 */
export const interactionGroups = (membership: number, filter: number): number =>
    ((membership & 0xffff) << 16) | (filter & 0xffff);

/** Where a ray hit the world. */
export type RayHit = {
    /** The entity the body belongs to. */
    entity: EntityId | undefined;
    /** Handle of the collider that was hit: for an assembly, this is what says which brick. */
    collider: number;
    point: Vector3;
    normal: Vector3;
    distance: number;
};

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
    /** Loose pieces of rubble, from FreezeSystem. See reportLooseBricks. */
    private _loose = 0;
    /** What numSolverIterations was last set to, so a step that needs no change pays nothing. */
    private _iterations = PHYSICS_SOLVER_ITERATIONS;

    /** Where bodies have been removed since FreezeSystem last asked. See drainRemovals. */
    private readonly _removals: Removal[] = [];
    /** Frozen bodies a shot or blast has thawed since FreezeSystem last asked. See drainLoosened. */
    private readonly _loosened: Rigid[] = [];
    /**
     * Bodies frozen since the last step, which sit that step out switched off. See freeze().
     * Almost always empty, and never more than the pieces frozen in one frame.
     */
    private readonly _sidelined: Rigid[] = [];
    /**
     * Every body that can move right now: dynamic, and not frozen. This is what PhysicsSystem
     * walks to write poses back, so a settled pile of any size costs it nothing. Membership
     * changes only through create, remove, freeze and thaw.
     */
    private readonly _movers = new Set<Rigid>();
    /** Scratch for hasSettledSupport, whose Rapier callbacks are built once rather than per call. */
    private _footing: Rigid | null = null;
    private _probing: RAPIER.Collider | null = null;
    private _footed = false;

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
        if (spec.softCcd) desc.setSoftCcdPrediction(spec.softCcd);

        const body = this.world.createRigidBody(desc);

        const surface = SURFACES[spec.surface ?? "scenery"];
        const colliderDesc = shapeOf(spec.shape)
            .setFriction(surface.friction)
            .setRestitution(surface.restitution)
            // The rules that stand in for a per-pair table — see SURFACES
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max)
            .setCollisionGroups(
                // Everything collides with everything: what a body ignores is decided by the
                // query masks, not by the simulation (see the note on rubble in config.ts)
                interactionGroups(spec.group ?? CollisionGroups.default, ALL_GROUPS),
            );
        if (mass > 0) colliderDesc.setMass(mass);
        if (spec.contactSkin) colliderDesc.setContactSkin(spec.contactSkin);
        const collider = this.world.createCollider(colliderDesc, body);
        const rigid = new Rigid(body, collider, entity, boundRadiusOf(spec.shape));
        this._rigids.set(rigid.handle, rigid);
        if (rigid.isDynamic) this._movers.add(rigid);
        return rigid;
    }

    /**
     * Puts a dynamic body in the world with no shape yet; give it colliders with attachBox. What an
     * assembly is made on. The body is created at rest unless the spec says otherwise.
     */
    public createBody(entity: EntityId, spec: CompoundSpec): Rigid {
        const desc = RAPIER.RigidBodyDesc.dynamic();
        desc.setTranslation(spec.position.x, spec.position.y, spec.position.z);
        desc.setRotation(spec.quaternion);
        if (spec.velocity) desc.setLinvel(spec.velocity.x, spec.velocity.y, spec.velocity.z);
        if (spec.angularVelocity) desc.setAngvel(spec.angularVelocity);
        if (spec.linearDamping !== undefined) desc.setLinearDamping(spec.linearDamping);
        if (spec.angularDamping !== undefined) desc.setAngularDamping(spec.angularDamping);
        if (spec.gravityScale !== undefined) desc.setGravityScale(spec.gravityScale);
        if (spec.softCcd) desc.setSoftCcdPrediction(spec.softCcd);
        if (spec.ccd) desc.setCcdEnabled(true);

        const body = this.world.createRigidBody(desc);
        // Dynamic from the start, so Rigid reads isDynamic as true even before it has any mass
        const rigid = new Rigid(body, null, entity, 0);
        this._rigids.set(rigid.handle, rigid);
        this._movers.add(rigid);
        return rigid;
    }

    /**
     * Adds a box to a body, posed relative to the body's origin. The collider is the caller's to
     * keep and to hand back to detachCollider; mass properties of the body follow along by themselves.
     */
    public attachBox(rigid: Rigid, spec: BoxSpec): RAPIER.Collider {
        const surface = SURFACES[spec.surface];
        const desc = RAPIER.ColliderDesc.cuboid(spec.half.x, spec.half.y, spec.half.z)
            .setTranslation(spec.position.x, spec.position.y, spec.position.z)
            .setRotation(spec.quaternion)
            .setFriction(surface.friction)
            .setRestitution(surface.restitution)
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max)
            .setCollisionGroups(interactionGroups(spec.membership, spec.filter))
            .setMass(spec.mass);
        if (spec.skin) desc.setContactSkin(spec.skin);
        if (spec.hooks) desc.setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
        return this.world.createCollider(desc, rigid.body);
    }

    /**
     * Adds a cylinder (a tyre) to a body: `axis` is its axis in the body's frame, `position` its
     * centre, posed like attachBox. Friction is the wheel's own (Max-combined, so it grips scenery).
     */
    public attachCylinder(
        rigid: Rigid,
        spec: { radius: number; halfWidth: number; axis: Vector3; position: Vector3; quaternion: Quaternion; mass: number; friction: number; membership: number; filter: number; hooks?: boolean },
    ): RAPIER.Collider {
        // Rapier's cylinder stands along Y: turn Y onto the axis, then the brick's own turn
        _cylTurn.setFromUnitVectors(_cylY, spec.axis).premultiply(spec.quaternion);
        const desc = RAPIER.ColliderDesc.cylinder(spec.halfWidth, spec.radius)
            .setTranslation(spec.position.x, spec.position.y, spec.position.z)
            .setRotation(_cylTurn)
            .setFriction(spec.friction)
            .setRestitution(0)
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max)
            .setCollisionGroups(interactionGroups(spec.membership, spec.filter))
            .setMass(spec.mass);
        if (spec.hooks) desc.setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
        return this.world.createCollider(desc, rigid.body);
    }

    /** Takes one collider off its body. Wakes nothing: the caller decides what the body does next. */
    public detachCollider(collider: RAPIER.Collider): void {
        this.world.removeCollider(collider, false);
    }

    /**
     * Tells FreezeSystem that something solid stood here and no longer does, so rubble that was
     * resting on it is woken. For a collider taken out of a body that lives on (see remove, which
     * does the same for a whole body).
     */
    public reportRemoval(x: number, y: number, z: number, reach: number): void {
        this._removals.push({ x, y, z, reach });
    }

    /**
     * Takes a body out of the world, and remembers where it was.
     *
     * The spot is kept because a body leaving the world is how a pile loses its footing: a mounted brick
     * under a heap of rubble may be released or streamed out. Nothing frozen
     * above the gap would ever notice on its own — a fixed body is not told anything by the
     * simulation — so the spot is queued for FreezeSystem, which wakes whatever was resting there
     * (see drainRemovals).
     */
    public remove(rigid: Rigid): void {
        rigid.position(_point);
        this._removals.push({ x: _point.x, y: _point.y, z: _point.z, reach: rigid.boundRadius });

        this._rigids.delete(rigid.handle);
        this._movers.delete(rigid);
        this._support.delete(rigid.handle);
        this.world.removeRigidBody(rigid.body);
    }

    /**
     * Moves every removal since the last drain into `out`. FreezeSystem calls this every frame
     * with a list it owns, so a frame with nothing to report allocates nothing.
     */
    public drainRemovals(out: Removal[]): void {
        for (const removal of this._removals) out.push(removal);
        this._removals.length = 0;
    }

    /**
     * Moves every frozen body a shot or blast has thawed since the last drain into `out`.
     *
     * FreezeSystem does not look at frozen rubble every frame, so this is how it hears that one
     * was shoved: the physics layer unfreezes the body, and the component's idea of the piece has
     * to catch up.
     */
    public drainLoosened(out: Rigid[]): void {
        for (const rigid of this._loosened) out.push(rigid);
        this._loosened.length = 0;
    }

    /** Bodies that can move this frame. Frozen rubble and fixed scenery are not in it. */
    public get movers(): ReadonlySet<Rigid> {
        return this._movers;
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
        this.setGravityScale(rigid, weightless ? 0 : 1);
    }

    /** Scales how hard gravity pulls on a body: 0 for none, 1 for all of it. */
    public setGravityScale(rigid: Rigid, scale: number): void {
        if (rigid.body.gravityScale() === scale) return;

        rigid.body.setGravityScale(scale, true);
        // A body that fell asleep while weightless is *not* woken by the flag above, and would
        // hang in the air once its weight came back. Verified: without this it never falls.
        if (scale !== 0) rigid.wakeUp();
    }

    /**
     * Pulls a point of a body towards a target, for a section held in a hand while it hangs from
     * joints. Call once per frame with the point's current world position; the pull itself is
     * recomputed before every physics step (see applyDrives) until clearDrive.
     *
     * It is a FORCE, never an impulse or a velocity. A body that is a link of a multibody joint
     * chain (see createMultibodyJoint) has its velocities computed from the joint coordinates, so
     * an impulse or a setLinvel on it is silently discarded (verified against rapier 0.21); only
     * forces and torques reach the chain. The force is mass times the acceleration that would
     * bring the point's velocity to `gain` times the way to the target (capped at `maxSpeed`) in
     * `relax` seconds, itself capped at `maxAccel`: the same law as the free drive, only softer.
     * It is a *request* — the joints decide what moves — which is the point: the drive cannot tear
     * anything.
     */
    public driveTowards(
        rigid: Rigid,
        point: Vector3,
        target: Vector3,
        gain: number,
        maxSpeed: number,
        maxAccel: number,
        relax: number,
    ): void {
        let drive = this._drives.get(rigid);
        if (!drive) this._drives.set(rigid, (drive = { local: new Vector3(), target: new Vector3(), gain, maxSpeed, maxAccel, relax, maxForce: Infinity, lever: null }));
        // The point in the body's own frame, so it stays on the same spot of the part as it swings
        rigid.position(_arm);
        rigid.quaternion(_turn);
        drive.local.copy(point).sub(_arm).applyQuaternion(_turn.invert());
        drive.target.copy(target);
        drive.gain = gain;
        drive.maxSpeed = maxSpeed;
        drive.maxAccel = maxAccel;
        drive.relax = relax;
        rigid.wakeUp();
    }

    /**
     * Makes a body's drive act as if the held point were at least `min` tiles from the hinge the
     * body turns about (`pivot` and `axis`, in the body's frame; null for none). A hand on a thin axle
     * has a lever arm of a few hundredths of a tile, so the same pull turns it hardly at all; with a
     * virtual lever the tangential pull turns it as it would a wheel's rim. Call after driveTowards.
     */
    public setDriveLever(rigid: Rigid, pivot: Vector3 | null, axis: Vector3 | null, min: number): void {
        const drive = this._drives.get(rigid);
        if (!drive) return;
        drive.lever = pivot && axis ? { pivot: pivot.clone(), axis: axis.clone(), min } : null;
    }

    /** Caps the force of a body's drive (see driveTowards) at `maxForce`; call after driveTowards. */
    public capDrive(rigid: Rigid, maxForce: number): void {
        const drive = this._drives.get(rigid);
        if (drive) drive.maxForce = maxForce;
    }

    /**
     * Holds `point` (a world point on the body) towards `target` with a FORCE applied at that point,
     * never exceeding `maxForce`. Call once per frame while grabbing; the force is recomputed before
     * every physics step from the body's current state (see applyDrives) until releaseGrab.
     *
     * This is the honest alternative to steerHeld, which sets velocities and so lifts anything at
     * any weight: here gravity stays on, and the pull is a critically damped spring at the point
     * (plus the weight of the body, so a body the beam is strong enough for hangs still) clamped to
     * the beam's strength. A set taken by its edge therefore hangs from that point and pivots about
     * it, and one heavier than the beam can lift is dragged and tilted, not floated. Orientation is
     * not steered; only angular damping is added, so it does not swing for ever.
     */
    public pullAt(rigid: Rigid, point: Vector3, target: Vector3, maxForce: number, angularDamping: number): void {
        let grab = this._grabs.get(rigid);
        if (!grab) {
            grab = { local: new Vector3(), target: new Vector3(), maxForce, damping: rigid.body.angularDamping() };
            this._grabs.set(rigid, grab);
            rigid.body.setAngularDamping(angularDamping);
        }
        // The point in the body's own frame, so it stays on the same spot of the body as it turns
        rigid.position(_grabArm);
        rigid.quaternion(_grabQuat);
        grab.local.copy(point).sub(_grabArm).applyQuaternion(_grabQuat.invert());
        grab.target.copy(target);
        grab.maxForce = maxForce;
        rigid.wakeUp();
    }

    /**
     * Wakes every frozen body within reach of `rigid` (bounding spheres overlapping), so that it
     * can be picked up. A frozen piece is immovable, and a set that was resting among them (the
     * wheels of a car, a brick on its roof) cannot leave while they stay: measured, the police set
     * would not rise a millimetre against its frozen wheels at any strength. They settle again by
     * themselves (FreezeSystem) once the set is gone.
     */
    public thawNeighbours(rigid: Rigid): void {
        rigid.position(_grabArm);
        for (const other of this._rigids.values()) {
            if (other === rigid || !other.frozen || other.held) continue;
            other.position(_grabPoint);
            const reach = rigid.boundRadius + other.boundRadius;
            if (_grabPoint.distanceToSquared(_grabArm) < reach * reach) this.thaw(other);
        }
    }

    /**
     * Limits how fast a body is moving and spinning, without otherwise changing it. For a body
     * being let go of: it keeps what it had (thrown, swinging) up to a sane speed.
     */
    public capVelocity(rigid: Rigid, maxSpeed: number, maxSpin: number): void {
        const v = rigid.body.linvel();
        _grabWant.set(v.x, v.y, v.z);
        if (_grabWant.length() > maxSpeed) rigid.body.setLinvel(_grabWant.setLength(maxSpeed), true);
        const w = rigid.body.angvel();
        _grabWant.set(w.x, w.y, w.z);
        if (_grabWant.length() > maxSpin) rigid.body.setAngvel(_grabWant.setLength(maxSpin), true);
    }

    /** Ends pullAt: the body is left alone and gets its angular damping back. */
    public releaseGrab(rigid: Rigid): void {
        const grab = this._grabs.get(rigid);
        if (!grab) return;
        this._grabs.delete(rigid);
        if (this._rigids.get(rigid.handle) === rigid) rigid.body.setAngularDamping(grab.damping);
    }

    /** Stops pulling a body. */
    public clearDrive(rigid: Rigid): void {
        this._drives.delete(rigid);
    }

    /** The pulls set by driveTowards, by body. */
    private readonly _drives = new Map<Rigid, {
        local: Vector3;
        target: Vector3;
        gain: number;
        maxSpeed: number;
        maxAccel: number;
        relax: number;
        /** Largest force the drive may exert; Infinity when uncapped. */
        maxForce: number;
        /** A hinge the body turns about, and the lever arm to take at least: see setDriveLever. */
        lever: { pivot: Vector3; axis: Vector3; min: number } | null;
    }>();
    /**
     * Free grabs by body: where on the body the beam holds it (body frame), where it wants that
     * point, and the strongest pull it may exert. Recomputed as a force before every step.
     */
    private readonly _grabs = new Map<Rigid, {
        local: Vector3;
        target: Vector3;
        maxForce: number;
        /** The body's angular damping before the grab, put back when it ends. */
        damping: number;
    }>();
    /** Bodies that were given a force or torque for the coming step, to be cleared before the next. */
    private readonly _forced = new Set<Rigid>();
    /**
     * Called before every physics step, after the drives, with the step length. Whoever steers
     * joints by torque (limits, gear coupling: Assemblies) hangs its per-step work here.
     */
    public beforeStep: ((deltaT: number) => void) | null = null;

    /**
     * Adds a torque to a body for the next step only (world axes, tiles and kilograms per second
     * squared). For anything that has to act on a multibody link, see driveTowards.
     */
    public addTorque(rigid: Rigid, torque: Vector3): void {
        this._forced.add(rigid);
        rigid.body.addTorque(torque, true);
    }

    /**
     * Adds a force to a body for the next step only, at a world point (the centre of mass when
     * `point` is null). Like addTorque, for whatever acts on a multibody link.
     */
    public addForce(rigid: Rigid, force: Vector3, point: Vector3 | null): void {
        this._forced.add(rigid);
        if (point) rigid.body.addForceAtPoint(force, point, true);
        else rigid.body.addForce(force, true);
    }

    /** Clears last step's forces and applies this step's drives. */
    private applyDrives(deltaT: number): void {
        // Identity check, because a body can be removed (a stage reset, a merged articulation)
        // while it is listed here, and Rapier panics on a stale handle (which ends the module)
        for (const rigid of this._forced) {
            if (this._rigids.get(rigid.handle) !== rigid) continue;
            rigid.body.resetForces(false);
            rigid.body.resetTorques(false);
        }
        this._forced.clear();
        for (const [rigid, drive] of this._drives) {
            if (this._rigids.get(rigid.handle) !== rigid) {
                this._drives.delete(rigid);
                continue;
            }
            const body = rigid.body;
            rigid.position(_arm);
            rigid.quaternion(_turn);
            _point.copy(drive.local).applyQuaternion(_turn).add(_arm);
            _offset.copy(drive.target).sub(_point);
            const lever = drive.lever;
            if (lever) {
                // Virtual lever: the point is taken out to `min` from the hinge axis, along the way it
                // already lies from it (or the way the pull goes), and the error grows with it, so
                // the angle the hand asks for is the one it would ask at the real arm
                _levAxis.copy(lever.axis).applyQuaternion(_turn);
                _levPivot.copy(lever.pivot).applyQuaternion(_turn).add(_arm);
                _levArm.copy(_point).sub(_levPivot);
                _levArm.addScaledVector(_levAxis, -_levArm.dot(_levAxis));
                const arm = _levArm.length();
                if (arm < lever.min) {
                    if (arm < 1e-4) _levArm.copy(_offset).addScaledVector(_levAxis, -_offset.dot(_levAxis)).cross(_levAxis).setLength(1e-4).add(_levArm);
                    const along = _levAxis.dot(_point.clone().sub(_levPivot));
                    const amp = Math.min(DRIVE_LEVER_AMPLIFY, lever.min / Math.max(arm, 1e-4));
                    _offset.multiplyScalar(amp);
                    _levArm.setLength(lever.min);
                    _point.copy(_levPivot).addScaledVector(_levAxis, along).add(_levArm);
                }
            }
            const current = body.velocityAtPoint(_point);
            _offset.multiplyScalar(drive.gain);
            if (_offset.length() > drive.maxSpeed) _offset.setLength(drive.maxSpeed);
            _drive.set(_offset.x - current.x, _offset.y - current.y, _offset.z - current.z).divideScalar(drive.relax);
            if (_drive.length() > drive.maxAccel) _drive.setLength(drive.maxAccel);
            // Force = the point's effective mass along the push times the acceleration wanted. Not
            // plain mass: the point is usually far from the centre of mass, so the same force also
            // spins the body, which moves the point faster than mass alone says, and a force sized
            // by mass overshoots every step (measured: a 0.13 kg flap buzzing at +-6 rad/s).
            // Computed as for a free body, which is the lightest the point can be, so it can only
            // undershoot, never overshoot, when joints hold the body back.
            const accel = _drive.length();
            if (accel > 1e-9) {
                const com = body.worldCom();
                _arm.set(_point.x - com.x, _point.y - com.y, _point.z - com.z);
                _step.copy(_arm).cross(_drive).divideScalar(accel);
                const lever = _step.length();
                let inverseMass = 1 / rigid.mass;
                if (lever > 1e-6) {
                    _step.divideScalar(lever);
                    _before.set(com.x, com.y, com.z);
                    inverseMass += (lever * lever) / this.axisInertia(rigid, _step, _before);
                }
                _drive.multiplyScalar(1 / inverseMass);
                if (_drive.length() > drive.maxForce) _drive.setLength(drive.maxForce);
            }
            body.addForceAtPoint(_drive, _point, true);
            this._forced.add(rigid);
        }
        this.applyGrabs();
        this.beforeStep?.(deltaT);
    }

    /** The force of every free grab for the coming step (see pullAt). */
    private applyGrabs(): void {
        for (const [rigid, grab] of this._grabs) {
            if (this._rigids.get(rigid.handle) !== rigid) {
                this._grabs.delete(rigid);
                continue;
            }
            const body = rigid.body;
            rigid.position(_grabArm);
            rigid.quaternion(_grabQuat);
            _grabPoint.copy(grab.local).applyQuaternion(_grabQuat).add(_grabArm);
            const v = body.velocityAtPoint(_grabPoint);
            // Where the point should be going, then the acceleration that gets it there in GRAB_PULL_RELAX
            _grabWant.copy(grab.target).sub(_grabPoint).multiplyScalar(GRAB_PULL_GAIN);
            if (_grabWant.length() > GRAB_PULL_MAX_SPEED) _grabWant.setLength(GRAB_PULL_MAX_SPEED);
            _grabAccel.set(_grabWant.x - v.x, _grabWant.y - v.y, _grabWant.z - v.z).divideScalar(GRAB_PULL_RELAX);
            if (_grabAccel.length() > GRAB_PULL_MAX_ACCEL) _grabAccel.setLength(GRAB_PULL_MAX_ACCEL);

            // Mass the point behaves as along that push: off-centre, the same force also spins the
            // body, which moves the point faster than mass alone says (see applyDrives)
            const com = body.worldCom();
            let inverseMass = 1 / rigid.mass;
            const accel = _grabAccel.length();
            if (accel > 1e-9) {
                _grabArm.set(_grabPoint.x - com.x, _grabPoint.y - com.y, _grabPoint.z - com.z);
                _grabAxis.copy(_grabArm).cross(_grabAccel).divideScalar(accel);
                const lever = _grabAxis.length();
                if (lever > 1e-6) {
                    _grabAxis.divideScalar(lever);
                    _grabCom.set(com.x, com.y, com.z);
                    inverseMass += (lever * lever) / this.axisInertia(rigid, _grabAxis, _grabCom);
                }
            }
            _grabForce.copy(_grabAccel).multiplyScalar(1 / inverseMass);
            // The weight is carried at the centre of mass, as an upward force of its own, up to what
            // the beam can pull. Applied at the held point instead, off-centre, it would also be a
            // torque, and the set would swing the moment the button went down. At the centre it is
            // exactly cancelled by gravity, so a fresh grab has nothing to do until the target
            // moves. The beam is weaker than the weight only for a small section of a big set, and
            // then the missing weight is what drags that set down and tilts it.
            const carried = Math.min(rigid.mass * GRAVITY, grab.maxForce);
            // What is left of the cap for the spring: |carried up + spring| <= maxForce
            const b = _grabForce.z * carried;
            const c = carried * carried - grab.maxForce * grab.maxForce;
            const f2 = _grabForce.lengthSq();
            if (f2 > 1e-12 && f2 + 2 * b > -c) {
                // Largest s in [0, 1] with |s x spring + carried| = maxForce
                const root = Math.sqrt(Math.max(b * b - f2 * c, 0));
                _grabForce.multiplyScalar(Math.min(Math.max((-b + root) / f2, 0), 1));
            }
            _grabWeight.set(0, 0, carried);
            body.addForce(_grabWeight, true);
            body.addForceAtPoint(_grabForce, _grabPoint, true);
            this._forced.add(rigid);
        }
    }

    /**
     * Moment of inertia of a body about a line (`axis`, a unit world vector, through `pivot`):
     * the principal inertia about the body's own centre of mass projected on the axis, plus the
     * parallel-axis term mass x distance^2. What a torque has to be divided by to become an
     * angular acceleration about a hinge.
     */
    public axisInertia(rigid: Rigid, axis: Vector3, pivot: Vector3): number {
        const body = rigid.body;
        const p = body.principalInertia();
        const f = body.principalInertiaLocalFrame();
        const q = body.rotation();
        // The axis in the frame the principal inertias are expressed in
        _turn.set(q.x, q.y, q.z, q.w).multiply(_wanted4.set(f.x, f.y, f.z, f.w)).invert();
        _arm.copy(axis).applyQuaternion(_turn);
        let inertia = p.x * _arm.x * _arm.x + p.y * _arm.y * _arm.y + p.z * _arm.z * _arm.z;
        const com = body.worldCom();
        _arm.set(com.x - pivot.x, com.y - pivot.y, com.z - pivot.z);
        _arm.addScaledVector(axis, -_arm.dot(axis));
        inertia += rigid.mass * _arm.lengthSq();
        return Math.max(inertia, 1e-6);
    }

    /**
     * Moves a free body the way a hand moves it: the velocity of `point` (a world point on the body)
     * is steered towards `target`, and the body's orientation towards `turnTo`.
     *
     * Unlike driveTowards this *sets* velocities rather than applying impulses, so the body obeys
     * the law whatever it weighs and whatever it is touching: a ship and a brick are lifted alike.
     * Each of the two velocities (the point's, and the body's spin) is moved towards what the error
     * asks for (gain × error, capped) by at most its acceleration limit × dt: exponential approach,
     * which is critically damped, and no jerk when the drive starts or the target jumps. The body's
     * own velocity is then set so that the *point* really has the velocity chosen, whatever the spin
     * does to it. Call once per frame, only for a body with gravity scale 0.
     */
    public steerHeld(
        rigid: Rigid,
        point: Vector3,
        target: Vector3,
        turnTo: Quaternion,
        drive: { gain: number; maxSpeed: number; maxAccel: number },
        turn: { gain: number; maxSpin: number; maxSpinAccel: number },
        deltaT: number,
    ): void {
        const body = rigid.body;
        const com = body.worldCom();
        _arm.set(point.x - com.x, point.y - com.y, point.z - com.z);
        const v = body.linvel();
        const w = body.angvel();
        _spin.set(w.x, w.y, w.z);

        // Spin first: the turn that takes the body's orientation to the wanted one, the short way round
        const q = body.rotation();
        _turn.set(q.x, q.y, q.z, q.w).invert().premultiply(turnTo);
        if (_turn.w < 0) _turn.set(-_turn.x, -_turn.y, -_turn.z, -_turn.w);
        const sine = Math.hypot(_turn.x, _turn.y, _turn.z);
        _wanted.set(0, 0, 0);
        if (sine > 1e-6) {
            const angle = 2 * Math.atan2(sine, _turn.w);
            _wanted.set(_turn.x, _turn.y, _turn.z).multiplyScalar((angle * turn.gain) / sine);
            if (_wanted.length() > turn.maxSpin) _wanted.setLength(turn.maxSpin);
        }
        _step.copy(_wanted).sub(_spin);
        const spinLimit = turn.maxSpinAccel * deltaT;
        if (_step.length() > spinLimit) _step.setLength(spinLimit);
        _newSpin.copy(_spin).add(_step);

        // Then the point: where it is going now, where it should be going, and how far it may change
        _before.set(v.x, v.y, v.z).add(_cross.copy(_spin).cross(_arm));
        _offset.copy(target).sub(point).multiplyScalar(drive.gain);
        if (_offset.length() > drive.maxSpeed) _offset.setLength(drive.maxSpeed);
        _step.copy(_offset).sub(_before);
        const limit = drive.maxAccel * deltaT;
        if (_step.length() > limit) _step.setLength(limit);
        _before.add(_step);
        // The body's own velocity that gives the point that velocity under the new spin
        _before.sub(_cross.copy(_newSpin).cross(_arm));

        body.setLinvel(_before, true);
        body.setAngvel(_newSpin, true);
        rigid.wakeUp();
    }

    /** The descriptor of a joint of `kind` through `anchor` along `axis`, both in the frame the two bodies share. */
    private jointData(kind: JointKind, anchor: Vector3, axis: Vector3): RAPIER.JointData {
        switch (kind) {
            case "revolute":
                return RAPIER.JointData.revolute(anchor, anchor, axis);
            case "prismatic":
                return RAPIER.JointData.prismatic(anchor, anchor, axis);
            case "spherical":
                return RAPIER.JointData.spherical(anchor, anchor);
            case "cylindrical":
                // Free along and around the axis, locked in the other four degrees of freedom
                return RAPIER.JointData.generic(
                    anchor,
                    anchor,
                    axis,
                    RAPIER.JointAxesMask.LinY | RAPIER.JointAxesMask.LinZ | RAPIER.JointAxesMask.AngY | RAPIER.JointAxesMask.AngZ,
                );
            case "fixed":
                return RAPIER.JointData.fixed(anchor, IDENTITY_ROTATION, anchor, IDENTITY_ROTATION);
        }
    }

    /**
     * Joins two bodies with a Rapier *impulse* joint of the given kind, through a point and (for
     * the kinds that have one) along an axis, both given in the *local frame shared by the two
     * bodies*. Only valid when the two bodies' frames are aligned, which is how an articulation
     * makes them. Contacts between the two stay on: the pairs that overlap by construction are the
     * pair filter's business (ignorePair), so a hinged panel still stops against the body it hangs
     * from.
     *
     * Impulse joints are soft constraints: the solver pulls the two anchors together over its
     * iterations and a hard enough drive leaves them apart. An articulation uses them only for
     * the links that close a loop in the section graph, which multibody joints cannot express.
     */
    public createJoint(
        a: Rigid,
        b: Rigid,
        kind: JointKind,
        anchor: Vector3,
        axis: Vector3,
    ): RAPIER.ImpulseJoint {
        const joint = this.world.createImpulseJoint(this.jointData(kind, anchor, axis), a.body, b.body, true);
        joint.setContactsEnabled(true);
        return joint;
    }

    /**
     * Joins `child` to `parent` with a Rapier *multibody* joint (reduced coordinates), under the
     * same conventions as createJoint.
     *
     * A multibody joint is not a constraint the solver satisfies approximately: the child's pose
     * is *parameterised* by the joint's free coordinates, so the anchors cannot come apart
     * however hard the part is pulled (measured: 0.00000 tiles of separation under an impulse
     * that makes the impulse joint stretch by 0.008). The price is the shape of the thing. The
     * bodies must form a forest with no loops (a loop makes Rapier panic inside WebAssembly, which
     * poisons the whole module, so callers must only pass tree edges: parent nearer the root, each
     * body the child of one joint at most, parents joined before their children), and a link's
     * velocity is the joint's, so impulses and setLinvel on a link are discarded; only forces and
     * torques act on it (see driveTowards). A fixed parent is a valid root (the part hanging from
     * a frozen assembly).
     *
     * rapier 0.21's multibody revolute joint has no limits and no motor in its JavaScript API
     * (JointData's `limits` is honoured for prismatic joints only, and the multibody set exposes
     * neither setLimits nor configureMotor), so those are done with torques: see physics/JointLimits.
     */
    public createMultibodyJoint(
        parent: Rigid,
        child: Rigid,
        kind: JointKind,
        anchor: Vector3,
        axis: Vector3,
    ): RAPIER.MultibodyJoint {
        const joint = this.world.createMultibodyJoint(this.jointData(kind, anchor, axis), parent.body, child.body, true);
        joint.setContactsEnabled(true);
        return joint;
    }

    public removeJoint(joint: RAPIER.ImpulseJoint | RAPIER.MultibodyJoint): void {
        if (joint instanceof RAPIER.MultibodyJoint) this.world.removeMultibodyJoint(joint, true);
        else this.world.removeImpulseJoint(joint, true);
    }

    // ---- Pair filter ---------------------------------------------------------------------

    /** Collider handle -> the handles it must not touch. Empty outside a grab. */
    private readonly _ignored = new Map<number, Set<number>>();

    private readonly _events = new RAPIER.EventQueue(false);

    private readonly _hooks: RAPIER.PhysicsHooks = {
        filterContactPair: (c1, c2) => {
            // null drops the pair: no contact, no impulse. Anything not listed collides normally.
            if (this._ignored.get(c1)?.has(c2)) return null;
            return RAPIER.SolverFlags.COMPUTE_IMPULSE;
        },
        filterIntersectionPair: () => true,
    };

    /**
     * Makes two colliders pass through each other until clearIgnoredPairs. Only effective if one of
     * them was made with `hooks` (attachBox). For pieces that overlap by construction and must
     * not fight the joints that hold them.
     */
    public ignorePair(a: RAPIER.Collider, b: RAPIER.Collider): void {
        let sa = this._ignored.get(a.handle);
        if (!sa) this._ignored.set(a.handle, (sa = new Set()));
        sa.add(b.handle);
        let sb = this._ignored.get(b.handle);
        if (!sb) this._ignored.set(b.handle, (sb = new Set()));
        sb.add(a.handle);
    }

    /** Undoes ignorePair for one pair. */
    public allowPair(a: RAPIER.Collider, b: RAPIER.Collider): void {
        this._ignored.get(a.handle)?.delete(b.handle);
        this._ignored.get(b.handle)?.delete(a.handle);
    }

    /** Forgets every ignored pair (a grab ended). The flagged colliders are gone by then. */
    public clearIgnoredPairs(): void {
        this._ignored.clear();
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
    public reportLooseBricks(count: number): void {
        this._loose = count;
    }

    public get looseBricks(): number {
        return this._loose;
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
        this.applyDrives(PHYSICS_STEP);
        const filtering = this._ignored.size > 0;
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
            // rapier 0.21 hands the hooks to the engine only through its event-queue variant of
            // step, so a queue (which stays empty: no collider asks for events) is passed with
            // them. Only while a grab has pairs to ignore: elsewhere both stay off.
            filtering ? this._events : undefined,
            filtering ? this._hooks : undefined,
        );

        // The step just dropped every pair the bodies frozen since the last one were holding (see
        // freeze()), so they can come back as the immovable things they now are
        if (this._sidelined.length > 0) {
            for (const rigid of this._sidelined) {
                // Thawed or removed while it sat out: a thawed body is already back, and a removed
                // one is gone with its collider. Identity rather than the handle alone, because
                // Rapier reuses handles.
                if (this._rigids.get(rigid.handle) === rigid) rigid.rejoin();
            }
            this._sidelined.length = 0;
        }
    }

    /**
     * Freezes a body solid (see Rigid.freeze), and clears out the contacts it made while moving.
     *
     * Rapier never pairs two fixed colliders — but it decides that only when a pair is *created*.
     * A piece that lands on a pile forms pairs with every neighbour while it is still dynamic, and
     * those pairs outlive the freeze: nothing in them is ever solved again, yet the narrow phase
     * walks every one of them on every step, for as long as the pile lies there. The body also
     * keeps a slot in Rapier's per-step bookkeeping from its dynamic days. Measured on a settled
     * 2500-brick pile: 3.45 ms a frame with a plain type change, 0.42 ms with the body switched
     * off for exactly one step, which makes Rapier let go of both. Switched back on, it is paired
     * afresh, and as a fixed body it now pairs only with things that move.
     *
     * A piece resting on this one goes without its support for that one step, which at rest is a
     * fall of a few millimetres the contact skin absorbs. Always freeze through here, never through
     * Rigid.freeze directly.
     */
    public freeze(rigid: Rigid, sitOut = true): void {
        if (rigid.frozen || !rigid.isDynamic) return;
        rigid.freeze();
        // Not for a body about to be the root of multibody joints: it is held for as long as it is
        // frozen, so the pairs it holds are not a cost worth the joints' trouble with a disabled root
        if (sitOut) {
            rigid.sitOut();
            this._sidelined.push(rigid);
        }
        this._movers.delete(rigid);
    }

    /**
     * Hands a frozen body back to the simulation, awake and still. Safe at any point in its
     * one-step sit-out: it is switched back on first, so it never steps disabled and dynamic.
     */
    public unfreeze(rigid: Rigid): void {
        if (!rigid.frozen) return;
        rigid.rejoin();
        rigid.unfreeze();
        this._movers.add(rigid);
    }

    /**
     * Spends solver passes where they are worth something.
     *
     * A world holding one settled heap and a world holding a tower that has just come apart are the
     * same world as far as the solver's *settings* are concerned, and wildly different as far as its
     * bill is concerned: the cost of a pass is per contact being solved, and a blast makes hundreds
     * of them at once out of the most expensive contact there is (box on box, see prefabs/brick.ts).
     *
     * Rubble in flight is also the one thing in the world that does not need the passes. So they are
     * spent against how much is loose: full accuracy for the pile settling at the end, when it is
     * cheap and visible, and a single pass at the peak of a blast, when it is dear and nobody can
     * tell. Ramped rather than switched, so there is no threshold for the eye to find.
     */
    private tuneSolver(): void {
        const busyness = Math.min(1, this._loose / PHYSICS_BUSY_BRICKS);
        let wanted = Math.round(
            PHYSICS_SOLVER_ITERATIONS
                + (PHYSICS_SOLVER_ITERATIONS_BUSY - PHYSICS_SOLVER_ITERATIONS) * busyness,
        );
        // A grab in progress (it is what holds pairs to ignore): its joints need the stiffness
        if (this._ignored.size > 0) wanted = Math.max(wanted, ARTICULATION_SOLVER_ITERATIONS);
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

        return this._time - support.lastSeen <= PLAYER_SUPPORT_GRACE;
    }

    /** Starts answering isSupported() for this body, looking `probe` units below its middle. */
    public trackSupport(rigid: Rigid, probe: number): void {
        this._support.set(rigid.handle, { probe, lastSeen: -Infinity });
    }

    /**
     * Looks for a load-bearing contact with fixed scenery or a frozen brick. The manifold also
     * covers edge and corner contacts a center ray can miss. A nearby moving brick or a wall
     * beside the brick cannot hide actual footing beneath it.
     */
    public hasSettledSupport(rigid: Rigid, colliders?: Iterable<RAPIER.Collider>): boolean {
        this._footing = rigid;
        this._footed = false;
        if (colliders) {
            // An assembly: only the colliders it could be resting on, as chosen by the caller
            for (const collider of colliders) {
                this._probing = collider;
                this.world.contactPairsWith(collider, this._onNeighbour);
                if (this._footed) break;
            }
        } else if (rigid.collider) {
            this._probing = rigid.collider;
            this.world.contactPairsWith(rigid.collider, this._onNeighbour);
        }
        this._footing = null;
        this._probing = null;
        return this._footed;
    }

    // Rapier takes callbacks, and a closure per call would be one allocation per asking piece per
    // frame, so these are built once and talk to hasSettledSupport through the fields above.
    private readonly _onNeighbour = (other: RAPIER.Collider): void => {
        const rigid = this._footing;
        const probing = this._probing;
        if (!rigid || !probing || this._footed || other.parent()?.isDynamic()) return;
        this.world.contactPair(probing, other, this._onManifold);
    };

    private readonly _onManifold = (manifold: RAPIER.TempContactManifold, flipped: boolean): void => {
        if (this._footed) return;
        const normal = manifold.normal();
        const upward = flipped ? normal.z : -normal.z;
        if (upward < FREEZE_SUPPORT_NORMAL) return;
        for (let i = 0; i < manifold.numSolverContacts(); i++) {
            if (manifold.solverContactDist(i) <= FREEZE_CONTACT_GAP) {
                this._footed = true;
                return;
            }
        }
    };

    // ---- Questions -----------------------------------------------------------------------

    /**
     * The first thing hit by a ray from `from` along `direction` (any length), at most
     * `maxDistance` away. `mask` selects query groups, and `include` can filter colliders (and
     * the entity that owns them) without changing which bodies collide in the simulation.
     */
    public raycast(
        from: Vector3,
        direction: Vector3,
        maxDistance: number,
        mask = WEAPON_MASK,
        include?: (collider: number, entity: EntityId | undefined) => boolean,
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
            undefined,
            undefined,
            include && ((collider) => {
                const owner = collider.parent();
                const entity = owner ? this._rigids.get(owner.handle)?.entity : undefined;
                return include(collider.handle, entity);
            }),
        );

        if (!found) return null;

        const distance = found.timeOfImpact;
        const owner = found.collider.parent();
        return {
            entity: owner ? this._rigids.get(owner.handle)?.entity : undefined,
            collider: found.collider.handle,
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
        if (!rigid.isDynamic || rigid.held) return;

        _offset.copy(direction);
        if (_offset.lengthSq() === 0) return;

        this.thaw(rigid);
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
    public explode(
        center: Vector3,
        radius: number,
        strength: number,
        queueFrozenPush: (rigid: Rigid, impulse: Vector3) => void,
    ): void {
        // Walks the bodies this class knows about rather than asking Rapier to walk its own, and
        // tests what a body *is* before asking where it is. (isDynamic is a body's nature, so
        // frozen rubble passes — it is exactly the thing a blast must reach.) Where it is comes
        // from the pose snapshot, not from WebAssembly: a frozen piece's snapshot is pinned to its
        // resting pose, and a moving one is at most a step stale, which a fuzzy blast cannot tell.
        // The distance is kept rather than worked out again below, for the same reason.
        //
        // What a blast does to scenery that has no body at all is decided elsewhere, by the box
        // query that finds what to break (see physics/AreaQuery.ts).
        const caught = this._caught;
        caught.length = 0;
        for (const rigid of this._rigids.values()) {
            // A structure is broken by a blast, not thrown by it (and the one in somebody's hand
            // is theirs to move)
            if (!rigid.isDynamic || rigid.held || rigid.boundRadius > PHYSICS_PUSH_MAX_BOUND) continue;
            const distance = rigid.current.position.distanceTo(center);
            if (distance < radius) caught.push({ rigid, distance });
        }

        for (const { rigid, distance } of caught) {
            if (distance < 1e-6) _offset.set(0, 0, 1);
            else _offset.copy(rigid.current.position).sub(center).divideScalar(distance);
            _offset.z += 0.5;

            const impulse = strength * (1 - distance / radius);
            _offset.normalize();
            // Already-moving bodies can react now. Thawing a fixed pile adds new solver work.
            if (rigid.frozen) queueFrozenPush(rigid, _offset.multiplyScalar(impulse));
            else this.kick(rigid, _offset, impulse);
        }
        caught.length = 0;
    }

    /** Scratch list for explode(), so a blast does not allocate one entry per body it catches. */
    private readonly _caught: { rigid: Rigid; distance: number }[] = [];

    /**
     * Brings a frozen body back to life if it is one, and tells FreezeSystem it happened — a shot
     * or blast thaws bodies behind the system's back (see drainLoosened).
     */
    public thaw(rigid: Rigid): void {
        if (!rigid.frozen || rigid.held) return;
        this.unfreeze(rigid);
        this._loosened.push(rigid);
    }

    /**
     * Wakes a body and sends it off along `unit` with the given impulse, capped.
     *
     * The cap keeps light bricks on the map. `unit` is scaled in place, so the caller must pass a
     * scratch vector.
     */
    private kick(rigid: Rigid, unit: Vector3, impulse: number): void {
        unit.multiplyScalar(Math.min(impulse, PHYSICS_MAX_IMPULSE_SPEED * rigid.mass));
        rigid.wakeUp();
        rigid.body.applyImpulse(unit, true);
    }
}

/** Scratch for driveTowards. */
const _drive = new Vector3();
const _arm = new Vector3();
const _spin = new Vector3();
const _newSpin = new Vector3();
const _wanted = new Vector3();
const _step = new Vector3();
const _before = new Vector3();
const _cross = new Vector3();
const _turn = new Quaternion();
const _wanted4 = new Quaternion();
// Scratch for pullAt / applyGrabs
const _grabArm = new Vector3();
const _grabPoint = new Vector3();
const _grabWant = new Vector3();
const _grabAccel = new Vector3();
const _grabAxis = new Vector3();
const _grabCom = new Vector3();
const _grabWeight = new Vector3();
const _grabForce = new Vector3();
const _grabQuat = new Quaternion();

/** No turn, for joints whose two sides are not turned relative to each other. */
const _levAxis = new Vector3();
const _levPivot = new Vector3();
const _levArm = new Vector3();
const _cylTurn = new Quaternion();
const _cylY = new Vector3(0, 1, 0);
const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 };

/** The ways two bricks can be joined, as the asset names them. `fixed` is a rigid weld. */
export type JointKind = "fixed" | "revolute" | "cylindrical" | "prismatic" | "spherical";

/** A body with no shape yet, for assemblies; see PhysicsWorld.createBody. */
export type CompoundSpec = {
    position: Vector3;
    quaternion: Quaternion;
    velocity?: Vector3;
    angularVelocity?: Vector3;
    linearDamping?: number;
    angularDamping?: number;
    gravityScale?: number;
    softCcd?: number;
    /** Full continuous collision detection: for the few bodies that are driven by hand. */
    ccd?: boolean;
};

/** One brick-shaped collider of an assembly, posed relative to the body. */
export type BoxSpec = {
    half: Vector3;
    position: Vector3;
    quaternion: Quaternion;
    mass: number;
    skin: number;
    surface: Surface;
    membership: number;
    filter: number;
    /** Ask the pair filter (ignorePair) about every contact this collider makes. */
    hooks?: boolean;
};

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
