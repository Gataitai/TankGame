import {
    BufferGeometry,
    Color,
    GridHelper,
    Material,
    Mesh,
    MeshStandardMaterial,
    Object3D,
    Quaternion,
    Vector3,
} from "three";
import type { EntityId } from "@2/ecs/Ecs";
import { AreaCollider, DeferredBody, PhysicsBody, Transform } from "@2/components/Spatial";
import { Batched, Renderable } from "@2/components/Visual";
import { Breakable, Identity } from "@2/components/Gameplay";
import { boxGeometry, sphereGeometry, wedgeCentroid, wedgeGeometry, wedgeHull } from "@2/render/Geometries";
import { Palette, surfaceMaterial } from "@2/render/Materials";
import type { ShapeSpec, Surface } from "@2/physics/Rigid";
import staticBatcher from "@2/render/StaticBatch";
import { game } from "@2/scene/Game";
import { GROUND_SIZE } from "@2/config";

/** Mass per unit of volume for loose (dynamic) props. */
const DENSITY = 0.6;

/** Default number of pieces a whole prop comes apart into. */
const PIECES = 10;

/**
 * Everything solid in the world is one of these.
 *
 * A crate, a ramp, a ball, a LEGO brick off a loaded set — they differ in the geometry and the
 * numbers, not in kind, so there is one description and one function that builds from it. A model
 * loader's whole job is to turn a file into a list of these (see loaders/Ldraw.ts); supporting
 * another format is a loader and nothing else.
 */
export type PropSpec = {
    geometry: BufferGeometry;
    material: Material;
    position: Vector3;
    quaternion?: Quaternion;
    scale?: Vector3;

    /** How it collides. */
    shape: ShapeSpec;
    /**
     * Half extents of the axis-aligned space it occupies, for working out what a blast caught.
     *
     * Asked for rather than worked out from the geometry, because only the caller knows how its
     * mesh is turned: a brick's bounds have to be rotated into the world to be true (see
     * loaders/Ldraw.ts), and deriving them here would quietly get that wrong for every brick that
     * is not axis-aligned.
     */
    half: Vector3;

    /** Leave out, or pass 0, for fixed scenery. Loose props are pushed, stacked, knocked over. */
    mass?: number;

    /**
     * Whether it keeps a body of its own for its whole life. True unless said otherwise.
     *
     * False is for scenery in such quantity that a body each is not worth having: a loaded set's
     * five thousand bricks are read, drawn, shot at and broken exactly like anything else, but at
     * any moment you are only ever touching a handful of them. So they are left out of the physics
     * world, and a body is built for whichever of them is near the player and given back when it
     * is not (see systems/ColliderStreamSystem.ts). Weapons never depend on that: a ray tests the
     * AreaCollider box of anything spawned this way, near or far (see physics/AreaQuery.ts).
     *
     * The cost it saves is not subtle. Every body is a Rapier body and collider to build while the
     * stage loads, an entry in the broad phase forever after, and a row PhysicsSystem walks every
     * frame. Streaming turns five thousand of those into a few dozen without giving up a floor you
     * can stand on.
     */
    collide?: boolean;
    surface?: Surface;
    group?: number;
    linearDamping?: number;
    angularDamping?: number;
    velocity?: Vector3;
    angularVelocity?: Vector3;

    /** An explosion breaks it into pieces. */
    destructible?: boolean;
    /** A single bullet breaks it too (implies destructible). */
    fragile?: boolean;
    pieces?: number;

    castShadow?: boolean;
    /**
     * Whether freeing this prop should free its geometry.
     *
     * False for anything shared — the cached boxes, and a LEGO part's mesh, which every brick of
     * that part draws from.
     */
    ownsGeometry?: boolean;

    /** What it is, if it came from a model worth querying by part. */
    identity?: Identity;

    /**
     * Let a batch draw it instead of drawing itself.
     *
     * Only for props that never move: the batch takes a copy of the matrix and never rewrites it.
     * This is what makes a five-thousand-part set affordable — see render/StaticBatch.ts.
     */
    batch?: boolean;
};

/**
 * Builds a prop: a mesh in the scene, a transform that *is* that mesh's position and rotation, and
 * whatever else the spec asks for — a physics body, a breakable box, a place in a batch.
 *
 * Only props that can actually be broken get an AreaCollider, since what the box is for is working
 * out what an explosion caught and what a shot hit — and most scenery is indestructible and solid.
 */
