import { Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { Transform } from "@3/components/Spatial";
import { Disposable, Fade, Lifetime, ParticleBurst, Renderable, type Particle } from "@3/components/Visual";
import { BEAM_GEOMETRY, PARTICLE_GEOMETRY } from "@3/render/Geometries";
import { EFFECT_POOL_MAX } from "@3/config";
import { game } from "@3/scene/Game";
import { MODEL_FORWARD, randomConeDirection, randomInRange, randomIntInRange, randomUnitVector } from "@3/utils/MathUtils";

/**
 * Short-lived visual flourishes. Each one is a single entity holding a group of particles, which
 * ParticleSystem animates over the entity's Lifetime — the particles are not entities themselves,
 * so a burst of ten specks costs one entity instead of ten.
 *
 * A rocket leaves a puff every few frames and a barrage fires dozens of effects a second, so
 * nothing here is allocated per spawn once the game has warmed up. Particle meshes, root nodes and
 * materials are taken from free lists and handed back when the entity goes (through Disposable, so
 * a stage reset returns them too). A material has to be one per live effect because LifetimeSystem
 * fades it by writing its opacity; the free list is what keeps that from meaning a new material,
 * and a new shader program lookup, every time.
 */

type EffectOptions = {
    duration: number;
    grow: number;
    drag: number;
};

type FadingMaterial = (MeshStandardMaterial | MeshBasicMaterial) & { opacity: number };

/** Spare instances of one thing, so spawning reuses what an expired effect gave back. */
class FreeList<T> {
    private readonly _items: T[] = [];

    public take(make: () => T): T {
        return this._items.pop() ?? make();
    }

    /** Returns true when kept; the caller drops what the list has no room for. */
    public give(item: T): boolean {
        if (this._items.length >= EFFECT_POOL_MAX) return false;
        this._items.push(item);
        return true;
    }
}

/** One kind of effect material: how to make it, and the opacity every one starts at. */
type MaterialSpec = {
    opacity: number;
    create: () => FadingMaterial;
    free: FreeList<FadingMaterial>;
};

function materialSpec(opacity: number, create: () => FadingMaterial): MaterialSpec {
    return { opacity, create, free: new FreeList() };
}

const SPARK_MATERIAL = materialSpec(0.95, () =>
    new MeshBasicMaterial({ color: 0xffc247, transparent: true, opacity: 0.95 }));

const SMOKE_MATERIAL = materialSpec(0.35, () => new MeshStandardMaterial({
    color: 0xdcdcdc,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
    roughness: 1,
}));

const TRAIL_MATERIAL = materialSpec(0.4, () => new MeshStandardMaterial({
    color: 0xf0f0f0,
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
    roughness: 1,
}));

const EXPLOSION_MATERIAL = materialSpec(0.6, () => new MeshStandardMaterial({
    color: 0xfff3e0,
    emissive: 0xff7a1a,
    emissiveIntensity: 0.7,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
    roughness: 1,
}));

const TRACER_MATERIAL = materialSpec(0.8, () => new MeshBasicMaterial({
    color: 0xffe9a8,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
}));

const freeSpecks = new FreeList<Mesh>();
const freeBeams = new FreeList<Mesh>();
const freeRoots = new FreeList<Object3D>();

function acquireMaterial(spec: MaterialSpec): FadingMaterial {
    const material = spec.free.take(spec.create);
    // Fade starts from whatever opacity it finds, and a recycled one was left near zero
    material.opacity = spec.opacity;
    return material;
}

/** Puts a mesh or root back at the origin, unrotated and unscaled, ready for its next use. */
function resetNode(node: Object3D): void {
    node.removeFromParent();
    node.position.set(0, 0, 0);
    node.quaternion.identity();
    node.scale.setScalar(1);
}

function createEffect(
    position: Vector3,
    particles: Particle[],
    root: Object3D,
    spec: MaterialSpec,
    material: FadingMaterial,
    options: EffectOptions,
    recycle: () => void,
): EntityId {
    const { ecs, scene } = game();

    root.position.copy(position);
    scene.add(root);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: root.position,
        quaternion: root.quaternion,
        scale: root.scale,
    });
    // The material is pooled, not owned, so Renderable must not dispose it
    ecs.add(entity, Renderable, { object: root });
    ecs.add(entity, Lifetime, { remaining: options.duration, total: options.duration });
    ecs.add(entity, Fade, { material, startOpacity: material.opacity });
    if (particles.length > 0) {
        ecs.add(entity, ParticleBurst, { particles, grow: options.grow, drag: options.drag });
    }
    ecs.add(entity, Disposable, {
        dispose: () => {
            recycle();
            if (!spec.free.give(material)) material.dispose();
        },
    });
    return entity;
}

/** One speck of a burst, as `scatter` asks for it. */
type Speck = {
    scale: number;
    velocity: Vector3;
    /** Radius around the root the speck starts within. */
    jitter?: number;
    /** Start at a random orientation, so a dodecahedron blob does not look the same every time. */
    tumble?: boolean;
};

