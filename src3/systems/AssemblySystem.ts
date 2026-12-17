import type System from "@3/ecs/System";
import { game } from "@3/scene/Game";

/**
 * Keeps the bookkeeping of assemblies that is about time rather than about any one event: the
 * short collision grace of a freshly split-off piece runs out here (see Assemblies.update).
 *
 * Splitting itself is not done here but by BreakSystem, which is what releases bricks and so knows
 * when a frame's releases are over.
 */
class AssemblySystem implements System {
    public readonly name = "assembly";

    public update(deltaT: number): void {
        game().assemblies.update(deltaT);
    }

    public reset(): void {
        game().assemblies.reset();
    }
}

export default AssemblySystem;