export function spawnProp(spec: PropSpec): EntityId {
    const { ecs, physics, scene } = game();
    const mass = spec.mass ?? 0;
    const dynamic = mass > 0;
    // A loose prop is simulated whatever the spec says: mass with no body is a contradiction
    const collide = dynamic || (spec.collide ?? true);

    const mesh = new Mesh(spec.geometry, spec.material);
    mesh.position.copy(spec.position);
    if (spec.quaternion) mesh.quaternion.copy(spec.quaternion);
    if (spec.scale) mesh.scale.copy(spec.scale);
    mesh.castShadow = spec.castShadow ?? true;
    mesh.receiveShadow = true;
    scene.add(mesh);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: mesh.position,
        quaternion: mesh.quaternion,
        scale: mesh.scale,
    });
    ecs.add(entity, Renderable, { object: mesh, ownsGeometry: spec.ownsGeometry });

    const surface = spec.surface ?? (dynamic ? "prop" : "scenery");
    if (collide) {
        const body = physics.create(entity, {
            shape: spec.shape,
            mass,
            surface,
            group: spec.group,
            position: spec.position,
            quaternion: mesh.quaternion,
            velocity: spec.velocity,
            angularVelocity: spec.angularVelocity,
            linearDamping: spec.linearDamping ?? 0.08,
            angularDamping: spec.angularDamping ?? 0.2,
        });
        ecs.add(entity, PhysicsBody, { body });
    } else {
        // Not in the simulation, but remembered well enough to be put in it for as long as the
        // player is standing on it (see systems/ColliderStreamSystem.ts)
        ecs.add(entity, DeferredBody, { shape: spec.shape, surface, body: null });
    }

    if (spec.identity) ecs.add(entity, Identity, spec.identity);

    const fragile = spec.fragile ?? false;
    if (fragile || spec.destructible) {
        ecs.add(entity, Breakable, { fragile, pieces: spec.pieces ?? PIECES });
        // The mesh's own position vector, so the box follows a prop that moves
        ecs.add(entity, AreaCollider, { position: mesh.position, half: spec.half, rayTested: !collide });
    }

    // A moving prop must draw itself; a still one can be handed to a batch
    if (spec.batch && !dynamic) {
        const handle = staticBatcher.add(mesh);
        // Settled from the start: its matrix is written once as it joins and never again
        if (handle) ecs.add(entity, Batched, { handle, settled: true });
    }

    return entity;
}

// ---- Ground -----------------------------------------------------------------------------

/**
 * Half the thickness of the ground's collider.
 *
 * Rapier has no infinite plane in 3D, so the floor collides as a very large slab. It is sunk by its
 * own half-thickness, which puts its top face at exactly z = 0 and matches the slab you can see.
 */
const GROUND_HALF_THICKNESS = 0.5;

/**
 * The floor: a big plain slab with a grid over it, so you can still judge distance in an otherwise
 * featureless white scene, plus a large static floor for physics.
 *
 * Not a prop: it is a Group with a GridHelper in it rather than a single mesh, and nothing about it
 * is ever broken, queried or batched.
 */
export function spawnGround(mapSize: number): EntityId {
    const { ecs, physics, scene } = game();

    const group = new Object3D();
    const slab = new Mesh(
        boxGeometry(new Vector3(GROUND_SIZE, GROUND_SIZE, 1)),
        surfaceMaterial(Palette.ground),
    );
    slab.position.z = -0.5; // Its top face sits exactly at z = 0
    slab.receiveShadow = true;
    group.add(slab);

    // GridHelper lies in the XZ plane; stand it up so it covers the ground with Z up
    const grid = new GridHelper(mapSize * 2, mapSize * 2, new Color(0xaab4bc), new Color(0xc6ced5));
    grid.rotation.x = Math.PI / 2;
    grid.position.z = 0.002; // Just clear of the floor, to avoid z-fighting
    group.add(grid);
    scene.add(group);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: group.position,
        quaternion: group.quaternion,
        scale: group.scale,
    });
    ecs.add(entity, Renderable, { object: group });

    const half = GROUND_SIZE / 2;
    const body = physics.create(entity, {
        shape: { kind: "box", half: new Vector3(half, half, GROUND_HALF_THICKNESS) },
        position: new Vector3(0, 0, -GROUND_HALF_THICKNESS),
        surface: "scenery",
    });
    ecs.add(entity, PhysicsBody, { body });
    return entity;
}

// ---- The shapes the sandbox is built from ------------------------------------------------

/**
 * What the hand-placed props take, which is the spec with the geometry decided for you.
 *
 * Kept as its own vocabulary because a stage reads better for it: `{ color, dynamic, fragile }`
 * says what a thing is, where a full PropSpec says how it is made.
 */
export type PropOptions = {
    /** A colour from the palette. White (plain scenery) when left out. */
    color?: number;
    /** Loose props are simulated: they can be pushed, stacked and knocked over. */
    dynamic?: boolean;
    destructible?: boolean;
    fragile?: boolean;
    mass?: number;
};

