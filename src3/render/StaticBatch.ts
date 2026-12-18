import {
    BatchedMesh, Box3, BufferAttribute, Frustum, Matrix4, Vector3,
    type BufferGeometry, type Camera, type Mesh,
} from "three";
import { game } from "@3/scene/Game";
import {
    RENDER_CELL_SIZE, RENDER_CULL_MARGIN, RENDER_LOD1_DISTANCE, RENDER_LOD2_DISTANCE, RENDER_LOD_HYSTERESIS,
    RENDER_MAX_DISTANCE, RENDER_REEVAL_ANGLE, RENDER_REEVAL_DISTANCE,
} from "@3/config";

/**
 * Draws a crowd of separate things in a handful of draw calls instead of thousands.
 *
 * Two separate problems, one answer.
 *
 * *Draw calls.* A thing with geometry of its own — a cut shard of rubble, a LEGO part — is its own
 * mesh, and a scene full of them asks the driver for one bind and one draw per thing. Measured on a
 * broken sandbox: 3382 meshes for 132 366 triangles, thirty-nine triangles a draw. The geometry is
 * nothing; the count is everything.
 *
 * *Culling.* InstancedMesh, the obvious tool for repeated geometry, has no per-instance frustum
 * culling. One batch per part-and-colour means each batch's bounds span the whole model, so any
 * part of it on screen draws all of it. Measured on the Falcon: looking straight up at empty sky
 * still drew 1 229 611 triangles for zero visible bricks, and looking at the floor from underneath
 * drew 4 725 464 for 475. BatchedMesh culls each instance separately, which is the whole reason
 * this is built on it.
 *
 * *Movement.* An entry may move — a falling ship and rubble do, for as long as they are falling
 * and tumbling. That costs one `setMatrixAt` and one small texture upload per page per frame,
 * against one draw call per piece for the alternative, so a batch is the cheaper place to be
 * whether a thing is moving or not. Every brick therefore joins a batch the moment it exists and
 * stays there for life (see systems/BatchSystem.ts).
 *
 * *Why pages.* BatchedMesh in three 0.169 cannot give geometry space back — `deleteGeometry` is not
 * implemented and there is no `optimize()`, so its vertex buffer only ever grows. Instance slots
 * *are* recycled, the geometry behind them is not — and adding a new shape is refused once the
 * page has ever handed out its full complement of slots, even if some have since been freed, so a
 * page tracks that high-water mark separately from its free slots. A batch is therefore treated as an arena:
 * entries are appended to a page until it is full, a fresh page is started, and a page is thrown
 * away whole once its last entry has gone. Things made together tend to die together, so pages
 * drain in cohorts.
 *
 * *Two kinds of page.* A brick is either MOVING or SETTLED, and the two are drawn from different pages:
 *
 * - A moving brick (falling, thrown, held, a tread link) lives in a *dynamic* page, which is what every page used
 *   to be: full-detail shape only, and three culls each of its entries against the camera every frame, since
 *   where an entry is changes every frame.
 * - A settled brick (frozen where it was built, or where it came to rest: see settle()) lives in a *static* page.
 *   Nothing in a static page moves, so nothing about it is judged per entry: three skips the page's per-frame pass
 *   entirely (BatchedMesh.onBeforeRender returns at once while nothing about its visibility has changed and neither
 *   per-entry culling nor sorting is on), and the page's cost per frame is the GPU's alone. What is drawn is decided
 *   by CELLS instead.
 *
 * *Cells.* Settled bricks are filed in a grid of RENDER_CELL_SIZE-tile cubes by where they sit, whatever page they are in. Every
 * so often (update(): when the camera has moved a few tiles or turned a few degrees, and never otherwise) each cell is
 * judged against the camera once: out of view or past RENDER_MAX_DISTANCE and all its entries are hidden; near enough and
 * they take the shape for their distance from the three a static page holds of each part (full, level 1 without logos
 * and with 8-sided studs, level 2 without studs: tools/lod-mpd.mjs makes them, loaders/BricksBin.ts reads them). Only a cell
 * whose state changed is touched, and then only to flip each of its entries' visibility and shape id. A page whose entries
 * are all hidden is itself hidden, and costs no draw call.
 *
 * Why not a page per cell: a page holds a copy of every shape it draws, so splitting the few hundred pages of the all-sets scene
 * by cell multiplies the vertex memory several times over for no gain a cell's list of entries does not give.
 *
 * A settled brick that is touched (setMatrix with a pose that differs) goes back to a dynamic page; one that comes to rest
 * is settled again by BatchSystem once its assembly freezes. An entry is moved between pages by changing its handle in
 * place, so every holder of the handle stays valid.
 */

