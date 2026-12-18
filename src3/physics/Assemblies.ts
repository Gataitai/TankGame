import * as RAPIER from "@dimforge/rapier3d-compat";
import { Box3, Matrix4, Quaternion, Vector3, type Mesh } from "three";
import type Ecs from "@3/ecs/Ecs";
import type { EntityId } from "@3/ecs/Ecs";
import { AssemblyRef, BrickRef, Loose, Resting } from "@3/components/Gameplay";
import { PhysicsBody, Transform } from "@3/components/Spatial";
import type { BrickSpec } from "@3/loaders/Ldraw";
import {
    ALL_GROUPS,
    CollisionGroups,
    interactionGroups,
    PROJECTILE_MASK,
    WEAPON_MASK,
    type JointKind,
    type RayHit,
} from "@3/physics/PhysicsWorld";
import type PhysicsWorld from "@3/physics/PhysicsWorld";
import { Hinge } from "@3/physics/JointLimits";
import { GearTrain, newDof, newGearEnd, type Dof, type GearCoupling, type GearEnd } from "@3/physics/Gears";
import type { Rigid } from "@3/physics/Rigid";
import { makeLoop, type TreadAsset, type TreadLoop } from "@3/systems/TreadSystem";
import { spawnBrick } from "@3/prefabs/brick";
import type { BatchHandle } from "@3/render/StaticBatch";
import {
    ARTICULATION_DAMPING,
    ASSEMBLY_DEBRIS_MAX_BRICKS,
    ASSEMBLY_FRESH_MAX_BRICKS,
    FRACTURE_COLLIDER_BUDGET,
    ASSEMBLY_SOFT_CCD_REACH,
    BRICK_BOX_FIT,
    BRICK_CONTACT_SKIN,
    BRICK_CONTACT_SKIN_FIT,
    BRICK_DAMPING,
    BRICK_DENSITY,
    BRICK_MIN_HALF_EXTENT,
    BRICK_MIN_MASS,
    BRICK_SOFT_CCD_REACH,
    BREAK_FRESH_GRACE,
    ARTICULATION_PAIR_MARGIN,
    BALL_DAMPING,
    BALL_DEFAULT_CONE,
    BALL_LIMIT_FREQUENCY,
    BALL_MAX_ACCEL,
    BALL_STICTION,
    PHYSICS_STEP,
    ROPE_DAMPING,
    ROPE_LIMIT_FREQUENCY,
    ROPE_MAX_ACCEL,
    ROPE_MAX_BEND,
    ROPE_MAX_LIVE_SEGMENTS,
    ROPE_MIN_MASS,
    ROPE_STIFF_DAMPING_RATIO,
    ROPE_STIFF_FREQUENCY,
    FREEZE_SUPPORT_BAND,
    LDRAW_SCALE,
    MAGNET_ATTRACT_ACCEL,
    MAGNET_ATTRACT_DISTANCE,
    MAGNET_BREAK_ACCEL,
    MAGNET_GRACE_STEPS,
    MAGNET_PASS_MARGIN,
    MAGNET_REST_STEPS,
    MAGNET_FREQUENCY,
    MAGNET_SNAP_ANGLE,
    MAGNET_SNAP_DISTANCE,
    MECHANISM_MAX_SECTIONS,
    MECHANISM_SLIDE_PAIR_MARGIN,
    GRAB_DANGLE_MAX_PART_RATIO,
    GRAB_DANGLE_MAX_PARTS,
    GRAB_DANGLE_MAX_TOTAL_RATIO,
    GRAB_DANGLE_MIN_MASS,
    MECHANISM_ESCAPE,
    MECHANISM_MAX_SPEED,
    MECHANISM_MAX_SPIN,
    MECHANISM_MIN_MASS,
    MECHANISM_STEERING_MIN_MASS,
    SPIN_GAIN,
    SPIN_MAX_ACCEL,
    SPIN_MAX_RATE,
    CLOSURE_FREQUENCY,
    CLOSURE_STIFF_FREQUENCY,
    CLOSURE_MAX_ACCEL,
    MECHANISM_RACK_TRAVEL,
    WHEEL_FRICTION,
} from "@3/config";

// Targets for Rapier's getters, one per call site so no two live results ever share one: without a
// target each call allocates a fresh object (see Rigid.position).
const _rs1 = { x: 0, y: 0, z: 0 };
const _rs2 = { x: 0, y: 0, z: 0 };
const _rs3 = { x: 0, y: 0, z: 0 };
const _rs4 = { x: 0, y: 0, z: 0 };
const _rs5 = { x: 0, y: 0, z: 0 };
const _rs6 = { x: 0, y: 0, z: 0 };
const _rs7 = { x: 0, y: 0, z: 0 };
const _rs8 = { x: 0, y: 0, z: 0 };
const _rs9 = { x: 0, y: 0, z: 0 };
const _rs10 = { x: 0, y: 0, z: 0 };
const _rs11 = { x: 0, y: 0, z: 0 };
const _rs12 = { x: 0, y: 0, z: 0 };
const _rs13 = { x: 0, y: 0, z: 0 };
const _rs14 = { x: 0, y: 0, z: 0 };
const _rs15 = { x: 0, y: 0, z: 0 };
const _rs16 = { x: 0, y: 0, z: 0 };
const _rs17 = { x: 0, y: 0, z: 0 };
const _rs18 = { x: 0, y: 0, z: 0 };
const _rs19 = { x: 0, y: 0, z: 0 };
const _rs20 = { x: 0, y: 0, z: 0 };
const _rs21 = { x: 0, y: 0, z: 0 };
const _rs22 = { x: 0, y: 0, z: 0 };
const _rs23 = { x: 0, y: 0, z: 0 };

/*
 * ASSEMBLIES — the model as rigid bodies.
 *
 * The Falcon is 5364 bricks that were built to be held together, and this is where that is true in
 * the simulation. The asset `assets/models/<id>/connections.json` says which bricks are joined to which
 * and how. From it:
 *
 *   Brick     one LDraw part instance. Has an entity (its drawing: a batch slot), a collider shape
 *             (a box, fitted inside the part's bounds) and a pose *relative to the body it is on*.
 *   Link      one connection between two bricks: `fixed` (studs, axles in axle holes: a weld) or
 *             movable (revolute / cylindrical / prismatic / spherical), with an anchor and axis
 *             stored in each brick's own frame so they stay true wherever the brick goes.
 *   Assembly  a connected component of bricks over ALL links, simulated as ONE dynamic Rapier body
 *             with one cuboid collider per brick. Movable joints are locked, because nothing in
 *             the body can move relative to anything else: a ship that falls, lands and freezes
 *             does so as one object, hinges and all. Has an entity that carries the body, a
 *             Transform that is its pose, and the rest bookkeeping FreezeSystem works on.
 *   Section   a connected component of an assembly's bricks over `fixed` links only: what could
 *             be picked up as one piece in real life. A *section graph* has the sections as
 *             nodes and the movable links between them as edges (see sectionGraph).
 *
 * BREAKING. BreakSystem releases bricks (release()): the brick's collider leaves its assembly's
 * body and the brick becomes an assembly of its own, flying. Once per frame, after all of that
 * frame's releases, commit() looks at every assembly that lost a brick and splits it into the pieces
 * that are still connected: the largest keeps the body, each other piece gets a new one at the
 * same pose, moving the way that part of the old body was moving. An assembly that loses a brick
 * is thawed, so a ship that lost its legs falls.
 *
 * Pieces that have just been split apart must not fly apart on their own account: the boxes of
 * one assembly overlap freely, and when they become separate bodies those overlaps become
 * contacts. A new piece therefore lives in the `fresh` collision group for BREAK_FRESH_GRACE
 * seconds, touching only the ground, the player and loose debris.
 *
 * QUERIES. Bricks move now, so nothing is looked up by a box kept up to date by hand: a ray or a
 * blast asks the simulation, and a collider handle says which brick it was (brickOfCollider).
 *
 * ---- API FOR THE HAND AND THE GRAVITY GUN (Phase C) --------------------------------------------------------
 *
 *   brickOfCollider(handle)             RayHit.collider -> Brick. brick.assembly is the Assembly it
 *                                       is on right now; brick.link gives its Links.
 *   castRay(from, dir, max, mask?)      physics raycast that knows about bricks about to be released.
 *   sectionGraph(assembly)              SectionGraph: sections (by size, biggest first), the movable
 *                                       joints between them with anchor and axis in brick frames,
 *                                       the root (the heaviest section), and a BFS spanning tree
 *                                       (parent / children / depth) from it. Cached; rebuilt after
 *                                       the assembly changes. graph.sectionOf.get(brick) says which.
 *   pathTo(graph, section)              Sections from the root to `section`, inclusive.
 *   planArticulation(graph, section)    For a grab of a hanging section: { groups, target, gears }.
 *                                       One group of sections per step of the path below the root
 *                                       (and of the path to every gear that has to turn with the
 *                                       grab). Group i is path[i] plus everything hanging off it
 *                                       that is not on a path beyond. articulationGroups() is its
 *                                       groups alone.
 *   articulate(graph, groups, gears)    Splits the groups off the assembly into their own dynamic
 *                                       bodies (gravity scale 0, held), joined along the section
 *                                       graph's spanning tree by Rapier MULTIBODY joints of the
 *                                       links' kinds (reduced coordinates: they cannot be pulled
 *                                       apart; PhysicsWorld.createMultibodyJoint says what that
 *                                       costs), while the assembly's own body, now only the root
 *                                       side, is held fixed and is the multibody's root. Links that
 *                                       close a loop get impulse joints. Revolute joints are
 *                                       limited by the link's `limits` (physics/JointLimits.ts) and
 *                                       the gears of the plan are coupled (physics/Gears.ts), both
 *                                       by torques applied before every step. Returns an
 *                                       Articulation: { root, bodies, joints, gears }. The bodies are
 *                                       Assemblies too: drive them with driveTowards (a force).
 *   consolidate(articulation, settle)   Merges the bodies back into the root assembly at the poses
 *                                       they have now (only the moved bricks' colliders are
 *                                       recreated), removes the joints (each link remembers the
 *                                       angle it was left at), and then freezes the result in place
 *                                       ("freeze") or lets it fall ("thaw").
 *   hold(assembly) / unhold(assembly, settle)
 *                                       Free grab: take an assembly out of the rules (thawed, gravity 0,
 *                                       never frozen or pushed), and put it down again, frozen
 *                                       where it is or falling.
 *   setGravityScale(assembly, s)        0 for none, 1 for all.
 *   driveTowards(assembly, point, target, gain, maxSpeed, maxAccel, dt)
 *                                       Velocity drive of a point of the body (PhysicsWorld.driveTowards).
 *   setVelocity(assembly, v, w?)        Direct velocity.
 *   freezeInPlace(assembly)             Frozen where it is, at once, without footing.
 *   isBreakable(brick)                  Whether a shot or blast would break it off.
 *   brickWorld(brick, pos, quat)        A brick's world pose, from its assembly's body.
 *
 * MECHANISMS. planArticulation follows gear and rack meshes from the grab in both directions (a
 * partner on the grab's own path is coupled too), splits off every section a mesh reaches (and the
 * movable joints behind driven sections: a rack's steering arms), and physics/Gears.ts couples
 * them symmetrically as constraints (never joints), relative to the carrier the gears are
 * mounted on, so a differential works. Prismatic links are multibody sliders limited by their
 * data (physics/JointLimits.ts, linear Hinge). planDangle splits every movable section of a
 * set held on the gravity gun's stick off the held body, which stays free (articulate(...,
 * rootFree)), so doors and flaps swing under gravity and the set rolls on its tyres (cylinder
 * colliders: Brick.wheel) and turns what the wheels drive. Magnet pairs are not
 * links: two bodies held by a spring until pulled apart, snapping back when brought together
 * (updateMagnets). Gears and racks the data leaves welded get a revolute / prismatic link
 * synthesized at build (synthesizeGearHinges, synthesizeSlide).
 *
 * ROPES. Chains, strings and hoses come from the tool as a few `rope` links (ball joints) between segments of welded pieces
 * (src3/tools/ropes.mjs). planDangle puts every rope within ROPE_MAX_LIVE_SEGMENTS live (whole ropes, shortest first),
 * planArticulation the whole rope a grabbed segment belongs to (addRope); articulate gives them mode "rope" (collides with
 * the ground, player and debris only), gravity, a floor mass of ROPE_MIN_MASS, and a RopeState on the joint, which steerRope turns
 * into damping (limp) or a spring back to the picked-up bend (stiff) as torques before every step. Measured on the Volcano set
 * (headless bench, gravity gun): 7 live segments 2.0 ms per physics step, a hand-held 7-segment hose 0.7 ms, 38 segments 31 ms
 * (multibody cost is quadratic in the links hanging from one body); soft impulse joints were linear and blew up. A set with no
 * rope joints never looks for ropes, and an idle or frozen rope has no joints at all, so costs nothing.
 *
 * Releasing a brick of an articulated assembly consolidates the articulation first (so no joint is
 * left dangling) and calls `onEnd` on it. Phase C hooks that to end its grab.
 */

// ---- Types --------------------------------------------------------------------------------

/** A pose: where a body is and how it is turned. */
type Pose = { position: Vector3; quaternion: Quaternion };

/** The geometry of a movable link, in the frame of each of its two bricks. */
export type LinkFrames = {
    anchorA: Vector3;
    axisA: Vector3;
    anchorB: Vector3;
    axisB: Vector3;
};

/** One connection between two bricks. */
export type Link = {
    a: Brick;
    b: Brick;
    kind: JointKind;
    source: string;
    /** Null for `fixed` links, whose geometry nothing needs. */
    frames: LinkFrames | null;
    /**
     * Optional limits on a revolute link, radians: how far the section holding `b` may be turned
     * relative to the section holding `a`, right-handed about the link's axis, with the model as
     * built at zero. Null for no limits. Angles do not depend on the frame, so they are carried
     * over from the asset as they are.
     */
    limits: [number, number] | null;
    /** Where the link has been left, radians, in the same sense as `limits`. Zero as built. */
    angle: number;
    slideLimits?: [number, number];
    travel?: number;
    loose?: boolean;
    /** A `rope` link of a tube or hose: springs back to the bend it had when picked up (see steerRope). Chains and strings are limp. */
    stiff?: boolean;
    /**
     * A `spherical` link's cone: the half-angle, radians, the stem (frames.axisA in a's brick frame, frames.axisB in
     * b's) may tilt from where the model as built has it. Twist about the stem is free. Undefined on every other kind.
     */
    cone?: number;
};

/**
 * Two gears that mesh: the asset's `gears` entry with its instances turned into bricks and its
 * axles into each brick's own frame. A turn of `a` about `axisA` makes `b` turn `ratio` times as far
 * about `axisB` (ω_b · axisB = ratio · ω_a · axisA).
 */
export type Gear = {
    a: Brick;
    b: Brick;
    /** b's rate per a's: rad/rad, or for a rack (`rack`) tiles of slide along axisB per radian of a. */
    ratio: number;
    axisA: Vector3;
    axisB: Vector3;
    /** b is a rack sliding along axisB, a is its pinion. */
    rack: boolean;
    /** a drives b and b cannot back-drive a: a worm. */
    oneWay: boolean;
};

/** A magnet pair: two bricks of different bodies held together by attraction until pulled apart (see Assemblies.updateMagnets). */
export type MagnetPair = {
    a: Brick;
    b: Brick;
    /** The contact point in each brick's frame. */
    anchorA: Vector3;
    anchorB: Vector3;
    /** b's orientation in a's frame as built: what the pair returns to. */
    rest: Quaternion;
    joined: boolean;
    /** Set once both halves have been at rest together: until then the model is still landing from its spawn, and a landing is not a pull. */
    armed: boolean;
    /** Steps the joined halves have been nearly still together; a long enough rest freezes them where they are. */
    still: number;
    /** The collider pairs (the two halves' interlocking boxes) told to pass through each other while joined and for a moment after. */
    passing: { pairs: [RAPIER.Collider, RAPIER.Collider][]; a: Assembly; b: Assembly; release: number } | null;
};

/** A tyre or rim: its collider is a cylinder (see WHEEL_FRICTION). */
export type WheelShape = { axis: Vector3; centre: Vector3; radius: number; halfWidth: number };

/** A gear coupling to set up for a grab, from the driving brick to the driven one (see planArticulation). */
export type GearLink = {
    a: Brick;
    b: Brick;
    /** Rate of `b` per rate of `a` (see Gear.ratio); the mesh is symmetric, either may be the one driven. */
    ratio: number;
    axisA: Vector3;
    axisB: Vector3;
    rack: boolean;
    oneWay: boolean;
};

/** What articulating a grab of a section involves: the groups to split off and the gears to couple. */
export type ArticulationPlan = {
    groups: Section[][];
    /** The section the hand is on, after climbing past welded sections. The root for a free grab. */
    target: Section;
    gears: GearLink[];
};

/** One part of the model: drawn by its entity, simulated as part of its assembly. */
export class Brick {
    /** The assembly this brick is on now. Changes when it is released or its assembly splits. */
    public assembly!: Assembly;
    /** Pose relative to the assembly's body (its origin and orientation). */
    public readonly local: Pose = { position: new Vector3(), quaternion: new Quaternion() };
    /** `local` with the part's scale, as a matrix, for the batch. Kept in step by Assemblies. */
    public readonly matrix = new Matrix4();
    /** The links to and from this brick; the same list for the brick's whole life. */
    public readonly links: Link[] = [];
    /** The gear meshes this brick is one end of; empty for most bricks. */
    public readonly gears: Gear[] = [];
    /** Grabbing the cross of a supported universal joint turns its shaft. */
    public shaft: Brick | null = null;
    /** Set for a tyre or rim: the cylinder its collider is. */
    public wheel: WheelShape | null = null;
    /** For a tyre: the rim it is on, when the data names one. */
    public hub: Brick | null = null;
    /** True for a brick of a magnet pair: its collider asks the pair filter (the halves pass through each other while joined). */
    public magnet = false;
    /** True from the moment BreakSystem queues it to release it. */
    public queued = false;
    /** Scratch for a walk over bricks: equals the walk's stamp once visited, so no Set is needed (see components). */
    public mark = 0;
    /** Scratch for a system that numbers an assembly's bricks for a pass over them (ImpactSystem); meaningless between passes. */
    public slot = 0;
    /** @internal The live collider, or null while the brick is being moved between bodies. */
    public collider: RAPIER.Collider | null = null;

