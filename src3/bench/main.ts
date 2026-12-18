import "@3/style.css";
import { Frustum, Matrix4, Sphere, Vector3, type Mesh, type PerspectiveCamera } from "three";
import { ROCKET_BLAST_MAX_BRICKS, ROCKET_BLAST_RADIUS } from "@3/config";
import { spawnRocket } from "@3/prefabs/rocket";
import { game } from "@3/scene/Game";
import { MODELS } from "@3/scene/stages/models";
import staticBatcher from "@3/render/StaticBatch";
import { countDraws, setHeadless } from "@3/scene/Headless";
import { breakQueueLength, queuedBrickCount } from "@3/systems/BreakSystem";
import frameProfiler from "@3/utils/FrameProfiler";

setHeadless(true);
// ?lod=0 runs the same scene with no cells and no levels of detail, as before they existed, to compare against
if (new URLSearchParams(location.search).get("lod") === "0") staticBatcher.enabled = false;

const TARGET = { x: 0, y: 0, z: 5 };
const BLAST_SECONDS = 4;
const SETTLE_SECONDS = 1.5;

// The headless game has its own frame pump, so waiting on requestAnimationFrame can hang.
const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function wait(seconds: number, sample?: () => void): Promise<void> {
    const until = performance.now() + seconds * 1000;
    while (performance.now() < until) {
        await nextTick();
        sample?.();
    }
}