/**
 * Vertices and instances a page holds.
 *
 * A page is a fixed allocation, so a big one part-filled wastes memory while a small one costs an
 * extra draw call. 32k vertices is about a tenth of a broken sandbox and comfortably exceeds the
 * largest single thing that goes in one.
 */
const PAGE_VERTICES = 32768;
const PAGE_INSTANCES = 256;
/** Index capacity of a page; twice the vertices is ample for triangle meshes with shared corners. */
const PAGE_INDICES = PAGE_VERTICES * 2;

type Page = {
    mesh: BatchedMesh;
    /** Vertices not yet handed out. Only ever shrinks: geometry space is never given back. */
    freeVertices: number;
    /** Index buffer space not yet handed out. Only ever shrinks, like freeVertices. */
    freeIndices: number;
    freeInstances: number;
    /**
     * Distinct instance slots ever created. BatchedMesh refuses a new shape once this reaches its
     * capacity, whatever has been freed since, but still recycles freed slots for existing shapes.
     */
    highWater: number;
    /** Entries still in this page. At zero the page is thrown away, memory and all. */
    live: number;
    closed: boolean;
    /** Static pages hold settled bricks, with a shape per level of detail; dynamic pages hold moving ones, full detail only. */
    settled: boolean;
    /** Static pages: entries currently shown. At zero the page is hidden, so it costs no draw call. */
    shown: number;
    /**
     * The geometry ids already added for a given source shape (per level of detail), so every brick of the same part
     * shares one copy of the shape in the page rather than a copy each.
     */
    shapes: Map<string, number[]>;
};

/** What a brick is drawn with, by level of detail, in the form the batch takes it (re-wound if it is placed mirrored). */
type Source = {
    key: string;
    /** Geometry for level 0, 1 and 2. A level with no cheaper shape is the one before it (same object). */
    levels: [BufferGeometry, BufferGeometry, BufferGeometry];
    /** The distinct ones among `levels`, level 0 first. */
    distinct: BufferGeometry[];
    /** Bounding sphere of the full shape in its own frame, to size the cell bounds. */
    centre: Vector3;
    radius: number;
};

/** A cube of the grid settled bricks are filed in, and what is currently done with the bricks in it. */
type Cell = {
    key: number;
    /** World bounds of everything filed here. Only grows while the cell lives. */
    bounds: Box3;
    members: BatchHandle[];
    shown: boolean;
    /** Level of detail the members are currently set to (meaningful while shown). */
    level: number;
};

/** Where a thing lives inside a batch, kept on its component so it can be undone. */
export type BatchHandle = {
    /** The mesh this stands in for. */
    mesh: Mesh;
    page: Page;
    instanceId: number;
    /** Which round of pages this came from; stale handles from before a rebuild are ignored. */
    generation: number;
    released: boolean;
    /** Geometry id of level 0, 1 and 2 in the current page. */
    ids: number[];
    source: Source;
    /** The cell a settled entry is filed in, null while it is in a dynamic page. */
    cell: Cell | null;
    /** Index in cell.members. */
    slot: number;
};

/**
 * Geometries re-wound for mirrored placement, by the geometry they come from.
 *
 * Why: a mesh drawn by itself gets its triangle winding flipped by the renderer when its world matrix has a negative
 * determinant (a part placed mirrored, as a left arm is a right arm turned about X). A BatchedMesh draws every
 * instance with ONE object matrix, so that test sees the page's identity and never fires: a mirrored instance
 * keeps its authored winding, its front faces point inwards and are culled, and the part reads as see-through (the
 * minifigure's far arm and leg: you see the inside of its back faces). Material `side` cannot fix it, because
 * BackSide also negates the shading normal and so lights the part from the wrong side. The fix is data: a mirrored
 * instance uses a copy of the shape with every triangle's winding reversed (the normals stay as they are, which, once the
 * instance matrix mirrors them, point outwards). One copy per source geometry, shared by every mirrored brick of the part.
 */
const flipped = new WeakMap<BufferGeometry, BufferGeometry>();