    constructor(
        public readonly entity: EntityId,
        /** Index into the asset's `instances`, or -1 if the brick matched none. */
        public readonly instance: number,
        public readonly mesh: Mesh,
        /** Null for a mesh the batch refused: it draws itself, and is moved through its mesh. */
        public readonly handle: BatchHandle | null,
        public readonly scale: Vector3,
        /** Collider half extents: the part's bounds, fitted (BRICK_BOX_FIT). */
        public readonly half: Vector3,
        public readonly mass: number,
        public readonly skin: number,
    ) {}
}

/** Everything FreezeSystem and BatchSystem need of the thing one Rapier body is. */
export class Assembly {
    public readonly bricks = new Set<Brick>();
    /** The articulation this assembly is the root of or one of the moving bodies of, if any. */
    public articulation: Articulation | null = null;
    /** Cached section graph; null whenever the assembly has changed since it was built. */
    public graph: SectionGraph | null = null;
    /** Whether BatchSystem has written the bricks' final matrices since the body last moved. */
    public settled = false;
    /** Seconds left in the `fresh` collision group. */
    public fresh = 0;
    /** Which collision group set the colliders are in now. */
    public mode: "normal" | "fresh" | "articulated" | "geared" | "rope" = "normal";
    /** The collision group membership its colliders were last given, so a swap is only paid for when it changes. */
    public membership = 0;

    constructor(
        public readonly entity: EntityId,
        public readonly rigid: Rigid,
    ) {}

    public get size(): number {
        return this.bricks.size;
    }

    /** Held by hand (grabbed, or the fixed root of an articulation): never frozen, pushed or blasted. */
    public get held(): boolean {
        return this.rigid.held;
    }
}

// ---- Section graph ------------------------------------------------------------------------

/** A connected component of an assembly over fixed links. */
export type Section = {
    /** Index in graph.sections: 0 is the heaviest section. */
    id: number;
    bricks: Brick[];
};

/** A movable link between two different sections. */
export type JointEdge = {
    link: Link;
    /** The section of link.a, and of link.b. */
    a: Section;
    b: Section;
};

/**
 * The sections of one assembly and the movable joints between them.
 *
 * The graph can have cycles and several joints between the same two sections; `parent`/`children`
 * are the BFS spanning tree from the root (the heaviest section), which is what a grab walks.
 */
export type SectionGraph = {
    assembly: Assembly;
    /** Biggest first. */
    sections: Section[];
    sectionOf: Map<Brick, Section>;
    /** Every movable link whose ends are in different sections, parallel ones included. */
    joints: JointEdge[];
    /** The joints at each section. */
    edges: Map<Section, JointEdge[]>;
    root: Section;
    /** The BFS parent of each section and every joint to it; null for the root. */
    parent: Map<Section, { section: Section; joints: JointEdge[] } | null>;
    children: Map<Section, Section[]>;
    depth: Map<Section, number>;
    /** Movable links with both ends in one section: locked by a fixed path, not part of the graph. */
    lockedJoints: number;
};

// ---- Articulation -------------------------------------------------------------------------

/** One Rapier joint made by articulate(). */
export type ArticulationJoint = {
    link: Link;
    /** The two bodies it joins, in the link's own order: the root assembly or one of the moving ones. */
    a: Assembly;
    b: Assembly;
    /** @internal */
    joint: RAPIER.ImpulseJoint | RAPIER.MultibodyJoint;
    /** Whether it is a multibody joint (a tree edge, which cannot come apart) or an impulse joint (a loop-closing extra). */
    multibody: boolean;
    /** The angle and limits of a multibody revolute joint; null for the other kinds. */
    hinge: Hinge | null;
    /** Set on a multibody `rope` joint: what steerRope needs each step. */
    rope?: RopeState;
    /** Set on a multibody `spherical` joint: what steerBall needs each step. */
    ball?: BallState;
    /** +1 if the multibody's parent is `a` (the hinge angle is the link's), -1 if it is `b` (the angle is the link's negated). */
    sign: 1 | -1;
};

/** A rope joint's spring: anchor in the bodies' shared frame, and whether it is a stiff tube (else a limp chain). */
export type RopeState = { anchor: Vector3; stiff: boolean };

/**
 * A ball joint's state for steerBall: the anchor in the child's body frame, the stem as each body has it (in its own
 * body frame: they coincide as built and part by the bend the part was left at), and the cone's half-angle.
 */
export type BallState = { anchor: Vector3; stemParent: Vector3; stemChild: Vector3; cone: number };

/**
 * A grab in progress: part of an assembly split off into its own bodies, joined by joints.
 *
 * `root` is the original assembly, now only the bricks that did not move, held fixed. `bodies` are
 * the new assemblies, one per group given to articulate(), each held with gravity off.
 */
export type Articulation = {
    root: Assembly;
    bodies: Assembly[];
    joints: ArticulationJoint[];
    graph: SectionGraph;
    /** Loop-closing links between bodies of this grab, held together by springs (Assemblies.updateClosures). */
    closures: Link[];
    /** The gears turned in step during this grab, if any (physics/Gears.ts). */
    gears: GearTrain | null;
    /** Original brick poses and the last stable root pose, for recovery. */
    snapshot: Map<Brick, { p: Vector3; q: Quaternion }>;
    safeRoot: Pose;
    /** The hand turning one joint by angle (see spinTowards); null when it pulls a point instead. */
    spin: { hinge: Hinge; target: number; maxTorque: number } | null;
    /** Free axle motion after the hand lets go. */
    swinging?: { still: number };
    /**
     * Whether the root is carried by the gravity gun (articulate's rootFree) rather than held fixed.
     * Its own speed is then the stick's, not a sign of anything running away (see watchdog).
     */
    free: boolean;
    /** Set when consolidate has run. */
    ended: boolean;
    /** Called when something other than the owner ends it: a brick of it was shot off. */
    onEnd?: () => void;
};

// ---- The connection asset -----------------------------------------------------------------

/** The part of assets/models/<id>/connections.json the game reads. */
export type ConnectionAsset = {
    instances: { part: string; colour: number; matrix: number[] }[];
    connections: {
        a: number;
        b: number;
        kind: JointKind | "magnet";
        /** A link that closes a mechanism loop the tooling cut into a tree: never joins sections, only jointed softly during a grab. */
        closure?: boolean;
        anchor: number[];
        axis: number[];
        source: string;
        /** Optional limits: radians for a revolute link (b's turn relative to a's about `axis`), LDU for a prismatic one (b's slide along `axis`). */
        limits?: [number, number];
        slideLimits?: [number, number];
        loose?: boolean;
        /** On a `rope` link: the part is a tube or hose, not a chain or string. */
        stiff?: boolean;
        /** On a `spherical` link: the ball's centre (the `anchor` when missing), LDU in LDraw space. */
        pivot?: number[];
        /** On a `spherical` link: how far, radians, the stem (`axis`) may tilt from neutral; twist is free. */
        cone?: number;
        /** On a `spherical` link: the ball's radius, LDU, when the tool knew it. */
        radius?: number;
    }[];
    /**
     * Optional tread loops (src3/tools/treads.mjs), LDraw space and LDU: the links in order counter-clockwise about
     * `axis`, each link's arclength `s` along the closed polyline `path`, and the sprockets inside the loop.
     */
    treads?: TreadAsset[];
    /**
     * Optional meshing gears; instance indices as in `connections`, axles unit vectors in LDraw
     * space. A `rack` is a = pinion, b = rack with axisB its slide direction and ratio in LDU per
     * radian; `reversible: false` is a worm (a drives b only).
     */
    gears?: { a: number; b: number; ratio: number; axisA: number[]; axisB: number[]; type?: string; cross?: number; reversible?: boolean }[];
    /** Optional tyres and rims, in LDraw space and LDU. */
    wheels?: { instance: number; hub?: number | null; axis: number[]; radius: number; width: number; centre?: number[] }[];
};

// ---- Scratch ------------------------------------------------------------------------------

const IDENTITY_POSE: Pose = { position: new Vector3(), quaternion: new Quaternion() };
/** Stamp of the latest walk over bricks (see Brick.mark). */
let _walkStamp = 0;
const _up = new Vector3();
const _inv = new Quaternion();
const _p = new Vector3();
const _q = new Quaternion();
const _v = new Vector3();
const _w = new Vector3();
const _pose: Pose = { position: new Vector3(), quaternion: new Quaternion() };
const _ONE = new Vector3(1, 1, 1);
const _ia = new Vector3();
const _ib = new Vector3();
const _ic = new Vector3();
const _id = new Vector3();
const _wp0 = new Vector3();
const _wp1 = new Vector3();
const _wq = new Quaternion();
const _mp0 = new Vector3();
const _mp1 = new Vector3();
const _mp2 = new Vector3();
const _md = new Vector3();
const _mf = new Vector3();
const _ma = new Vector3();
const _mq1 = new Quaternion();
const _mq2 = new Quaternion();
const _mq3 = new Quaternion();
const _ballRotation = { x: 0, y: 0, z: 0, w: 1 };

/** A fracture whose pieces are still being cut loose, a few frames' worth at a time. */
type FractureJob = {
    parent: Assembly;
    /** Pieces yet to leave the parent, biggest first; `next` is the first one not yet done. */
    pieces: Brick[][];
    next: number;
    contact: Vector3;
    kick: number;
    onPiece?: (piece: Assembly) => void;
};

/** How a body was moving when something was taken out of it, so the pieces carry on the same. */
type Field = { com: Vector3; v: Vector3; w: Vector3 };

/** Velocity of a point of a rigid body described by `field`. */
function velocityAt(field: Field, point: Vector3, out: Vector3): Vector3 {
    _w.copy(point).sub(field.com);
    return out.crossVectors(field.w, _w).add(field.v);
}

/**
 * Whether the boxes of two bricks (in the one body frame) come within `gap` of each other: their
 * oriented boxes, each grown by half the gap, overlap. A sphere test first, since this runs for
 * every moving brick against every brick of the ship when a grab starts.
 */
const _d = new Vector3();
const _axes: Vector3[] = Array.from({ length: 15 }, () => new Vector3());
const _ra = [new Vector3(), new Vector3(), new Vector3()];
const _rb = [new Vector3(), new Vector3(), new Vector3()];
function bodiesCloser(a: Brick, b: Brick, gap: number): boolean {
    const reach = a.half.length() + b.half.length() + gap;
    _d.copy(b.local.position).sub(a.local.position);
    if (_d.lengthSq() > reach * reach) return false;
    const g = gap / 2;
    const ha = [a.half.x + g, a.half.y + g, a.half.z + g];
    const hb = [b.half.x + g, b.half.y + g, b.half.z + g];
    for (let i = 0; i < 3; i++) {
        _ra[i].set(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0).applyQuaternion(a.local.quaternion);
        _rb[i].set(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0).applyQuaternion(b.local.quaternion);
    }
    let n = 0;
    for (let i = 0; i < 3; i++) _axes[n++].copy(_ra[i]);
    for (let i = 0; i < 3; i++) _axes[n++].copy(_rb[i]);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) _axes[n++].crossVectors(_ra[i], _rb[j]);
    for (const axis of _axes) {
        const len = axis.length();
        if (len < 1e-6) continue; // parallel edges: the face axes already cover it
        axis.divideScalar(len);
        let pa = 0;
        let pb = 0;
        for (let i = 0; i < 3; i++) {
            pa += ha[i] * Math.abs(_ra[i].dot(axis));
            pb += hb[i] * Math.abs(_rb[i].dot(axis));
        }
        if (Math.abs(_d.dot(axis)) > pa + pb) return false;
    }
    return true;
}

/** Captured bearings turn unless a bounded axial drag was explicitly selected. */
function grabbedKind(link: Link): JointKind {
    const kind = link.kind;
    if (kind === "cylindrical") return "revolute";
    // A slider with travel limits slides (Hinge enforces them); one without would be pulled out without end
    if (kind === "prismatic") return link.limits ? "prismatic" : "fixed";
    return kind;
}

/** How far a brick's shape reaches from its centre: a wheel is a cylinder, which is smaller than the box round its part. */
function reachOf(brick: Brick): number {
    return brick.wheel ? Math.hypot(brick.wheel.radius, brick.wheel.halfWidth) + brick.wheel.centre.length() : brick.half.length();
}

/** Whether a mode is one of a body moved by a grab (weightless, held, hooked to the pair filter). */
function isMoved(mode: Assembly["mode"]): boolean {
    return mode === "articulated" || mode === "geared" || mode === "rope";
}

/** What the assemblies are filed under in each collision-group mode. */
function groupsOf(assembly: Assembly, size = assembly.size): { membership: number; filter: number } {
    switch (assembly.mode) {
        case "fresh":
            // Touches the ground, the player and debris; not structure, and not other fresh pieces
            return { membership: CollisionGroups.fresh, filter: ALL_GROUPS & ~(CollisionGroups.assembly | CollisionGroups.fresh) };
        case "rope":
            // A hose or chain segment touches the ground, the player and debris, and nothing of the model (the hull it
            // hangs from, other ropes, moving parts): its neighbours overlap it by construction, the contact count of
            // a rope would otherwise multiply the cost of its multibody, and a rope that cannot pass through the model it
            // is part of is a rope that jams in it. Measured in the header notes.
            return { membership: CollisionGroups.articulated, filter: ALL_GROUPS & ~(CollisionGroups.assembly | CollisionGroups.articulated | CollisionGroups.fresh) };
        case "geared":
            // Same as a moved part: it collides with the rest of the model. The pairs that meet at the
            // start of the grab, and everything within a gear's own radius (its box is not its
            // shape: a gear sweeps a disc), are dropped by the pair filter (PhysicsWorld.ignorePair).
        case "articulated":
            // Moved by hand: it touches everything, so a swung panel stops against the ship.
            // The pairs that overlap at the start of the grab are dropped by the pair filter
            // (PhysicsWorld.ignorePair), not by groups, so they are the only exceptions.
            return { membership: CollisionGroups.articulated, filter: ALL_GROUPS };
        default:
            return {
                membership: size <= ASSEMBLY_DEBRIS_MAX_BRICKS ? CollisionGroups.brick : CollisionGroups.assembly,
                filter: ALL_GROUPS,
            };
    }
}

export default class Assemblies {
    private readonly _byCollider = new Map<number, Brick>();
    private readonly _assemblies = new Set<Assembly>();
    private readonly _touched = new Map<Assembly, Field>();
    /** Fractures with pieces still to cut loose (see advanceFracture). */
    private readonly _fractures: FractureJob[] = [];
    private readonly _fresh = new Set<Assembly>();
    private readonly _articulations = new Set<Articulation>();
    private _queued = 0;
    /** Physics steps seen by updateMagnets, for the grace after a break. */
    private _magnetStep = 0;
    private readonly _magnetShare = new Map<Assembly, number>();
    private _ecs!: Ecs;
    /** Scratch for supportColliders, which is called by FreezeSystem with a list it does not keep. */
    private readonly _support: RAPIER.Collider[] = [];
    /** LDraw space to world space, for the asset's anchors and axes. */
    public ldrawToWorld = new Matrix4();
    /** Every link of the model, for statistics. */
    public links: Link[] = [];
    /** Every gear mesh of the model. */
    public gears: Gear[] = [];
    /** Every tyre of the model. */
    public wheelBricks: Brick[] = [];
    /** Loop-closing links (asset `closure`): kept apart from `links`, so they never merge sections or assemblies. */
    public closures: Link[] = [];
    /** The tread loops of the models built (systems/TreadSystem runs them); empty for a set with none. */
    public treadLoops: TreadLoop[] = [];
    /** How many `rope` links the model has: 0 for most sets, which then never look for ropes. */
    private ropeLinks = 0;
    /** Every magnet pair of the model, joined or not. */
    public magnets: MagnetPair[] = [];

    constructor(private readonly physics: PhysicsWorld) {
        // The hinges' limits and the gears' coupling are torques, which have to be there for every step
        physics.beforeStep = (deltaT) => this.controlArticulations(deltaT);
        // Reject corrupt poses before interpolation, rendering or a button-up
        // can commit them to the assembled model.
        physics.afterStep = () => {
            for (const art of this._articulations) this.watchdog(art);
        };
    }

    /** Once per physics step, before it: limit torques of the hinges and the gears' coupling. */
    private controlArticulations(deltaT: number): void {
        if (this.magnets.length > 0) this.updateMagnets();
        for (const articulation of this._articulations) {
            if (articulation.swinging) {
                const atRest = articulation.joints.every(j => !j.hinge || Math.abs(j.hinge.omega) < 0.035);
                articulation.swinging.still = atRest ? articulation.swinging.still + deltaT : 0;
                if (articulation.swinging.still > 0.35) {
                    this.consolidate(articulation, "thaw");
                    continue;
                }
            }
            if (articulation.spin) {
                const { hinge, target, maxTorque } = articulation.spin;
                hinge.driveTo(this.physics, target, deltaT, SPIN_GAIN, SPIN_MAX_RATE, SPIN_MAX_ACCEL, maxTorque);
            }
            for (const j of articulation.joints) {
                j.hinge?.update(this.physics, deltaT);
                if (j.rope) this.steerRope(j);
                else if (j.ball) this.steerBall(j);
            }
            articulation.gears?.update(this.physics, deltaT);
            if (articulation.closures.length > 0) this.updateClosures(articulation);
            // Last: it forecasts from everything added above
            for (const { hinge } of articulation.joints) hinge?.compensate(this.physics, deltaT);
        }
    }

