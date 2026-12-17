import "../style.css";
import { Vector3 } from "three";
import { setHeadless } from "@2/scene/Headless";

/**
 * The game, with no GPU, driven from the console.
 *
 * Open /bench.html and everything below is on `window.bench`. It is the real World running the
 * real pipeline over the real stages (see scene/Headless.ts for why that works and why it matters),
 * so a number measured here is a number the game actually pays — minus the GPU's own time, which
 * is the one thing a headless run cannot see.
 *
 * The loop it exists for:
 *
 *     await bench.stage("falcon")
 *     await bench.blast()
 *
 * `blast` fires a real rocket at the scenery, follows the fallout until the rubble has frozen, and
 * returns what every system spent getting through it. The totals say whether a change helped; the
 * worst frame says where a hitch came from. Both are reported, because neither answers the other's
 * question.
 *
 * Headless is set before World is imported, which is why the imports below are dynamic: World
 * builds its renderer during load(), and by then the flag has to be in.
 */

setHeadless(true);

/** How far ahead of the player a rocket is aimed when no target is given. */
const AIM_RANGE = 14;

/** Seconds a blast is followed for: long enough for the rubble to land and freeze. */
const BLAST_SECONDS = 4;

/** Seconds a freshly built stage is left alone before anything is measured. */
const SETTLE_SECONDS = 1.5;

/**
 * Yields to the frame loop. Not requestAnimationFrame: the loop does not run on it headless, and
 * waiting on something that never fires in a background tab is how a run hangs instead of
 * finishing (see scene/Headless.ts).
 */
const nextFrame = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function main(): Promise<void> {
    const World = (await import("@2/scene/World")).default;
    const { spawnRocket } = await import("@2/prefabs/rocket");
    const { game } = await import("@2/scene/Game");
    const { Debris } = await import("@2/components/Gameplay");
    const frameProfiler = (await import("@2/utils/FrameProfiler")).default;

    const world = World.instance;
    await world.load();
    world.render();

    let stageName = world.stageNames[0];

    /** Runs the frame loop for a while. */
    const wait = async (seconds: number): Promise<void> => {
        const until = performance.now() + seconds * 1000;
        while (performance.now() < until) await nextFrame();
    };

    const start = (): void => {
        frameProfiler.clearTotals();
        if (!frameProfiler.enabled) frameProfiler.toggle();
    };

    const report = () => ({
        stage: stageName,
        debris: game().ecs.count(Debris),
        bodies: game().physics.bodyCount,
        ...frameProfiler.totals,
        worstFrame: frameProfiler.summary,
    });

    const bench = {
        world,

        get stages(): string[] {
            return world.stageNames;
        },

        /** Builds a stage by name or index, and lets it settle before anything is measured. */
        async stage(which: string | number): Promise<string> {
            const names = world.stageNames;
            const index = typeof which === "number"
                ? which
                : names.findIndex((n) => n.toLowerCase().startsWith(String(which).toLowerCase()));
            if (index < 0) throw new Error(`No stage like "${which}". Have: ${names.join(", ")}`);

            await world.showStage(index);
            stageName = names[index];
            // A freshly built stage streams colliders and settles its props for a moment, and
            // measuring through that would blame the explosion for the stage's own arrival
            await wait(SETTLE_SECONDS);
            return stageName;
        },

        /**
         * Fires a rocket from the camera at a point and follows the fallout.
         *
         * With no target it aims straight ahead of wherever the stage put the player, which on
         * both stages is pointed at something worth hitting.
         */
        async blast(target?: { x: number; y: number; z: number }, seconds = BLAST_SECONDS) {
            const from = game().camera.camera.position.clone();
            const direction = target
                ? new Vector3(target.x, target.y, target.z).sub(from).normalize()
                : game().camera.camera.getWorldDirection(new Vector3());

            const before = game().ecs.count(Debris);
            start();
            spawnRocket(from, direction);
            await wait(seconds);

            return {
                ...report(),
                aimedAt: target ?? round(from.clone().addScaledVector(direction, AIM_RANGE)),
                debrisMade: game().ecs.count(Debris) - before,
            };
        },

        /** The same measurement with nothing fired: what the stage costs just standing there. */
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
    console.log(`[bench] ready — stages: ${world.stageNames.join(", ")}`);
}

function round(v: Vector3): { x: number; y: number; z: number } {
    return { x: +v.x.toFixed(2), y: +v.y.toFixed(2), z: +v.z.toFixed(2) };
}

main().catch((error) => console.error("[bench] failed:", error));