function windingReversed(geometry: BufferGeometry): BufferGeometry {
    let copy = flipped.get(geometry);
    if (copy) return copy;
    copy = geometry.clone();
    const index = copy.getIndex();
    if (index) {
        // Swapping two corners of each triangle reverses it
        const array = index.array as Uint16Array | Uint32Array;
        for (let i = 0; i + 2 < array.length; i += 3) {
            const t = array[i + 1];
            array[i + 1] = array[i + 2];
            array[i + 2] = t;
        }
        index.needsUpdate = true;
    } else {
        // Non-indexed: swap the corners of every attribute alike
        for (const name of Object.keys(copy.attributes)) {
            const attribute = copy.getAttribute(name) as BufferAttribute;
            const { itemSize, array } = attribute;
            for (let v = 0; v + 2 < attribute.count; v += 3) {
                for (let c = 0; c < itemSize; c++) {
                    const t = array[(v + 1) * itemSize + c];
                    array[(v + 1) * itemSize + c] = array[(v + 2) * itemSize + c];
                    array[(v + 2) * itemSize + c] = t;
                }
            }
            attribute.needsUpdate = true;
        }
    }
    flipped.set(geometry, copy);
    return copy;
}

/** Sources by the geometry they stand for: [placed as authored, placed mirrored]. */
const sources = new WeakMap<BufferGeometry, [Source | undefined, Source | undefined]>();

function sourceOf(mesh: Mesh, lods: readonly [BufferGeometry, BufferGeometry] | undefined, mirrored: boolean): Source {
    let pair = sources.get(mesh.geometry);
    if (!pair) sources.set(mesh.geometry, (pair = [undefined, undefined]));
    const at = mirrored ? 1 : 0;
    let source = pair[at];
    if (source) return source;

    const place = (g: BufferGeometry): BufferGeometry => (mirrored ? windingReversed(g) : g);
    const full = place(mesh.geometry);
    let levels: [BufferGeometry, BufferGeometry, BufferGeometry] = lods
        ? [full, place(lods[0]), place(lods[1])]
        : [full, full, full];
    // A page must hold every level of a shape it draws. A big shape would fill a page with its own copies, so it goes
    // without its middle level, and one that does not fit with its cheapest level either goes without levels at all
    // (and is then drawn at full detail, as a dynamic page would)
    const vertices = (g: BufferGeometry): number => g.getAttribute("position").count;
    if (new Set(levels).size > 1 && [...new Set(levels)].reduce((sum, g) => sum + vertices(g), 0) > PAGE_VERTICES / 2) levels = [full, full, levels[2]];
    if (new Set(levels).size > 1 && [...new Set(levels)].reduce((sum, g) => sum + vertices(g), 0) > PAGE_VERTICES) levels = [full, full, full];
    const distinct = [...new Set(levels)];
    mesh.geometry.computeBoundingSphere();
    const sphere = mesh.geometry.boundingSphere!;
    source = {
        key: mirrored ? `${mesh.geometry.uuid}m` : mesh.geometry.uuid,
        levels,
        distinct,
        centre: sphere.center.clone(),
        radius: sphere.radius,
    };
    pair[at] = source;
    return source;
}

const _stored = new Matrix4();
const _centre = new Vector3();
const _frustum = new Frustum();
const _view = new Matrix4();
const _projection = new Matrix4();
const _camera = new Vector3();
const _forward = new Vector3();
const _low = new Vector3();
const _high = new Vector3();

/** Tells three a static page's draw list is out of date (see BatchedMesh.onBeforeRender, which skips such a page otherwise). */
function poke(mesh: BatchedMesh): void {
    (mesh as unknown as { _visibilityChanged: boolean })._visibilityChanged = true;
}

/** How far a settled entry's pose may differ from its stored one and still be the same pose (see setMatrix). */
const SAME_POSITION = 5e-4;
const SAME_TURN = 2e-6;
/**
 * The most a settled entry may be rewritten by and stay settled, in tiles and in matrix-element units (a rotation element is
 * the sine of the angle times the part's scale, 0.0125: 1e-4 is half a degree). A body that has frozen is snapped a few
 * millimetres off the pose its bricks were built at; that is not movement, and treating it as such would pull every brick of
 * a freshly built set back out to a dynamic page only to settle it again two frames later.
 */
const SETTLED_NUDGE_MOVE = 0.05;
const SETTLED_NUDGE_TURN = 1e-4;

