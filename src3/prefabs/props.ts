import { Color, GridHelper, Mesh, MeshStandardMaterial, Object3D, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { PhysicsBody, Transform } from "@3/components/Spatial";
import { Renderable } from "@3/components/Visual";
import { boxGeometry } from "@3/render/Geometries";
import { Palette, surfaceMaterial } from "@3/render/Materials";
import { game } from "@3/scene/Game";
import { GROUND_HALF_THICKNESS, GROUND_SIZE } from "@3/config";

// ---- Ground -----------------------------------------------------------------------------

/**
 * The floor: a big plain slab with a grid over it, so you can still judge distance in an otherwise
 * featureless white scene, plus a large static floor for physics. The collider is sunk by
 * GROUND_HALF_THICKNESS so its top face sits at exactly z = 0, matching the slab you can see.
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
