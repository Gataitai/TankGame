import { Mesh, Object3D, Quaternion, Vector3 } from "three";
import type System from "@2/ecs/System";
import type { EntityId } from "@2/ecs/Ecs";
import { PhysicsBody, Transform } from "@2/components/Spatial";
import { Renderable } from "@2/components/Visual";
import { Breakable } from "@2/components/Gameplay";
import { fractureLibrary } from "@2/physics/Fracture";
import { spawnDebris } from "@2/prefabs/debris";
import { releaseRenderable } from "@2/prefabs/props";
import { game } from "@2/scene/Game";
import { BREAK_BUDGET_MS, MAX_BREAK_QUEUE } from "@2/config";

const MAX_SPIN = 8;

/** One object waiting to be cut up. It owns `object` until the job has run. */
type BreakJob = {
    object: Object3D;
    /** Where it was hit, and how fast the pieces should fly away from there. */
    impact: Vector3;
    force: number;
    /** Speed the object already had, which its pieces inherit. */
    inherited: Vector3;
    pieces: number;
    /**
     * Whether the geometry was this object's alone, and so goes away with it. Shared geometry must
     * outlive the job: the cached boxes are used by every other block, and one LDraw part's mesh is
     * shared by every brick of that part in the model.
     */
    ownsGeometry: boolean;
};

const queue: BreakJob[] = [];

/**
 * Destroys an entity, and if it can break, lines it up to come apart into pieces.
 *
 * The entity leaves the world straight away, but the pieces appear later, within the frame budget
 * BreakSystem is given. The cuts themselves are made once per distinct shape and reused (see
 * Fracture.ts), so most jobs only pose ready-made pieces and spawn their bodies — but the first
 * break of a shape pays for its cut, and a blast that catches a dozen *new* shapes is still more
 * than one frame's worth of work, so the queue is drained against the clock either way.
 *
 * The pieces are not themselves breakable, so this only ever happens once per object: shooting the
 * rubble afterwards knocks it around instead of splitting it again.
 */
export function breakEntity(entity: EntityId, impact: Vector3, force = 3): void {
    const { ecs } = game();
    if (!ecs.isAlive(entity) || ecs.isDoomed(entity)) return;

    const breakable = ecs.get(entity, Breakable);
    if (!breakable) return;

    // It's gone either way; only whether it leaves pieces behind is in question
    ecs.destroy(entity);

    // The queue is already swamped: it just disappears without leaving anything
    if (queue.length >= MAX_BREAK_QUEUE) return;

    const transform = ecs.get(entity, Transform);
    // take() hands the mesh over without freeing it, so the job can still cut it up
    const renderable = ecs.take(entity, Renderable);
    if (!transform || !renderable) return;

    const object = renderable.object;
    object.removeFromParent();
    // A prop whose drawing a batch had taken over was left hidden. The job owns the mesh now and
    // has to be able to cut it up, and run() only cuts what is visible.
    object.visible = true;
    object.position.copy(transform.position);
    object.quaternion.copy(transform.quaternion);
    object.scale.copy(transform.scale);

    const body = ecs.get(entity, PhysicsBody)?.body;
    queue.push({
        object,
        impact: impact.clone(),
        force,
        inherited: body ? body.velocity(new Vector3()) : new Vector3(),
        pieces: breakable.pieces,
        ownsGeometry: renderable.ownsGeometry ?? false,
    });
}

/** How many objects are still waiting to come apart. Shown in the debug readout. */
export function breakQueueLength(): number {
    return queue.length;
}

/**
 * Cuts queued objects into pieces, a few milliseconds' worth per frame.
 *
 * At least one object is always finished per frame, so the queue can never stall completely; the
 * budget only decides how many more get done before the frame has to be handed back.
 */
class BreakSystem implements System {
    public readonly name = "break";

    public update(_deltaT: number): void {
        if (queue.length === 0) return;

        const deadline = performance.now() + BREAK_BUDGET_MS;
        do {
            this.run(queue.shift()!);
        } while (queue.length > 0 && performance.now() < deadline);
    }

    /**
     * Drops everything still queued, freeing the meshes the jobs were holding, and throws away the
     * cached cuts with the stage whose shapes they were made from. Runs before the stage's
     * entities are cleared, which is safe the same way it is for the batcher: nothing is drawn
     * between the reset and the rubble that held these geometries going with the stage.
     */
    public reset(): void {
        for (const job of queue) releaseRenderable({ object: job.object, ownsGeometry: job.ownsGeometry });
        queue.length = 0;
        fractureLibrary.dispose();
    }

    private run(job: BreakJob): void {
        const meshes: Mesh[] = [];
        job.object.updateWorldMatrix(false, true);
        job.object.traverse((child) => {
            const mesh = child as Mesh;
            if (mesh.isMesh && mesh.visible && mesh.geometry?.getAttribute("position")) meshes.push(mesh);
        });

        const away = new Vector3();
        const center = new Vector3();
        const quaternion = new Quaternion();
        const scale = new Vector3();
        for (const mesh of meshes) {
            // The cut is in the mesh's local space; its world transform poses every piece
            const fragments = fractureLibrary.fragmentsOf(mesh, job.pieces);
            mesh.getWorldQuaternion(quaternion);
            mesh.getWorldScale(scale);

            for (const fragment of fragments) {
                center.copy(fragment.center).applyMatrix4(mesh.matrixWorld);

                // Away from the impact (and a bit upwards), on top of the speed it already had
                away.copy(center).sub(job.impact);
                away.z = Math.max(away.z, 0) + 0.3;
                away.normalize().multiplyScalar(job.force * (0.5 + Math.random()));
                away.add(job.inherited);

                const spin = new Vector3(randomSpin(), randomSpin(), randomSpin());
                // The scratch vectors are safe to hand over: spawnDebris copies everything
                spawnDebris(
                    {
                        geometry: fragment.geometry,
                        material: mesh.material,
                        center,
                        quaternion,
                        scale,
                        size: fragment.size,
                    },
                    away,
                    spin,
                );
            }
        }

        // The pieces share the library's geometry and the mesh's material; neither is this job's
        releaseRenderable({ object: job.object, ownsGeometry: job.ownsGeometry });
    }
}

function randomSpin(): number {
    return (Math.random() * 2 - 1) * MAX_SPIN;
}

export default BreakSystem;