class StaticBatcher {
    /** Pages grouped by material, geometry layout, shadow settings and kind (settled or moving). */
    private readonly _pages = new Map<string, Page[]>();
    private _generation = 0;

    /** The grid of settled bricks, by packed cell coordinates. */
    private readonly _cells = new Map<number, Cell>();
    /** Set when a cell appeared or grew since the last pass, so the next update() judges the cells whatever the camera did. */
    private _dirty = false;
    private readonly _lastPosition = new Vector3(Infinity, 0, 0);
    private readonly _lastForward = new Vector3(0, 0, -1);
    /** Static pages with transparent material: the only ones that sort their entries by depth, and only while the camera moves. */
    private readonly _sorted = new Set<Page>();
    private readonly _sortFrom = new Vector3(Infinity, 0, 0);
    private readonly _sortForward = new Vector3(0, 0, -1);
    /** Frames of sorting still owed after the camera last moved. */
    private _sortOwed = 0;
    /** Pages whose entries were shown or hidden in a pass: their own visibility is settled at the end of it. */
    private readonly _touched = new Set<Page>();

    /**
     * Off (by the bench, `?lod=0`) puts every brick in a dynamic page as before this existed: full detail, no cells, each entry
     * culled by three every frame. Exists to measure what the cells and levels of detail are worth against the same scene.
     */
    public enabled = true;

    /** Counters for the bench: what the last pass did. */
    public stats = { cells: 0, shown: 0, passes: 0, flipped: 0, settled: 0, demoted: 0 };

    /**
     * Takes over drawing a mesh, taking it out of the scene. Null when it cannot be batched, in
     * which case the mesh simply keeps drawing itself.
     *
     * Hiding the mesh is not enough to make it free. The renderer skips an invisible object when it
     * builds the draw list, but `scene.updateMatrixWorld()` walks the whole graph regardless and
     * recomposes a matrix for every child with `matrixAutoUpdate` on — measured at 0.52 ms a frame
     * for the Falcon's 5345 bricks, every one of them a mesh nothing will ever draw. So the mesh
     * leaves the graph entirely.
     *
     * `lods` are the cheaper shapes of the same part (BrickSpec.lods). `settled` says the brick is already where it will
     * stay (the all-sets showcase builds frozen), so it goes straight to a static page and never to a dynamic one.
     */
    public add(mesh: Mesh, lods?: readonly [BufferGeometry, BufferGeometry], settled = false): BatchHandle | null {
        if (!this.enabled) settled = false;
        mesh.updateMatrixWorld(true);
        const position = mesh.geometry?.getAttribute("position");
        // Something split across several materials would need a batch per material, which nothing
        // that goes in here has ever needed
        if (!position || Array.isArray(mesh.material)) return null;
        // A mirrored placement is batched with re-wound triangles (see windingReversed)
        const source = sourceOf(mesh, lods, mesh.matrixWorld.determinant() < 0);
        if (source.levels[0].getAttribute("position").count > PAGE_VERTICES || (source.levels[0].getIndex()?.count ?? 0) > PAGE_INDICES) return null;

        const handle: BatchHandle = {
            mesh,
            page: undefined as unknown as Page,
            instanceId: -1,
            generation: this._generation,
            released: false,
            ids: [0, 0, 0],
            source,
            cell: null,
            slot: -1,
        };
        if (!this.enter(handle, mesh.matrixWorld, settled)) return null;

        // The matrix above was read while it was still in the graph; nothing after this point
        // needs it to be there
        mesh.removeFromParent();
        mesh.visible = false;
        return handle;
    }

    /**
     * Moves an entry: sets its world matrix. A brick moves whenever its assembly does, so this is
     * called once per brick of every assembly that moved this frame (see systems/BatchSystem.ts).
     * The matrix is copied, so the caller can reuse one scratch matrix.
     *
     * A settled entry that is given a pose it does not already have goes back to a dynamic page first; one given the
     * pose it has is left alone (a frozen assembly is written once more as its body is snapped to rest).
     */
    public setMatrix(handle: BatchHandle, matrix: Matrix4): void {
        if (handle.released || handle.page.closed) return;
        if (handle.cell) {
            const moved = this.drift(handle, matrix);
            if (moved === 0) return;
            if (moved === 1) {
                handle.page.mesh.setMatrixAt(handle.instanceId, matrix);
                return;
            }
            this.leave(handle);
            this.reenter(handle, matrix, false);
            this.stats.demoted++;
            return;
        }
        handle.page.mesh.setMatrixAt(handle.instanceId, matrix);
    }

