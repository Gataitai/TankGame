import { Box3, Vector3 } from "three";
import { spawnGround } from "@3/prefabs/props";
import { loadBricks } from "@3/loaders/BricksBin";
import { collectParts, readLdrawBricks, type PartEntry } from "@3/loaders/Ldraw";
import type { Assembly, ConnectionAsset } from "@3/physics/Assemblies";
import { game } from "@3/scene/Game";
import type { ModelInfo } from "@3/scene/stages/models";
import { LDrawLoader } from "three/examples/jsm/loaders/LDrawLoader.js";
import { ALL_SETS_HOVER, GROUND_GRID_MARGIN, LDRAW_SCALE, MAP_SIZE, MODEL_HOVER, PLAYER_START_MARGIN } from "@3/config";

/**
 * One model from assets/models/<id>/: its bricks, held together as the set is
 * (connections.json). It is built hovering `hover` tiles above the ground (MODEL_HOVER unless the
 * model says otherwise), falls, lands on whatever sticks out lowest, and freezes there.
 *
 * The part list and the connection asset are kept on the instance, so switching back to
 * a model already played skips the load.
 */
class ModelStage {
    private _parts?: PartEntry[];
    /** The whole model's size in LDU along LDraw's X, Y and Z, for the footprint. */
    private _size?: Vector3;
    private _connections?: ConnectionAsset;
    public readonly id: string;
    public readonly name: string;
    public readonly title: string;
    public readonly thumbnailUrl?: string;
    public mapSize = MAP_SIZE;
    /** Declared by the model, else worked out in build() from where the bricks ended up. */
    public playerStart: { x: number; y: number; yaw: number };
    /** How the last build went: bricks matched to the asset, and what that made. */
    public lastBuild = { bricks: 0, matched: 0, unmatched: 0, links: 0 };

    constructor(private readonly _info: ModelInfo) {
        this.id = _info.id;
        this.name = _info.title;
        this.title = _info.title;
        this.thumbnailUrl = _info.thumbnailUrl;
        this.playerStart = _info.playerStart ?? { x: -MAP_SIZE / 2, y: 0, yaw: 0 };
    }

    /**
     * Loads the part list and the connections, side by side. The part list is the precomputed
     * bricks.bin when the set has one (a fetch and some typed-array views), else model.mpd parsed by
     * LDrawLoader, which is the same list a hundred times slower.
     */
    public async prepare(): Promise<void> {
        const parts = this._parts ? Promise.resolve() : this.loadParts();
        const connections = this._connections
            ? Promise.resolve()
            : fetch(this._info.connectionsUrl).then(async (response) => {
                this._connections = (await response.json()) as ConnectionAsset;
            });
        await Promise.all([parts, connections]);
    }

    private async loadParts(): Promise<void> {
        if (this._info.bricksUrl) {
            try {
                const file = await loadBricks(this._info.bricksUrl);
                this._parts = file.parts;
                this._size = file.size;
                return;
            } catch (error) {
                console.warn(`[model] ${this.id}: bricks.bin unusable, parsing model.mpd instead`, error);
            }
        }
        const loader = new LDrawLoader();
        // Flat faces match the scene and avoid the normal-smoothing pass at load time.
        loader.smoothNormals = false;
        const group = await loader.loadAsync(this._info.mpdUrl);
        this._size = new Box3().setFromObject(group).getSize(new Vector3()).divideScalar(group.scale.x);
        this._parts = collectParts(group);
    }

    /**
     * How much ground the model covers, tiles along X and Y. Needs prepare() first; LDraw's Y is
     * down and Z is depth, so world Y is the model's Z.
     */
    public get footprint(): { x: number; y: number } {
        return { x: this._size!.x * LDRAW_SCALE, y: this._size!.z * LDRAW_SCALE };
    }

    /** Lets go of the parts once they have been built from, for the showcase that holds every set. The shared geometry stays with the cache. */
    public release(): void {
        this._parts = undefined;
    }

    /**
     * Builds the model: dropped from MODEL_HOVER above the ground, with a ground of its own.
     *
     * With `showcase` it is instead one of many on a shared ground (All sets): centred on that
     * spot, its underside on the floor, added to what is already built, and frozen where it
     * stands, so that a stage of the whole collection costs nothing while idle. Returns what it
     * built (the showcase freezes it).
     */
    public build(showcase?: { x: number; y: number }): Assembly[] {
        const parts = this._parts;
        const asset = this._connections;
        if (!parts || !asset) throw new Error(`Model ${this.id} must finish loading before it is built`);

        const hover = showcase ? ALL_SETS_HOVER : this._info.hover ?? MODEL_HOVER;
        const model = readLdrawBricks(parts, LDRAW_SCALE, new Vector3(showcase?.x ?? 0, showcase?.y ?? 0, hover), asset.instances);

        // The footprint, for the ground and for a start that is not hand-placed. A brick's
        // largest half extent is a safe radius whatever way it is turned.
        const bounds = new Box3();
        const corner = new Vector3();
        for (const brick of model.bricks) {
            const reach = Math.max(brick.localHalf.x, brick.localHalf.y, brick.localHalf.z);
            bounds.expandByPoint(corner.copy(brick.position).subScalar(reach));
            bounds.expandByPoint(corner.copy(brick.position).addScalar(reach));
        }
        if (model.bricks.length > 0 && !showcase) {
            const extent = Math.max(-bounds.min.x, bounds.max.x, -bounds.min.y, bounds.max.y);
            this.mapSize = Math.max(MAP_SIZE, Math.ceil(extent + GROUND_GRID_MARGIN));
            // Facing +X (yaw 0), standing off the -X end, centred across the model
            this.playerStart = this._info.playerStart ?? {
                x: bounds.min.x - PLAYER_START_MARGIN,
                y: (bounds.min.y + bounds.max.y) / 2,
                yaw: 0,
            };
        }
        if (!showcase) spawnGround(this.mapSize);

        const { assemblies } = game();
        const made = assemblies.build(model.bricks, asset, model.ldrawToWorld, !!showcase);
        // Hanging loads start to swing at once; a frozen showcase set stands as built until it is touched
        if (!showcase) assemblies.settleLooseAxles();
        this.lastBuild = {
            bricks: model.bricks.length,
            matched: model.matched,
            unmatched: model.unmatched,
            links: assemblies.links.length,
        };
        return made;
    }
}

export default ModelStage;
