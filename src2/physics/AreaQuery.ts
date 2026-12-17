import { Vector3 } from "three";
import type { EntityId } from "@2/ecs/Ecs";
import { AreaCollider } from "@2/components/Spatial";
import { WEAPON_MASK, type RayHit } from "@2/physics/PhysicsWorld";
import { game } from "@2/scene/Game";

/**
 * The questions answered against AreaCollider boxes rather than by the simulation.
 *
 * There are two, and they are here together because they walk the same boxes:
 *
 * - *What did this blast catch?* An explosion is fuzzy, so a box is as good an answer as a collider
 *   and is free to test.
 * - *What did this shot hit?* Only for scenery that has no body — a LEGO brick off a loaded set is
 *   not in the simulation at all, so Rapier's ray cannot see it and this is what makes it
 *   shootable. Anything that does have a body is skipped here, because the simulation already
 *   tested it exactly.
 *
 * Both are a plain pass over the boxes rather than a spatial index. A box test is a dozen
 * arithmetic operations, so five thousand of them is tens of microseconds — and the alternative is
 * keeping an index up to date every frame as things tumble around, for questions that only come up
 * when something is shot at.
 */

const _closest = new Vector3();

/**
 * Every entity with an AreaCollider whose box reaches into the sphere, nearest first. This is what
 * an explosion asks to find out what it caught.
 *
 * `limit` matters once the things in range are small. A blast reaches far more LEGO bricks than
 * there is any budget to break — a 3 tile radius catches 350 to 440 of them — so whatever has to be
 * dropped should be the outermost, which leaves a crater centred on the explosion rather than holes
 * scattered through it.
 */
export function entitiesInSphere(
    center: Vector3,
    radius: number,
    exclude?: EntityId,
    limit = Infinity,
): EntityId[] {
    const { ecs } = game();
    const radiusSq = radius * radius;
    const found: { entity: EntityId; distanceSq: number }[] = [];

    ecs.each(AreaCollider, (entity, collider) => {
        if (entity === exclude || ecs.isDoomed(entity)) return;

        // Closest point of the entity's box to the centre of the sphere
        const { position, half } = collider;
        _closest.set(
            clampTo(center.x, position.x, half.x),
            clampTo(center.y, position.y, half.y),
            clampTo(center.z, position.z, half.z),
        );
        const distanceSq = _closest.distanceToSquared(center);
        if (distanceSq <= radiusSq) found.push({ entity, distanceSq });
    });

    if (found.length <= limit) return found.map((entry) => entry.entity);

    found.sort((a, b) => a.distanceSq - b.distanceSq);
    return found.slice(0, limit).map((entry) => entry.entity);
}

const clampTo = (value: number, center: number, half: number): number =>
    Math.min(center + half, Math.max(center - half, value));

/**
 * The first thing a shot runs into, whether or not the simulation has heard of it.
 *
 * This is what weapons cast, and the only place the two halves of the world are put back together:
 * Rapier's ray for everything with a body, a box test for the scenery that has none. The nearer
 * hit wins, and the simulation's distance is handed to the box pass as its limit so most boxes are
 * rejected on their first comparison.
 */
export function castRay(
    from: Vector3,
    direction: Vector3,
    maxDistance: number,
    mask = WEAPON_MASK,
): RayHit | null {
    const solid = game().physics.raycast(from, direction, maxDistance, mask);
    return castBoxRay(from, direction, solid ? solid.distance : maxDistance) ?? solid;
}

/**
 * Nearest AreaCollider box the ray enters, among the entities with no body.
 *
 * A box the ray starts *inside* is ignored rather than hit at zero distance. Bodiless scenery does
 * not stop the player, so standing inside a model is an ordinary thing to do — and a shot fired
 * from in there has to leave before it can hit anything, or every trigger pull would go off in
 * your face.
 */
function castBoxRay(from: Vector3, direction: Vector3, maxDistance: number): RayHit | null {
    const { ecs } = game();
    const length = direction.length();
    if (length === 0 || maxDistance <= 0) return null;

    const dx = direction.x / length;
    const dy = direction.y / length;
    const dz = direction.z / length;
    // A zero component gives an infinite slope, which the comparisons below handle: the slab is
    // either missed entirely or never exited, both of which come out right
    const ix = 1 / dx;
    const iy = 1 / dy;
    const iz = 1 / dz;

    let hitEntity: EntityId | undefined;
    let hitDistance = maxDistance;
    /** Which slab the ray entered through, 1/2/3 for x/y/z: the face, and so the normal. */
    let hitAxis = 0;

    ecs.each(AreaCollider, (entity, collider) => {
        // Anything the simulation reliably knows about was already tested, exactly, by its own ray
        if (!collider.rayTested || ecs.isDoomed(entity)) return;

        const { position, half } = collider;

        // Where the ray crosses each pair of parallel faces, entry first
        const ax = (position.x - half.x - from.x) * ix;
        const bx = (position.x + half.x - from.x) * ix;
        const ay = (position.y - half.y - from.y) * iy;
        const by = (position.y + half.y - from.y) * iy;
        const az = (position.z - half.z - from.z) * iz;
        const bz = (position.z + half.z - from.z) * iz;

        const nx = ax < bx ? ax : bx;
        const ny = ay < by ? ay : by;
        const nz = az < bz ? az : bz;

        // The ray is inside the box from the last of the three entries onwards. Rejected here if
        // that is behind the ray, or further off than a box already hit — which is what makes the
        // common case one comparison deep.
        const near = nx > ny ? (nx > nz ? nx : nz) : ny > nz ? ny : nz;
        if (near <= 0 || near >= hitDistance) return;

        const fx = ax < bx ? bx : ax;
        const fy = ay < by ? by : ay;
        const fz = az < bz ? bz : az;
        if (near > fx || near > fy || near > fz) return;

        hitEntity = entity;
        hitDistance = near;
        // The slab it entered through is the face it hit, and so the normal
        hitAxis = near === nx ? 1 : near === ny ? 2 : 3;
    });

    if (hitEntity === undefined) return null;

    return {
        entity: hitEntity,
        point: new Vector3(
            from.x + dx * hitDistance,
            from.y + dy * hitDistance,
            from.z + dz * hitDistance,
        ),
        // Straight out of the face it went in through
        normal: new Vector3(
            hitAxis === 1 ? -Math.sign(dx) : 0,
            hitAxis === 2 ? -Math.sign(dy) : 0,
            hitAxis === 3 ? -Math.sign(dz) : 0,
        ),
        distance: hitDistance,
    };
}