    /**
     * An entry that has come to rest where `matrix` puts it: moved to a static page, filed in its cell. Called by BatchSystem
     * for every brick of an assembly the moment it freezes. A no-op for one that is settled already.
     */
    public settle(handle: BatchHandle, matrix: Matrix4): void {
        if (!this.enabled || handle.released || handle.page.closed || handle.cell) return;
        this.leave(handle);
        this.reenter(handle, matrix, true);
        this.stats.settled++;
    }

    /** Puts an entry that has just left a page into another. If no page will have it (which bookkeeping prevents) it is retired, as a refused entry is. */
    private reenter(handle: BatchHandle, matrix: Matrix4, settled: boolean): void {
        if (this.enter(handle, matrix, settled) || (settled && this.enter(handle, matrix, false))) return;
        handle.released = true;
    }

    /**
     * Gives an entry's slot back.
     *
     * The mesh is not put back in the scene. Every way out of a batch is a teardown — the entity is
     * being destroyed, or its mesh has been handed to a break job to be cut up — and both of those
     * have already taken charge of the mesh. Re-parenting it here would leave an orphan behind.
     *
     * Safe with a handle from before the last dispose(), and safe to call twice.
     */
    public remove(handle: BatchHandle | null | undefined): void {
        if (!handle || handle.released || handle.generation !== this._generation) return;
        handle.released = true;
        if (handle.page.closed) return;
        this.leave(handle);
    }

    /** Every page in use, for the section view (render/SectionView.ts), which recolours them. */
    public get livePages(): Iterable<BatchedMesh> {
        const meshes: BatchedMesh[] = [];
        for (const pages of this._pages.values()) for (const page of pages) if (!page.closed) meshes.push(page.mesh);
        return meshes;
    }

    /** Throws every page away. Called when a stage is torn down. */
    public dispose(): void {
        for (const pages of this._pages.values()) {
            for (const page of pages) {
                if (page.closed) continue;
                page.closed = true;
                page.mesh.removeFromParent();
                page.mesh.dispose();
            }
        }
        this._pages.clear();
        this._cells.clear();
        this._sorted.clear();
        this._touched.clear();
        this._dirty = false;
        this._lastPosition.set(Infinity, 0, 0);
        // Any handle still held by something about to be destroyed now refers to nothing
        this._generation++;
    }

    // ---- Culling and level of detail ---------------------------------------------------------------

    /**
     * Judges the cells against the camera, if it has moved or turned enough (or a cell has appeared) since last time.
     * Once a frame, after the camera is placed and before it renders. Costs a few comparisons when nothing changed.
     */
    public update(camera: Camera, force = false): void {
        if (this._cells.size === 0) return;
        camera.updateMatrixWorld();
        _camera.setFromMatrixPosition(camera.matrixWorld);
        _forward.set(0, 0, -1).transformDirection(camera.matrixWorld);
        this.sortWhileMoving();
        const moved = _camera.distanceToSquared(this._lastPosition) > RENDER_REEVAL_DISTANCE * RENDER_REEVAL_DISTANCE;
        const turned = _forward.dot(this._lastForward) < Math.cos((RENDER_REEVAL_ANGLE * Math.PI) / 180);
        if (!force && !this._dirty && !moved && !turned) return;
        this._dirty = false;
        this._lastPosition.copy(_camera);
        this._lastForward.copy(_forward);

        // The view, a little wider than the camera's own on every side (see RENDER_CULL_MARGIN)
        _projection.copy(camera.projectionMatrix);
        const e = _projection.elements;
        const margin = (RENDER_CULL_MARGIN * Math.PI) / 180;
        e[0] = 1 / Math.tan(Math.min(Math.atan(1 / e[0]) + margin, 1.5));
        e[5] = 1 / Math.tan(Math.min(Math.atan(1 / e[5]) + margin, 1.5));
        _frustum.setFromProjectionMatrix(_view.multiplyMatrices(_projection, camera.matrixWorldInverse));

        const h = RENDER_LOD_HYSTERESIS;
        let flipped = 0;
        let shownCells = 0;
        for (const cell of this._cells.values()) {
            const distance = cell.bounds.distanceToPoint(_camera);
            const reach = RENDER_MAX_DISTANCE * (cell.shown ? 1 + h : 1 - h);
            const shown = distance < reach && _frustum.intersectsBox(cell.bounds);
            let level = cell.level;
            if (shown) {
                // Going outwards a level changes at distance*(1+h), coming back at distance*(1-h)
                level = distance > RENDER_LOD2_DISTANCE * (cell.level >= 2 ? 1 - h : 1 + h) ? 2
                    : distance > RENDER_LOD1_DISTANCE * (cell.level >= 1 ? 1 - h : 1 + h) ? 1 : 0;
                shownCells++;
            }
            if (shown !== cell.shown || (shown && level !== cell.level)) flipped += this.apply(cell, shown, level);
        }
        for (const page of this._touched) page.mesh.visible = !page.closed && page.shown > 0;
        this._touched.clear();
        this.stats.cells = this._cells.size;
        this.stats.shown = shownCells;
        this.stats.passes++;
        this.stats.flipped += flipped;
    }

