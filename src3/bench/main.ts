import "@3/style.css";
import { Vector3 } from "three";
import { ROCKET_BLAST_MAX_BRICKS, ROCKET_BLAST_RADIUS } from "@3/config";
import { spawnRocket } from "@3/prefabs/rocket";
import { game } from "@3/scene/Game";
import { MODELS } from "@3/scene/stages/models";
import { setHeadless } from "@3/scene/Headless";
import { breakQueueLength, queuedBrickCount } from "@3/systems/BreakSystem";
import frameProfiler from "@3/utils/FrameProfiler";

setHeadless(true);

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
        stages: MODELS.map((model) => model.id),
        snapshot,

        /** Switches to a model by id or by a piece of its title, rebuilds it and lets it settle. */
        async stage(which: string | number = 0): Promise<string> {
            const wanted = String(which).toLowerCase();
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
