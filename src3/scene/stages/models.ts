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
    /** The precomputed part list (bricks.bin, from tools/bricks-bin.mjs); absent for a set that has not had one made, which is then parsed from the mpd. */
    bricksUrl?: string;
    /** The picture shown in the set list (thumbnail.png beside the model), when it has one: an .lxf's own render, or npm run thumbnails. */
    thumbnailUrl?: string;
    /** Tiles above the ground at spawn; MODEL_HOVER when absent. */
    hover?: number;
    /** Tiles and radians; worked out from the model's size when absent. */
    playerStart?: { x: number; y: number; yaw: number };
    /** One of THEMES: the heading the set list files it under. */
    theme: string;
    order: number;
};

type Meta = { title?: string; theme?: string; hover?: number; playerStart?: ModelInfo["playerStart"]; order?: number };

/** The set list's headings, in the order they are shown. A set whose theme is not one of these is shown under Misc. */
export const THEMES = ["Star Wars", "Castle", "Ninjago", "Atlantis", "Power Miners", "Agents", "Exo-Force", "Technic", "City", "Misc"] as const;

/**
 * Where a set's theme comes from while its model.json does not say (the import tool writes a `theme`
 * there; this is the stand-in until every set has been re-imported). Keyed by the leading set number
 * or the whole folder name; anything unlisted is Misc. Delete the entries as model.json takes over.
 */
const THEME_BY_SET: Record<string, string> = {
    falcon: "Star Wars", star: "Star Wars", police: "City",
    "10134": "Star Wars", "10188": "Star Wars", "9488": "Star Wars",
    "2260": "Ninjago", "2263": "Ninjago", "2504": "Ninjago", "2505": "Ninjago", "2506": "Ninjago",
    "2507": "Ninjago", "2508": "Ninjago", "2516": "Ninjago", "2518": "Ninjago", "2521": "Ninjago",
    "7094": "Castle",
    "7978": "Atlantis", "7984": "Atlantis", "7985": "Atlantis", "8059": "Atlantis", "8060": "Atlantis",
    "8061": "Atlantis", "8075": "Atlantis", "8076": "Atlantis", "8077": "Atlantis", "8078": "Atlantis",
    "8189": "Power Miners", "8190": "Power Miners", "8191": "Power Miners", "8707": "Power Miners",
    "8708": "Power Miners", "8709": "Power Miners", "8961": "Power Miners", "8962": "Power Miners",
    "8963": "Power Miners", "8964": "Power Miners",
    "8631": "Agents", "8632": "Agents", "8633": "Agents", "8634": "Agents", "8635": "Agents",
    "8636": "Agents", "8637": "Agents", "8967": "Agents", "8968": "Agents", "8969": "Agents",
    "8970": "Agents", "8971": "Agents",
    "8419": "Technic", "8653": "Technic", "8671": "Technic", "8846": "Technic",
};

function themeOf(id: string, declared?: string): string {
    const wanted = declared ?? THEME_BY_SET[id] ?? THEME_BY_SET[id.split("-")[0]];
    return (THEMES as readonly string[]).includes(wanted ?? "") ? wanted! : "Misc";
}

const mpds = import.meta.glob("/src3/assets/models/*/model.mpd", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const connections = import.meta.glob("/src3/assets/models/*/connections.json", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const bricks = import.meta.glob("/src3/assets/models/*/bricks.bin", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const thumbnails = import.meta.glob("/src3/assets/models/*/thumbnail.png", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const metas = import.meta.glob("/src3/assets/models/*/model.json", { import: "default", eager: true }) as Record<string, Meta>;

const folderOf = (path: string): string => path.split("/").slice(-2, -1)[0];

function discover(): ModelInfo[] {
    const metaById = new Map(Object.entries(metas).map(([path, meta]) => [folderOf(path), meta]));
    const connectionsById = new Map(Object.entries(connections).map(([path, url]) => [folderOf(path), url]));
    const bricksById = new Map(Object.entries(bricks).map(([path, url]) => [folderOf(path), url]));
    const thumbnailById = new Map(Object.entries(thumbnails).map(([path, url]) => [folderOf(path), url]));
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
            bricksUrl: bricksById.get(id),
            thumbnailUrl: thumbnailById.get(id),
            theme: themeOf(id, meta.theme),
            hover: meta.hover,
            playerStart: meta.playerStart,
            order: meta.order ?? Number.MAX_SAFE_INTEGER,
        });
    }
    return found.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}

/** Sorted by `order`, then title. */
export const MODELS: readonly ModelInfo[] = discover();