    /**
     * A transparent static page has to be drawn back to front, which three does by sorting every visible entry each frame it
     * is asked to. The order only changes when the camera does, so a page sorts for the frames the camera moves in (and one
     * more, so it ends up sorted for where the camera stopped) and is skipped outright the rest of the time.
     */
    private sortWhileMoving(): void {
        if (this._sorted.size === 0) return;
        const moving = _camera.distanceToSquared(this._sortFrom) > 1e-6 || _forward.dot(this._sortForward) < 0.9999999;
        this._sortFrom.copy(_camera);
        this._sortForward.copy(_forward);
        if (moving) this._sortOwed = 2;
        if (this._sortOwed > 0) this._sortOwed--;
        const sort = moving || this._sortOwed > 0;
        for (const page of this._sorted) page.mesh.sortObjects = sort;
    }

    /** Sets every member of a cell to show/hide and to a level. Returns how many entries were touched. */
    private apply(cell: Cell, shown: boolean, level: number): number {
        const showChanged = shown !== cell.shown;
        const levelChanged = shown && level !== cell.level;
        for (const handle of cell.members) {
            const page = handle.page;
            if (showChanged) {
                page.mesh.setVisibleAt(handle.instanceId, shown);
                page.shown += shown ? 1 : -1;
                this._touched.add(page);
            }
            if (levelChanged) {
                page.mesh.setGeometryIdAt(handle.instanceId, handle.ids[level]);
                // three redoes a page's draw list only when it thinks visibility changed; a new shape changes the ranges
                poke(page.mesh);
            }
        }
        cell.shown = shown;
        if (shown) cell.level = level;
        return cell.members.length;
    }

    // ---- Moving an entry into and out of a page ------------------------------------------------------

    /**
     * Puts an entry in a page, static if `settled`, else dynamic: finds room, adds its shapes (every level for a static
     * page, the full shape only for a dynamic one) and an instance of them, writes the matrix and, for a settled one, files
     * it in its cell in the cell's current state. False when no page would take it.
     */
    private enter(handle: BatchHandle, matrix: Matrix4, settled: boolean): boolean {
        const { source } = handle;
        const geometries = settled ? source.distinct : [source.levels[0]];
        let needed = 0;
        let neededIndices = 0;
        for (const g of geometries) {
            needed += g.getAttribute("position").count;
            neededIndices += g.getIndex()?.count ?? 0;
        }

        const key = this.keyFor(handle.mesh, settled);
        let pages = this._pages.get(key);
        if (!pages) {
            pages = [];
            this._pages.set(key, pages);
        }

        // Prefer a page that already holds this shape: then the entry costs no vertices at all
        let page = pages.find((p) => !p.closed && p.freeInstances > 0 && p.shapes.has(source.key))
            ?? pages.find((p) => !p.closed && p.freeInstances > 0 && p.highWater < PAGE_INSTANCES
                && p.freeVertices >= needed && p.freeIndices >= neededIndices);
        if (!page) {
            page = this.openPage(handle.mesh, settled);
            pages.push(page);
        }

        let ids = page.shapes.get(source.key);
        let instanceId: number;
        try {
            if (ids === undefined) {
                const added = new Map<BufferGeometry, number>();
                for (const g of geometries) added.set(g, page.mesh.addGeometry(g));
                ids = settled ? source.levels.map((g) => added.get(g)!) : [added.get(source.levels[0])!, added.get(source.levels[0])!, added.get(source.levels[0])!];
                page.shapes.set(source.key, ids);
                page.freeVertices -= needed;
                page.freeIndices -= neededIndices;
            }
            instanceId = page.mesh.addInstance(ids[0]);
            if (instanceId >= page.highWater) page.highWater = instanceId + 1;
        } catch {
            // Capacity is tracked, so this is a bookkeeping slip rather than an expected case. A
            // batch that refuses an entry is not worth bringing the frame down over: the page is
            // retired from new entries and the mesh keeps drawing itself.
            page.freeVertices = 0;
            page.freeIndices = 0;
            page.freeInstances = 0;
            return false;
        }

        page.mesh.setMatrixAt(instanceId, matrix);
        // three's addInstance does not say the draw list changed, and a static page rebuilds its list only when told something
        // did: without this a brick that settles is gone from its dynamic page and absent from this one until some other entry
        // happens to flip, which is the brick blinking out and back in
        if (settled) poke(page.mesh);
        page.freeInstances--;
        page.live++;
        handle.page = page;
        handle.instanceId = instanceId;
        handle.ids = ids;
        if (settled) this.file(handle, matrix);
        return true;
    }

