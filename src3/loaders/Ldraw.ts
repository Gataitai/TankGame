import { Box3, BufferGeometry, Euler, Matrix4, Material, Mesh, Object3D, Quaternion, Vector3 } from "three";

/**
 * Turns a model loaded by LDrawLoader into bricks.
 *
 * This is what a loader is: something that reads a file format and hands back a list of
 * descriptions. Everything downstream — drawing, collision, connection, breaking — is whatever
 * physics/Assemblies.ts does with them.
 *
 * Three things have to be reconciled on the way in:
 *
 * - LDraw is Y-up with +Y pointing *down*, and measures in LDU. The world is Z-up and measures in
 *   tiles, so the whole model is turned a quarter turn about X and scaled.
 * - A part's geometry sits wherever LDraw put its origin, which is rarely its middle. Each distinct
 *   geometry is shifted onto its own centre once, so a brick turns, collides and breaks around the
 *   middle of the brick you can see.
 * - The connection asset (assets/models/<id>/connections.json) lists the model's parts in LDraw space.
 *   Each part the loader made is matched to the asset's instance of the same part at the same
 *   place, which is what lets the game know which bricks are joined to which.
 *
 * Geometry is deliberately *shared*: LDrawLoader parses each part once and hands out clones, so the
 * Falcon's 5364 bricks are 246 distinct shapes. Nothing may free it on one brick's behalf.
 */

/**
 * Geometries already shifted onto their own centre, and by how much.
 *
 * Module-level, because LDrawLoader's cache hands out clones that share a geometry, and a model may
 * be read again when a stage is rebuilt. Shifting the same geometry twice would move the part. Keyed
 * by the geometry object so an entry goes when the geometry does.
 */
const centred = new WeakMap<BufferGeometry, Vector3>();

/**
 * Records that a geometry was shifted onto its own centre elsewhere, by `offset`. The precomputed
 * bricks file (BricksBin.ts) ships geometry already centred; without this the first brick made of it
 * would centre it a second time.
 */
export function markCentred(geometry: BufferGeometry, offset: Vector3): void {
    centred.set(geometry, offset);
}

/** Only whole parts, not the primitives they are built from, become bricks. */
function isPart(object: Object3D): boolean {
    const type = object.userData.type;
    return type === "Part" || type === "Unofficial_Part";
}

/** Shifts a geometry onto the middle of its own bounds and reports by how much, once. */
function centreGeometry(geometry: BufferGeometry): Vector3 {
    const known = centred.get(geometry);
    if (known) return known;

    geometry.computeBoundingBox();
    const offset = geometry.boundingBox!.getCenter(new Vector3());
    geometry.translate(-offset.x, -offset.y, -offset.z);
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    centred.set(geometry, offset);
    return offset;
}

/** One brick as the loader found it. */
export type BrickSpec = {
    geometry: BufferGeometry;
    /**
     * The same shape with less in it, for when the brick is far away: [level 1, level 2] (see tools/lod-mpd.mjs). Already
     * on the same centre as `geometry`. A level that would not have been any cheaper is the level before it; absent
     * for a shape read some other way than from the precomputed files.
     */
    lods?: readonly [BufferGeometry, BufferGeometry];
    /** An array for the few parts whose one mesh is made of several materials. */
    material: Material | Material[];
    position: Vector3;
    quaternion: Quaternion;
    scale: Vector3;
    /** Half extents in the part's own frame, scaled: what a turned body's box needs. */
    localHalf: Vector3;
    /** Index into the connection asset's `instances`, or -1 if no instance matched. */
    instance: number;
};

/** The part instances of the connection asset, as far as matching needs them. */
export type InstanceRef = {
    part: string;
    /** LDraw type-1 order: translation x y z, then the rotation row-major. */
    matrix: number[];
};

export type LdrawModel = {
    bricks: BrickSpec[];
    /**
     * LDraw space (LDU, -Y up, as the asset has it) to world space (tiles, Z up, placed on the
     * stage). What turns an anchor or an axis out of the asset into something in the world.
     */
    ldrawToWorld: Matrix4;
    matched: number;
    unmatched: number;
};

/**
 * One part of a model before it becomes a brick, whichever way it was read: from an LDrawLoader group
 * (collectParts) or from the precomputed bricks file (BricksBin.ts). Everything is in the model's own
 * LDraw space, before the quarter turn and the scale.
 */
export type PartEntry = {
    /** Lower-cased LDraw file name: what connections.json calls the instance's `part`. */
    fileName: string;
    /** The part's own origin, which is what an instance is matched on (not its mesh's, the geometry is re-centred). */
    x: number;
    y: number;
    z: number;
    /** The mesh's transform. */
    matrix: Matrix4;
    geometry: BufferGeometry;
    /** BrickSpec.lods: the cheaper shapes, when the part came from the precomputed files. */
    lods?: readonly [BufferGeometry, BufferGeometry];
    material: Material | Material[];
};

/** The parts of a loaded group, as readLdrawBricks takes them: every Part node with a mesh, in traversal order. */
export function collectParts(root: Object3D): PartEntry[] {
    root.updateMatrixWorld(true);
    const toLocal = root.matrixWorld.clone().invert();
    const parts: PartEntry[] = [];
    root.traverse((node) => {
        if (!isPart(node)) return;
        const meshes = node.children.filter(
            (child): child is Mesh => (child as Mesh).isMesh && !!(child as Mesh).geometry?.getAttribute("position"),
        );
        // A part is one brick: its first mesh is it. (Every Falcon part has exactly one; a part with
        // several would need a collider per mesh, and no LEGO part is built that way.)
        const mesh = meshes[0];
        if (!mesh) return;
        const e = new Matrix4().multiplyMatrices(toLocal, node.matrixWorld).elements;
        parts.push({
            fileName: String(node.userData.fileName).toLowerCase(),
            x: e[12],
            y: e[13],
            z: e[14],
            matrix: new Matrix4().multiplyMatrices(toLocal, mesh.matrixWorld),
            geometry: mesh.geometry,
            material: mesh.material as Material | Material[],
        });
    });
    return parts;
}

