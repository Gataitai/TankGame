import { Group } from "three";
import { LDrawLoader } from "three/examples/jsm/loaders/LDrawLoader.js";

/**
 * Loads and keeps the assets stages ask for.
 *
 * Loading is lazy and per-asset, because a stage's assets are not the game's assets: parsing the
 * Falcon takes a few seconds, and making every boot of the sandbox wait for a model it is never
 * going to show is the wrong trade. A stage names what it needs in prepare(), which World awaits
 * before building it (see scene/stages/Stage.ts); the second visit is free.
 */

/** LDraw models, by the name a stage asks for. */
const LDRAW_MODELS: Record<string, string> = {
    // Set 10179, the UCS Millennium Falcon: 4545 part references across 213 submodels, which come
    // out as 5345 placed parts once the submodels used more than once are counted.
    falcon: "models/falcon_packed.mpd",
};

class ResourceManager {
    private static _instance = new ResourceManager();
    public static get instance() {
        return this._instance;
    }

    /** Loads in flight, so asking for the same model twice never parses it twice. */
    private readonly _loading = new Map<string, Promise<Group>>();
    /** Models that have arrived, so a stage's build() can stay synchronous. */
    private readonly _loaded = new Map<string, Group>();

    private constructor() {}

    /**
     * Loads the named LDraw models and keeps them. What a stage's prepare() awaits.
     *
     * The files must be *packed*: a model downloaded from the Official Model Repository only
     * references its parts by number, and resolving those against the parts library would be
     * thousands of requests. scripts/pack-ldraw.sh inlines them into a single file beforehand.
     */
    public async prepareLdrawModels(...names: string[]): Promise<void> {
        await Promise.all(names.map(async (name) => this._loaded.set(name, await this.load(name))));
    }

    /**
     * A model that has finished loading, as LDrawLoader built it: a tree of submodel groups with
     * one group per part.
     *
     * This is the shared original, and it never goes into the scene. render/BrickModel.ts reads it
     * and takes the drawing over, which is what makes a set of this size affordable.
     */
    public getLdrawModel(name: string): Group {
        const loaded = this._loaded.get(name);
        if (!loaded) throw new Error(`LDraw model "${name}" is not loaded — await prepare() first`);
        return loaded;
    }

    private load(name: string): Promise<Group> {
        const existing = this._loading.get(name);
        if (existing) return existing;

        const url = LDRAW_MODELS[name];
        if (!url) throw new Error(`There is no LDraw model called "${name}"`);

        const loader = new LDrawLoader();
        // Flat faces, like everything else in the scene — and it skips the normal-smoothing pass
        // over a few hundred thousand triangles at load time.
        loader.smoothNormals = false;

        const loading = loader.loadAsync(url);
        this._loading.set(name, loading);
        return loading;
    }
}

export default ResourceManager;