    /** Takes an entry out of its page and its cell, and closes the page when it was the last. */
    private leave(handle: BatchHandle): void {
        const { page } = handle;
        const cell = handle.cell;
        if (cell) {
            const members = cell.members;
            const last = members.pop()!;
            if (last !== handle) {
                members[handle.slot] = last;
                last.slot = handle.slot;
            }
            handle.cell = null;
            handle.slot = -1;
            // Only the page's own count of what it shows matters, and only while it lives
            if (page.mesh.getVisibleAt(handle.instanceId)) page.shown--;
            if (members.length === 0) this._cells.delete(cell.key);
        }

        // Deliberately not invalidating the bounds here. Losing an entry can only leave a page's
        // sphere too big, which costs a little culling and shows nothing wrong, where recomputing
        // would mean a pass over every instance each time a shard of rubble ages out.
        page.mesh.deleteInstance(handle.instanceId);
        page.freeInstances++;
        page.live--;
        // The only way to get a page's vertex space back is to drop the whole page
        if (page.live <= 0) this.closePage(page);
        else if (page.settled) page.mesh.visible = page.shown > 0;
    }

    /** Files a settled entry in the cell it sits in and puts it in that cell's current state. */
    private file(handle: BatchHandle, matrix: Matrix4): void {
        const { source } = handle;
        _centre.copy(source.centre).applyMatrix4(matrix);
        // Plus the nudge a settled entry may take without leaving (see drift), so its cell's bounds still hold it
        const radius = source.radius * matrix.getMaxScaleOnAxis() + SETTLED_NUDGE_MOVE;
        const cx = Math.floor(_centre.x / RENDER_CELL_SIZE);
        const cy = Math.floor(_centre.y / RENDER_CELL_SIZE);
        const cz = Math.floor(_centre.z / RENDER_CELL_SIZE);
        // 10 bits a side, +-512 cells (8 km): a brick never gets near it, and past it two cells would only share a list
        const key = ((cx + 512) & 1023) * 1048576 + ((cy + 512) & 1023) * 1024 + ((cz + 512) & 1023);
        let cell = this._cells.get(key);
        if (!cell) {
            cell = { key, bounds: new Box3(), members: [], shown: true, level: 0 };
            this._cells.set(key, cell);
        }
        // The cell's bounds are what its bricks occupy, which can stick out of the cube by a brick's reach
        _low.copy(_centre).subScalar(radius);
        _high.copy(_centre).addScalar(radius);
        const bounds = cell.bounds;
        if (cell.members.length === 0) {
            bounds.set(_low, _high);
            this._dirty = true;
        } else if (!bounds.containsPoint(_low) || !bounds.containsPoint(_high)) {
            bounds.expandByPoint(_low).expandByPoint(_high);
            this._dirty = true;
        }
        handle.cell = cell;
        handle.slot = cell.members.length;
        cell.members.push(handle);

        // A new entry takes the state of the cell it joins; a new cell is shown at full detail until the next pass judges it
        const page = handle.page;
        const mesh = page.mesh;
        if (cell.level !== 0) {
            mesh.setGeometryIdAt(handle.instanceId, handle.ids[cell.level]);
            poke(mesh);
        }
        if (cell.shown) {
            page.shown++;
            mesh.visible = true;
        } else {
            mesh.setVisibleAt(handle.instanceId, false);
        }
    }

