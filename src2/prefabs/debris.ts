import { BufferGeometry, Material, Mesh, Quaternion, Vector3 } from "three";
import type { EntityId } from "@2/ecs/Ecs";
import { PhysicsBody, Transform } from "@2/components/Spatial";
import { Batched, Lifetime, Renderable } from "@2/components/Visual";
import { Debris, Moving } from "@2/components/Gameplay";
import { CollisionGroups } from "@2/physics/PhysicsWorld";
import staticBatcher from "@2/render/StaticBatch";
import { game } from "@2/scene/Game";
import { DEBRIS_DAMPING, DEBRIS_LIFETIME, DEBRIS_SOFT_CCD_REACH } from "@2/config";

/** Seconds a piece spends shrinking away at the end of its life. */
export const DEBRIS_SHRINK_TIME = 0.6;

/** Spread on the lifetime, so a pile doesn't disappear all at once. */
const LIFETIME_JITTER = 8;

/** Mass per unit of (bounding box) volume. */
const DENSITY = 0.5;
const MIN_MASS = 0.02;

/**
 * A piece collides as a box matching the shard it was cut from, so it tumbles and comes to rest on
 * a face instead of rolling like a marble.
 *
 * Box-on-box is the most expensive contact there is, and a ball would be far cheaper, but a ball
 * rolls — which is wrong for an angular chunk of rubble and plainly visible. A piece collides with
 * *everything*, its own kind included: every scheme that switched piece-on-piece contact off to
 * save time — globally, or by distance to the player — let pieces settle inside each other, and
 * the stored overlap popped visibly the moment the contacts came back. What makes the honest
 * version affordable is that a piece only collides as a *dynamic* body for the second or two it is
 * actually flying: the moment it rests it is frozen into fixed scenery, out of the solver's hands
 * entirely, until something disturbs it (see systems/FreezeSystem.ts). A frozen body costs
 * nothing, whatever touches it.
 *
 * The box is a little smaller than the shard's bounding box, which a cut piece never fills.
 */
const BOX_FIT = 0.8;
const MIN_HALF_EXTENT = 0.03;

/**
 * Contact shell around a piece's box, so a pile rests instead of shaking (see BodySpec). Well
 * under what BOX_FIT already shaves off the visible shard, so pieces still look like they touch.
 */
const CONTACT_SKIN = 0.015;

/** Everything spawnDebris needs to pose one ready-made piece in the world. */
export type DebrisPiece = {
    /** The cut, in the source mesh's local space, owned by the fracture library. */
    geometry: BufferGeometry;
    /** The source mesh's material, shared like the geometry. */
    material: Material | Material[];
    /** World-space middle of the piece. */
    center: Vector3;
    /** The source mesh's world orientation and scale, which pose the local-space cut. */
    quaternion: Quaternion;
    scale: Vector3;
    /** The piece's local extents, before `scale`. */
    size: Vector3;
};

/**
 * A piece of something that was broken, made from that thing's own mesh — cut once per shape and
 * shared ever after (see Fracture.ts). It is thrown away from the impact, tumbles to the ground,
 * piles up and much later shrinks away.
 *
 * A piece is ordinary solid rubble: it collides with the floor, with props, with the player and
 * with other pieces, and a shot or a blast shoves it around. What it cannot do is break again —
 * it has no Breakable component, so a thing comes apart exactly once.
 */
export function spawnDebris(piece: DebrisPiece, velocity: Vector3, spin: Vector3): EntityId {
    const { ecs, physics, scene } = game();

    const mesh = new Mesh(piece.geometry, piece.material);
    mesh.position.copy(piece.center);
    mesh.quaternion.copy(piece.quaternion);
    mesh.scale.copy(piece.scale);
    // Rubble is not in the shadow pass: a few hundred extra shadow draws for shadows the size of
    // a splinter is the worst trade in the scene. It still receives them.
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    scene.add(mesh);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: mesh.position,
        quaternion: mesh.quaternion,
        scale: mesh.scale,
    });
    // Geometry and material are both shared: the cut belongs to the fracture library
    ecs.add(entity, Renderable, { object: mesh, ownsGeometry: false });
    ecs.add(entity, Debris, {
        still: 0,
        anchor: mesh.position.clone(),
        wander: 0,
        frozen: false,
        departWatch: false,
    });
    // Born flying, so in the set the per-frame systems look after (see Moving)
    ecs.add(entity, Moving, true);

    // Into a batch straight away, and there for life. A piece in flight costs one matrix write a
    // frame in here, against a draw call of its very own outside (see systems/BatchSystem.ts).
    const handle = staticBatcher.add(mesh);
    if (handle) ecs.add(entity, Batched, { handle, settled: false });

    const lifetime = DEBRIS_LIFETIME + (Math.random() - 0.5) * LIFETIME_JITTER;
    ecs.add(entity, Lifetime, {
        remaining: lifetime,
        total: lifetime,
        shrink: DEBRIS_SHRINK_TIME,
        // Shrinking must scale down from the piece's own scale: rubble off a loaded set lives at
        // the set's scale, and snapping to a unit cube at the end of its life would balloon it
        baseScale: mesh.scale.clone(),
    });

    // The piece's world extents: the cut is local to the source mesh, the scale is the mesh's own
    const sx = Math.abs(piece.scale.x);
    const sy = Math.abs(piece.scale.y);
    const sz = Math.abs(piece.scale.z);
    const size = piece.size;
    const half = new Vector3(
        Math.max(MIN_HALF_EXTENT, (size.x * sx * 0.5) * BOX_FIT),
        Math.max(MIN_HALF_EXTENT, (size.y * sy * 0.5) * BOX_FIT),
        Math.max(MIN_HALF_EXTENT, (size.z * sz * 0.5) * BOX_FIT),
    );

    const body = physics.create(entity, {
        // The cut centred its geometry on the piece's own middle, so no offset is needed — but the
        // box is axis-aligned to the *source mesh*, so the body takes the mesh's orientation
        shape: { kind: "box", half },
        quaternion: piece.quaternion,
        mass: Math.max(MIN_MASS, size.x * sx * size.y * sy * size.z * sz * DENSITY),
        surface: "debris",
        // Its own group, so a rocket in flight can be told to ignore rubble (see PROJECTILE_MASK).
        // What it collides with is deliberately left at the default — everything.
        group: CollisionGroups.debris,
        position: piece.center,
        velocity,
        angularVelocity: spin,
        // A piece at falling speed covers more than a plate's thickness in one step, so without
        // help it can skip clean through a thin brick's collider. Soft CCD rather than the full
        // sweep: a blast makes hundreds of fast pieces at once, and sweeping every one of them —
        // and substepping the ones that hit something — was the bulk of what a tower coming apart
        // used to cost. See DEBRIS_SOFT_CCD_REACH.
        softCcd: half.length() * DEBRIS_SOFT_CCD_REACH,
        contactSkin: CONTACT_SKIN,
        // Flight damping, for the brief dynamic part of its life; at rest it is frozen outright
        linearDamping: DEBRIS_DAMPING.linear,
        angularDamping: DEBRIS_DAMPING.angular,
    });

    ecs.add(entity, PhysicsBody, { body });
    return entity;
}
