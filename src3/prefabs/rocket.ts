import { Mesh, MeshStandardMaterial, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { Motion, Transform, type ArrivalHit } from "@3/components/Spatial";
import { Renderable } from "@3/components/Visual";
import { ROCKET_GEOMETRY } from "@3/render/Geometries";
import { Palette } from "@3/render/Materials";
import { game } from "@3/scene/Game";
import { queueBrickRelease, queueFrozenPush } from "@3/systems/BreakSystem";
import { spawnExplosion, spawnSmoke } from "@3/prefabs/effects";
import {
    HIT_SHAKE,
    ROCKET_BLAST_DENSITY,
    ROCKET_BLAST_MAX_BRICKS,
    ROCKET_BLAST_RADIUS,
    ROCKET_BREAK_FORCE,
    ROCKET_LIFETIME,
    ROCKET_PUSH_RADIUS,
    ROCKET_PUSH_STRENGTH,
    ROCKET_SPEED,
} from "@3/config";

/** How far ahead of itself the rocket looks for a hit, in tiles: its own thickness. */
const RADIUS = 0.08;
/** Seconds between smoke puffs left behind it. */
const TRAIL_INTERVAL = 0.03;
/** Keeps the explosion from sinking into the surface it went off against. */
const SURFACE_OFFSET = 0.15;

type BlastSize = {
    radius: number;
    maxBricks: number;
};

const DEFAULT_BLAST: BlastSize = { radius: ROCKET_BLAST_RADIUS, maxBricks: ROCKET_BLAST_MAX_BRICKS };

/** The rocket's own material: emissive so it reads as hot against the white scenery. */
const ROCKET_MATERIAL = new MeshStandardMaterial({
    color: Palette.red,
    emissive: 0x7a1c0c,
    emissiveIntensity: 0.8,
    roughness: 0.4,
});

/**
 * Flies from the launcher to its impact and explodes there, detaching nearby bricks, throwing
 * loose things around and shaking the camera.
 */
export function spawnRocket(position: Vector3, direction: Vector3, blast = DEFAULT_BLAST): EntityId {
    const { ecs, scene } = game();

    const mesh = new Mesh(ROCKET_GEOMETRY, ROCKET_MATERIAL);
    mesh.position.copy(position);
    mesh.castShadow = true;
    scene.add(mesh);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: mesh.position,
        quaternion: mesh.quaternion,
        scale: mesh.scale,
    });
    ecs.add(entity, Renderable, { object: mesh });
    ecs.add(entity, Motion, {
        velocity: direction.clone().normalize().multiplyScalar(ROCKET_SPEED),
        speed: ROCKET_SPEED,
        radius: RADIUS,
        remaining: ROCKET_LIFETIME,
        trailInterval: TRAIL_INTERVAL,
        trailTimer: 0,
        onArrive: (rocket, hit) => detonate(rocket, hit, blast),
    });
    return entity;
}

function detonate(entity: EntityId, hit: ArrivalHit | null, blast: BlastSize): void {
    const { ecs, physics, camera, assemblies } = game();

    const at = ecs.require(entity, Transform).position.clone();
    if (hit) at.addScaledVector(hit.normal, SURFACE_OFFSET);
    ecs.destroy(entity);

    const volume = (4 / 3) * Math.PI * blast.radius ** 3;
    const limit = Math.min(blast.maxBricks, Math.round(ROCKET_BLAST_DENSITY * volume));
    const directHit = hit?.collider !== undefined ? assemblies.brickOfCollider(hit.collider) : undefined;
    const releasedDirect =
        blast.maxBricks > 0 && directHit !== undefined && queueBrickRelease(directHit, at, ROCKET_BREAK_FORCE, true);
    const nearby = assemblies.bricksInSphere(at, blast.radius, limit - Number(releasedDirect));
    for (const other of nearby) queueBrickRelease(other, at, ROCKET_BREAK_FORCE, false);

    physics.explode(at, ROCKET_PUSH_RADIUS, ROCKET_PUSH_STRENGTH, queueFrozenPush);

    spawnExplosion(at, 2.2);
    spawnSmoke(at, 3, 1.6);
    camera.shake(HIT_SHAKE.duration, HIT_SHAKE.intensity);
}