    /**
     * How far a settled entry's stored pose is from `matrix`: 0 for the same pose, 1 for a drift too small to matter (a body
     * that froze is snapped a few millimetres from where it was built), 2 for a real move.
     */
    private drift(handle: BatchHandle, matrix: Matrix4): 0 | 1 | 2 {
        handle.page.mesh.getMatrixAt(handle.instanceId, _stored);
        const a = _stored.elements;
        const b = matrix.elements;
        let worstTurn = 0;
        let worstMove = 0;
        for (let i = 0; i < 12; i++) worstTurn = Math.max(worstTurn, Math.abs(a[i] - b[i]));
        for (let i = 12; i < 15; i++) worstMove = Math.max(worstMove, Math.abs(a[i] - b[i]));
        if (worstTurn > SETTLED_NUDGE_TURN || worstMove > SETTLED_NUDGE_MOVE) return 2;
        return worstTurn > SAME_TURN || worstMove > SAME_POSITION ? 1 : 0;
    }

    /** Shadow flags belong to the whole BatchedMesh, so every instance on a page must agree. */
    private keyFor(mesh: Mesh, settled: boolean): string {
        const attributes = Object.keys(mesh.geometry.attributes).sort().join(",");
        const indexed = mesh.geometry.getIndex() ? "i" : "n";
        return `${(mesh.material as { uuid: string }).uuid}|${attributes}|${indexed}|${mesh.castShadow}|${mesh.receiveShadow}|${settled ? "s" : "d"}`;
    }

    private openPage(like: Mesh, settled: boolean): Page {
        const mesh = new BatchedMesh(
            PAGE_INSTANCES,
            PAGE_VERTICES,
            PAGE_INDICES,
            like.material as BatchedMesh["material"],
        );
        mesh.castShadow = like.castShadow;
        mesh.receiveShadow = like.receiveShadow;
        // A dynamic page: every entry is culled on its own, against bounds three works out from
        // that entry's matrix afresh every frame — so an entry that moves still culls correctly.
        // A static page: nothing in it moves and cells have already decided what is shown, so three
        // is told not to look at the entries at all (see the class comment).
        mesh.perObjectFrustumCulled = !settled;
        // ...and the page as a whole is never culled, which is not laziness but the only correct
        // answer. three works a BatchedMesh's bounding sphere out the first time something asks and
        // then never invalidates it: neither addInstance nor setMatrixAt touches it. A page would
        // keep the bounds of whatever few entries it held when first drawn, and once that stale
        // little sphere left the frustum the renderer would cull the whole page, blinking hundreds
        // of things out at once. Recomputing it would mean a pass over every instance every frame,
        // for a test the per-entry culling below is about to do properly anyway.
        mesh.frustumCulled = false;
        // Sorting is depth ordering, which opaque geometry gets from the depth buffer for free.
        // three does not know that and sorts anyway by default, and it is not a cheap default: with
        // sorting on, the per-entry pass above pushes a record per visible entry and then sorts the
        // whole list, every page, every frame — and again per shadow pass, which calls the same
        // code. Only a transparent page actually needs the order, so only a transparent page pays.
        mesh.sortObjects = (like.material as { transparent?: boolean }).transparent === true;

        game().scene.add(mesh);
        const page: Page = {
            mesh,
            freeVertices: PAGE_VERTICES,
            freeIndices: PAGE_INDICES,
            freeInstances: PAGE_INSTANCES,
            highWater: 0,
            live: 0,
            closed: false,
            settled,
            shown: 0,
            shapes: new Map(),
        };
        if (settled && mesh.sortObjects) this._sorted.add(page);
        return page;
    }

    private closePage(page: Page): void {
        if (page.closed) return;
        page.closed = true;
        this._sorted.delete(page);
        page.mesh.removeFromParent();
        page.mesh.dispose();

        for (const [key, pages] of this._pages) {
            const at = pages.indexOf(page);
            if (at < 0) continue;
            pages.splice(at, 1);
            if (pages.length === 0) this._pages.delete(key);
            return;
        }
    }
}

/** One batcher for the scene. Stages tear it down through BatchSystem's reset. */
const staticBatcher = new StaticBatcher();

export default staticBatcher;
