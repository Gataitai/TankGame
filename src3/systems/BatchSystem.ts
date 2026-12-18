import { Matrix4, Vector3 } from "three";
import type System from "@3/ecs/System";
import type { EntityId } from "@3/ecs/Ecs";
import { AssemblyRef, Loose } from "@3/components/Gameplay";
import { Transform } from "@3/components/Spatial";
import type { Assembly } from "@3/physics/Assemblies";
import staticBatcher from "@3/render/StaticBatch";
import { game } from "@3/scene/Game";

const _pose = new Matrix4();
const _world = new Matrix4();
const _ONE = new Vector3(1, 1, 1);

/**
 * Keeps the batches' copy of every brick's matrix up to date, and throws the batches away with the
 * stage.
 *
 * A brick does not move by itself: it sits at a fixed pose inside its assembly's body, so its matrix
 * is the body's pose times that. Only assemblies in Loose are walked — flying, or frozen this frame
 * and owed one last write — and a settled pile, a landed ship, costs nothing here. An assembly that
 * moved rewrites all of its bricks, one `setMatrixAt` each.
 *
 * An assembly that has frozen is handed to staticBatcher.settle brick by brick, which moves them to the batch pages
 * that are culled and drawn at a level of detail by distance; one that moves again is moved back by setMatrix.
 *
 * A brick whose mesh no batch would take (the few made of several materials) draws itself, and is
 * moved through its mesh instead.
 */
class BatchSystem implements System {
    public readonly name = "batch";

    /** Assemblies that have had their last write, to drop from Loose once the walk is over. */
    private readonly _settled: EntityId[] = [];

    public update(_deltaT: number): void {
        const { ecs } = game();
        const settled = this._settled;
        settled.length = 0;

        ecs.each(Loose, this._write);

        // Adding or removing the component being walked is not safe, so it waits for the walk's end
        for (const entity of settled) ecs.remove(entity, Loose);
    }

    private readonly _write = (entity: EntityId): void => {
        const { ecs } = game();
        const assembly = ecs.get(entity, AssemblyRef)?.assembly;
        const transform = ecs.get(entity, Transform);
        if (!assembly || !transform) return;

        const body = assembly.rigid;
        if (body.atRest) {
            if (assembly.settled) {
                // Asleep rather than frozen: Rapier may wake it at any moment without anyone
                // telling this system, so it stays in Loose and is merely skipped. A held body at
                // rest (the fixed root of a grab) is not frozen as far as FreezeSystem is
                // concerned, so it stays too.
                if (body.frozen && !body.held) {
                    this._settled.push(entity);
                    // Frozen for good (until something thaws it): its bricks go to the static pages, where they are
                    // culled and drawn with levels of detail by distance
                    this.settleBricks(assembly, transform);
                }
                return;
            }

            // One final write, snapped to where the body really came to rest. What the
            // Transform holds is blended between the last two physics steps, and the frame a
            // body froze (or slept) is a frame PhysicsSystem skipped — so without this the
            // assembly would be left drawn a step behind for as long as it lies there.
            body.snapTo(transform);
            assembly.settled = true;
        } else {
            assembly.settled = false;
        }

        this.writeBricks(assembly, transform);
    };

    private settleBricks(assembly: Assembly, transform: Transform): void {
        _pose.compose(transform.position, transform.quaternion, _ONE);
        for (const brick of assembly.bricks) {
            if (!brick.handle) continue;
            _world.multiplyMatrices(_pose, brick.matrix);
            staticBatcher.settle(brick.handle, _world);
        }
    }

    private writeBricks(assembly: Assembly, transform: Transform): void {
        _pose.compose(transform.position, transform.quaternion, _ONE);
        for (const brick of assembly.bricks) {
            _world.multiplyMatrices(_pose, brick.matrix);
            if (brick.handle) staticBatcher.setMatrix(brick.handle, _world);
            else _world.decompose(brick.mesh.position, brick.mesh.quaternion, brick.mesh.scale);
        }
    }

    /** Throws the batches away with the stage they belong to. */
    public reset(): void {
        staticBatcher.dispose();
    }
}

export default BatchSystem;
