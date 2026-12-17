import type System from "@2/ecs/System";
import { PhysicsBody, Transform } from "@2/components/Spatial";
import { game } from "@2/scene/Game";

/**
 * Steps the simulation and writes the result back into the Transforms.
 *
 * Because a Transform holds the mesh's own vectors, writing to it moves what you see as well — so
 * this is the only place anything needs to be copied, and only for bodies that actually moved.
 * Fixed and sleeping bodies are skipped, which is most of the scenery and all of the settled rubble.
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

        ecs.each(PhysicsBody, (entity, { body }) => {
            // Fixed scenery never moves and settled rubble is frozen solid: between them that is
            // all but a handful of the bodies in the world, and this is the only test they have to
            // fail. (Sleeping covers the stragglers freezing cannot take — see FreezeSystem.)
            if (!body.isDynamic || body.frozen || body.isSleeping) return;

            const transform = ecs.get(entity, Transform);
            if (!transform) return;

            // Only read the body on frames that actually moved it
            if (stepped) body.advance();

            transform.position.lerpVectors(body.previous.position, body.current.position, alpha);
            transform.quaternion.slerpQuaternions(
                body.previous.quaternion,
                body.current.quaternion,
                alpha,
            );
        });
    }
}

export default PhysicsSystem;
