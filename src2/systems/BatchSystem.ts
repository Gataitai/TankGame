import type System from "@2/ecs/System";
import { PhysicsBody, Transform } from "@2/components/Spatial";
import { Batched, Lifetime } from "@2/components/Visual";
import { Moving } from "@2/components/Gameplay";
import type { EntityId } from "@2/ecs/Ecs";
import staticBatcher from "@2/render/StaticBatch";
import { game } from "@2/scene/Game";

/**
 * Keeps a batch's copy of the matrix up to date for the things in it that move, and throws the
 * batches away with the stage.
 *
 * Almost nothing in a batch moves. Scenery placed by a stage — a crate, a LEGO brick — was never
 * going to, so its matrix is written once when it joins and never again. Rubble is the exception:
 * it is thrown, it tumbles, it lands, it shrinks away at the end of its life, and it may be thrown
 * again by the next thing that goes off near it. All of that is one `setMatrixAt` per piece per
 * frame, plus one small texture upload per page, and only for the pieces actually in motion.
 *
 * It used to be done the other way around — a piece drew itself until Rapier put it to sleep, and
 * only then joined a batch — on the reasoning that a moving thing has no business in one. That cost
 * far more than it saved. Waking a settled heap by walking through it handed hundreds of pieces back
 * their own draw calls at once, and each one that settled again had to be re-added, which can cost
 * a fresh page and a fresh upload of a geometry that was cut for that piece alone. So the heap was
 * at its most expensive to draw exactly when it was at its most expensive to simulate. Now a piece
 * joins a batch when it is born and leaves when it dies, and nothing about walking through rubble
 * touches the draw call count at all.
 */
class BatchSystem implements System {
    public readonly name = "batch";

    /** Pieces that have had their last write, to drop from Moving once the walk is over. */
    private readonly _settled: EntityId[] = [];

    public update(_deltaT: number): void {
        const { ecs } = game();
        const settled = this._settled;
        settled.length = 0;

        // Only what can still move: a frozen pile is not in Moving, and costs nothing here
        ecs.each(Moving, (entity) => {
            const transform = ecs.get(entity, Transform);
            if (!transform) return;

            const lifetime = ecs.get(entity, Lifetime);
            // The last moments of a piece are spent scaling down to nothing, which is a matrix
            // change like any other
            const shrinking = lifetime !== undefined && lifetime.remaining <= lifetime.shrink;
            const body = ecs.get(entity, PhysicsBody)?.body;
            const atRest = !shrinking && body !== undefined && (body.frozen || body.isSleeping);

            const batched = ecs.get(entity, Batched);
            // The batch refused it — a full page, an awkward material — so its own mesh is still
            // in the scene drawing itself, and its Transform moves it directly
            if (!batched) {
                if (atRest && body.frozen) settled.push(entity);
                return;
            }

            if (atRest) {
                if (batched.settled) {
                    // Asleep rather than frozen: Rapier may wake it at any moment without anyone
                    // telling this system, so it stays in Moving and is merely skipped
                    if (body.frozen) settled.push(entity);
                    return;
                }

                // One final write, snapped to where the body really came to rest. What the
                // Transform holds is blended between the last two physics steps, and the frame a
                // body froze (or slept) is a frame PhysicsSystem skipped — so without this the
                // piece would be left drawn a step behind for as long as it lies there.
                body.position(transform.position);
                body.quaternion(transform.quaternion);
                batched.settled = true;
            } else {
                batched.settled = false;
            }

            staticBatcher.setMatrix(
                batched.handle,
                transform.position,
                transform.quaternion,
                transform.scale,
            );
        });

        // Frozen and written: out of the per-frame set until something knocks it loose (see
        // FreezeSystem) or it starts to shrink away (see LifetimeSystem)
        for (const entity of settled) ecs.remove(entity, Moving);
    }

    /** Throws the batches away with the stage they belong to. */
    public reset(): void {
        staticBatcher.dispose();
    }
}

export default BatchSystem;