    /**
     * The torque on one rope joint for the next step: damping of the two segments' relative turn, plus, for a stiff
     * rope, a spring back to the bend it had at the start of the grab (zero relative rotation: the bodies are made at
     * the root's pose), plus a stop past ROPE_MAX_BEND. Every term is inertia times an acceleration, so a 0.05 kg
     * segment and a 5 kg one are equally stable. Cost per joint per step: two quaternion reads, two angular
     * velocities and one inertia (six WASM getters); idle and frozen ropes have no joints and cost nothing.
     */
    private steerRope(j: ArticulationJoint): void {
        const rope = j.rope!;
        const parent = (j.sign === 1 ? j.a : j.b).rigid;
        const child = (j.sign === 1 ? j.b : j.a).rigid;
        parent.quaternion(_mq1);
        child.quaternion(_mq2);
        // The child's turn relative to the parent, as a rotation vector in the world
        _mq3.copy(_mq1).invert().multiply(_mq2);
        if (_mq3.w < 0) _mq3.set(-_mq3.x, -_mq3.y, -_mq3.z, -_mq3.w);
        const s = Math.hypot(_mq3.x, _mq3.y, _mq3.z);
        const angle = 2 * Math.atan2(s, _mq3.w);
        if (s > 1e-6) _md.set(_mq3.x / s, _mq3.y / s, _mq3.z / s).applyQuaternion(_mq1);
        else _md.set(0, 0, 0);
        // The relative rate
        const wc = child.body.angvel(_rs1);
        _mf.set(wc.x, wc.y, wc.z);
        const parentMoves = !parent.frozen && parent.isDynamic;
        if (parentMoves) {
            const wp = parent.body.angvel(_rs2);
            _mf.x -= wp.x;
            _mf.y -= wp.y;
            _mf.z -= wp.z;
        }
        // Spring and damper as accelerations
        let damping = ROPE_DAMPING;
        _ma.set(0, 0, 0);
        if (rope.stiff) {
            const omega = 2 * Math.PI * ROPE_STIFF_FREQUENCY;
            damping = 2 * ROPE_STIFF_DAMPING_RATIO * omega;
            _ma.copy(_md).multiplyScalar(-omega * omega * angle);
        } else if (angle > ROPE_MAX_BEND) {
            const omega = 2 * Math.PI * ROPE_LIMIT_FREQUENCY;
            _ma.copy(_md).multiplyScalar(-omega * omega * (angle - ROPE_MAX_BEND));
        }
        _ma.addScaledVector(_mf, -damping);
        const accel = _ma.length();
        if (accel < 1e-6) return;
        if (accel > ROPE_MAX_ACCEL) _ma.multiplyScalar(ROPE_MAX_ACCEL / accel);
        child.quaternion(_mq3);
        _mp0.copy(rope.anchor).applyQuaternion(_mq3);
        child.position(_mp1);
        _mp0.add(_mp1);
        _mf.copy(_ma).normalize();
        const inertia = this.physics.axisInertia(child, _mf, _mp0);
        _ma.multiplyScalar(inertia);
        this.physics.addTorque(child, _ma);
        if (parentMoves) this.physics.addTorque(parent, _ma.multiplyScalar(-1));
    }

    /**
     * The torque on one ball joint for the next step: dry and viscous friction on the two sections' relative turn (twist
     * included: a joint with none would spin forever under a tap), plus a spring on the overshoot past the cone. The cone is
     * the angle between the two stems, each as its own body has it (BallState): a rotation of one stem onto the other
     * about their cross product, which is what a swing is; the twist about the stem is not in it. Like steerRope every
     * term is inertia times an acceleration, so a 0.02 kg limb and a 2 kg one behave alike, and an unmoved ball costs a few
     * WASM reads: only articulated joints are walked, and an idle or frozen set has none.
     */
    private steerBall(j: ArticulationJoint): void {
        const ball = j.ball!;
        const parent = (j.sign === 1 ? j.a : j.b).rigid;
        const child = (j.sign === 1 ? j.b : j.a).rigid;
        parent.quaternion(_mq1);
        child.quaternion(_mq2);
        _ma.set(0, 0, 0);
        // The stems in the world and the swing between them
        _mp0.copy(ball.stemParent).applyQuaternion(_mq1);
        _mp1.copy(ball.stemChild).applyQuaternion(_mq2);
        const swing = Math.acos(Math.max(-1, Math.min(1, _mp0.dot(_mp1))));
        if (swing > ball.cone) {
            // Turn the child's stem back towards the parent's: about child x parent
            _md.crossVectors(_mp1, _mp0);
            if (_md.lengthSq() > 1e-12) {
                const omega = 2 * Math.PI * BALL_LIMIT_FREQUENCY;
                _ma.copy(_md.normalize()).multiplyScalar(omega * omega * (swing - ball.cone));
            }
        }
        // Relative rate of the child against the parent
        const wc = child.body.angvel(_rs1);
        _mf.set(wc.x, wc.y, wc.z);
        const parentMoves = !parent.frozen && parent.isDynamic;
        if (parentMoves) {
            const wp = parent.body.angvel(_rs2);
            _mf.x -= wp.x;
            _mf.y -= wp.y;
            _mf.z -= wp.z;
        }
        const rate = _mf.length();
        _ma.addScaledVector(_mf, -BALL_DAMPING);
        // Dry friction: a constant deceleration against the rate, never more than stops it within this step
        // A steering ball (`stiff`) has none: its dry friction would hold a spindle against the pull of its tie rod
        if (rate > 1e-4 && !j.link.stiff) _ma.addScaledVector(_mf, -Math.min(BALL_STICTION / rate, 1 / (2 * PHYSICS_STEP)));
        const accel = _ma.length();
        if (accel < 1e-6) return;
        if (accel > BALL_MAX_ACCEL) _ma.multiplyScalar(BALL_MAX_ACCEL / accel);
        child.quaternion(_mq3);
        _mp0.copy(ball.anchor).applyQuaternion(_mq3);
        child.position(_mp1);
        _mp0.add(_mp1);
        _mf.copy(_ma).normalize();
        const inertia = this.physics.axisInertia(child, _mf, _mp0);
        _ma.multiplyScalar(inertia);
        this.physics.addTorque(child, _ma);
        if (parentMoves) this.physics.addTorque(parent, _ma.multiplyScalar(-1));
    }

    /** The ropes of a graph, one list of sections each (parents first), shortest first so that a budget lets in the most of them. */
    private ropes(graph: SectionGraph): Section[][] {
        if (this.ropeLinks === 0) return [];
        const all = graph.sections.filter((s) => this.isRopeSection(graph, s));
        const seen = new Set<Section>();
        const ropes: Section[][] = [];
        for (const first of all) {
            if (seen.has(first)) continue;
            const rope = [first];
            seen.add(first);
            for (let i = 0; i < rope.length; i++) {
                for (const edge of graph.edges.get(rope[i])!) {
                    if (edge.link.kind !== "rope") continue;
                    const other = edge.a === rope[i] ? edge.b : edge.a;
                    if (seen.has(other) || !this.isRopeSection(graph, other)) continue;
                    seen.add(other);
                    rope.push(other);
                }
            }
            ropes.push(rope.sort((x, y) => graph.depth.get(x)! - graph.depth.get(y)!));
        }
        return ropes.sort((x, y) => x.length - y.length);
    }

    private isRopeSection(graph: SectionGraph, section: Section): boolean {
        if (section === graph.root) return false;
        const up = graph.parent.get(section);
        return !!up && up.joints.every((e) => e.link.kind === "rope");
    }

    /**
     * Adds to `moving` the whole rope that `from` is a link of: every rope section reachable from it over rope
     * joints in either direction (so grabbing the middle of a hose bends both halves), at most
     * ROPE_MAX_LIVE_SEGMENTS in all.
     */
    private addRope(graph: SectionGraph, moving: Set<Section>, from: Section): void {
        if (this.ropeLinks === 0 || !this.isRopeSection(graph, from)) return;
        const queue = [from];
        const seen = new Set<Section>(queue);
        for (let i = 0; i < queue.length; i++) {
            for (const edge of graph.edges.get(queue[i])!) {
                if (edge.link.kind !== "rope") continue;
                const other = edge.a === queue[i] ? edge.b : edge.a;
                if (seen.has(other) || !this.isRopeSection(graph, other)) continue;
                seen.add(other);
                queue.push(other);
            }
        }
        // Whole or not at all (see planDangle); a single rope is never longer than the budget
        if (queue.length > ROPE_MAX_LIVE_SEGMENTS) return;
        for (const section of queue) moving.add(section);
    }

    /** Needed because the ECS is made after the physics; World hands it over with the game context. */
    public attach(ecs: Ecs): void {
        this._ecs = ecs;
    }

    // ---- Building the model ----------------------------------------------------------------

