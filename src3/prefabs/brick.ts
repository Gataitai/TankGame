import { Mesh, type Material } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { Transform } from "@3/components/Spatial";
import { Batched, Renderable } from "@3/components/Visual";
import type { BrickSpec } from "@3/loaders/Ldraw";
import type { BatchHandle } from "@3/render/StaticBatch";
import staticBatcher from "@3/render/StaticBatch";
import { game } from "@3/scene/Game";

/**
 * What the world sees of a brick: an entity with a mesh and a batch slot.
 *
 * It has no body. A brick is simulated as part of its assembly (see physics/Assemblies.ts), and
 * only ever moves because the assembly does: BatchSystem writes the brick's matrix from the
 * assembly's pose, so the mesh here is only the way a brick keeps its geometry and material, and the
 * way one that cannot be batched still gets drawn.
 */
export type BrickBody = {
    entity: EntityId;
    mesh: Mesh;
    /** Null for the few meshes a batch refuses (made of several materials): they draw themselves. */
    handle: BatchHandle | null;
};

/**
 * `settled` says the brick is built where it will stay (the all-sets showcase freezes every set as it is built), so
 * it is drawn from a static batch page from the start, with levels of detail and cell culling (render/StaticBatch.ts).
 */
export function spawnBrick(spec: BrickSpec, settled = false): BrickBody {
    const { ecs, scene } = game();

    const mesh = new Mesh(spec.geometry, spec.material as Material | Material[]);
    mesh.position.copy(spec.position);
    mesh.quaternion.copy(spec.quaternion);
    mesh.scale.copy(spec.scale);
    // A set is thousands of extra shadow casters and reads perfectly well lit from the sky
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    scene.add(mesh);

    const entity = ecs.create();
    ecs.add(entity, Transform, {
        position: mesh.position,
        quaternion: mesh.quaternion,
        scale: mesh.scale,
    });
    // Geometry and material are shared with every other brick of the part
    ecs.add(entity, Renderable, { object: mesh, ownsGeometry: false });

    const handle = staticBatcher.add(mesh, spec.lods, settled);
    if (handle) ecs.add(entity, Batched, { handle });
    return { entity, mesh, handle };
}
