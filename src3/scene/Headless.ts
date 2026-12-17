import { Vector2, type WebGLRenderer } from "three";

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
 * measurement.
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
            // Not yet time for the next frame: go round again rather than run early
            if (performance.now() < dueAt) {
                channel!.port2.postMessage(0);
                return;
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
        // The one thing a headless run genuinely skips
        render: () => {},
        dispose: () => {},
    };

    return stub as unknown as WebGLRenderer;
}
