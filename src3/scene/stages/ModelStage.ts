import { Box3, Vector3, type Group } from "three";
import { spawnGround } from "@3/prefabs/props";
import { readLdrawBricks } from "@3/loaders/Ldraw";
import type { ConnectionAsset } from "@3/physics/Assemblies";
import { game } from "@3/scene/Game";
import type { ModelInfo } from "@3/scene/stages/models";
import { LDrawLoader } from "three/examples/jsm/loaders/LDrawLoader.js";
import { GROUND_GRID_MARGIN, LDRAW_SCALE, MAP_SIZE, MODEL_HOVER, PLAYER_START_MARGIN } from "@3/config";

/**
 * One model from assets/models/<id>/: its bricks, held together as the set is
 * (connections.json). It is built hovering `hover` tiles above the ground (MODEL_HOVER unless the
 * model says otherwise), falls, lands on whatever sticks out lowest, and freezes there.
 *
 * The parsed LDraw group and the connection asset are kept on the instance, so switching back to
 * a model already played skips the load.
 */
class ModelStage {
    private _model?: Group;
    private _connections?: ConnectionAsset;
    public readonly id: string;
    public readonly name: string;
    public readonly title: string;
    public mapSize = MAP_SIZE;
    /** Declared by the model, else worked out in build() from where the bricks ended up. */
    public playerStart: { x: number; y: number; yaw: number };
    /** How the last build went: bricks matched to the asset, and what that made. */
    public lastBuild = { bricks: 0, matched: 0, unmatched: 0, links: 0 };

    constructor(private readonly _info: ModelInfo) {
        this.id = _info.id;
        this.name = _info.title;
        this.title = _info.title;
        this.playerStart = _info.playerStart ?? { x: -MAP_SIZE / 2, y: 0, yaw: 0 };
    }

    public async prepare(): Promise<void> {
        if (!this._model) {
            const loader = new LDrawLoader();
            // Flat faces match the scene and avoid the normal-smoothing pass at load time.
            loader.smoothNormals = false;
            this._model = await loader.loadAsync(this._info.mpdUrl);
        }
        if (!this._connections) {
            this._connections = (await (await fetch(this._info.connectionsUrl)).json()) as ConnectionAsset;
        }
    }

    public build(): void {
        const root = this._model;
        const asset = this._connections;
        if (!root || !asset) throw new Error(`Model ${this.id} must finish loading before it is built`);

        const hover = this._info.hover ?? MODEL_HOVER;
        const model = readLdrawBricks(root, LDRAW_SCALE, new Vector3(0, 0, hover), asset.instances);

        // The footprint, for the ground and for a start that is not hand-placed. A brick's
        // largest half extent is a safe radius whatever way it is turned.
        const bounds = new Box3();
        const corner = new Vector3();
        for (const brick of model.bricks) {
            const reach = Math.max(brick.localHalf.x, brick.localHalf.y, brick.localHalf.z);
            bounds.expandByPoint(corner.copy(brick.position).subScalar(reach));
            bounds.expandByPoint(corner.copy(brick.position).addScalar(reach));
        }
        if (model.bricks.length > 0) {
            const extent = Math.max(-bounds.min.x, bounds.max.x, -bounds.min.y, bounds.max.y);
            this.mapSize = Math.max(MAP_SIZE, Math.ceil(extent + GROUND_GRID_MARGIN));
            // Facing +X (yaw 0), standing off the -X end, centred across the model
            this.playerStart = this._info.playerStart ?? {
                x: bounds.min.x - PLAYER_START_MARGIN,
                y: (bounds.min.y + bounds.max.y) / 2,
                yaw: 0,
            };
        }
        spawnGround(this.mapSize);

        const { assemblies } = game();
        assemblies.build(model.bricks, asset, model.ldrawToWorld);
        this.lastBuild = {
            bricks: model.bricks.length,
            matched: model.matched,
            unmatched: model.unmatched,
            links: assemblies.links.length,
        };
    }
}

export default ModelStage;
