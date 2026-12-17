import type System from "@3/ecs/System";
import { Fade, Lifetime } from "@3/components/Visual";
import { game } from "@3/scene/Game";

/** Ages temporary effects, fading those with their own material. */
class LifetimeSystem implements System {
    public readonly name = "lifetime";

    public update(deltaT: number): void {
        const { ecs } = game();

        ecs.each(Lifetime, (entity, lifetime) => {
            lifetime.remaining -= deltaT;

            if (lifetime.remaining <= 0) {
                ecs.destroy(entity);
                return;
            }

            // Opacity falls in a straight line from its start value to nothing: (1 - progress)
            // with progress = 1 - remaining / total, which is just the fraction of life left.
            const fade = ecs.get(entity, Fade);
            if (fade) fade.material.opacity = fade.startOpacity * (lifetime.remaining / lifetime.total);
        });
    }
}

export default LifetimeSystem;