async function main(): Promise<void> {
    const { default: World } = await import("@3/scene/World");
    const world = World.instance;
    await world.load();
    world.render();

    const start = (): void => {
        frameProfiler.clearTotals();
        if (!frameProfiler.enabled) frameProfiler.toggle();
    };

    const snapshot = () => {
        const { assemblies, physics } = game();
        const stats = assemblies.stats();
        return {
            // Bricks still part of something bigger, whether or not they are queued to leave
            remainingBricks: stats.bricks - stats.singles,
            detached: stats.singles,
            assemblies: stats.assemblies,
            largestAssembly: stats.largest,
            bodies: physics.bodyCount,
            loose: physics.looseBricks,
            pending: breakQueueLength(),
            pendingBricks: queuedBrickCount(),
        };
    };

    const report = () => {
        const totals = frameProfiler.totals;
        frameProfiler.stopTotals();
        return { stage: world.stage.name, ...snapshot(), ...totals };
    };

    const bench = {
        world,
        stages: [...MODELS.map((model) => model.id), "all-sets"],
        snapshot,

        /** Switches to a model by id or by a piece of its title, rebuilds it and lets it settle. */
        async stage(which: string | number = 0): Promise<string> {
            const wanted = String(which).toLowerCase();
            if (wanted === "all-sets" || wanted === "all") {
                await bench.allSets();
                return world.stage.name;
            }
            // An exact id first: "ex" is also a piece of "8419 Excavator"'s title
            const exact = MODELS.findIndex((model) => model.id === wanted);
            const index = typeof which === "number" ? which : exact >= 0 ? exact
                : MODELS.findIndex((model) => model.title.toLowerCase().includes(wanted));
            if (index < 0 || index >= MODELS.length) {
                throw new Error(`Available stages: ${MODELS.map((model) => model.id).join(", ")}`);
            }
            world.selectStage(index);
            await world.resetStage();
            await wait(SETTLE_SECONDS);
            return world.stage.name;
        },

        /**
         * Builds the All-sets showcase and reports how the build went: wall time, the worst frame
         * during it (from the frame profiler, which sees the real frames the fill is spread over),
         * and what is standing. Idle cost afterwards is bench.idle().
         */
        async allSets() {
            const index = world.stageCount - 1;
            // The fill runs between frames, so the frame profiler cannot see it; the browser's own
            // long-task report is what shows the longest the page was held at a stretch
            const longTasks: number[] = [];
            const observer = new PerformanceObserver((list) => list.getEntries().forEach((entry) => longTasks.push(entry.duration)));
            observer.observe({ entryTypes: ["longtask"] });
            const started = performance.now();
            start();
            world.selectStage(index);
            await world.resetStage();
            const stage = world.stage as unknown as { ready: Promise<void>; lastBuild: Record<string, unknown> };
            await stage.ready;
            const buildMs = performance.now() - started;
            const build = report();
            observer.disconnect();
            return {
                buildMs, longestTaskMs: Math.max(0, ...longTasks), longTasks: longTasks.length,
                ...stage.lastBuild, ...build,
            };
        },

        /** Fires a real rocket and measures its aftermath through the real frame pipeline. */
        async blast(
            target = TARGET,
            seconds = BLAST_SECONDS,
            { radius = ROCKET_BLAST_RADIUS, maxBricks = ROCKET_BLAST_MAX_BRICKS } = {},
        ) {
            const from = game().camera.camera.position.clone();
            const direction = new Vector3(target.x, target.y, target.z).sub(from).normalize();

            const before = snapshot();
            let detonationAt: number | undefined;
            let releaseMs: number | undefined;
            let queueDrainedMs: number | undefined;
            let peakLoose = before.loose;
            let peakPending = before.pending;
            start();
            spawnRocket(from, direction, { radius, maxBricks });
            await wait(seconds, () => {
                const { physics } = game();
                const pending = breakQueueLength();
                if (snapshot().remainingBricks < before.remainingBricks) {
                    const now = performance.now();
                    detonationAt ??= now;
                    if (queuedBrickCount() === 0) releaseMs ??= now - detonationAt;
                    if (pending === 0) queueDrainedMs ??= now - detonationAt;
                }
                peakLoose = Math.max(peakLoose, physics.looseBricks);
                peakPending = Math.max(peakPending, pending);
            });

            const after = report();
            return {
                ...after,
                aimedAt: target,
                bricksRemoved: before.remainingBricks - after.remainingBricks,
                detachedMade: after.detached - before.detached,
                peakLoose,
                peakPending,
                releaseMs: releaseMs ?? null,
                queueDrainedMs: queueDrainedMs ?? null,
            };
        },

        /**
         * What one frame would send the GPU from a viewpoint: the draw calls and triangles of the main pass, as three's own
         * batch code counts them (the sun's shadow pass draws only what casts a shadow, which no brick does), and the CPU
         * time of the cell pass and of that work. With no pose it is the camera as the player has it. The camera is put back.
         * Pose: { x, y, z, tx, ty, tz } is a position and the point it looks at.
         */
        view(pose?: { x: number; y: number; z: number; tx: number; ty: number; tz: number }) {
            const camera = game().camera.camera as PerspectiveCamera;
            const position = camera.position.clone();
            const quaternion = camera.quaternion.clone();
            if (pose) {
                camera.position.set(pose.x, pose.y, pose.z);
                camera.lookAt(pose.tx, pose.ty, pose.tz);
            }
            camera.updateMatrixWorld(true);
            const started = performance.now();
            staticBatcher.update(camera, true);
            const judgeMs = performance.now() - started;
            const drawn = countDraws(game().scene, camera);
            // Run it again with nothing changed: what a steady frame costs
            const steady = countDraws(game().scene, camera);
            const casters = (() => {
                let n = 0;
                game().scene.traverse((o) => { if ((o as { isBatchedMesh?: boolean }).isBatchedMesh && o.castShadow) n++; });
                return n;
            })();
            // What no batch took (parts too big for a page, or of several materials) draws itself, culled per mesh
            const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
            const sphere = new Sphere();
            const unbatched = { meshes: 0, triangles: 0 };
            game().scene.traverseVisible((o) => {
                const mesh = o as Mesh;
                if (!mesh.isMesh || (mesh as unknown as { isBatchedMesh?: boolean }).isBatchedMesh) return;
                if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
                if (!frustum.intersectsSphere(sphere.copy(mesh.geometry.boundingSphere!).applyMatrix4(mesh.matrixWorld))) return;
                unbatched.meshes++;
                unbatched.triangles += (mesh.geometry.index?.count ?? mesh.geometry.attributes.position.count) / 3;
            });
            camera.position.copy(position);
            camera.quaternion.copy(quaternion);
            camera.updateMatrixWorld(true);
            return { unbatched, judgeMs, ...drawn, steadyMs: steady.ms, shadowCasterPages: casters, cells: { ...staticBatcher.stats } };
        },

        async idle(seconds = 2) {
            start();
            await wait(seconds);
            return report();
        },

        get worst(): string {
            return frameProfiler.summary;
        },

        wait,
    };

    (window as unknown as { bench: typeof bench }).bench = bench;
    console.log(`[bench] ready — ${world.stage.name}`);
}

main().catch((error) => console.error("[bench] failed:", error));
