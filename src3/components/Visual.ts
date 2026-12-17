import { Material, Object3D, Vector3 } from "three";
import type { BatchHandle } from "@3/render/StaticBatch";
import { defineComponent } from "@3/ecs/Ecs";

/**
 * What an entity looks like.
 *
 * `ownsGeometry` / `ownsMaterial` say whether this entity is the only user: shared boxes and the
 * handful of surface materials are shared, and each fading effect owns its material.
 */
export type Renderable = {
    object: Object3D;
    ownsGeometry?: boolean;
    ownsMaterial?: boolean;
};

export const Renderable = defineComponent<Renderable>("renderable");

/**
 * Something whose drawing has been taken over by a batch, so its own mesh is out of the scene.
 *
 * A brick's batch slot lives for as long as the brick does; its matrix is rewritten by BatchSystem
 * whenever the assembly it belongs to has moved.
 */
export type Batched = {
    handle: BatchHandle;
};

export const Batched = defineComponent<Batched>("batched");

/** Counts down an effect's lifetime before removing it. */
export type Lifetime = {
    remaining: number;
    total: number;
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
