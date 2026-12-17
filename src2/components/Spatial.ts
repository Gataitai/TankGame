import { Quaternion, Vector3 } from "three";
import type { Rigid, ShapeSpec, Surface } from "@2/physics/Rigid";
import { defineComponent, type EntityId } from "@2/ecs/Ecs";

/**
 * Where an entity is.
 *
 * For anything with a mesh these are the mesh's *own* vectors, handed over by the prefab that
 * built it (see prefabs/props.ts). Writing to a Transform therefore moves the mesh directly: one
 * source of truth, and no copying every frame to keep the two in step.
 */
export type Transform = {
    position: Vector3;
    quaternion: Quaternion;
    scale: Vector3;
};

export const Transform = defineComponent<Transform>("transform");

/**
 * An entity taking part in the physics simulation. PhysicsSystem writes its result to Transform.
 *
 * Deliberately not universal: scenery that nothing ever has to collide *with* is left out of the
 * simulation altogether, and is hit by rays through its AreaCollider box instead (see
 * prefabs/props.ts and physics/AreaQuery.ts). That is what makes a five-thousand-part set cost
 * nothing until it is shot at.
 */
export type PhysicsBody = {
    body: Rigid;
};

export const PhysicsBody = defineComponent<PhysicsBody>("physicsBody");

/**
 * A prop that was spawned with no body, and what it would take to build one.
 *
 * Scenery in such quantity that a body each is not worth having keeps its description here instead
 * of in the simulation, and ColliderStreamSystem builds a body from it while the player is close
 * enough to touch the thing, then gives it back. So a five-thousand-part set costs a few dozen
 * colliders — the ones under your feet — rather than five thousand, and you can still stand on it.
 *
 * The body is held here rather than in a PhysicsBody because it is not the entity's to keep: it
 * comes and goes with the player, nothing may assume it exists, and it is always fixed, so none of
 * the systems that walk PhysicsBody have anything to do with it.
 */
export type DeferredBody = {
    shape: ShapeSpec;
    surface: Surface;
    /** The body, while there is one. Null whenever nothing is near enough to need it. */
    body: Rigid | null;
};

export const DeferredBody = defineComponent<DeferredBody>("deferredBody");

/**
 * The box an entity occupies, for the questions that are asked outside the simulation: what a
 * blast caught, and — for scenery with no body of its own — what a shot hit.
 *
 * It deliberately ignores rotation: blasts are fuzzy, and skipping the matrix means nothing has to
 * be recalculated as things tumble around (see physics/AreaQuery.ts).
 */
export type AreaCollider = {
    /**
     * The middle of the box.
     *
     * The entity's *own* position vector, the same one the Transform and the mesh hold, so a query
     * needs no second lookup and a prop that moves drags its box along with it.
     */
    position: Vector3;
    half: Vector3;
    /**
     * Whether a shot has to be tested against this box, because the simulation cannot be relied on
     * to find the thing itself.
     *
     * True exactly for the props spawned without a body (see DeferredBody). It stays true even
     * while streaming has given one of them a collider: that collider comes and goes with the
     * player, and a brick must be equally shootable either way. The box is no trouble to the ray
     * when both exist, because a box always encloses the shape inside it and so is always entered
     * first, which makes the box the hit that wins (see physics/AreaQuery.ts).
     *
     * A field rather than a store lookup because a ray asks it of every box in the world, and five
     * thousand lookups is not free.
     */
    rayTested: boolean;
};

export const AreaCollider = defineComponent<AreaCollider>("areaCollider");

/**
 * Travels in a straight line under its own power: a rocket, and anything else fired that takes
 * time to get there. MotionSystem sweeps a ray over each step, so it can never pass through a wall
 * however fast it flies.
 */
export type Motion = {
    /** Direction and speed in units per second. */
    velocity: Vector3;
    /** Length of `velocity`, kept around so the swept ray doesn't have to recompute it. */
    speed: number;
    /** How far ahead of itself to look for a hit. */
    radius: number;
    /** Seconds before it gives up and goes off wherever it happens to be. */
    remaining: number;
    /** Seconds between smoke puffs left behind it. 0 for no trail. */
    trailInterval: number;
    trailTimer: number;
    /** What happens when the flight ends. `hit` is null when it simply ran out of time. */
    onArrive: (entity: EntityId, hit: ArrivalHit | null) => void;
};

export type ArrivalHit = {
    point: Vector3;
    normal: Vector3;
};

export const Motion = defineComponent<Motion>("motion");

