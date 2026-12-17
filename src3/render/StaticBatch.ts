import { BatchedMesh, type Matrix4, type Mesh } from "three";
import { game } from "@3/scene/Game";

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
    /**
     * The geometry id already added for a given source geometry, so every brick of the same part
     * shares one copy of the shape in the page rather than a copy each.
     */
    shapes: Map<string, number>;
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
};

class StaticBatcher {
    /** Pages grouped by material, geometry layout and shadow settings. */
    private readonly _pages = new Map<string, Page[]>();
    private _generation = 0;

    /**
     * Takes over drawing a mesh, taking it out of the scene. Null when it cannot be batched, in
     * which case the mesh simply keeps drawing itself.
     *
     * Hiding the mesh is not enough to make it free. The renderer skips an invisible object when it
     * builds the draw list, but `scene.updateMatrixWorld()` walks the whole graph regardless and
     * recomposes a matrix for every child with `matrixAutoUpdate` on — measured at 0.52 ms a frame
     * for the Falcon's 5345 bricks, every one of them a mesh nothing will ever draw. So the mesh
     * leaves the graph entirely.
     */
    public add(mesh: Mesh): BatchHandle | null {
        const geometry = mesh.geometry;
        const position = geometry?.getAttribute("position");
        // Something split across several materials would need a batch per material, which nothing
        // that goes in here has ever needed
        if (!position || Array.isArray(mesh.material)) return null;

        const needed = position.count;
        const neededIndices = geometry.getIndex()?.count ?? 0;
        if (needed > PAGE_VERTICES || neededIndices > PAGE_INDICES) return null;

        const key = this.keyFor(mesh);
        let pages = this._pages.get(key);
        if (!pages) {
            pages = [];
            this._pages.set(key, pages);
        }

        const shapeKey = geometry.uuid;
        // Prefer a page that already holds this shape: then the entry costs no vertices at all
        let page = pages.find((p) => !p.closed && p.freeInstances > 0 && p.shapes.has(shapeKey))
            ?? pages.find((p) => !p.closed && p.freeInstances > 0 && p.highWater < PAGE_INSTANCES
                && p.freeVertices >= needed && p.freeIndices >= neededIndices);
        if (!page) {
            page = this.openPage(mesh);
            pages.push(page);
        }

        let shape = page.shapes.get(shapeKey);
        let instanceId: number;
        try {
            if (shape === undefined) {
                shape = page.mesh.addGeometry(geometry);
                page.shapes.set(shapeKey, shape);
                page.freeVertices -= needed;
                page.freeIndices -= neededIndices;
            }
            instanceId = page.mesh.addInstance(shape);
            if (instanceId >= page.highWater) page.highWater = instanceId + 1;
        } catch {
            // Capacity is tracked, so this is a bookkeeping slip rather than an expected case. A
            // batch that refuses an entry is not worth bringing the frame down over: the page is
            // retired from new entries and the mesh keeps drawing itself.
            page.freeVertices = 0;
            page.freeIndices = 0;
            page.freeInstances = 0;
            return null;
        }

        mesh.updateMatrixWorld(true);
        page.mesh.setMatrixAt(instanceId, mesh.matrixWorld);

        page.freeInstances--;
        page.live++;

        // The matrix above was read while it was still in the graph; nothing after this point
        // needs it to be there
        mesh.removeFromParent();
        mesh.visible = false;

        return {
            mesh,
            page,
            instanceId,
            generation: this._generation,
            released: false,
        };
    }

    /**
     * Moves an entry: sets its world matrix. A brick moves whenever its assembly does, so this is
     * called once per brick of every assembly that moved this frame (see systems/BatchSystem.ts).
     * The matrix is copied, so the caller can reuse one scratch matrix.
     */
    public setMatrix(handle: BatchHandle, matrix: Matrix4): void {
        if (handle.released || handle.page.closed) return;
        handle.page.mesh.setMatrixAt(handle.instanceId, matrix);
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

        const { page } = handle;
        if (page.closed) return;

        // Deliberately not invalidating the bounds here. Losing an entry can only leave a page's
        // sphere too big, which costs a little culling and shows nothing wrong, where recomputing
        // would mean a pass over every instance each time a shard of rubble ages out.
        page.mesh.deleteInstance(handle.instanceId);
        page.freeInstances++;
        page.live--;

        // The only way to get a page's vertex space back is to drop the whole page
        if (page.live <= 0) this.closePage(page);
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
        // Any handle still held by something about to be destroyed now refers to nothing
        this._generation++;
    }

    /** Shadow flags belong to the whole BatchedMesh, so every instance on a page must agree. */
    private keyFor(mesh: Mesh): string {
        const attributes = Object.keys(mesh.geometry.attributes).sort().join(",");
        const indexed = mesh.geometry.getIndex() ? "i" : "n";
        return `${(mesh.material as { uuid: string }).uuid}|${attributes}|${indexed}|${mesh.castShadow}|${mesh.receiveShadow}`;
    }

    private openPage(like: Mesh): Page {
        const mesh = new BatchedMesh(
            PAGE_INSTANCES,
            PAGE_VERTICES,
            PAGE_INDICES,
            like.material as BatchedMesh["material"],
        );
        mesh.castShadow = like.castShadow;
        mesh.receiveShadow = like.receiveShadow;
        // The whole point: every entry is culled on its own, against bounds three works out from
        // that entry's matrix afresh every frame — so an entry that moves still culls correctly
        mesh.perObjectFrustumCulled = true;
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
        return {
            mesh,
            freeVertices: PAGE_VERTICES,
            freeIndices: PAGE_INDICES,
            freeInstances: PAGE_INSTANCES,
            highWater: 0,
            live: 0,
            closed: false,
            shapes: new Map(),
        };
    }

    private closePage(page: Page): void {
        if (page.closed) return;
        page.closed = true;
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
