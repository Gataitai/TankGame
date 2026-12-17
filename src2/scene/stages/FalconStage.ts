import { Vector3 } from "three";
import type Stage from "@2/scene/stages/Stage";
import { spawnGround, spawnProp } from "@2/prefabs/props";
import { readLdrawProps } from "@2/loaders/Ldraw";
import ResourceManager from "@2/utils/ResourceManager";
import { LDRAW_SCALE } from "@2/config";

/** How high the model's underside floats, so you can walk under it and shoot up into it. */
const HOVER = 3;

/** Tiles across. Smaller than the sandbox: there is only one thing here to look at. */
const MAP_SIZE = 32;

/**
 * Set 10179, the UCS Millennium Falcon, hanging a few tiles up with every one of its 5345 parts
 * individually identifiable and individually breakable.
 *
 * Nothing here is placed by hand, and nothing here is special. The model is read out of an LDraw
 * file — which is a list of part references rather than a mesh — and each of those references
 * becomes an ordinary prop, exactly like a crate in the sandbox. It is hit by the same rays, caught
 * by the same blast queries, broken by the same code and freed the same way. The only thing the
 * loader knows that a crate does not is which catalogue part each prop is (see Identity).
 *
 * That a five-thousand-part set is affordable at all is down to two things that are likewise not
 * special to it: static props are drawn in batches rather than one draw call each
 * (render/StaticBatch.ts), and scenery nothing needs to collide with is kept out of the physics
 * world until it breaks (see `collide` in prefabs/props.ts). Between them, the set costs almost
 * nothing to stand in front of — all of the cost is in what you shoot off it.
 */
class FalconStage implements Stage {
    public readonly name = "Millennium Falcon";
    public readonly title = "10179 · Millennium Falcon";
    public readonly mapSize = MAP_SIZE;
    /** Off to one side and looking down the length of it, rather than inside a wing. */
    public readonly playerStart = { x: -22, y: 0, yaw: 0 };

    public async prepare(): Promise<void> {
        await ResourceManager.instance.prepareLdrawModels("falcon");
    }

    public build(): void {
        spawnGround(this.mapSize);

        const root = ResourceManager.instance.getLdrawModel("falcon");
        for (const brick of readLdrawProps(root, LDRAW_SCALE, new Vector3(0, 0, HOVER))) {
            spawnProp(brick);
        }
    }
}

export default FalconStage;
