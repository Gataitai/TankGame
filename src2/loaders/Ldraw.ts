import { Box3, BufferGeometry, Matrix4, Mesh, Object3D, Quaternion, Vector3 } from "three";
import type { PropSpec } from "@2/prefabs/props";

/**
 * Turns a model loaded by LDrawLoader into props.
 *
 * This is what a loader is: something that reads a file format and hands back a list of PropSpecs.
 * Everything downstream — drawing, collision, breaking, blast queries, cleanup — is whatever
 * prefabs/props.ts does with a spec, and is the same for a LEGO brick as for a crate. Adding
 * another format means another file like this one and nothing else.
 *
 * Two things have to be reconciled on the way in:
 *
 * - LDraw is Y-up with +Y pointing *down*, and measures in LDU. The world is Z-up and measures in
 *   tiles, so the whole model is turned a quarter turn about X and scaled.
 * - A part's geometry sits wherever LDraw put its origin, which is rarely its middle. Each distinct
 *   geometry is shifted onto its own centre once, so a brick turns, collides and breaks around the
 *   middle of the brick you can see.
 *
 * Geometry is deliberately *shared*: LDrawLoader parses each part once and hands out clones, so the
 * Falcon's 5345 bricks are 246 distinct shapes. Specs therefore say they do not own their geometry,
 * and nothing may free it on one brick's behalf.
 */

/**
 * Geometries already shifted onto their own centre, and by how much.
 *
 * Module-level, because LDrawLoader's cache hands out clones that share a geometry, and a model may
 * be read again when a stage is rebuilt. Shifting the same geometry twice would move the part.
 */
const centred = new Map<string, Vector3>();

/** Only whole parts, not the primitives they are built from, become props. */
function isPart(object: Object3D): boolean {
    const type = object.userData.type;
    return type === "Part" || type === "Unofficial_Part";
}

/** "parts/3001.dat" -> "3001". */
function partIdOf(fileName: string): string {
    return fileName.replace(/\\/g, "/").split("/").pop()!.replace(/\.dat$/i, "");
}

/** Shifts a geometry onto the middle of its own bounds and reports by how much, once. */
function centreGeometry(geometry: BufferGeometry): Vector3 {
    const known = centred.get(geometry.uuid);
    if (known) return known;

    geometry.computeBoundingBox();
    const offset = geometry.boundingBox!.getCenter(new Vector3());
    geometry.translate(-offset.x, -offset.y, -offset.z);
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    centred.set(geometry.uuid, offset);
    return offset;
}

type Placement = {
    partId: string;
    colorCode: string;
    geometry: BufferGeometry;
    material: PropSpec["material"];
    position: Vector3;
    quaternion: Quaternion;
    scale: Vector3;
    /** Half extents in the part's own frame, scaled: what a turned body's box needs. */
    localHalf: Vector3;
    /** Half extents of the axis-aligned bounds it occupies, for blast queries. */
    half: Vector3;
};

const _rotation = new Matrix4();
const _bounds = new Box3();
const _scratch = new Vector3();
const _corner = new Vector3();

/**
 * Reads every part out of `root` and returns a prop for each, with the whole model placed so its
 * footprint is centred on `at` and its underside sits at that height.
 *
 * `root` is the shared original: its transform is set here, but nothing is added to it and it is
 * never itself drawn.
 */