const _turn = new Matrix4();
const _scratch = new Vector3();
const _corner = new Vector3();
const _world = new Matrix4();

/** Works out where one part's mesh sits in the world and how much room it takes up. */
function placeMesh(part: PartEntry, rootMatrix: Matrix4): Omit<BrickSpec, "instance"> & { half: Vector3 } {
    const geometry = part.geometry;
    const offset = centreGeometry(geometry);

    const position = new Vector3();
    const quaternion = new Quaternion();
    const scaling = new Vector3();
    _world.multiplyMatrices(rootMatrix, part.matrix).decompose(position, quaternion, scaling);

    // The geometry moved by -offset, so the part moves the other way by as much to stay
    // where the file put it
    position.add(offset.clone().multiply(scaling).applyQuaternion(quaternion));

    // The part's own box: its geometry scaled but not turned. A mirrored part decomposes
    // to a negative scale, which would come out as a negative extent.
    const localHalf = geometry.boundingBox!.getSize(new Vector3())
        .multiplyScalar(0.5)
        .multiply(_scratch.set(Math.abs(scaling.x), Math.abs(scaling.y), Math.abs(scaling.z)));

    // ...and the axis-aligned bounds it ends up occupying, once turned, to place the model
    _turn.compose(_scratch.set(0, 0, 0), quaternion, scaling);
    const turned = new Box3().copy(geometry.boundingBox!).applyMatrix4(_turn);
    const half = turned.getSize(new Vector3()).multiplyScalar(0.5);

    return {
        geometry,
        lods: part.lods,
        material: part.material,
        position,
        quaternion,
        scale: scaling,
        localHalf,
        half,
    };
}

/**
 * Reads every part out of `root` and returns a brick for each, with the whole model placed so its
 * footprint is centred on `at` and its underside sits at that height.
 *
 * `source` is a loaded group (read with collectParts) or the parts already read, e.g. from the
 * precomputed bricks file. A group is only read, never changed or drawn.
 *
 * Matching to `instances` is greedy nearest: for each part (by file name, lower-cased) the nearest
 * instance of the same part within MATCH_TOLERANCE LDU that has not been taken. The position is the
 * part's own transform in LDraw space — root-local, before the quarter turn and the scale — and not
 * its mesh's, because the geometry has been re-centred. Exact keys would not do: the loader
 * accumulates float32 error through nested sub-models, up to about 0.2 LDU, and a few identical
 * parts sit at identical positions.
 */
export function readLdrawBricks(
    source: Object3D | ReadonlyArray<PartEntry>,
    scale: number,
    at: Vector3,
    instances?: ReadonlyArray<InstanceRef>,
): LdrawModel {
    const parts = Array.isArray(source) ? (source as ReadonlyArray<PartEntry>) : collectParts(source as Object3D);
    // LDraw's +Y points down, so a quarter turn about X puts its -Y along the world's +Z
    const rootMatrix = new Matrix4().compose(new Vector3(), new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0)), new Vector3(scale, scale, scale));

    const free = new Map<string, number[]>();
    instances?.forEach((instance, index) => {
        let list = free.get(instance.part);
        if (!list) free.set(instance.part, (list = []));
        list.push(index);
    });

    const placements: (ReturnType<typeof placeMesh> & { instance: number })[] = [];
    const modelBounds = new Box3();
    let matched = 0;
    let unmatched = 0;

    for (const part of parts) {
        let instance = -1;
        if (instances) {
            const candidates = free.get(part.fileName);
            let best = -1;
            let bestDistance = MATCH_TOLERANCE;
            if (candidates) {
                for (let k = 0; k < candidates.length; k++) {
                    const m = instances[candidates[k]].matrix;
                    const d = Math.hypot(m[0] - part.x, m[1] - part.y, m[2] - part.z);
                    if (d < bestDistance) {
                        bestDistance = d;
                        best = k;
                    }
                }
            }
            if (best >= 0) {
                instance = candidates![best];
                candidates![best] = candidates![candidates!.length - 1];
                candidates!.pop();
                matched++;
            } else unmatched++;
        }

        const placement = placeMesh(part, rootMatrix);
        placements.push({ ...placement, instance });
        modelBounds.expandByPoint(_corner.copy(placement.position).sub(placement.half));
        modelBounds.expandByPoint(_corner.copy(placement.position).add(placement.half));
    }

    if (placements.length === 0) {
        return { bricks: [], ldrawToWorld: new Matrix4(), matched, unmatched };
    }

    // Centre the footprint on `at` and stand the underside at its height
    const centre = modelBounds.getCenter(new Vector3());
    const offset = new Vector3(at.x - centre.x, at.y - centre.y, at.z - modelBounds.min.z);

    const ldrawToWorld = new Matrix4().makeTranslation(offset.x, offset.y, offset.z).multiply(rootMatrix);

    return {
        bricks: placements.map((placement) => ({
            geometry: placement.geometry,
            lods: placement.lods,
            material: placement.material,
            position: placement.position.clone().add(offset),
            quaternion: placement.quaternion,
            scale: placement.scale,
            localHalf: placement.localHalf,
            instance: placement.instance,
        })),
        ldrawToWorld,
        matched,
        unmatched,
    };
}

/** How near, in LDU, an instance has to be to a part to be taken for it. The worst real pair is 0.19. */
const MATCH_TOLERANCE = 1;
