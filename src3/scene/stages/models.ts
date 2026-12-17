/**
 * Every model the game can play, found rather than listed.
 *
 * A folder under assets/models/<id>/ holding model.mpd and connections.json is a stage; adding a
 * model is dropping a folder in, with no code to touch. model.json is optional and only dresses it
 * up (title, hover, where the player starts, where it sits in the cycle).
 *
 * The mpd and connections are imported as URLs only: the connection assets are megabytes of JSON,
 * and bundling them as modules would load every model's up front. ModelStage fetches the one it
 * needs when it is first played. model.json is tiny, so its content is taken eagerly.
 */

export type ModelInfo = {
    /** The folder name. */
    id: string;
    title: string;
    mpdUrl: string;
    connectionsUrl: string;
    /** Tiles above the ground at spawn; MODEL_HOVER when absent. */
    hover?: number;
    /** Tiles and radians; worked out from the model's size when absent. */
    playerStart?: { x: number; y: number; yaw: number };
    order: number;
};

type Meta = { title?: string; hover?: number; playerStart?: ModelInfo["playerStart"]; order?: number };

const mpds = import.meta.glob("/src3/assets/models/*/model.mpd", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const connections = import.meta.glob("/src3/assets/models/*/connections.json", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const metas = import.meta.glob("/src3/assets/models/*/model.json", { import: "default", eager: true }) as Record<string, Meta>;

const folderOf = (path: string): string => path.split("/").slice(-2, -1)[0];

function discover(): ModelInfo[] {
    const metaById = new Map(Object.entries(metas).map(([path, meta]) => [folderOf(path), meta]));
    const connectionsById = new Map(Object.entries(connections).map(([path, url]) => [folderOf(path), url]));
    const found: ModelInfo[] = [];
    for (const [path, mpdUrl] of Object.entries(mpds)) {
        const id = folderOf(path);
        const connectionsUrl = connectionsById.get(id);
        // A model without its connections cannot hold together; skip it rather than fail the game
        if (!connectionsUrl) {
            console.warn(`[models] ${id}: no connections.json, skipped`);
            continue;
        }
        const meta = metaById.get(id) ?? {};
        found.push({
            id,
            title: meta.title ?? id,
            mpdUrl,
            connectionsUrl,
            hover: meta.hover,
            playerStart: meta.playerStart,
            order: meta.order ?? Number.MAX_SAFE_INTEGER,
        });
    }
    return found.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}

/** Sorted by `order`, then title. */
export const MODELS: readonly ModelInfo[] = discover();