/** Builds a group of specks sharing one material, scattered around a pooled root. */
function scatter(count: number, material: FadingMaterial, speck: () => Speck): { root: Object3D; particles: Particle[] } {
    const root = freeRoots.take(() => new Object3D());
    const particles: Particle[] = [];
    for (let i = 0; i < count; i++) {
        const { scale, velocity, jitter = 0, tumble = false } = speck();
        const object = freeSpecks.take(() => new Mesh(PARTICLE_GEOMETRY));
        object.material = material;
        object.scale.setScalar(scale);
        if (jitter > 0) object.position.copy(randomUnitVector()).multiplyScalar(Math.random() * jitter);
        if (tumble) object.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
        root.add(object);
        particles.push({ object, velocity, baseScale: scale });
    }
    return { root, particles };
}

/** Starts an effect made of `scatter`ed specks, and wires up handing them back afterwards. */
function spawnBurst(
    position: Vector3,
    spec: MaterialSpec,
    count: number,
    speck: () => Speck,
    options: EffectOptions,
): EntityId {
    const material = acquireMaterial(spec);
    const { root, particles } = scatter(count, material, speck);
    const recycle = (): void => {
        for (const { object } of particles) {
            resetNode(object);
            freeSpecks.give(object as Mesh);
        }
        resetNode(root);
        freeRoots.give(root);
    };
    return createEffect(position, particles, root, spec, material, options, recycle);
}

// ---- Sparks -----------------------------------------------------------------------------

const SPARK_SPREAD = Math.PI * 0.35;

/** A burst of sparks in a cone: at the muzzle when a weapon fires, and where a shot lands. */
export function spawnSparks(position: Vector3, direction: Vector3, scale = 1): EntityId {
    const aim = _aim.copy(direction).normalize();
    return spawnBurst(position, SPARK_MATERIAL, randomIntInRange(5, 9), () => ({
        scale: 0.025 * scale,
        velocity: randomConeDirection(aim, SPARK_SPREAD).multiplyScalar(randomInRange(2, 7)),
    }), { duration: 0.18, grow: 0, drag: 0.02 });
}

// ---- Smoke ------------------------------------------------------------------------------

/** A puff of smoke drifting up and spreading out. */
export function spawnSmoke(position: Vector3, scale = 1, duration = 0.9): EntityId {
    return spawnBurst(position, SMOKE_MATERIAL, randomIntInRange(3, 6), () => ({
        scale: 0.08 * scale,
        velocity: randomUnitVector().multiplyScalar(randomInRange(0.1, 0.5)).setZ(randomInRange(0.5, 1.2)),
        jitter: 0.08 * scale,
    }), { duration, grow: 2.6, drag: 0.3 });
}

// ---- Trail ------------------------------------------------------------------------------

/** One puff left behind by a rocket; a stream of them makes the trail. */
export function spawnTrail(position: Vector3, duration = 0.6): EntityId {
    return spawnBurst(position, TRAIL_MATERIAL, 1, () => ({
        scale: 0.07,
        velocity: new Vector3(),
        jitter: 0.05,
    }), { duration, grow: 2.6, drag: 1 });
}

// ---- Explosion --------------------------------------------------------------------------

/** A burst of particles blooming outwards and fading. `size` is roughly its radius in tiles. */
export function spawnExplosion(position: Vector3, size: number): EntityId {
    return spawnBurst(position, EXPLOSION_MATERIAL, randomIntInRange(8, 13), () => ({
        scale: size * randomInRange(0.15, 0.35),
        velocity: randomUnitVector().multiplyScalar(randomInRange(0.5, 3) * size),
        tumble: true,
    }), { duration: 0.5, grow: 0.2, drag: 0.15 });
}

// ---- Tracer -----------------------------------------------------------------------------

const TRACER_RADIUS = 0.012;
const _direction = new Vector3();
const _aim = new Vector3();

/**
 * The streak a hitscan shot leaves between the muzzle and what it hit. It lives for a couple of
 * frames, which is what makes an instant hit readable.
 */
export function spawnTracer(from: Vector3, to: Vector3): EntityId | null {
    _direction.subVectors(to, from);
    const length = _direction.length();
    if (length < 1e-4) return null;

    const material = acquireMaterial(TRACER_MATERIAL);
    const beam = freeBeams.take(() => new Mesh(BEAM_GEOMETRY));
    beam.material = material;
    beam.quaternion.setFromUnitVectors(MODEL_FORWARD, _direction.divideScalar(length));
    beam.scale.set(TRACER_RADIUS, length, TRACER_RADIUS);

    const recycle = (): void => {
        resetNode(beam);
        freeBeams.give(beam);
    };
    return createEffect(from, [], beam, TRACER_MATERIAL, material, { duration: 0.05, grow: 1, drag: 1 }, recycle);
}
