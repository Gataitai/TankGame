import {
    BoxGeometry,
    CylinderGeometry,
    DodecahedronGeometry,
    SphereGeometry,
    Vector3,
} from "three";

/**
 * Shared geometry, cached by shape. Nothing here is ever freed: these are handed to many entities
 * at once, which is why Renderable has an `ownsGeometry` flag for the ones that aren't shared.
 *
 * Plain boxes keep props cheap to draw at 12 triangles each.
 */

const boxes = new Map<string, BoxGeometry>();
const spheres = new Map<number, SphereGeometry>();

export function boxGeometry(size: Vector3): BoxGeometry {
    const key = `${size.x}x${size.y}x${size.z}`;
    let geometry = boxes.get(key);
    if (!geometry) {
        geometry = new BoxGeometry(size.x, size.y, size.z);
        boxes.set(key, geometry);
    }
    return geometry;
}

export function sphereGeometry(radius: number): SphereGeometry {
    let geometry = spheres.get(radius);
    if (!geometry) {
        geometry = new SphereGeometry(radius, 20, 12);
        spheres.set(radius, geometry);
    }
    return geometry;
}

// ---- Particles and beams ----------------------------------------------------------------

/** A chunk for sparks, smoke and explosion particles. */
export const PARTICLE_GEOMETRY = new DodecahedronGeometry(1, 0);

/** One unit long, starting at the origin and pointing along +Y: the hitscan tracer. */
export const BEAM_GEOMETRY = new CylinderGeometry(1, 1, 1, 6).translate(0, 0.5, 0);

/** A rocket: a stubby cylinder with a nose, pointing along +Y. */
export const ROCKET_GEOMETRY = (() => {
    const length = 0.26;
    const radius = 0.075;
    const geometry = new CylinderGeometry(radius, radius, length, 10);
    geometry.translate(0, -length / 4, 0);
    return geometry;
})();
