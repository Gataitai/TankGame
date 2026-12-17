import type System from "@3/ecs/System";
import { Transform } from "@3/components/Spatial";
import { game } from "@3/scene/Game";

/**
 * Steps the simulation and writes the result back into the Transforms.
 *
 * Because a Transform holds the mesh's own vectors, writing to it moves what you see as well — so
 * this is the only place anything needs to be copied, and only for bodies that actually moved.
 * It walks PhysicsWorld.movers, which holds exactly the bodies that can: fixed scenery and frozen
 * rubble are not in it, so a settled pile costs nothing here. Bodies Rapier has put to sleep are
 * skipped too (see FreezeSystem for the stragglers freezing cannot take).
 *
 * What is written is not the body's position but a blend of its last two. The simulation advances
 * in fixed slices that do not line up with frames (see PhysicsWorld.step), so on a screen faster
 * than the step rate most frames advance nothing at all; drawing the raw position would show the
 * same pose for several frames and then jump. Blending by how far the clock has got between the
 * two makes that invisible, and it is what lets the step rate be decoupled from the frame rate
 * without the motion suffering for it.
 */
class PhysicsSystem implements System {
    public readonly name = "physics";

    public update(deltaT: number): void {
        const { ecs, physics } = game();

        const stepped = physics.step(deltaT);
        const alpha = physics.alpha;

        for (const body of physics.movers) {
            // Whether a body sleeps can only change in a step, so it is asked once per step
            if (stepped && body.refreshSleep()) continue;
            if (body.atRest) continue;

            const transform = ecs.get(body.entity, Transform);
            if (!transform) continue;

            // Only read the body on frames that actually moved it
            if (stepped) body.advance();

            transform.position.lerpVectors(body.previous.position, body.current.position, alpha);
            transform.quaternion.slerpQuaternions(body.previous.quaternion, body.current.quaternion, alpha);
        }
    }
}

export default PhysicsSystem;