export type BlockOptions = PropOptions & {
    /** Width (x), depth (y) and height (z). A 1x1x1 cube by default. */
    size?: Vector3;
    /** Rotation around the vertical axis, in radians. */
    rotation?: number;
};

const UP = new Vector3(0, 0, 1);

/** A plain box. Static scenery by default; loose ones can be shoved around and stacked. */
export function spawnBlock(position: Vector3, options: BlockOptions = {}): EntityId {
    const size = options.size ?? new Vector3(1, 1, 1);
    const half = size.clone().multiplyScalar(0.5);

    return spawnProp({
        geometry: boxGeometry(size),
        material: surfaceMaterial(options.color),
        position,
        quaternion: new Quaternion().setFromAxisAngle(UP, options.rotation ?? 0),
        shape: { kind: "box", half },
        half,
        mass: options.dynamic ? options.mass ?? size.x * size.y * size.z * DENSITY : 0,
        destructible: options.destructible,
        fragile: options.fragile,
        // The cached boxes are shared by every block of that size
        ownsGeometry: false,
        // Static scenery never moves, so a batch may as well draw it
        batch: !options.dynamic,
    });
}

export type BallOptions = PropOptions & { radius?: number };

/** A ball. Loose by default: shoot it and it rolls. */
export function spawnBall(position: Vector3, options: BallOptions = {}): EntityId {
    const radius = options.radius ?? 0.4;
    const volume = (4 / 3) * Math.PI * radius ** 3;
    const dynamic = options.dynamic ?? true;

    return spawnProp({
        geometry: sphereGeometry(radius),
        material: surfaceMaterial(options.color ?? Palette.green),
        position,
        shape: { kind: "sphere", radius },
        half: new Vector3(radius, radius, radius),
        mass: dynamic ? options.mass ?? volume * DENSITY : 0,
        destructible: options.destructible,
        fragile: options.fragile,
        ownsGeometry: false,
        batch: !dynamic,
    });
}

/** The direction in which a ramp goes up. */
export type RampDirection = "+x" | "-x" | "+y" | "-y";

/** Rotation around Z that turns +Y (the unrotated rise direction) into each direction. */
const ROTATIONS: Record<RampDirection, number> = {
    "+y": 0,
    "-x": Math.PI / 2,
    "-y": Math.PI,
    "+x": -Math.PI / 2,
};

export type RampOptions = PropOptions & {
    rise?: RampDirection;
    /** Length along the slope, in tiles (2 by default). Always 1 tile wide. */
    length?: number;
    /** Height of the high end (1 by default). */
    height?: number;
};

/**
 * A wedge you can walk up. Positioned by the middle of its footprint at its bottom, so it lines up
 * with the tile grid: a 2-long ramp covers the two tiles either side of that point.
 */
export function spawnRamp(base: Vector3, options: RampOptions = {}): EntityId {
    const size = { length: options.length ?? 2, height: options.height ?? 1 };
    const rise = options.rise ?? "+y";
    const rotation = ROTATIONS[rise];
    const centroid = wedgeCentroid(size).applyAxisAngle(UP, rotation);

    const alongX = rise === "+x" || rise === "-x";
    const half = alongX
        ? new Vector3(size.length / 2, 0.5, size.height / 2)
        : new Vector3(0.5, size.length / 2, size.height / 2);
    const dynamic = options.dynamic ?? false;

    return spawnProp({
        geometry: wedgeGeometry(size),
        material: surfaceMaterial(options.color ?? Palette.blue),
        position: base.clone().add(centroid),
        quaternion: new Quaternion().setFromAxisAngle(UP, rotation),
        // Rapier works the hull out from the corners; the face list cannon-es needed is not wanted
        shape: { kind: "hull", points: wedgeHull(size) },
        half,
        mass: dynamic ? options.mass ?? ((size.length * size.height) / 2) * DENSITY : 0,
        destructible: options.destructible,
        fragile: options.fragile,
        ownsGeometry: false,
        batch: !dynamic,
    });
}

// ---- Cleanup ----------------------------------------------------------------------------

/**
 * Takes a Renderable out of the scene and frees whatever it owns. Registered as
 * Renderable.onRemove by World, so no call site can forget it.
 */
export function releaseRenderable(renderable: Renderable): void {
    const { object, ownsGeometry, ownsMaterial } = renderable;
    object.removeFromParent();

    if (ownsGeometry || ownsMaterial) {
        object.traverse((child) => {
            const mesh = child as Mesh;
            if (!mesh.isMesh) return;
            if (ownsGeometry) mesh.geometry?.dispose();
            if (ownsMaterial) {
                const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
                for (const material of materials) (material as MeshStandardMaterial | undefined)?.dispose();
            }
        });
    }
    object.clear();
}