export function readLdrawProps(root: Object3D, scale: number, at: Vector3): PropSpec[] {
    // LDraw's +Y points down, so a quarter turn about X puts its -Y along the world's +Z
    root.rotation.set(-Math.PI / 2, 0, 0);
    root.scale.setScalar(scale);
    root.updateMatrixWorld(true);

    const placements: Placement[] = [];
    const bounds = new Box3();

    root.traverse((node) => {
        if (!isPart(node)) return;

        const partId = partIdOf(node.name || String(node.userData.fileName ?? ""));
        const colorCode = String(node.userData.colorCode ?? "16");

        for (const child of node.children) {
            const mesh = child as Mesh;
            if (!mesh.isMesh || !mesh.geometry?.getAttribute("position")) continue;
            // A part split across materials would need a prop per material, which no LEGO part is
            if (Array.isArray(mesh.material)) continue;

            const offset = centreGeometry(mesh.geometry);

            const position = new Vector3();
            const quaternion = new Quaternion();
            const scaling = new Vector3();
            mesh.matrixWorld.decompose(position, quaternion, scaling);

            // The geometry moved by -offset, so the part moves the other way by as much to stay
            // where the file put it
            position.add(offset.clone().multiply(scaling).applyQuaternion(quaternion));

            // The part's own box: its geometry scaled but not turned. A mirrored part decomposes
            // to a negative scale, which would come out as a negative extent.
            const localHalf = mesh.geometry.boundingBox!.getSize(new Vector3())
                .multiplyScalar(0.5)
                .multiply(_scratch.set(
                    Math.abs(scaling.x),
                    Math.abs(scaling.y),
                    Math.abs(scaling.z),
                ));

            // ...and the axis-aligned bounds it ends up occupying, once turned
            _rotation.compose(_scratch.set(0, 0, 0), quaternion, scaling);
            _bounds.copy(mesh.geometry.boundingBox!).applyMatrix4(_rotation);
            const half = _bounds.getSize(new Vector3()).multiplyScalar(0.5);

            placements.push({
                partId,
                colorCode,
                geometry: mesh.geometry,
                material: mesh.material as PropSpec["material"],
                position,
                quaternion,
                scale: scaling,
                localHalf,
                half,
            });

            bounds.expandByPoint(_corner.copy(position).sub(half));
            bounds.expandByPoint(_corner.copy(position).add(half));
        }
    });

    if (placements.length === 0) return [];

    // Centre the footprint on `at` and stand the underside at its height
    const centre = bounds.getCenter(new Vector3());
    const offset = new Vector3(at.x - centre.x, at.y - centre.y, at.z - bounds.min.z);

    return placements.map((placement) => ({
        geometry: placement.geometry,
        material: placement.material,
        position: placement.position.clone().add(offset),
        quaternion: placement.quaternion,
        scale: placement.scale,
        shape: { kind: "box" as const, half: placement.localHalf },
        half: placement.half,
        // No mass, so it is fixed scenery: a set hangs in the air exactly as built
        surface: "scenery" as const,
        /*
         * And no body at all while it is intact.
         *
         * This is the one thing that makes a set of this size free to stand in front of. A brick
         * with a body is a Rapier body and collider to build while the stage loads, a pair in the
         * broad phase for as long as it exists, and a row PhysicsSystem walks every single frame —
         * five thousand times over, for scenery that cannot move and that nothing but a bullet
         * ever touches. So the simulation is never told about it: a shot finds it through its
         * AreaCollider box instead, and the rubble it comes apart into is ordinary simulated debris
         * with a body of its own (see prefabs/props.ts and prefabs/debris.ts).
         *
         * An intact set still holds things up, because colliders are streamed back in where they
         * are needed: around the player, and around rubble in flight or at rest (see
         * systems/ColliderStreamSystem.ts). So you can walk onto a wing, and a brick knocked off
         * the top lands on the hull below it rather than falling through.
         */
        collide: false,
        // Fragile, so one shot takes a brick off — and so a blast takes a bite out of the model
        fragile: true,
        pieces: BRICK_PIECES,
        // A set is thousands of extra shadow casters and reads perfectly well lit from the sky
        castShadow: false,
        // Shared with every other brick of the same part
        ownsGeometry: false,
        batch: true,
        identity: { partId: placement.partId, colorCode: placement.colorCode },
    }));
}

/** Pieces a single brick comes apart into. Low: a brick is small, and many go at once. */
const BRICK_PIECES = 4;
