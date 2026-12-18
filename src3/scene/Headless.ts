import { Vector2, type Camera, type BatchedMesh, type Object3D, type WebGLRenderer } from "three";

/**
 * Lets the whole game run with no GPU behind it, for measuring.
 *
 * The question that keeps coming up about this game is "where did that frame go", and answering it
 * by hand — play, explode something, read the overlay, report the line — is slow, imprecise and
 * impossible to repeat exactly. What makes it answerable automatically is that almost nothing here
 * actually needs a GPU: the entity registry, the simulation, the stages, the LDraw loader, the
 * batcher and every system run perfectly well without one. Only the renderer needs a context, and
 * only to draw.
 *
 * So headless mode swaps the renderer for the stub below and changes nothing else. The real World,
 * the real pipeline, the real stage and the real frame loop all run exactly as they ship — which is
 * the point, because a benchmark that reproduces a hand-built approximation of the game measures a
 * hand-built approximation of the game. (Learned the hard way: a harness missing the collider
 * streaming measured the frame as eight times cheaper than it is, and sent the search for a
 * bottleneck in entirely the wrong direction.)
 *
 * What it cannot measure is the GPU's own time — but it measures everything the CPU does to get
 * there, which on this game is where the frames have actually been going.
 *
 * Turned on by bench/main.ts before World is imported. Never on in the game itself.
 */

let headless = false;

export function setHeadless(on: boolean): void {
    headless = on;
}

export function isHeadless(): boolean {
    return headless;
}

/**
 * Asks for the next frame.
 *
 * requestAnimationFrame is the right answer on a screen and the wrong one for a benchmark: it is
 * tied to the display, so it stops entirely while the tab is in the background — which is exactly
 * where a long measuring run is left. A benchmark that silently stops is worse than no benchmark.
 *
 * So a headless run pumps itself through a MessageChannel, which browsers do not throttle, and
 * paces itself to TARGET_FRAME_MS so a frame here means the same thing a frame on a sixty-hertz
 * screen does. Without the pacing the loop free-runs at thousands of frames a second, each one
 * simulating almost no time, and every per-frame number comes out meaninglessly small.
 *
 * The waiting happens between frames, outside what FrameProfiler times, so it never lands in a
 * measurement. It is a plain loop on the clock rather than re-posting the message until the frame
 * is due: every postMessage makes the browser build a MessageEvent, and spinning that way made
 * ~4 MB/s of garbage, more than the game itself, so the bench reported collection hitches the
 * real game (on requestAnimationFrame) does not have.
 */
const TARGET_FRAME_MS = 1000 / 60;

let channel: MessageChannel | undefined;
let pending: (() => void) | undefined;
let dueAt = 0;

export function scheduleFrame(callback: () => void): void {
    if (!headless) {
        requestAnimationFrame(callback);
        return;
    }

    if (!channel) {
        channel = new MessageChannel();
        channel.port1.onmessage = () => {
            // Not yet time for the next frame: wait it out here, allocating nothing, rather than run early
            while (performance.now() < dueAt) {
                // spin
            }
            dueAt = performance.now() + TARGET_FRAME_MS;
            const next = pending;
            pending = undefined;
            next?.();
        };
    }

    pending = callback;
    channel.port2.postMessage(0);
}

/**
 * Stands in for a WebGLRenderer. Only the handful of members World and the camera strategy read
 * are here, because those are the only ones anything asks for before something is drawn.
 */
/**
 * What the headless frame does of three's own per-frame work on the batches, since a batch's CPU cost is not its
 * matrices but what BatchedMesh.onBeforeRender does every frame: per-entry culling and sorting for the pages that ask for
 * it, nothing at all for a page that has not changed. Without this the bench saw none of it (the stub draws nothing) and
 * called a scene with 47 000 entries as cheap as an empty one.
 *
 * With `draws.count` on it also adds up what the driver would be sent: one call per page that draws anything, and the
 * triangles in each page's draw list (the batches are not indexed, so a draw count is vertices).
 */
export const draws = { count: false, calls: 0, triangles: 0, instances: 0 };

const _stubRenderer = { coordinateSystem: 2000 };

function prepareBatches(scene: Object3D, camera: Camera): void {
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    if (draws.count) {
        draws.calls = 0;
        draws.triangles = 0;
        draws.instances = 0;
    }
    scene.traverseVisible((object) => {
        const batch = object as BatchedMesh;
        if (!batch.isBatchedMesh) return;
        batch.onBeforeRender(_stubRenderer as never, scene as never, camera, batch.geometry, batch.material as never, null as never);
        if (!draws.count) return;
        const { _multiDrawCount: n, _multiDrawCounts: counts } = batch as unknown as { _multiDrawCount: number; _multiDrawCounts: Int32Array };
        if (n === 0) return;
        draws.calls++;
        draws.instances += n;
        let vertices = 0;
        for (let i = 0; i < n; i++) vertices += counts[i];
        draws.triangles += vertices / 3;
    });
}

/** Runs one frame's batch work (prepareBatches) with the draw counting on and returns what would have been drawn. */
export function countDraws(scene: Object3D, camera: Camera): { calls: number; triangles: number; instances: number; ms: number } {
    draws.count = true;
    const started = performance.now();
    prepareBatches(scene, camera);
    const ms = performance.now() - started;
    draws.count = false;
    return { calls: draws.calls, triangles: draws.triangles, instances: draws.instances, ms };
}

export function nullRenderer(): WebGLRenderer {
    const size = new Vector2(1280, 720);
    const canvas = document.createElement("canvas");
    canvas.width = size.x;
    canvas.height = size.y;

    const stub = {
        domElement: canvas,
        shadowMap: { enabled: false, type: 0 },
        info: { render: { calls: 0, triangles: 0 } },
        setPixelRatio: () => {},
        setSize: (width: number, height: number) => size.set(width, height),
        getSize: (out: Vector2) => out.copy(size),
        // The one thing a headless run genuinely skips is drawing: the CPU's share of it is done above
        render: (scene: Object3D, camera: Camera) => prepareBatches(scene, camera),
        dispose: () => {},
    };

    return stub as unknown as WebGLRenderer;
}
