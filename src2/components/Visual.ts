import { Material, Object3D, Vector3 } from "three";
import type { BatchHandle } from "@2/render/StaticBatch";
import { defineComponent } from "@2/ecs/Ecs";

/**
 * What an entity looks like.
 *
 * `ownsGeometry` / `ownsMaterial` say whether this entity is the only user: shared boxes and the
 * handful of surface materials are reused by everything and must never be freed, while a piece of
 * a broken object has a geometry of its very own and an effect has its own fading material.
 */
export type Renderable = {
    object: Object3D;
    ownsGeometry?: boolean;
    ownsMaterial?: boolean;
};

export const Renderable = defineComponent<Renderable>("renderable");

/**
 * Something whose drawing has been taken over by a batch, so its own mesh is hidden.
 *
 * The mesh itself stays, hidden, because it is still what gets cut up when the thing is broken.
 */
export type Batched = {
    handle: BatchHandle;
    /**
     * Whether the batch's copy of the matrix is known to be final.
     *
     * True for scenery, which never moves, and for a piece of rubble once it has come to rest —
     * which is what stops BatchSystem rewriting a matrix nothing is going to change. It takes one
     * last write to get there, because the frame a body falls asleep is a frame PhysicsSystem has
     * already skipped (see systems/BatchSystem.ts).
     */
    settled: boolean;
};

export const Batched = defineComponent<Batched>("batched");

/**
 * Counts down and then removes the entity. `shrink` is the tail end of that time, during which it
 * scales away to nothing, so debris doesn't blink out of existence.
 */
export type Lifetime = {
    remaining: number;
    total: number;
    shrink: number;
    /**
     * What the shrink scales down *from*. Needed by anything that does not live at scale 1 —
     * rubble off a loaded set carries the set's scale. Left out, the shrink assumes 1.
     */
    baseScale?: Vector3;
};

export const Lifetime = defineComponent<Lifetime>("lifetime");

/** Fades a material out as the entity's Lifetime runs down. Needs its own (owned) material. */
export type Fade = {
    material: Material & { opacity: number };
    startOpacity: number;
};

export const Fade = defineComponent<Fade>("fade");

/** One speck of an effect. Not an entity: effects own their particles directly, to keep them cheap. */
export type Particle = {
    object: Object3D;
    velocity: Vector3;
    baseScale: number;
};

/**
 * A puff of particles thrown out by an effect, animated by ParticleSystem over the entity's
 * Lifetime. Sparks shrink and slow down, smoke rises and swells, an explosion blooms outwards.
 */
export type ParticleBurst = {
    particles: Particle[];
    /** Size multiplier reached by the end of its life (below 1 shrinks, above 1 swells). */
    grow: number;
    /** Fraction of its speed a particle keeps per second (1 = keeps all of it). */
    drag: number;
};

export const ParticleBurst = defineComponent<ParticleBurst>("particleBurst");

/** Cleanup that belongs to no component in particular, run when the entity goes away. */
export type Disposable = {
    dispose: () => void;
};

export const Disposable = defineComponent<Disposable>("disposable");