    /**
     * Makes a brick of every spec, a link of every connection in the asset between two of them,
     * and an assembly of every connected component. A brick no instance matched, or that nothing
     * connects, becomes an assembly of one.
     */
    public build(
        specs: BrickSpec[],
        asset: ConnectionAsset | null,
        ldrawToWorld: Matrix4,
        append = false,
    ): Assembly[] {
        // `append` adds a model to a stage that already has one (the All-sets showcase). Each model's
        // links, gears and magnets are worked out against its own lists only, then joined to those of
        // the models before it: the passes above them (gear hinges, closures) must not see another set.
        const before = append
            ? { links: this.links, gears: this.gears, wheels: this.wheelBricks, closures: this.closures, magnets: this.magnets }
            : null;
        this.ldrawToWorld.copy(ldrawToWorld);

        const bricks: Brick[] = [];
        const byInstance = new Map<number, Brick>();
        for (const spec of specs) {
            const body = spawnBrick(spec, append);
            const half = spec.localHalf.clone().multiplyScalar(BRICK_BOX_FIT);
            half.clampScalar(BRICK_MIN_HALF_EXTENT, Infinity);
            const volume = spec.localHalf.x * spec.localHalf.y * spec.localHalf.z * 8;
            const skin = Math.min(BRICK_CONTACT_SKIN, Math.min(half.x, half.y, half.z) * BRICK_CONTACT_SKIN_FIT);
            const brick = new Brick(
                body.entity,
                spec.instance,
                body.mesh,
                body.handle,
                spec.scale.clone(),
                half,
                Math.max(BRICK_MIN_MASS, volume * BRICK_DENSITY),
                skin,
            );
            // Until its assembly exists the local pose is the world pose it was built at
            brick.local.position.copy(spec.position);
            brick.local.quaternion.copy(spec.quaternion);
            this._ecs.add(body.entity, BrickRef, { brick });
            bricks.push(brick);
            if (spec.instance >= 0) byInstance.set(spec.instance, brick);
        }

        this.wheelBricks = [];
        this.closures = [];
        this.links = asset ? this.makeLinks(asset, byInstance) : [];
        this.gears = asset ? this.makeGears(asset, byInstance) : [];
        if (asset) this.makeWheels(asset, byInstance);
        if (asset) this.synthesizeGearHinges();
        this.magnets = asset ? this.makeMagnets(asset, byInstance) : [];

        // Components over every link, by union-find
        const parent = new Int32Array(bricks.length).fill(-1).map((_, i) => i);
        const index = new Map<Brick, number>(bricks.map((brick, i) => [brick, i]));
        const find = (i: number): number => {
            while (parent[i] !== i) {
                parent[i] = parent[parent[i]];
                i = parent[i];
            }
            return i;
        };
        for (const link of this.links) parent[find(index.get(link.a)!)] = find(index.get(link.b)!);

        const groups = new Map<number, Brick[]>();
        bricks.forEach((brick, i) => {
            const root = find(i);
            let list = groups.get(root);
            if (!list) groups.set(root, (list = []));
            list.push(brick);
        });

        const made: Assembly[] = [];
        for (const members of groups.values()) {
            // Origin at the centre of the bricks, turned like the world, so a body's own position
            // is a sensible thing to compare against
            _p.set(0, 0, 0);
            for (const brick of members) _p.add(brick.local.position);
            _p.divideScalar(members.length);
            made.push(this.createAssembly(members, IDENTITY_POSE, { position: _p.clone(), quaternion: new Quaternion() }, "normal", null, null, null));
        }
        // Tread loops need the bodies made above: the band's pose as built is what its drawn links are moved from
        const loops: TreadLoop[] = [];
        for (const tread of asset?.treads ?? []) {
            const loop = makeLoop(tread, (instance) => byInstance.get(instance), ldrawToWorld);
            if (!loop) continue;
            for (const sprocket of tread.sprockets ?? []) {
                const brick = byInstance.get(sprocket.instance);
                if (brick && sprocket.radius > 0) loop.sprockets.push({ brick, radius: sprocket.radius });
            }
            loops.push(loop);
        }
        this.treadLoops = (before ? this.treadLoops : []).concat(loops);
        // The pair filter only hears of a contact when one of the two colliders asks, so the smaller half
        // of every magnet pair (all of its bricks, not just the magnet) is made to ask
        for (const pair of this.magnets) {
            const small = pair.a.assembly.size <= pair.b.assembly.size ? pair.a.assembly : pair.b.assembly;
            for (const brick of small.bricks) {
                brick.magnet = true;
                brick.collider?.setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS);
            }
        }
        // Only now, so the passes above saw this model alone
        if (before) {
            this.links = before.links.concat(this.links);
            this.gears = before.gears.concat(this.gears);
            this.wheelBricks = before.wheels.concat(this.wheelBricks);
            this.closures = before.closures.concat(this.closures);
            this.magnets = before.magnets.concat(this.magnets);
        }
        return made;
    }

    /**
     * Turns the asset's connections into links between bricks, with anchors in brick frames.
     * Magnets are not links: they are what two bodies are held together by (makeMagnets), so
     * they do not make bricks one assembly. A `spherical` link stays a ball joint (steerBall holds it to
     * its cone); it is a weld only when the data gives it no pivot at all.
     */
    private makeLinks(asset: ConnectionAsset, byInstance: Map<number, Brick>): Link[] {
        const links: Link[] = [];
        const rotation = new Matrix4().extractRotation(this.ldrawToWorld);
        for (const c of asset.connections) {
            if (c.kind === "magnet") continue;
            const a = byInstance.get(c.a);
            const b = byInstance.get(c.b);
            if (!a || !b || a === b) continue;

            let kind: JointKind = c.kind;
            const hasAxis = Array.isArray(c.axis) && c.axis.length === 3 && Math.hypot(c.axis[0], c.axis[1], c.axis[2]) > 0.5;
            // A ball needs no axis to turn (its stem is only what the cone is measured from), but without a
            // pivot or anchor there is nowhere to put it
            const ball = kind === "spherical";
            const where = ball && Array.isArray(c.pivot) && c.pivot.length === 3 ? c.pivot : c.anchor;
            if (ball && !(Array.isArray(where) && where.length === 3)) kind = "fixed";
            if (kind !== "fixed" && !ball && !hasAxis) kind = "fixed";
            let frames: LinkFrames | null = null;
            if (kind !== "fixed" || (c.closure && Array.isArray(c.anchor) && c.anchor.length === 3)) {
                const anchor = new Vector3(where[0], where[1], where[2]).applyMatrix4(this.ldrawToWorld);
                const axis = hasAxis ? new Vector3(c.axis[0], c.axis[1], c.axis[2]).applyMatrix4(rotation).normalize() : new Vector3(0, 0, 1);
                frames = {
                    anchorA: this.toBrickFrame(a, anchor, false),
                    axisA: this.toBrickFrame(a, axis, true),
                    anchorB: this.toBrickFrame(b, anchor, false),
                    axisB: this.toBrickFrame(b, axis, true),
                };
            }
            let limits: [number, number] | null = null;
            if (c.limits && c.limits.length === 2 && Number.isFinite(c.limits[0]) && Number.isFinite(c.limits[1])) {
                // Revolute limits are angles and carry over; a slide's are LDU along the axis
                if (kind === "revolute" || kind === "cylindrical") limits = [c.limits[0], c.limits[1]];
                else if (kind === "prismatic") limits = [c.limits[0] * LDRAW_SCALE, c.limits[1] * LDRAW_SCALE];
            }
            const link: Link = { a, b, kind, source: c.source, frames, limits, angle: 0, loose: c.loose, stiff: c.stiff };
            // No stem direction means no cone to measure from: such a ball swings freely
            if (kind === "spherical") link.cone = hasAxis ? (Number.isFinite(c.cone) && c.cone! > 0 ? c.cone! : BALL_DEFAULT_CONE) : Math.PI;
            if (kind === "rope") this.ropeLinks++;
            if (kind === "cylindrical" && c.slideLimits?.length === 2 && c.slideLimits.every(Number.isFinite)) {
                const [lo, hi] = c.slideLimits;
                if (lo <= 0 && hi >= 0 && hi > lo) link.slideLimits = [lo * LDRAW_SCALE, hi * LDRAW_SCALE];
            }
            if (c.closure) {
                this.closures.push(link);
                continue;
            }
            a.links.push(link);
            b.links.push(link);
            links.push(link);
        }
        return links;
    }

    /**
     * A gear the data leaves welded: a gear whose axle is classified as a fixed link to the hull (an
     * axle through a plain hole, say) would never turn, and neither would whatever it drives. When
     * nothing in the gear's welded group is hinged on the gear's own axle line, the gear's fixed
     * links to the thin parts lying along that line (its axle) become revolute links about it, so
     * that the gear is a section of its own. Done at build time on the links, so every user of
     * the section graph sees a gear that can turn. A gear that is hinged already is left alone.
     */
    private synthesizeGearHinges(): void {
        const handled = new Set<Brick>();
        const hingeOn = (brick: Brick, axisBrick: Vector3): void => {
            if (handled.has(brick)) return;
            handled.add(brick);
            const axis = axisBrick.clone().applyQuaternion(brick.local.quaternion).normalize();
            const centre = brick.local.position;
            const onLine = (point: Vector3, tolerance: number): boolean => {
                _v.copy(point).sub(centre);
                return _v.addScaledVector(axis, -_v.dot(axis)).length() < tolerance;
            };
            // Is anything welded to it hinged on its axle line?
            const group = new Set<Brick>([brick]);
            const queue = [brick];
            let hinged = false;
            for (let i = 0; i < queue.length && !hinged; i++) {
                for (const link of queue[i].links) {
                    if (link.kind === "fixed") {
                        const other = link.a === queue[i] ? link.b : link.a;
                        if (!group.has(other) && group.size < 4000) {
                            group.add(other);
                            queue.push(other);
                        }
                    } else if (link.frames && (link.kind === "revolute" || link.kind === "cylindrical")) {
                        const holder = link.a;
                        _p.copy(link.frames.anchorA).applyQuaternion(holder.local.quaternion).add(holder.local.position);
                        _w.copy(link.frames.axisA).applyQuaternion(holder.local.quaternion);
                        if (Math.abs(_w.dot(axis)) > 0.98 && onLine(_p, 0.1)) hinged = true;
                    }
                }
            }
            if (hinged) return;
            const turn = (link: Link): void => {
                link.kind = "revolute";
                link.source = "synth-gear";
                link.frames = {
                    anchorA: this.toBrickFrame(link.a, centre, false),
                    axisA: this.toBrickFrame(link.a, axis, true),
                    anchorB: this.toBrickFrame(link.b, centre, false),
                    axisB: this.toBrickFrame(link.b, axis, true),
                };
            };
            let turned = 0;
            for (const link of brick.links) {
                if (link.kind !== "fixed") continue;
                const other = link.a === brick ? link.b : link.a;
                // The axle: a thin part whose centre is on the axle line
                const thin = [other.half.x, other.half.y, other.half.z].sort((x, y) => x - y);
                if (thin[1] > 0.12 || !onLine(other.local.position, 0.08)) continue;
                turn(link);
                turned++;
            }
            // No axle to be found: the part itself is what turns, on the hull
            if (turned === 0) for (const link of brick.links) if (link.kind === "fixed") turn(link);
        };
        for (const gear of this.gears) {
            if (gear.rack && !this.slidesAlready(gear.b, gear.axisB)) this.synthesizeSlide(gear.b, gear.axisB);
            hingeOn(gear.a, gear.axisA);
            if (!gear.rack) hingeOn(gear.b, gear.axisB);
        }
        // A wheel turns on its axle too: its rim if it has one, else the tyre
        for (const brick of this.wheelBricks) hingeOn(brick.hub ?? brick, brick.wheel!.axis.clone().applyQuaternion(brick.local.quaternion).applyQuaternion(_q.copy((brick.hub ?? brick).local.quaternion).invert()));
    }

    /**
     * The limits of a hinge: its own, else those of a parallel link between the same two sections on
     * the same line (a kingpin made of several pins: the data puts the limits on one of them),
     * turned into this link's sense (b's turn against a's, about this link's axis).
     */
    private limitsOf(link: Link, parallel: JointEdge[]): [number, number] | null {
        if (link.limits || !link.frames) return link.limits;
        const axis = link.frames.axisA.clone().applyQuaternion(link.a.local.quaternion);
        for (const edge of parallel) {
            const other = edge.link;
            if (other === link || !other.limits || !other.frames || other.kind === "prismatic") continue;
            const axisOther = other.frames.axisA.clone().applyQuaternion(other.a.local.quaternion);
            const along = axis.dot(axisOther);
            if (Math.abs(along) < 0.99) continue;
            // Same sense when the links run between the same sections the same way and the axes agree
            let sign = along > 0 ? 1 : -1;
            const mine = parallel.find((e) => e.link === link);
            if (mine && mine.a !== edge.a) sign = -sign;
            const [lo, hi] = other.limits;
            return sign > 0 ? [lo, hi] : [-hi, -lo];
        }
        return null;
    }

    /** Whether anything welded to `brick` (its section, as built) already slides on a prismatic link. */
    private slidesAlready(brick: Brick, axisBrick: Vector3): boolean {
        const axis = axisBrick.clone().applyQuaternion(brick.local.quaternion).normalize();
        const seen = new Set<Brick>([brick]);
        const queue = [brick];
        for (let i = 0; i < queue.length && queue.length < 400; i++) {
            for (const link of queue[i].links) {
                if (link.kind === "prismatic" && link.frames) {
                    // A slider along the rack's own axis, near it (the welded group can be the whole hull)
                    _w.copy(link.frames.axisA).applyQuaternion(link.a.local.quaternion);
                    _p.copy(link.frames.anchorA).applyQuaternion(link.a.local.quaternion).add(link.a.local.position);
                    if (Math.abs(_w.dot(axis)) > 0.98 && _p.distanceTo(brick.local.position) < 1.5) return true;
                }
                if (link.kind !== "fixed") continue;
                const other = link.a === queue[i] ? link.b : link.a;
                if (!seen.has(other)) {
                    seen.add(other);
                    queue.push(other);
                }
            }
        }
        return false;
    }

    /**
     * A rack the data leaves welded to its housing: every fixed link of the rack brick becomes a
     * prismatic link along its slide axis, limited to +-MECHANISM_RACK_TRAVEL (the data gave none).
     */
    private synthesizeSlide(rack: Brick, axisBrick: Vector3): void {
        const axis = axisBrick.clone().applyQuaternion(rack.local.quaternion).normalize();
        const centre = rack.local.position;
        for (const link of rack.links) {
            if (link.kind !== "fixed") continue;
            link.kind = "prismatic";
            link.source = "synth-rack";
            link.limits = [-MECHANISM_RACK_TRAVEL, MECHANISM_RACK_TRAVEL];
            link.frames = {
                anchorA: this.toBrickFrame(link.a, centre, false),
                axisA: this.toBrickFrame(link.a, axis, true),
                anchorB: this.toBrickFrame(link.b, centre, false),
                axisB: this.toBrickFrame(link.b, axis, true),
            };
        }
    }

    /** Turns the asset's magnet connections into pairs, joined as built. */
    private makeMagnets(asset: ConnectionAsset, byInstance: Map<number, Brick>): MagnetPair[] {
        const pairs: MagnetPair[] = [];
        for (const c of asset.connections) {
            if (c.kind !== "magnet") continue;
            const a = byInstance.get(c.a);
            const b = byInstance.get(c.b);
            if (!a || !b || a === b) continue;
            const anchor = new Vector3(c.anchor[0], c.anchor[1], c.anchor[2]).applyMatrix4(this.ldrawToWorld);
            const rest = a.local.quaternion.clone().invert().multiply(b.local.quaternion);
            a.magnet = true;
            b.magnet = true;
            pairs.push({
                a,
                b,
                anchorA: this.toBrickFrame(a, anchor, false),
                anchorB: this.toBrickFrame(b, anchor, false),
                rest,
                joined: true,
                armed: false,
                still: 0,
                passing: null,
            });
        }
        return pairs;
    }

    /** Gives every tyre and rim of the asset the cylinder it is (see addCollider). */
    private makeWheels(asset: ConnectionAsset, byInstance: Map<number, Brick>): void {
        const rotation = new Matrix4().extractRotation(this.ldrawToWorld);
        for (const w of asset.wheels ?? []) {
            const brick = byInstance.get(w.instance);
            if (!brick || !(w.radius > 0) || !(w.width > 0)) continue;
            const axis = this.toBrickFrame(brick, new Vector3(w.axis[0], w.axis[1], w.axis[2]).applyMatrix4(rotation).normalize(), true);
            const centre = w.centre
                ? this.toBrickFrame(brick, new Vector3(w.centre[0], w.centre[1], w.centre[2]).applyMatrix4(this.ldrawToWorld), false)
                : new Vector3();
            brick.hub = w.hub !== undefined && w.hub !== null ? byInstance.get(w.hub) ?? null : null;
            this.wheelBricks.push(brick);
            brick.wheel = { axis, centre, radius: w.radius * LDRAW_SCALE, halfWidth: (w.width * LDRAW_SCALE) / 2 };
        }
    }

    /** Turns the asset's gear meshes into gears between bricks, with axles in brick frames. */
    private makeGears(asset: ConnectionAsset, byInstance: Map<number, Brick>): Gear[] {
        const gears: Gear[] = [];
        const rotation = new Matrix4().extractRotation(this.ldrawToWorld);
        for (const g of asset.gears ?? []) {
            const a = byInstance.get(g.a);
            const b = byInstance.get(g.b);
            if (!a || !b || a === b || !Number.isFinite(g.ratio) || g.ratio === 0) continue;
            const axis = (v: number[], brick: Brick): Vector3 =>
                this.toBrickFrame(brick, new Vector3(v[0], v[1], v[2]).applyMatrix4(rotation).normalize(), true);
            const rack = g.type === "rack";
            const gear: Gear = {
                a,
                b,
                // A rack's ratio is LDU of travel per radian
                ratio: rack ? g.ratio * LDRAW_SCALE : g.ratio,
                axisA: axis(g.axisA, a),
                axisB: axis(g.axisB, b),
                rack,
                oneWay: g.reversible === false || g.type === "worm",
            };
            if (g.type === "universal" && g.cross !== undefined) {
                const cross = byInstance.get(g.cross);
                if (cross) cross.shaft = a;
            }
            a.gears.push(gear);
            b.gears.push(gear);
            gears.push(gear);
        }
        return gears;
    }

    /** A world point (or direction) in a brick's own frame, while its local pose is still its world pose. */
    private toBrickFrame(brick: Brick, world: Vector3, direction: boolean): Vector3 {
        const out = direction ? world.clone() : world.clone().sub(brick.local.position);
        return out.applyQuaternion(_q.copy(brick.local.quaternion).invert());
    }

    /**
     * Where a link's joint goes and which way it points, in the frame every body of an
     * articulation shares (they are all made at the root's pose, so a point in link.a's brick
     * frame is the same point in body coordinates whichever body the brick is on now).
     */
    private jointFrame(link: Link, anchor: Vector3, axis: Vector3): void {
        const frames = link.frames!;
        anchor.copy(frames.anchorA).applyQuaternion(link.a.local.quaternion).add(link.a.local.position);
        axis.copy(frames.axisA).applyQuaternion(link.a.local.quaternion).normalize();
    }

    // ---- Safety ---------------------------------------------------------------------------------

    /**
     * Once per step, for each articulation: has anything run away? A body that is not a finite
     * pose, or that is further from the hull's origin than the hull's own reach plus MECHANISM_ESCAPE, means
     * something upstream (a loop that does not close, a contact that kicked, a mass ratio the
     * solver cannot hold) has gone wrong. The mechanism is put back as the grab found it and
     * the grab is ended (onEnd) before a bad pose reaches the scene.
     */
    private watchdog(art: Articulation): void {
        const root = art.root.rigid;
        root.position(_wp0);
        const reach = 2 * root.boundRadius + MECHANISM_ESCAPE;
        // A carried set's root moves as fast as the stick moves it (up to GRAB_STICK_MAX_SPEED, spinning at up
        // to GRAB_STICK_MAX_SPIN): speeds are judged against the motion of that body, as seen from each part
        const safe = (body: Rigid, carried: boolean) => {
            const w = body.body.angvel(_rs1), v = body.body.linvel(_rs2);
            let vx = v.x, vy = v.y, vz = v.z, wx = w.x, wy = w.y, wz = w.z;
            if (carried) {
                const com = body.body.worldCom(_rs3);
                const r = root.body.velocityAtPoint(com);
                const rw = root.body.angvel(_rs4);
                vx -= r.x; vy -= r.y; vz -= r.z;
                wx -= rw.x; wy -= rw.y; wz -= rw.z;
            }
            body.position(_wp1);
            body.quaternion(_wq);
            return _wp1.distanceTo(_wp0) <= reach && Math.abs(_wq.lengthSq() - 1) < 0.01 &&
                Math.hypot(wx, wy, wz) < MECHANISM_MAX_SPIN && Math.hypot(vx, vy, vz) < MECHANISM_MAX_SPEED;
        };
        const rootSafe = art.free
            ? Number.isFinite(root.body.translation().x) && Number.isFinite(root.body.rotation().w)
            : safe(root, false);
        if (rootSafe && art.bodies.every(b => safe(b.rigid, art.free))) {
            this.bodyPose(art.root, art.safeRoot);
            return;
        }
        console.warn("[mechanism] unsafe motion, restoring the grab");
        this.physics.releaseGrab(root);
        root.body.setTranslation(art.safeRoot.position, true);
        root.body.setRotation(art.safeRoot.quaternion, true);
        root.setVelocity(0, 0, 0);
        root.setAngularVelocity(0, 0, 0);
        this.consolidate(art, "thaw", true, true);
    }

    /** A rotating input keeps its own axis even on a sliding carriage. */
    public spinInfo(assembly: Assembly): { hinge: Hinge; pivot: Vector3; axis: Vector3; angle: number } | null {
        const joint = assembly.articulation?.joints.find(j => j.multibody && (j.sign === 1 ? j.b : j.a) === assembly);
        const hinge = joint?.hinge;
        if (!hinge || hinge.linear) return null;
        hinge.parent.quaternion(_wq);
        const axis = hinge.axis.clone().applyQuaternion(_wq);
        hinge.child.position(_wp0);
        hinge.child.quaternion(_wq);
        const pivot = hinge.anchor.clone().applyQuaternion(_wq).add(_wp0);
        return { hinge, pivot, axis, angle: hinge.angle };
    }

    /** The hand turns the joint of `spin` (from spinInfo) towards `target`, at most `maxTorque`, until the next call stops it. */
    public spinTowards(assembly: Assembly, hinge: Hinge, target: number, maxTorque: number): void {
        const articulation = assembly.articulation;
        if (!articulation) return;
        articulation.spin = { hinge, target, maxTorque };
        assembly.rigid.wakeUp();
    }

    /** A loose axle stays live after release until gravity and contact bring it to rest. */
    public letSwing(art: Articulation): void {
        if (!art.joints.some(j => j.link.slideLimits || j.link.loose) || art.gears || art.closures.length) {
            this.consolidate(art, "thaw");
            return;
        }
        art.onEnd = undefined;
        art.spin = null;
        art.swinging = { still: 0 };
        this.physics.unfreeze(art.root.rigid);
        for (const body of art.bodies) {
            this.physics.clearDrive(body.rigid);
            this.applyGroups(body, true);
            this.physics.setGravityScale(body.rigid, 1);
        }
    }

    public finishSwing(assembly: Assembly): void {
        const art = assembly.articulation;
        if (art?.swinging) this.consolidate(art, "thaw");
    }

    // ---- Magnets ------------------------------------------------------------------------------

    /**
     * Once per step: the magnet pairs. A joined pair is a spring-damper between the two contact
     * points (and between the two bodies' orientations, back to how they were built) of natural
     * frequency MAGNET_FREQUENCY, scaled by the reduced mass so that it holds a feather and a
     * hull alike; it lets go when the points are MAGNET_BREAK_DISTANCE apart. A loose pair
     * within MAGNET_ATTRACT_DISTANCE and MAGNET_SNAP_ANGLE of how it was built is pulled together,
     * and joins again within MAGNET_SNAP_DISTANCE. A frozen partner of a moving body is thawed as
     * soon as the spring has anything to pull on, so it follows. Held articulations leave it alone.
     */
    private updateMagnets(): void {
        const w = MAGNET_FREQUENCY;
        this._magnetStep++;
        // A piece held by several magnets is held by each of them a share: stacked at full strength the
        // springs would be several times as stiff as a step can integrate
        this._magnetShare.clear();
        for (const pair of this.magnets) {
            for (const asm of [pair.a.assembly, pair.b.assembly]) if (asm) this._magnetShare.set(asm, (this._magnetShare.get(asm) ?? 0) + 1);
        }
        for (const pair of this.magnets) {
            const A = pair.a.assembly;
            const B = pair.b.assembly;
            if (!A || !B || A === B || A.articulation || B.articulation) continue;
            // Joined halves pass through each other: their boxes interlock by construction, and a
            // fixed hull seated round the piece is real interpenetration, not a contact. Kept for a
            // short grace after the break so the piece can leave without being thrown out
            if (pair.joined) {
                if (!pair.passing || pair.passing.a !== A || pair.passing.b !== B) {
                    this.releasePassing(pair);
                    pair.passing = { pairs: this.interlocking(A, B), a: A, b: B, release: 0 };
                }
                pair.passing.release = this._magnetStep + MAGNET_GRACE_STEPS;
            } else if (pair.passing && this._magnetStep >= pair.passing.release && this._magnetStep % 5 === 0) {
                // Loose: the halves go on passing through each other for as long as they still overlap (a
                // piece seated deep in a slot has to be drawn out, and drawn back in to snap), then collide
                const fresh = this.interlocking(A, B);
                if (fresh.length === 0) this.releasePassing(pair);
                else pair.passing.pairs.push(...fresh);
            }
            const ra = A.rigid;
            const rb = B.rigid;
            const fa = ra.frozen;
            const fb = rb.frozen;
            if (fa && fb) {
                pair.armed = true;
                continue;
            }

            // The contact points in the world, and the orientation error of b against how it was built
            const pa = this.liveWorld(pair.a, pair.anchorA, _mp1, _mq1);
            const pb = this.liveWorld(pair.b, pair.anchorB, _mp2, _mq2);
            _md.copy(pb).sub(pa);
            const dist = _md.length();
            _mq3.copy(_mq1).multiply(pair.rest).invert().multiply(_mq2);
            if (_mq3.w < 0) _mq3.set(-_mq3.x, -_mq3.y, -_mq3.z, -_mq3.w);
            const angle = 2 * Math.atan2(Math.hypot(_mq3.x, _mq3.y, _mq3.z), _mq3.w);

            // The spring acts through the centres of mass: a force at the contact point, off a body's centre,
            // would also spin it, which makes the point lighter than the body and the spring too stiff for a
            // step. The turn is the orientation spring's job below.
            const ia = fa ? 0 : 1 / ra.mass;
            const ib = fb ? 0 : 1 / rb.mass;
            const share = Math.max(this._magnetShare.get(A) ?? 1, this._magnetShare.get(B) ?? 1);
            const reduced = 1 / (ia + ib) / share;

            if (pair.joined) {
                // Breaks when the spring's pull exceeds MAGNET_BREAK_ACCEL times the reduced mass: a force
                // the hand can beat (its acceleration cap is far higher) and a hanging piece's weight cannot
                if ((pair.armed || ra.held || rb.held) && (dist > MAGNET_BREAK_ACCEL / (w * w) || angle > Math.PI / 2)) {
                    pair.joined = false;
                    continue;
                }
                // A joined pair at rest is frozen where it is: the piece has no footing of its own (it passes
                // through the hull it is seated in), so FreezeSystem would never freeze it
                if (!ra.held && !rb.held && dist < MAGNET_BREAK_ACCEL / (w * w) * 0.8 && this.nearlyStill(ra) && this.nearlyStill(rb)) {
                    if (++pair.still >= MAGNET_REST_STEPS) {
                        if (!fa) this.freezeInPlace(A);
                        if (!fb) this.freezeInPlace(B);
                        pair.still = 0;
                        continue;
                    }
                } else pair.still = 0;
                if (dist > 0.004 || angle > 0.02) {
                    if (fa) this.physics.thaw(ra);
                    if (fb) this.physics.thaw(rb);
                }
            } else {
                if (dist > MAGNET_ATTRACT_DISTANCE) continue;
                // Coming back to its seat: it must be able to go in through what interlocks with it
                if (!pair.passing && this._magnetStep % 5 === 0) pair.passing = { pairs: this.interlocking(A, B), a: A, b: B, release: this._magnetStep + MAGNET_GRACE_STEPS };
                if (dist < MAGNET_SNAP_DISTANCE && angle < MAGNET_SNAP_ANGLE) {
                    pair.joined = true;
                } else {
                    // Pulled together with a short, soft attraction
                    _mf.copy(_md).setLength(reduced * MAGNET_ATTRACT_ACCEL * (1 - dist / MAGNET_ATTRACT_DISTANCE));
                    if (fa) this.physics.thaw(ra);
                    if (fb) this.physics.thaw(rb);
                    if (!fb) this.physics.addForce(rb, _mf.clone().multiplyScalar(-1), null);
                    if (!fa) this.physics.addForce(ra, _mf, null);
                }
            }

            if (pair.joined) {
                // Spring and damper between the two points, on the relative velocity
                const va = ra.body.velocityAtPoint(pa);
                const vb = rb.body.velocityAtPoint(pb);
                const k = reduced * w * w;
                const c = 2 * reduced * w;
                _mf.copy(_md).multiplyScalar(-k);
                _mf.x -= c * ((fb ? 0 : vb.x) - (fa ? 0 : va.x));
                _mf.y -= c * ((fb ? 0 : vb.y) - (fa ? 0 : va.y));
                _mf.z -= c * ((fb ? 0 : vb.z) - (fa ? 0 : va.z));
                if (!fb) this.physics.addForce(rb, _mf, null);
                if (!fa) this.physics.addForce(ra, _mf.clone().multiplyScalar(-1), null);
            }

            // And the turn back to how they were built
            if (angle > 1e-4) {
                _ma.set(_mq3.x, _mq3.y, _mq3.z).normalize();
                // The error's axis is in b's frame turned by a's: in the world it is a's rest frame's
                _ma.applyQuaternion(pair.rest).applyQuaternion(_mq1);
                const ia = fa ? Infinity : this.physics.axisInertia(ra, _ma, ra.body.worldCom(_rs3) as Vector3);
                const ib = fb ? Infinity : this.physics.axisInertia(rb, _ma, rb.body.worldCom(_rs4) as Vector3);
                const inertia = (ia === Infinity ? ib : ib === Infinity ? ia : (ia * ib) / (ia + ib)) / share;
                const wa = fa ? 0 : ra.body.angvel(_rs5).x * _ma.x + ra.body.angvel(_rs6).y * _ma.y + ra.body.angvel(_rs7).z * _ma.z;
                const wb = fb ? 0 : rb.body.angvel(_rs8).x * _ma.x + rb.body.angvel(_rs9).y * _ma.y + rb.body.angvel(_rs10).z * _ma.z;
                // Loose, it only turns the pieces towards each other, half as hard
                const gain = pair.joined ? 1 : 0.25;
                _mf.copy(_ma).multiplyScalar(-inertia * (w * w * gain * angle + 2 * w * Math.sqrt(gain) * (wb - wa)));
                if (!fb) this.physics.addTorque(rb, _mf);
                if (!fa) this.physics.addTorque(ra, _mf.clone().multiplyScalar(-1));
            }
        }
    }

    /**
     * The loop-closing links of a grab, as springs: a hard joint on top of the tree's multibody
     * joints and limit torques is over-constrained wherever the built loop is not exact to a hair
     * (the tow truck's steering: the rack, two tie pins and two kingpins; measured, rigid pins
     * tore the rack metres out of its limits at rest). The two pin points are pulled together
     * by a spring-damper of natural frequency CLOSURE_FREQUENCY, scaled by the reduced mass, and
     * capped at CLOSURE_MAX_ACCEL, so a loop that does not quite close gives instead of exploding.
     */
    private updateClosures(articulation: Articulation): void {
        for (const link of articulation.closures) {
            const w = link.stiff ? CLOSURE_STIFF_FREQUENCY : CLOSURE_FREQUENCY;
            const A = link.a.assembly;
            const B = link.b.assembly;
            if (!A || !B || A === B || !link.frames) continue;
            const ra = A.rigid;
            const rb = B.rigid;
            const fa = ra.frozen || !ra.isDynamic;
            const fb = rb.frozen || !rb.isDynamic;
            if (fa && fb) continue;
            const pa = this.liveWorld(link.a, link.frames.anchorA, _mp1, _mq1);
            const pb = this.liveWorld(link.b, link.frames.anchorB, _mp2, _mq2);
            _md.copy(pb).sub(pa);
            const reduced = 1 / ((fa ? 0 : this.pointInverseMass(ra, pa)) + (fb ? 0 : this.pointInverseMass(rb, pb)));
            const va = fa ? { x: 0, y: 0, z: 0 } : ra.body.velocityAtPoint(pa);
            const vb = fb ? { x: 0, y: 0, z: 0 } : rb.body.velocityAtPoint(pb);
            _mf.copy(_md).multiplyScalar(-reduced * w * w);
            _mf.x -= 2 * reduced * w * (vb.x - va.x);
            _mf.y -= 2 * reduced * w * (vb.y - va.y);
            _mf.z -= 2 * reduced * w * (vb.z - va.z);
            const cap = reduced * CLOSURE_MAX_ACCEL;
            if (_mf.length() > cap) _mf.setLength(cap);
            if (!fb) this.physics.addForce(rb, _mf, pb);
            if (!fa) this.physics.addForce(ra, _mf.clone().multiplyScalar(-1), pa);
        }
    }

    /** The largest, over the three world axes, of how much a unit force at `point` accelerates it (1/m + lever^2/I). */
    private pointInverseMass(rigid: Rigid, point: Vector3): number {
        const com = rigid.body.worldCom(_rs11);
        _ia.set(point.x - com.x, point.y - com.y, point.z - com.z);
        _ic.set(com.x, com.y, com.z);
        let inverse = 1 / rigid.mass;
        for (let k = 0; k < 3; k++) {
            _ib.set(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0);
            _id.crossVectors(_ia, _ib);
            const lever = _id.length();
            if (lever < 1e-6) continue;
            _id.divideScalar(lever);
            inverse = Math.max(inverse, 1 / rigid.mass + (lever * lever) / this.physics.axisInertia(rigid, _id, _ic));
        }
        return inverse;
    }

    private nearlyStill(rigid: Rigid): boolean {
        if (rigid.frozen) return true;
        const v = rigid.body.linvel(_rs12);
        const w = rigid.body.angvel(_rs13);
        return v.x * v.x + v.y * v.y + v.z * v.z < 0.0025 && w.x * w.x + w.y * w.y + w.z * w.z < 0.01;
    }

    private releasePassing(pair: MagnetPair): void {
        if (!pair.passing) return;
        for (const [x, y] of pair.passing.pairs) this.physics.allowPair(x, y);
        pair.passing = null;
    }

    /** Every pair of colliders of two assemblies that overlap or nearly (by the spheres round their bricks), made to pass through each other. */
    private interlocking(A: Assembly, B: Assembly): [RAPIER.Collider, RAPIER.Collider][] {
        const small = A.size <= B.size ? A : B;
        const big = small === A ? B : A;
        const world = (asm: Assembly): { brick: Brick; x: number; y: number; z: number; r: number }[] => {
            asm.rigid.position(_mp0);
            asm.rigid.quaternion(_mq3);
            return [...asm.bricks].map((brick) => {
                _mp1.copy(brick.local.position).applyQuaternion(_mq3).add(_mp0);
                return { brick, x: _mp1.x, y: _mp1.y, z: _mp1.z, r: brick.half.length() + MAGNET_PASS_MARGIN };
            });
        };
        const sm = world(small);
        const bg = world(big);
        const out: [RAPIER.Collider, RAPIER.Collider][] = [];
        for (const s of sm) {
            if (!s.brick.collider) continue;
            for (const b of bg) {
                if (!b.brick.collider) continue;
                const reach = s.r + b.r;
                const dx = s.x - b.x;
                if (dx > reach || dx < -reach) continue;
                const dy = s.y - b.y;
                if (dy > reach || dy < -reach) continue;
                const dz = s.z - b.z;
                if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
                this.physics.ignorePair(s.brick.collider, b.brick.collider);
                out.push([s.brick.collider, b.brick.collider]);
            }
        }
        return out;
    }

    /** A point of a brick (given in its frame) in the world, and the brick's world orientation, from the live bodies. */
    private liveWorld(brick: Brick, local: Vector3, outP: Vector3, outQ: Quaternion): Vector3 {
        const rigid = brick.assembly.rigid;
        rigid.position(_mp0);
        rigid.quaternion(outQ);
        outP.copy(local).applyQuaternion(brick.local.quaternion).add(brick.local.position).applyQuaternion(outQ).add(_mp0);
        outQ.multiply(brick.local.quaternion);
        return outP;
    }

    // ---- Making and unmaking assemblies -------------------------------------------------------

    /**
     * Makes an assembly of `bricks` at pose `to`. Their local poses are taken to be relative to `from`
     * (the body they were on, or the world) and are re-expressed relative to the new body, so the
     * bricks stay where they are. Pass the same pose for both to keep the local poses as they are.
     * The new body moves like the old one did (`field`) plus `extraV` / `extraW`.
     */
    private createAssembly(
        bricks: Brick[],
        from: Pose,
        to: Pose,
        mode: Assembly["mode"],
        field: Field | null,
        extraV: Vector3 | null,
        extraW: Vector3 | null,
    ): Assembly {
        const { physics } = this;
        const ecs = this._ecs;
        const entity = ecs.create();

        const single = bricks.length === 1;
        const rigid = physics.createBody(entity, {
            position: to.position,
            quaternion: to.quaternion,
            // A body of an articulation moves by hand, on joints: rubble's damping would be a
            // brake on the hinge whose strength does not scale with the part (see ARTICULATION_DAMPING)
            linearDamping: isMoved(mode) ? ARTICULATION_DAMPING.linear : BRICK_DAMPING.linear,
            angularDamping: isMoved(mode) ? ARTICULATION_DAMPING.angular : BRICK_DAMPING.angular,
            softCcd: single ? bricks[0].half.length() * BRICK_SOFT_CCD_REACH : ASSEMBLY_SOFT_CCD_REACH,
            gravityScale: isMoved(mode) ? 0 : 1,
            // A hand-driven part can cross a brick's thickness in one step; only a few such bodies exist
            ccd: mode === "articulated" || mode === "geared",
        });
        const assembly = new Assembly(entity, rigid);
        assembly.mode = mode;
        // Membership is a function of the size it will have, which is known up front
        assembly.membership = groupsOf(assembly, bricks.length).membership;

        const same = from === to;
        // from∘local, then to⁻¹∘that; computed with the poses copied, since either may be scratch
        const fromP = _pose.position.copy(from.position);
        const fromQ = _pose.quaternion.copy(from.quaternion);
        const toP = to.position.clone();
        const toQ = to.quaternion.clone();
        const toInv = toQ.clone().invert();

        for (const brick of bricks) {
            if (!same) {
                _p.copy(brick.local.position).applyQuaternion(fromQ).add(fromP);
                _q.copy(fromQ).multiply(brick.local.quaternion);
                brick.local.position.copy(_p).sub(toP).applyQuaternion(toInv);
                brick.local.quaternion.copy(toInv).multiply(_q);
            }
            brick.matrix.compose(brick.local.position, brick.local.quaternion, brick.scale);
            brick.assembly = assembly;
            assembly.bricks.add(brick);
            this.addCollider(assembly, brick);
        }

        rigid.refreshMass();
        rigid.boundRadius = this.boundOf(assembly);
        // Both snapshots on the pose the body was made at (the Rigid read them before it had a shape)
        rigid.previous.position.copy(toP);
        rigid.previous.quaternion.copy(toQ);
        rigid.current.position.copy(toP);
        rigid.current.quaternion.copy(toQ);

        if (field) {
            const com = rigid.body.worldCom(_rs14);
            _v.set(com.x, com.y, com.z);
            velocityAt(field, _v, _p);
            if (extraV) _p.add(extraV);
            _w.copy(field.w);
            if (extraW) _w.add(extraW);
            rigid.body.setLinvel(_p, true);
            rigid.body.setAngvel(_w, true);
        }

        ecs.add(entity, Transform, {
            position: toP.clone(),
            quaternion: toQ.clone(),
            scale: _ONE.clone(),
        });
        ecs.add(entity, PhysicsBody, { body: rigid });
        ecs.add(entity, AssemblyRef, { assembly });
        ecs.add(entity, Resting, {
            still: 0,
            anchor: toP.clone(),
            wander: 0,
            retry: 0,
            frozen: false,
            departWatch: false,
            forceFreeze: false,
        });
        // Born moving (or about to be), so in the set the per-frame systems look after
        ecs.add(entity, Loose, true);

        this._assemblies.add(assembly);
        if (mode === "fresh") {
            assembly.fresh = BREAK_FRESH_GRACE;
            this._fresh.add(assembly);
        }
        return assembly;
    }

    private destroyAssembly(assembly: Assembly): void {
        this._assemblies.delete(assembly);
        this._fresh.delete(assembly);
        this._touched.delete(assembly);
        for (const brick of assembly.bricks) this.dropCollider(brick);
        assembly.bricks.clear();
        // The body goes with the entity (PhysicsBody.onRemove)
        this._ecs.destroy(assembly.entity);
    }

    private addCollider(assembly: Assembly, brick: Brick): void {
        // The membership was decided for the assembly's final size; the size so far is not it
        const { filter } = groupsOf(assembly);
        const membership = assembly.membership;
        const wheel = brick.wheel;
        const collider = wheel ? this.physics.attachCylinder(assembly.rigid, {
            radius: wheel.radius,
            halfWidth: wheel.halfWidth,
            axis: wheel.axis,
            position: _p.copy(wheel.centre).applyQuaternion(brick.local.quaternion).add(brick.local.position),
            quaternion: brick.local.quaternion,
            mass: brick.mass,
            friction: WHEEL_FRICTION,
            membership,
            filter,
            hooks: isMoved(assembly.mode) || brick.magnet,
        }) : this.physics.attachBox(assembly.rigid, {
            half: brick.half,
            position: brick.local.position,
            quaternion: brick.local.quaternion,
            mass: brick.mass,
            skin: brick.skin,
            surface: "brick",
            membership,
            filter,
            hooks: isMoved(assembly.mode) || brick.magnet,
        });
        brick.collider = collider;
        this._byCollider.set(collider.handle, brick);
    }

    private dropCollider(brick: Brick): void {
        const collider = brick.collider;
        if (!collider) return;
        this._byCollider.delete(collider.handle);
        this.physics.detachCollider(collider);
        brick.collider = null;
    }

    /**
     * Puts every collider of an assembly in the collision groups its mode and size call for. Costs a
     * call per collider, so unless `force`d it does nothing when the membership would not change:
     * the ship shrinking by a brick must not rewrite five thousand colliders.
     */
    private applyGroups(assembly: Assembly, force = false): void {
        const { membership, filter } = groupsOf(assembly);
        if (!force && membership === assembly.membership) return;
        assembly.membership = membership;
        const groups = interactionGroups(membership, filter);
        for (const brick of assembly.bricks) brick.collider?.setCollisionGroups(groups);
    }

    /** Radius of a sphere around the body's origin that holds every brick. */
    private boundOf(assembly: Assembly): number {
        let bound = 0;
        for (const brick of assembly.bricks) {
            bound = Math.max(bound, brick.local.position.length() + brick.half.length());
        }
        return bound;
    }

    /** The pose the assembly's body really has, read from Rapier. */
    private bodyPose(assembly: Assembly, out: Pose): Pose {
        assembly.rigid.position(out.position);
        assembly.rigid.quaternion(out.quaternion);
        return out;
    }

    // ---- Taking bricks out ------------------------------------------------------------------

    /**
     * Notes that an assembly is about to lose bricks: captures how it is moving and thaws it, once
     * per frame however many bricks come out. commit() splits it afterwards.
     */
    private touch(assembly: Assembly): Field {
        let field = this._touched.get(assembly);
        if (field) return field;

        const body = assembly.rigid.body;
        const com = body.worldCom(_rs15);
        const v = body.linvel(_rs16);
        const w = body.angvel(_rs17);
        field = {
            com: new Vector3(com.x, com.y, com.z),
            v: new Vector3(v.x, v.y, v.z),
            w: new Vector3(w.x, w.y, w.z),
        };
        this._touched.set(assembly, field);
        // A body that is frozen has no velocity, and is now going to move
        this.physics.thaw(assembly.rigid);
        assembly.graph = null;
        return field;
    }

    /**
     * Frees a brick from its assembly: its collider leaves the body and it flies off as an assembly of
     * its own, moving as the point it was at was moving, plus `velocity` and `spin`. The assembly it
     * left must be split into what is still connected by commit(), which BreakSystem calls once per
     * frame after the frame's releases.
     */
    public release(brick: Brick, velocity: Vector3, spin: Vector3): Assembly | null {
        let assembly = brick.assembly;
        if (assembly.size <= 1) return null;
        if (assembly.articulation) {
            this.consolidate(assembly.articulation, "thaw", true);
            assembly = brick.assembly;
        }

        const field = this.touch(assembly);
        const pose = this.bodyPose(assembly, _pose);
        const position = brick.local.position.clone().applyQuaternion(pose.quaternion).add(pose.position);
        const quaternion = pose.quaternion.clone().multiply(brick.local.quaternion);
        const bound = brick.half.length();

        this.dropCollider(brick);
        assembly.bricks.delete(brick);
        assembly.graph = null;
        this.physics.reportRemoval(position.x, position.y, position.z, bound);

        // Re-homed onto a body of its own at its own pose, which makes its local pose the identity
        return this.createAssembly(
            [brick],
            { position: pose.position.clone(), quaternion: pose.quaternion.clone() },
            { position, quaternion },
            "fresh",
            field,
            velocity,
            spin,
        );
    }

    /**
     * Once per frame, after every release: splits each assembly that lost bricks into the pieces
     * that are still connected. The biggest piece keeps the body.
     */
    public commit(): void {
        if (this._touched.size === 0) return;

        for (const [assembly, field] of this._touched) {
            if (!this._assemblies.has(assembly)) continue;
            this.resplit(assembly, field);
        }
        this._touched.clear();
    }

    private resplit(assembly: Assembly, field: Field): void {
        if (assembly.size === 0) {
            this.destroyAssembly(assembly);
            return;
        }

        const pieces = this.components(assembly);
        if (pieces.length > 1) {
            pieces.sort((x, y) => y.length - x.length);
            const pose = this.bodyPose(assembly, { position: new Vector3(), quaternion: new Quaternion() });
            for (let i = 1; i < pieces.length; i++) {
                const piece = pieces[i];
                for (const brick of piece) {
                    this.dropCollider(brick);
                    assembly.bricks.delete(brick);
                }
                // The piece is centred on its own bricks, and turned like the body it came off
                const centre = new Vector3();
                for (const brick of piece) {
                    centre.add(_p.copy(brick.local.position).applyQuaternion(pose.quaternion).add(pose.position));
                }
                centre.divideScalar(piece.length);
                this.createAssembly(
                    piece,
                    pose,
                    { position: centre, quaternion: pose.quaternion.clone() },
                    piece.length <= ASSEMBLY_FRESH_MAX_BRICKS ? "fresh" : "normal",
                    field,
                    null,
                    null,
                );
            }
        }

        // The piece that kept the body
        assembly.graph = null;
        const rigid = assembly.rigid;
        rigid.refreshMass();
        rigid.boundRadius = this.boundOf(assembly);
        this.applyGroups(assembly);
        const com = rigid.body.worldCom(_rs18);
        _v.set(com.x, com.y, com.z);
        velocityAt(field, _v, _p);
        rigid.body.setLinvel(_p, true);
        rigid.body.setAngvel(field.w, true);
        rigid.wakeUp();
    }

    /**
     * Splits an assembly along a cut that is drawn through its bricks rather than made by taking
     * bricks out: `group` gives every brick a label, and the assembly falls apart into the pieces
     * that stay connected over links whose two ends carry the same label (a link between two
     * labels is considered broken, though nothing is removed: no brick is lost and none changes).
     * Used by ImpactSystem, which decides where a dropped set fails.
     *
     * The biggest piece keeps the body; each other piece gets one of its own, turned like the old
     * one and moving as the point it was at was moving, plus `kick` tiles/s away from `contact` (the
     * broken joint is where the structure's load was released, so the pieces leave it apart rather
     * than staying jammed in each other's boxes). Pieces are `fresh` like any piece torn off, so
     * the overlap of interlocking boxes does not throw them about. Returns the new assemblies
     * (empty when the labels cut nothing, or for an articulated assembly, which is left alone).
     */
    public fracture(
        assembly: Assembly,
        group: ReadonlyMap<Brick, number>,
        contact: Vector3,
        kick: number,
        onPiece?: (piece: Assembly) => void,
    ): Assembly[] {
        if (assembly.articulation || !this._assemblies.has(assembly)) return [];

        // Whose pieces are whose is decided now, from the labels; cutting them loose is spread over
        // frames (see FRACTURE_COLLIDER_BUDGET)
        const seen = new Set<Brick>();
        const pieces: Brick[][] = [];
        for (const start of assembly.bricks) {
            if (seen.has(start)) continue;
            const label = group.get(start) ?? 0;
            const piece: Brick[] = [start];
            seen.add(start);
            for (let i = 0; i < piece.length; i++) {
                for (const link of piece[i].links) {
                    const other = link.a === piece[i] ? link.b : link.a;
                    if (other.assembly !== assembly || seen.has(other) || (group.get(other) ?? 0) !== label) continue;
                    seen.add(other);
                    piece.push(other);
                }
            }
            pieces.push(piece);
        }
        if (pieces.length < 2) return [];
        // The biggest piece keeps the body
        pieces.sort((x, y) => y.length - x.length);
        pieces.shift();

        // touch() leaves the assembly in the set commit() resplits; if it was not in it already, it is
        // finished here and must not stay (its field would go stale before anyone commits)
        const wasTouched = this._touched.has(assembly);
        const field = this.touch(assembly);
        const job: FractureJob = { parent: assembly, pieces, next: 0, contact: contact.clone(), kick, onPiece };
        const made = this.advanceFracture(job, field, FRACTURE_COLLIDER_BUDGET);
        if (!wasTouched) this._touched.delete(assembly);
        if (job.next < job.pieces.length) this._fractures.push(job);
        return made;
    }

    /**
     * Cuts loose the next pieces of a fracture, until `budget` bricks' colliders have been rebuilt
     * (at least one piece, so a job always finishes). Each piece moves as the point of the parent it
     * came off is moving *now*, which for the later frames of a job is not how the parent moved when
     * the labels were made. Bricks that have left the parent since (a crumbled brick, say) are not
     * pieces' to take.
     */
    private advanceFracture(job: FractureJob, field: Field, budget: number): Assembly[] {
        const assembly = job.parent;
        const made: Assembly[] = [];
        if (assembly.articulation || !this._assemblies.has(assembly)) {
            job.next = job.pieces.length;
            return made;
        }

        const pose = this.bodyPose(assembly, { position: new Vector3(), quaternion: new Quaternion() });
        let spent = 0;
        while (job.next < job.pieces.length && (spent === 0 || spent < budget)) {
            const piece = job.pieces[job.next++].filter((brick) => brick.assembly === assembly && assembly.bricks.has(brick));
            if (piece.length === 0) continue;
            spent += piece.length;
            for (const brick of piece) {
                this.dropCollider(brick);
                assembly.bricks.delete(brick);
            }
            const centre = new Vector3();
            for (const brick of piece) {
                centre.add(_p.copy(brick.local.position).applyQuaternion(pose.quaternion).add(pose.position));
            }
            centre.divideScalar(piece.length);
            const away = centre.clone().sub(job.contact);
            away.z = Math.max(away.z, 0) + 1;
            away.normalize().multiplyScalar(job.kick);
            const created = this.createAssembly(
                piece,
                pose,
                { position: centre, quaternion: pose.quaternion.clone() },
                piece.length <= ASSEMBLY_FRESH_MAX_BRICKS ? "fresh" : "normal",
                field,
                away,
                null,
            );
            made.push(created);
            job.onPiece?.(created);
        }
        if (spent === 0) return made;

        assembly.graph = null;
        const rigid = assembly.rigid;
        rigid.refreshMass();
        rigid.boundRadius = this.boundOf(assembly);
        this.applyGroups(assembly);
        const com = rigid.body.worldCom(_rs19);
        _v.set(com.x, com.y, com.z);
        velocityAt(field, _v, _p);
        rigid.body.setLinvel(_p, true);
        rigid.body.setAngvel(field.w, true);
        rigid.wakeUp();
        return made;
    }

    /** How a body is moving right now, for pieces that leave it later than the break that decided them. */
    private fieldOf(assembly: Assembly): Field {
        const body = assembly.rigid.body;
        const com = body.worldCom(_rs20);
        const v = body.linvel(_rs21);
        const w = body.angvel(_rs22);
        return { com: new Vector3(com.x, com.y, com.z), v: new Vector3(v.x, v.y, v.z), w: new Vector3(w.x, w.y, w.z) };
    }

    /** The connected components of an assembly's bricks over every link between two of its bricks. */
    private components(assembly: Assembly): Brick[][] {
        // Visited bricks carry the walk's stamp instead of going into a Set: this runs over every
        // brick of the assembly each frame a blast takes bricks out of it, which for the Falcon is
        // five thousand Set insertions and lookups per commit (3.8 ms measured against well under
        // one with a stamp). A brick whose assembly is this one is in its brick set by construction:
        // every path that takes a brick out of the set re-homes it in the same breath.
        const stamp = ++_walkStamp;
        const pieces: Brick[][] = [];
        for (const start of assembly.bricks) {
            if (start.mark === stamp) continue;
            const piece: Brick[] = [start];
            start.mark = stamp;
            for (let i = 0; i < piece.length; i++) {
                const brick = piece[i];
                for (const link of brick.links) {
                    const other = link.a === brick ? link.b : link.a;
                    if (other.mark === stamp || other.assembly !== assembly) continue;
                    other.mark = stamp;
                    piece.push(other);
                }
            }
            pieces.push(piece);
        }
        return pieces;
    }

    /** Ends the grace of fresh pieces whose time is up. Once per frame. */
    public update(deltaT: number): void {
        for (let i = this._fractures.length - 1; i >= 0; i--) {
            const job = this._fractures[i];
            if (this._assemblies.has(job.parent)) this.advanceFracture(job, this.fieldOf(job.parent), FRACTURE_COLLIDER_BUDGET);
            else job.next = job.pieces.length;
            if (job.next >= job.pieces.length) this._fractures.splice(i, 1);
        }
        if (this._fresh.size === 0) return;
        for (const assembly of this._fresh) {
            assembly.fresh -= deltaT;
            if (assembly.fresh > 0) continue;
            this._fresh.delete(assembly);
            if (assembly.mode !== "fresh") continue;
            assembly.mode = "normal";
            this.applyGroups(assembly, true);
        }
    }

    // ---- Questions --------------------------------------------------------------------------

    public brickOfCollider(handle: number): Brick | undefined {
        return this._byCollider.get(handle);
    }

    /** Whether a shot or blast would break this brick off: it is in a structure and not already going. */
    public isBreakable(brick: Brick): boolean {
        return !brick.queued && brick.assembly.size >= 2;
    }

    /** BreakSystem tells us which bricks it has queued, so rays can look through them. */
    public setQueued(brick: Brick, queued: boolean): void {
        if (brick.queued === queued) return;
        brick.queued = queued;
        this._queued += queued ? 1 : -1;
    }

    /**
     * The first thing a ray hits. Projectiles look straight through bricks that are already on their
     * way out of the model, so a rocket does not explode against a brick that is about to vanish.
     */
    public castRay(from: Vector3, direction: Vector3, maxDistance: number, mask = WEAPON_MASK): RayHit | null {
        const include =
            mask === PROJECTILE_MASK && this._queued > 0
                ? (collider: number) => !this._byCollider.get(collider)?.queued
                : undefined;
        return this.physics.raycast(from, direction, maxDistance, mask, include);
    }

    /**
     * The breakable bricks whose colliders touch a sphere, nearest to its centre first, at most
     * `limit` of them. A blast reaches far more bricks than there is any budget to break, so
     * whatever is dropped is the outermost, which leaves a crater centred on the explosion.
     */
    public bricksInSphere(center: Vector3, radius: number, limit: number): Brick[] {
        if (limit <= 0 || radius <= 0) return [];

        const found: { brick: Brick; distanceSq: number }[] = [];
        const ball = new RAPIER.Ball(radius);
        this.physics.world.intersectionsWithShape(center, _ballRotation, ball, (collider) => {
            const brick = this._byCollider.get(collider.handle);
            if (!brick || !this.isBreakable(brick)) return true;
            this.brickWorld(brick, _p, _q);
            found.push({ brick, distanceSq: _p.distanceToSquared(center) });
            return true;
        });

        found.sort((a, b) => a.distanceSq - b.distanceSq);
        if (found.length > limit) found.length = limit;
        return found.map((entry) => entry.brick);
    }

    /** A brick's world pose: its assembly's body pose (as of the last physics step) times its own. */
    public brickWorld(brick: Brick, position: Vector3, quaternion: Quaternion): void {
        const { current } = brick.assembly.rigid;
        position.copy(brick.local.position).applyQuaternion(current.quaternion).add(current.position);
        quaternion.copy(current.quaternion).multiply(brick.local.quaternion);
    }

    /**
     * The colliders an assembly could be standing on: those within FREEZE_SUPPORT_BAND of its
     * lowest point. The list is reused; use it before calling again.
     */
    public supportColliders(assembly: Assembly): RAPIER.Collider[] {
        const out = this._support;
        out.length = 0;
        if (assembly.size === 1) {
            for (const brick of assembly.bricks) if (brick.collider) out.push(brick.collider);
            return out;
        }

        const { current } = assembly.rigid;
        // A brick's height is its local position dotted with world-up expressed in the body's frame:
        // one rotation of (0,0,1) for the whole assembly instead of one per brick, twice over. For
        // the Falcon this was 2 ms a try, and a ship that is still settling tries every
        // FREEZE_FOOTING_RETRY seconds.
        const up = _up.set(0, 0, 1).applyQuaternion(_inv.copy(current.quaternion).invert());
        const base = current.position.z;
        let lowest = Infinity;
        for (const brick of assembly.bricks) {
            lowest = Math.min(lowest, brick.local.position.dot(up) + base - reachOf(brick));
        }
        const limit = lowest + FREEZE_SUPPORT_BAND;
        for (const brick of assembly.bricks) {
            // A tyre is always a candidate: its bottom is the cylinder's, which the box-diagonal estimate overshoots
            if ((brick.wheel || brick.local.position.dot(up) + base - reachOf(brick) <= limit) && brick.collider) out.push(brick.collider);
        }
        return out;
    }

    /** The box around an assembly's bricks, loosely: each brick counts as a sphere of its half diagonal. */
    public worldBounds(assembly: Assembly, out: Box3): Box3 {
        const { current } = assembly.rigid;
        out.makeEmpty();
        for (const brick of assembly.bricks) {
            _p.copy(brick.local.position).applyQuaternion(current.quaternion).add(current.position);
            const r = brick.half.length();
            out.expandByPoint(_v.copy(_p).subScalar(r));
            out.expandByPoint(_v.copy(_p).addScalar(r));
        }
        return out;
    }

    public stats(): { assemblies: number; bricks: number; largest: number; singles: number; structures: number } {
        let bricks = 0;
        let largest = 0;
        let singles = 0;
        let structures = 0;
        for (const assembly of this._assemblies) {
            bricks += assembly.size;
            largest = Math.max(largest, assembly.size);
            if (assembly.size === 1) singles++;
            if (assembly.size > ASSEMBLY_DEBRIS_MAX_BRICKS) structures++;
        }
        return { assemblies: this._assemblies.size, bricks, largest, singles, structures };
    }

    /** Every assembly alive. For tests and tools; not a thing to walk each frame. */
    public get all(): ReadonlySet<Assembly> {
        return this._assemblies;
    }

    // ---- Sections ---------------------------------------------------------------------------

    /**
     * The sections of an assembly (fixed-connected components of its bricks), the movable joints
     * between them, and a BFS spanning tree from the heaviest section. Cached.
     */
    public sectionGraph(assembly: Assembly): SectionGraph {
        if (assembly.graph) return assembly.graph;

        const bricks = [...assembly.bricks];
        const index = new Map<Brick, number>(bricks.map((brick, i) => [brick, i]));
        const parent = Int32Array.from(bricks, (_, i) => i);
        const find = (i: number): number => {
            while (parent[i] !== i) {
                parent[i] = parent[parent[i]];
                i = parent[i];
            }
            return i;
        };
        const movable: Link[] = [];
        for (const brick of bricks) {
            for (const link of brick.links) {
                if (link.a !== brick) continue; // each link once
                const other = index.get(link.b);
                if (other === undefined) continue;
                if (link.kind === "fixed") parent[find(index.get(brick)!)] = find(other);
                else movable.push(link);
            }
        }

        const groups = new Map<number, Brick[]>();
        bricks.forEach((brick, i) => {
            const root = find(i);
            let list = groups.get(root);
            if (!list) groups.set(root, (list = []));
            list.push(brick);
        });
        const sections: Section[] = [...groups.values()]
            // Treads and hoses can contribute dozens of tiny subparts to a light section.
            .map(members => ({ members, mass: members.reduce((sum, b) => sum + b.mass, 0) }))
            .sort((x, y) => y.mass - x.mass)
            .map(x => x.members)
            .map((members, id) => ({ id, bricks: members }));
        const sectionOf = new Map<Brick, Section>();
        for (const section of sections) for (const brick of section.bricks) sectionOf.set(brick, section);

        const joints: JointEdge[] = [];
        const edges = new Map<Section, JointEdge[]>(sections.map((section) => [section, []]));
        let lockedJoints = 0;
        for (const link of movable) {
            const a = sectionOf.get(link.a);
            const b = sectionOf.get(link.b);
            if (!a || !b) continue;
            if (a === b) {
                lockedJoints++;
                continue;
            }
            const edge: JointEdge = { link, a, b };
            joints.push(edge);
            edges.get(a)!.push(edge);
            edges.get(b)!.push(edge);
        }

        const root = sections[0];
        const parentOf = new Map<Section, { section: Section; joints: JointEdge[] } | null>([[root, null]]);
        const children = new Map<Section, Section[]>(sections.map((section) => [section, []]));
        const depth = new Map<Section, number>([[root, 0]]);
        const queue: Section[] = [root];
        for (let i = 0; i < queue.length; i++) {
            const section = queue[i];
            for (const edge of edges.get(section)!) {
                const other = edge.a === section ? edge.b : edge.a;
                if (parentOf.has(other)) continue;
                const parallel = edges.get(section)!.filter((e) => (e.a === section ? e.b : e.a) === other);
                parentOf.set(other, { section, joints: parallel });
                children.get(section)!.push(other);
                depth.set(other, depth.get(section)! + 1);
                queue.push(other);
            }
        }

        assembly.graph = {
            assembly,
            sections,
            sectionOf,
            joints,
            edges,
            root,
            parent: parentOf,
            children,
            depth,
            lockedJoints,
        };
        return assembly.graph;
    }

    /** The sections from the root down to `section`, both ends included. */
    public pathTo(graph: SectionGraph, section: Section): Section[] {
        const path: Section[] = [];
        let at: Section | undefined = section;
        while (at) {
            path.push(at);
            at = graph.parent.get(at)?.section;
        }
        return path.reverse();
    }

    /**
     * The sections to split off for a grab of `target`: one group per section on the path below the
     * root (and on the path to every gear that must turn with the grab: see planArticulation).
     * Group i is path[i+1] plus everything that hangs off it (its subtree in the spanning tree)
     * except what hangs off the next section on the path, so that each group moves with the
     * section it carries. What is left, the root section and everything hanging off it elsewhere,
     * is the root side. Empty for the root section itself: that is a free grab, not an articulation.
     * Ordered parents before children (shallowest first), which is the order multibody joints
     * have to be made in.
     */
    public articulationGroups(graph: SectionGraph, target: Section): Section[][] {
        return this.planArticulation(graph, target).groups;
    }

    /**
     * Everything a grab of `grabbed` needs split off and coupled. A section whose every joint to
     * its parent is a weld during a grab cannot move against it, so grabbing it is grabbing the
     * parent (and so on up, to the root: a free grab); that is `target`.
     *
     * Gears: every gear brick on the target section or hanging off it (it moves with the hand) is
     * followed to the brick it meshes with. If that brick's section is not already moving with the hand
     * and hangs from its parent by a revolute joint, it is split off too (with the path of sections
     * above it, to wherever that joins the moving ones) and coupled, and its own meshes are followed
     * in turn: a train of gears. A section reached twice is coupled once, which is also what keeps a ring
     * of gears from being followed round forever. A partner that cannot turn (the root section,
     * a weld, a section the hand's own chain passes through) is left as it is.
     */
    public planArticulation(graph: SectionGraph, grabbed: Section): ArticulationPlan {
        let target = grabbed;
        while (target !== graph.root) {
            const parent = graph.parent.get(target);
            if (!parent || parent.joints.some((e) => grabbedKind(e.link) !== "fixed")) break;
            target = parent.section;
        }
        if (target === graph.root) return { groups: [], target, gears: [] };

        const moving = new Set<Section>(this.pathTo(graph, target));
        this.addRope(graph, moving, target);
        return { ...this.closeMechanism(graph, moving, target), target };
    }

    /**
     * For a brick of the hull's own section that is part of a mechanism (a gear, a wheel, or an axle
     * or pin welded to one): the brick of a section that can turn, if one is within a few welds.
     * Null for an ordinary hull brick, whose grab stays a free hold.
     */
    public mechanismInput(graph: SectionGraph, brick: Brick): Brick | null {
        const seen = new Set<Brick>([brick]);
        let frontier = [brick];
        for (let depth = 0; depth < 3 && frontier.length; depth++) {
            const next: Brick[] = [];
            for (const at of frontier) {
                if (at.gears.length > 0 || at.wheel || at.hub) {
                    const section = graph.sectionOf.get(at);
                    if (section && section !== graph.root) return at;
                }
                // Thin welded neighbours only: an axle, not the hull plate it passes through
                for (const link of at.links) {
                    if (link.kind !== "fixed") continue;
                    const other = link.a === at ? link.b : link.a;
                    if (seen.has(other)) continue;
                    seen.add(other);
                    const thin = [other.half.x, other.half.y, other.half.z].sort((x, y) => x - y);
                    if (thin[1] <= 0.12 || other.gears.length > 0 || other.wheel) next.push(other);
                }
            }
            frontier = next;
        }
        return null;
    }

    /** A supporting plate can belong to another assembly. Frozen bodies have
     * no contact manifold, so use the collider shapes at the instant of pickup. */
    private ignoreSupport(art: Articulation, brick: Brick): void {
        const collider = brick.collider!;
        const centre = collider.translation(_rs23);
        const radius = reachOf(brick) + ARTICULATION_PAIR_MARGIN;
        for (const other of this._assemblies) {
            if (other.articulation === art) continue;
            other.rigid.position(_wp1);
            if (_wp1.distanceToSquared(centre) > (other.rigid.boundRadius + radius) ** 2) continue;
            for (const mate of other.bricks) {
                if (!mate.collider) continue;
                const contact = collider.contactCollider(mate.collider, ARTICULATION_PAIR_MARGIN);
                if (contact && contact.normal1.z < -0.99) this.physics.ignorePair(collider, mate.collider);
            }
        }
    }

    /** Start independent hanging loads under gravity when a model enters the stage. */
    public settleLooseAxles(): void {
        const roots = new Set(this.links.filter(l => l.loose || l.slideLimits).map(l => l.a.assembly));
        for (const assembly of roots) {
            if (assembly.held) continue;
            const graph = this.sectionGraph(assembly);
            const groups = [...this.looseLoads(graph)].map(section => [section]);
            if (groups.length) this.letSwing(this.articulate(graph, groups, [], true));
        }
    }

    private looseLoads(graph: SectionGraph): Set<Section> {
        const moving = new Set<Section>();
        // Release off-centre loads on plain axle bearings on independent leaves.
        // A concentric shaft has no gravitational moment of its own.
        for (const section of graph.sections) {
            if (section === graph.root || graph.children.get(section)!.length) continue;
            if (this.closures.some(c => graph.sectionOf.get(c.a) === section || graph.sectionOf.get(c.b) === section)) continue;
            const up = graph.parent.get(section)!;
            if (!up.joints.every(e => e.link.loose || e.link.slideLimits)) continue;
            if (section.bricks.some(b => b.gears.length || b.wheel)) continue;
            this.jointFrame(up.joints[0].link, _p, _v);
            _w.set(0, 0, 0);
            let mass = 0;
            for (const b of section.bricks) {
                _w.addScaledVector(b.local.position, b.mass);
                mass += b.mass;
            }
            if (_w.divideScalar(mass).sub(_p).cross(_v).length() > 0.05) moving.add(section);
        }
        return moving;
    }

    /**
     * What a gravity-gun grab of a set turns into: the movable sections (ones that hang from their
     * parent by a joint that is not a weld: a door, a flap, a turret, a wheel, a gear) are split off
     * as bodies of their own, so that on the stick they hang from the held body on their joints
     * under gravity (see GravityGun), a car dragged along the ground rolls on its wheels and what
     * they drive turns. A section that is welded to a movable parent rides with it, one that is
     * welded to the hull stays with the hull. Empty groups: nothing moves.
     *
     * Not every movable section: the heaviest GRAB_DANGLE_MAX_PARTS of those that hang directly from
     * the hull, weigh at least GRAB_DANGLE_MIN_MASS and are light enough for the stick (see the ratios) (a flap on a door goes with its door: a chain
     * of free joints under a free root did not hold, see GRAB_DANGLE_MIN_MASS). A set is full of single-brick hinges (the Falcon has 354 movable
     * sections, 308 of them 0.02 kg) which a multibody cannot solve against a hull a thousand times
     * heavier (measured: they span at hundreds of rad/s and the watchdog ended the grab), and
     * which show nothing when they dangle. The rest stay welded to whatever they hang from. Gears are not
     * coupled to each other as planArticulation couples them (a spring-damper stiff enough to turn
     * a train is unstable against parts a hundredth of the hull's weight: measured 140 rad/s against
     * 27 without): on the stick every part turns freely on its own joint.
     */
    public planDangle(graph: SectionGraph): ArticulationPlan {
        const candidates: { section: Section; mass: number }[] = [];
        for (const section of graph.sections) {
            if (section === graph.root) continue;
            const up = graph.parent.get(section);
            if (!up || up.section !== graph.root || !up.joints.some((e) => grabbedKind(e.link) !== "fixed")) continue;
            if (up.joints.every((e) => e.link.kind === "rope")) continue; // ropes have their own budget, below
            let mass = 0;
            for (const brick of section.bricks) mass += brick.mass;
            if (mass >= GRAB_DANGLE_MIN_MASS) candidates.push({ section, mass });
        }
        candidates.sort((x, y) => y.mass - x.mass);
        // What hangs must be light enough for the stick to hold steady (GRAB_DANGLE_MAX_PART_RATIO, _TOTAL_RATIO)
        const hull = graph.root.bricks.reduce((sum, brick) => sum + brick.mass, 0);
        const moving = new Set<Section>();
        let hanging = 0;
        for (const { section, mass } of candidates) {
            if (moving.size >= GRAB_DANGLE_MAX_PARTS) break;
            if (mass > hull * GRAB_DANGLE_MAX_PART_RATIO || hanging + mass > hull * GRAB_DANGLE_MAX_TOTAL_RATIO) continue;
            moving.add(section);
            hanging += mass;
        }
        // Ropes (chains, hoses, strings) hang whole, whatever they weigh: their segments are merged to a sensible mass
        // by the tool and floored at MECHANISM_MIN_MASS, and ROPE_MAX_LIVE_SEGMENTS bounds what they cost
        // A rope is live whole or not at all: one cut short would leave its tail riding the last live segment
        let ropeSegments = 0;
        for (const rope of this.ropes(graph)) {
            if (ropeSegments + rope.length > ROPE_MAX_LIVE_SEGMENTS) continue;
            for (const section of rope) moving.add(section);
            ropeSegments += rope.length;
        }
        if (moving.size === 0) return { groups: [], target: graph.root, gears: [] };

        moving.add(graph.root);
        return { groups: this.splitGroups(graph, moving), target: graph.root, gears: [] };
    }

    /** The closure of a set of moving sections over meshes and the joints behind them; see planArticulation. */
    private closeMechanism(graph: SectionGraph, moving: Set<Section>, target?: Section): { groups: Section[][]; gears: GearLink[] } {
        // The mechanism: the closure of the grab over gear and rack meshes (both ways: a partner on
        // the grab's own path is coupled too) and, from every section a mesh drives, the movable
        // joints behind it (a rack's steering arms). What hangs off the target and takes no part
        // in a mesh moves with it as one body. A partner that does hang off it (a differential's
        // gear on a carrier on the grabbed axle) is split off, or it could not turn.
        const gears: GearLink[] = [];
        const seen = new Set<Gear>();
        const reached = new Set<Section>(moving);
        const tied = new Set<Section>();
        let count = 0;
        const queue = [...moving].filter(s => s !== graph.root);
        const isRack = (s: Section) => s.bricks.some(b => b.gears.some(g => g.rack && g.b === b));
        const movable = (section: Section): boolean => {
            const up = graph.parent.get(section);
            return !!up && up.joints.some((e) => grabbedKind(e.link) !== "fixed");
        };
        const admit = (section: Section): void => {
            reached.add(section);
            count++;
            for (const s of this.pathTo(graph, section)) {
                if (s === graph.root || moving.has(s)) continue;
                moving.add(s);
                if (s !== section) {
                    // An ancestor pulled in on the way: its own gears come along
                    reached.add(s);
                    queue.push(s);
                }
            }
            queue.push(section);
        };
        for (let i = 0; i < queue.length; i++) {
            const here = queue[i];
            for (const brick of here.bricks) {
                for (const gear of brick.gears) {
                    if (seen.has(gear)) continue;
                    const other = gear.a === brick ? gear.b : gear.a;
                    const section = graph.sectionOf.get(other);
                    if (!section || section === here || section === graph.root) continue;
                    if (!reached.has(section)) {
                        if (!movable(section) || count >= MECHANISM_MAX_SECTIONS) continue;
                        admit(section);
                    }
                    seen.add(gear);
                    gears.push({ a: gear.a, b: gear.b, ratio: gear.ratio, axisA: gear.axisA, axisB: gear.axisB, rack: gear.rack, oneWay: gear.oneWay });
                }
            }
            // Follow rack tie rods in either direction. A rotating shaft
            // transmits torque through its meshes, not every nearby bearing.
            // A tie rod is not the end of the steering: the pin on the rack, the ball-jointed rod, the
            // spindle it turns and the wishbone ball it hangs on all belong to the linkage, so from a
            // section reached through a rack the BALL joints are followed on (`tied`). Stopping at the
            // pin left the spindles on the hull, and their closures then held the rack still.
            const rack = isRack(here);
            const linkage = tied.has(here);
            for (const link of this.closures) {
                const sa = graph.sectionOf.get(link.a);
                const sb = graph.sectionOf.get(link.b);
                const other = sa === here ? sb : sb === here ? sa : null;
                if (!other || reached.has(other) || count >= MECHANISM_MAX_SECTIONS) continue;
                if ((rack || isRack(other)) && movable(other)) { tied.add(other); admit(other); }
                else if (linkage && link.kind === "spherical" && movable(other)) { tied.add(other); admit(other); }
            }
            if (!rack && !linkage) continue;
            for (const edge of graph.edges.get(here)!) {
                if (grabbedKind(edge.link) === "fixed" || (!rack && edge.link.kind !== "spherical")) continue;
                const other = edge.a === here ? edge.b : edge.a;
                if (other === graph.root || reached.has(other) || count >= MECHANISM_MAX_SECTIONS) continue;
                if (!movable(other)) continue;
                tied.add(other);
                admit(other);
            }
        }

        // A passive sliding carriage supporting a shaft stays on the hull
        // during transmission drive. Racks and directly pulled slides still move.
        if (gears.length) {
            for (const section of moving) {
                if (section === target || section.bricks.some(b => b.gears.length)) continue;
                if (graph.parent.get(section)?.joints.every(e => grabbedKind(e.link) === "prismatic")) moving.delete(section);
            }
        }

        const groups = this.splitGroups(graph, moving);
        return { groups, gears };
    }

    /**
     * One group per moving section: the section and whatever hangs off it that is not itself moving
     * (its subtree in the spanning tree, less the subtrees of moving sections below it), so that each
     * group moves with the section it carries. Parents before children, which is the order multibody
     * joints have to be made in.
     */
    private splitGroups(graph: SectionGraph, moving: Set<Section>): Section[][] {
        const groups: Section[][] = [];
        for (const head of moving) {
            if (head === graph.root) continue;
            const group: Section[] = [];
            const pending = [head];
            while (pending.length) {
                const section = pending.pop()!;
                group.push(section);
                for (const child of graph.children.get(section)!) {
                    if (!moving.has(child)) pending.push(child);
                }
            }
            groups.push(group);
        }
        groups.sort((x, y) => graph.depth.get(x[0])! - graph.depth.get(y[0])!);
        return groups;
    }

    // ---- Articulation -----------------------------------------------------------------------

    /**
     * Splits `groups` of sections off the assembly of `graph` into their own bodies and joins them
     * to each other and to what is left with Rapier multibody joints, so that dragging one of them moves the
     * others as a hand on the real thing would. See the header for what comes back.
     *
     * The assembly itself becomes the root side: every brick not in a group stays on it, and it is
     * held fixed. The new bodies are created at the assembly's pose, each in its own collision
     * group that touches only the ground and the player, with gravity scale 0. Every movable link of
     * the graph whose two bricks end up on different bodies becomes a joint of its kind (a
     * multibody one along the spanning tree, an impulse one for the extras); links inside one body
     * are locked, as they always were.
     */
    public articulate(graph: SectionGraph, groups: Section[][], gears: GearLink[] = [], rootFree = false, drag?: { section: Section; motion: Vector3 }): Articulation {
        const root = graph.assembly;
        if (root.articulation) throw new Error("This assembly is already articulated");
        const inGroup = new Set<Section>();
        for (const group of groups) {
            for (const section of group) {
                if (graph.sectionOf.get(section.bricks[0]) !== section || inGroup.has(section)) {
                    throw new Error("Articulation groups must be disjoint sections of the graph's assembly");
                }
                inGroup.add(section);
            }
        }

        // Which pairs of bricks already touch, found now while every brick is still in the one frame
        // (the colliders are remade below, so the pairs are kept as bricks). Plain geometry rather
        // than a Rapier query: the broad-phase only sees colliders after a step, and a grab can
        // follow the last release within the same frame.
        const bodyOf = new Map<Brick, number>();
        groups.forEach((group, i) => group.forEach((section) => section.bricks.forEach((b) => bodyOf.set(b, i))));
        const touching: [Brick, Brick][] = [];
        // A slider runs in a guide that its box never clears by much: its bricks keep a wider berth
        // A wheel's rim and axle bricks turn through whatever is round them, like a gear: swept, not boxed
        const sweeping = new Set<Brick>();
        for (const group of groups) {
            if (!group.some((section) => section.bricks.some((b) => b.wheel || b.gears.length))) continue;
            for (const section of group) for (const brick of section.bricks) sweeping.add(brick);
        }
        const sliding = new Set<Brick>();
        for (const group of groups) {
            const up = graph.parent.get(group[0]);
            if (up && up.joints.some((e) => grabbedKind(e.link) === "prismatic")) {
                for (const section of group) for (const brick of section.bricks) sliding.add(brick);
            }
        }
        // Centre and reach of every brick of the root as plain numbers: this is moving bricks times
        // ship bricks, and the vector maths of the exact test would make a grab start visibly hitch
        const mates = [...root.bricks];
        const flat = new Float64Array(mates.length * 4);
        mates.forEach((mate, i) => {
            const p = mate.local.position;
            flat.set([p.x, p.y, p.z, mate.half.length() + mate.skin], i * 4);
        });
        for (const [brick, index] of bodyOf) {
            const c = brick.local.position;
            const margin = sliding.has(brick) ? MECHANISM_SLIDE_PAIR_MARGIN : ARTICULATION_PAIR_MARGIN;
            const own = brick.half.length() + brick.skin + margin;
            for (let i = 0; i < mates.length; i++) {
                const reach = own + flat[i * 4 + 3];
                const dx = flat[i * 4] - c.x;
                if (dx > reach || dx < -reach) continue;
                const dy = flat[i * 4 + 1] - c.y;
                if (dy > reach || dy < -reach) continue;
                const dz = flat[i * 4 + 2] - c.z;
                if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
                const mate = mates[i];
                if (bodyOf.get(mate) === index) continue;
                // A gear turns through everything within its own radius, whatever its box is at the moment
                if (brick.gears.length > 0 || sweeping.has(brick) || bodiesCloser(brick, mate, brick.skin + mate.skin + margin)) touching.push([brick, mate]);
            }
        }

        // The root holds still: fixed where it is, whatever it was doing. Not switched off for a
        // step as freeze() usually does: it is about to be the root of multibody joints.
        // (rootFree: a set dragged along on its wheels: the root is the hand's, not fixed)
        if (!rootFree) this.physics.freeze(root.rigid, false);
        root.rigid.held = true;
        root.mode = "normal";
        const pose = this.bodyPose(root, { position: new Vector3(), quaternion: new Quaternion() });

        const articulation: Articulation = {
            root,
            bodies: [],
            joints: [],
            closures: [],
            graph,
            gears: null,
            snapshot: new Map(),
            safeRoot: pose,
            spin: null,
            free: rootFree,
            ended: false,
        };
        for (const brick of bodyOf.keys()) articulation.snapshot.set(brick, { p: brick.local.position.clone(), q: brick.local.quaternion.clone() });

        // The sections with a coupled gear on them: their bodies are made `geared`
        const geared = new Set<Section>();
        for (const g of gears) {
            const a = graph.sectionOf.get(g.a);
            const b = graph.sectionOf.get(g.b);
            if (a) geared.add(a);
            if (b) geared.add(b);
        }
        for (const group of groups) {
            const bricks: Brick[] = [];
            for (const section of group) bricks.push(...section.bricks);
            for (const brick of bricks) {
                this.dropCollider(brick);
                root.bricks.delete(brick);
            }
            // Same pose and frame as the root, so brick poses and joint anchors are unchanged
            const body = this.createAssembly(bricks, pose, pose, group.some((s) => geared.has(s)) ? "geared" : group.every((s) => this.isRopeSection(graph, s)) ? "rope" : "articulated", null, null, null);
            // A gear of a few grams on a hull of kilograms is a mass ratio the multibody solver does not hold
            // A body on a steering ball (a tie rod, a spindle) is never lighter than MECHANISM_STEERING_MIN_MASS: a 0.05 kg rod between a
            // rack and a 5 kg wheel is the mass ratio the multibody solver does not hold
            const steering = bricks.some((b) => b.links.some((l) => l.stiff) || this.closures.some((c) => c.stiff && (c.a === b || c.b === b)));
            const floor = group.every((s) => this.isRopeSection(graph, s)) ? ROPE_MIN_MASS : steering ? MECHANISM_STEERING_MIN_MASS : MECHANISM_MIN_MASS;
            if (body.rigid.mass < floor) {
                body.rigid.body.setAdditionalMass(floor - body.rigid.mass, true);
                body.rigid.refreshMass();
            }
            body.rigid.held = true;
            body.articulation = articulation;
            articulation.bodies.push(body);
        }
        root.articulation = articulation;
        root.graph = graph;
        root.rigid.refreshMass();
        // Weight is the structure's, not the body's: every section of a heavy set is immovable to the player
        let structureMass = root.rigid.mass;
        for (const body of articulation.bodies) structureMass += body.rigid.mass;
        root.rigid.setStructureMass(structureMass);
        for (const body of articulation.bodies) body.rigid.setStructureMass(structureMass);

        for (const [a, b] of touching) {
            if (a.collider && b.collider) this.physics.ignorePair(a.collider, b.collider);
        }

        // Joints. The tree edges first (parents before children: `groups` is ordered by depth):
        // each moving section is joined to the section it hangs from by a multibody joint, which
        // cannot be pulled apart. At most one per section: when several links join the same two
        // sections, one of them (a revolute one if there is one) is the multibody joint and the
        // rest are impulse joints, as is any link that closes a loop (a multibody cannot have one).
        const treeEdges = new Set<JointEdge>();
        // The line of each tree hinge, by the pair of sections it joins, so that a second pin
        // through the very same line (a hinge made of three pins) is recognised as redundant
        const hingeLines: { anchor: Vector3; axis: Vector3; bodies: Assembly[] }[] = [];
        const slides: { bodies: [Assembly, Assembly]; axis: Vector3 }[] = [];
        for (const group of groups) {
            const section = group[0];
            const up = graph.parent.get(section);
            if (!up) continue;
            const edge = up.joints.find((e) => grabbedKind(e.link) === "revolute") ?? up.joints[0];
            const { link } = edge;
            const a = link.a.assembly;
            const b = link.b.assembly;
            if (a === b || !link.frames) continue;
            treeEdges.add(edge);
            const parentIsA = edge.a === up.section;
            const sign = parentIsA ? 1 : -1;
            const parent = parentIsA ? a : b;
            const child = parentIsA ? b : a;
            this.jointFrame(link, _p, _v);
            if (rootFree && (link.loose || link.slideLimits) && child.mode !== "geared") {
                this.physics.setGravityScale(child.rigid, 1);
            }
            let kind = grabbedKind(link);
            // One constrained DOF per grab: along the axle when pulled along it,
            // around it otherwise. Never allow axial travel on a captured pin.
            const axial = drag?.section === section && !gears.length && link.slideLimits &&
                up.joints.every(e => e.link.slideLimits) &&
                Math.abs(_w.copy(_v).applyQuaternion(pose.quaternion).dot(drag.motion)) > 0.8 * drag.motion.length();
            if (axial) kind = "prismatic";
            // A vertical pivot cannot resolve a floor penetration by turning.
            // Even a minute tilt can produce enormous corrective angular speeds
            // on a planted foot. Steering forks also carry a grounded wheel.
            const vertical = Math.abs(_w.copy(_v).applyQuaternion(pose.quaternion).z) > 0.999;
            if (!rootFree && kind === "revolute" && (vertical || group.some(s => s.bricks.some(b => b.wheel)))) {
                const mask = interactionGroups(child.membership, ALL_GROUPS & ~CollisionGroups.default);
                for (const brick of child.bricks) {
                    if (!brick.collider) continue;
                    brick.collider.setCollisionGroups(mask);
                    this.ignoreSupport(articulation, brick);
                }
            }
            if (kind === "revolute") hingeLines.push({ anchor: _p.clone(), axis: _v.clone(), bodies: [a, b] });
            if (kind === "prismatic") slides.push({ bodies: [a, b], axis: _v.clone() });

            let hinge: Hinge | null = null;
            if (kind === "prismatic") {
                const lim = axial ? link.slideLimits : link.limits;
                const start = axial ? link.travel ?? 0 : link.angle;
                hinge = new Hinge(parent.rigid, child.rigid, _v.clone(), _p.clone(), sign * start,
                    lim ? (sign === 1 ? lim[0] : -lim[1]) : null, lim ? (sign === 1 ? lim[1] : -lim[0]) : null, true);
            } else if (kind === "revolute") {
                // A gear turns freely: whatever limits the data puts on its hinge (the excavator's
                // are [0, 0]) would pin the whole train, so a geared body is not limited
                const lim = child.mode === "geared" ? null : this.limitsOf(link, up.joints);
                hinge = new Hinge(
                    parent.rigid,
                    child.rigid,
                    _v.clone(),
                    _p.clone(),
                    sign * link.angle,
                    lim ? (sign === 1 ? lim[0] : -lim[1]) : null,
                    lim ? (sign === 1 ? lim[1] : -lim[0]) : null,
                );
            }
            const travel: [number, number] | undefined = hinge?.linear && hinge.lo !== null && hinge.hi !== null
                ? [hinge.lo - hinge.angle, hinge.hi - hinge.angle] : undefined;
            const joint = this.physics.createMultibodyJoint(parent.rigid, child.rigid, kind, _p, _v, travel);
            const entry: ArticulationJoint = { link, a, b, joint, multibody: true, hinge, sign };
            if (kind === "rope") {
                entry.rope = { anchor: _p.clone(), stiff: !!link.stiff };
                // A rope sags: weight on every segment but the one the hand has (its drive carries that one)
                if (!drag || !group.includes(drag.section)) this.physics.setGravityScale(child.rigid, 1);
            }
            if (kind === "spherical") {
                // Each body's stem as it lies in the shared frame now: the cone is measured between the two, so a
                // limb left bent by an earlier grab keeps its cone about the bend the model was built with
                const stemOnA = link.frames.axisA.clone().applyQuaternion(link.a.local.quaternion);
                const stemOnB = link.frames.axisB.clone().applyQuaternion(link.b.local.quaternion);
                entry.ball = { anchor: _p.clone(), stemParent: sign === 1 ? stemOnA : stemOnB, stemChild: sign === 1 ? stemOnB : stemOnA, cone: link.cone ?? BALL_DEFAULT_CONE };
            }
            articulation.joints.push(entry);
        }
        // The rest: soft joints, of the kind the link has
        for (const edge of graph.joints) {
            if (treeEdges.has(edge)) continue;
            if (edge.link.slideLimits && slides.some(s => s.bodies.includes(edge.link.a.assembly) && s.bodies.includes(edge.link.b.assembly))) continue;
            const { link } = edge;
            const a = link.a.assembly;
            const b = link.b.assembly;
            if (a === b || !link.frames) continue;
            this.jointFrame(link, _p, _v);
            // A second pin on the line of the hinge that already joins these sections adds no
            // constraint, only a soft copy of the one that is there, and the two never agree
            // exactly: left in, the pair locks the hinge (measured: a turntable on four pins did not
            // turn at all, and turned freely on one)
            // (and, more generally, a pin on the line of a hinge that joins either of its two bodies
            // to anything: a carrier pinned to two gears on one axle turns freely in both, and
            // the second pin, never exactly on the first, locks it)
            let redundant = false;
            if (grabbedKind(link) === "revolute") {
                for (const line of hingeLines) {
                    if (!line.bodies.includes(a) && !line.bodies.includes(b)) continue;
                    if (Math.abs(line.axis.dot(_v)) <= 0.999) continue;
                    _w.copy(_p).sub(line.anchor);
                    _w.addScaledVector(line.axis, -_w.dot(line.axis));
                    if (_w.length() < ARTICULATION_PAIR_MARGIN) {
                        redundant = true;
                        break;
                    }
                }
            }
            // A second slider between the same two bodies on the same axis: the same constraint twice
            if (grabbedKind(link) === "prismatic" && slides.some((s) => s.bodies.includes(a) && s.bodies.includes(b) && Math.abs(s.axis.dot(_v)) > 0.999)) redundant = true;
            if (redundant) continue;
            // A pin that slides as well as turns has no travel limit (Rapier's generic joints
            // cannot be limited), so it would be pulled out of its hole without end. Treated
            // as a plain hinge unless config says otherwise.
            const joint = this.physics.createJoint(a.rigid, b.rigid, grabbedKind(link), _p, _v);
            articulation.joints.push({ link, a, b, joint, multibody: false, hinge: null, sign: 1 });
        }

        // Loop closures: a link the tooling cut to make the mechanism a tree. Where its two ends are on
        // different bodies of this grab (or one on the held hull), it closes the loop again, softly.
        for (const link of this.closures) {
            const a = link.a.assembly;
            const b = link.b.assembly;
            if (!a || !b || a === b || !link.frames) continue;
            const inGrab = (x: Assembly): boolean => x === root || x.articulation === articulation;
            if (!inGrab(a) || !inGrab(b)) continue;
            articulation.closures.push(link);
        }

        // Gears: each end on the body its brick is on now, the axle in that body's frame, the
        // driven ones hanging from the multibody joint to their parent (the pivot of their inertia)
        if (gears.length > 0) {
            // The joints that can move, as degrees of freedom, each with everything that hangs from it
            const hungOf = (asm: Assembly): ArticulationJoint | undefined =>
                articulation.joints.find((j) => j.multibody && (j.sign === 1 ? j.b : j.a) === asm);
            const dofOfBody = new Map<Assembly, Dof | null>();
            const dofAbove = (asm: Assembly): Dof | null => {
                // The degree of freedom that carries `asm`: its own joint's, else the nearest above
                if (dofOfBody.has(asm)) return dofOfBody.get(asm)!;
                const j = hungOf(asm);
                let dof: Dof | null = null;
                if (j) {
                    const above = dofAbove(j.sign === 1 ? j.a : j.b);
                    dof = j.hinge ? newDof(j.hinge, above, []) : above;
                }
                dofOfBody.set(asm, dof);
                return dof;
            };
            for (const body of articulation.bodies) {
                for (let d = dofAbove(body); d; d = d.parent) d.bodies.push(body.rigid);
            }
            const ends = new Map<Brick, GearEnd>();
            const endOf = (brick: Brick, axisBrick: Vector3, linear: boolean): GearEnd => {
                let end = ends.get(brick);
                if (!end) {
                    const axis = _w.copy(axisBrick).applyQuaternion(brick.local.quaternion);
                    end = newGearEnd(brick.assembly.rigid, axis, dofAbove(brick.assembly), linear);
                    ends.set(brick, end);
                }
                return end;
            };
            const couplings: GearCoupling[] = [];
            for (const g of gears) {
                if (g.a.assembly === g.b.assembly) continue;
                couplings.push({ a: endOf(g.a, g.axisA, false), b: endOf(g.b, g.axisB, g.rack), ratio: g.ratio, oneWay: g.oneWay });
            }
            if (couplings.length > 0) articulation.gears = new GearTrain(couplings);
        }

        this._articulations.add(articulation);
        return articulation;
    }

    /**
     * Merges an articulation back into one body: every brick of the moving bodies is put on the
     * root assembly at the pose it has now (only those bricks' colliders are made again), the
     * joints and the extra bodies go, and the root is frozen where it is ("freeze"), let go
     * or let go to fall ("thaw"). Returns the root assembly.
     */
    public consolidate(articulation: Articulation, settle: "freeze" | "thaw" = "freeze", fromBreak = false, restore = false): Assembly {
        const root = articulation.root;
        if (articulation.ended) return root;
        articulation.ended = true;
        this._articulations.delete(articulation);
        // The flagged colliders go with the moving bodies below; the pairs must not outlive them
        if (this._articulations.size === 0) this.physics.clearIgnoredPairs();

        // Joints die with their bodies, but say so before they are left dangling. The angle each
        // hinge was left at is kept on its link: the next grab builds the section at its new
        // pose, where the joint reads zero, and the limits are still about the model as built.
        for (const { joint, hinge, link, sign } of articulation.joints) {
            if (hinge && !restore) {
                hinge.readPosition();
                if (hinge.linear && link.kind === "cylindrical") link.travel = sign * hinge.angle;
                else link.angle = sign * hinge.angle;
            }
            this.physics.removeJoint(joint);
        }
        articulation.joints.length = 0;
        articulation.gears = null;

        const rootPose = this.bodyPose(root, { position: new Vector3(), quaternion: new Quaternion() });
        const rootInverse = rootPose.quaternion.clone().invert();
        for (const body of articulation.bodies) {
            const bodyPose = this.bodyPose(body, { position: new Vector3(), quaternion: new Quaternion() });
            for (const brick of body.bricks) {
                this.dropCollider(brick);
                const saved = restore ? articulation.snapshot.get(brick) : undefined;
                if (saved) {
                    // A runaway: every part goes back to where the grab found it
                    brick.local.position.copy(saved.p);
                    brick.local.quaternion.copy(saved.q);
                } else {
                    // body ∘ local, then root⁻¹ ∘ that
                    _p.copy(brick.local.position).applyQuaternion(bodyPose.quaternion).add(bodyPose.position);
                    _q.copy(bodyPose.quaternion).multiply(brick.local.quaternion);
                    brick.local.position.copy(_p).sub(rootPose.position).applyQuaternion(rootInverse);
                    brick.local.quaternion.copy(rootInverse).multiply(_q);
                }
                brick.matrix.compose(brick.local.position, brick.local.quaternion, brick.scale);
                brick.assembly = root;
                root.bricks.add(brick);
                this.addCollider(root, brick);
            }
            body.bricks.clear();
            body.articulation = null;
            body.rigid.held = false;
            this.physics.clearDrive(body.rigid);
            this._assemblies.delete(body);
            this._ecs.destroy(body.entity);
        }
        articulation.bodies.length = 0;

        root.articulation = null;
        root.graph = null;
        root.settled = false;
        root.rigid.setStructureMass(null);
        root.rigid.refreshMass();
        root.rigid.boundRadius = this.boundOf(root);
        // The returning bricks were given the root's groups as their colliders were made
        this.unhold(root, settle);

        if (fromBreak) articulation.onEnd?.();
        return root;
    }

    // ---- Holding an assembly ----------------------------------------------------------------

    /**
     * Takes an assembly out of the rules of the simulation: thawed so it can move, gravity off, and
     * not frozen, pushed or blasted until unhold(). A free grab is this plus driveTowards.
     */
    public hold(assembly: Assembly): void {
        this.physics.thaw(assembly.rigid);
        assembly.rigid.held = true;
        this.physics.setGravityScale(assembly.rigid, 0);
        assembly.rigid.wakeUp();
        this.ensureLoose(assembly);
    }

    /** Puts a held assembly down: frozen exactly where it is, or let go to fall back under gravity. */
    public unhold(assembly: Assembly, settle: "freeze" | "thaw"): void {
        assembly.rigid.held = false;
        this.physics.setGravityScale(assembly.rigid, 1);
        if (settle === "freeze") {
            this.freezeInPlace(assembly);
        } else {
            this.physics.thaw(assembly.rigid);
            assembly.rigid.wakeUp();
            this.ensureLoose(assembly);
        }
    }

    /** FreezeSystem will freeze the assembly where it is, with no dwell and no footing required. */
    public freezeInPlace(assembly: Assembly): void {
        const rest = this._ecs.get(assembly.entity, Resting);
        if (rest) rest.forceFreeze = true;
        assembly.rigid.setVelocity(0, 0, 0);
        assembly.rigid.setAngularVelocity(0, 0, 0);
        this.ensureLoose(assembly);
    }

    private ensureLoose(assembly: Assembly): void {
        if (!this._ecs.has(assembly.entity, Loose)) this._ecs.add(assembly.entity, Loose, true);
    }

    public setGravityScale(assembly: Assembly, scale: number): void {
        this.physics.setGravityScale(assembly.rigid, scale);
    }

    public setVelocity(assembly: Assembly, linear: Vector3, angular?: Vector3): void {
        assembly.rigid.setVelocity(linear.x, linear.y, linear.z);
        if (angular) assembly.rigid.setAngularVelocity(angular.x, angular.y, angular.z);
    }

    /** The hinge a grabbed body of an articulation turns on, in its own frame (for the hand's virtual lever), or null. */
    public handLever(assembly: Assembly): { pivot: Vector3; axis: Vector3 } | null {
        const articulation = assembly.articulation;
        if (!articulation) return null;
        for (const j of articulation.joints) {
            if (!j.multibody || !j.hinge || j.hinge.linear || (j.sign === 1 ? j.b : j.a) !== assembly) continue;
            return { pivot: j.hinge.anchor, axis: j.hinge.axis };
        }
        return null;
    }

    /** See PhysicsWorld.driveTowards (a force: the drive of a part hanging from joints). `point` is a world point on (or near) the body. */
    public driveTowards(
        assembly: Assembly,
        point: Vector3,
        target: Vector3,
        gain: number,
        maxSpeed: number,
        maxAccel: number,
        relax: number,
    ): void {
        this.physics.driveTowards(assembly.rigid, point, target, gain, maxSpeed, maxAccel, relax);
    }

    /**
     * Free-grab drive: steers `point` to `target` and turns the assembly towards `turnTo`, by
     * setting velocities (see PhysicsWorld.steerHeld). For an assembly that has been hold()-ed.
     */
    public steer(
        assembly: Assembly,
        point: Vector3,
        target: Vector3,
        turnTo: Quaternion,
        drive: { gain: number; maxSpeed: number; maxAccel: number },
        turn: { gain: number; maxSpin: number; maxSpinAccel: number },
        deltaT: number,
    ): void {
        this.physics.steerHeld(assembly.rigid, point, target, turnTo, drive, turn, deltaT);
    }

    // ---- Housekeeping -----------------------------------------------------------------------

    /** Forgets everything, with the stage. The entities and bodies go with the ECS. */
    public reset(): void {
        this._byCollider.clear();
        this._assemblies.clear();
        this._touched.clear();
        this._fractures.length = 0;
        this._fresh.clear();
        this._articulations.clear();
        this.physics.clearIgnoredPairs();
        this._queued = 0;
        this.links = [];
        this.gears = [];
        this.magnets = [];
        this.treadLoops = [];
    }
}

/** Convenience for tests: the entity's brick, if it is one. */
export function brickOf(ecs: Ecs, entity: EntityId): Brick | undefined {
    return ecs.get(entity, BrickRef)?.brick;
}
