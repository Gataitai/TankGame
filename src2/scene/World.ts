import { AmbientLight, Clock, Color, Fog, HemisphereLight, PCFSoftShadowMap, Scene, Vector3, WebGLRenderer } from "three";
import Stats from "stats.js";
import Ecs from "@2/ecs/Ecs";
import type System from "@2/ecs/System";
import { Batched, Disposable, Renderable } from "@2/components/Visual";
import { LightSource, Persistent, PlayerControl } from "@2/components/Gameplay";
import staticBatcher from "@2/render/StaticBatch";
import { DeferredBody, PhysicsBody } from "@2/components/Spatial";
import PhysicsWorld from "@2/physics/PhysicsWorld";
import { Palette } from "@2/render/Materials";
import { releaseRenderable } from "@2/prefabs/props";
import { releaseLight, spawnLamp, spawnSun } from "@2/prefabs/lights";
import { spawnPlayer } from "@2/prefabs/player";
import BreakSystem, { breakQueueLength } from "@2/systems/BreakSystem";
import BatchSystem from "@2/systems/BatchSystem";
import ColliderStreamSystem from "@2/systems/ColliderStreamSystem";
import LifetimeSystem from "@2/systems/LifetimeSystem";
import MotionSystem from "@2/systems/MotionSystem";
import ParticleSystem from "@2/systems/ParticleSystem";
import PhysicsSystem from "@2/systems/PhysicsSystem";
import PlayerSystem from "@2/systems/PlayerSystem";
import FreezeSystem from "@2/systems/FreezeSystem";
import CameraManager from "@2/scene/managers/CameraManager";
import InputManager from "@2/scene/managers/InputManager";
import FirstPersonStrategy from "@2/scene/cameraStrategies/FirstPersonStrategy";
import type { ViewTarget } from "@2/scene/cameraStrategies/CameraStrategy";
import { setGame } from "@2/scene/Game";
import { isHeadless, nullRenderer, scheduleFrame } from "@2/scene/Headless";
import type Stage from "@2/scene/stages/Stage";
import SandboxStage from "@2/scene/stages/SandboxStage";
import FalconStage from "@2/scene/stages/FalconStage";
import frameProfiler from "@2/utils/FrameProfiler";
import Hud from "@2/ui/Hud";
import { MAP_SIZE, MAX_FRAME_DELTA } from "@2/config";

const SKY_COLOR = 0xa9d2ef;
const FOG_NEAR = 60;
const FOG_FAR = 260;

/** Where the camera sits before the player exists. */
const START_PITCH = -0.45;
const START_HEIGHT = 14;

/**
 * Owns the renderer, the scene, the entity registry and the frame loop.
 *
 * All the actual work happens in systems, run in the order set up by buildPipeline(). World itself
 * only decides when, and puts the shared pieces into the game context so prefabs, systems and
 * weapons can reach them (see Game.ts).
 */
class World {
    private static _instance = new World();
    public static get instance() {
        return this._instance;
    }

    private readonly _scene = new Scene();
    private readonly _clock = new Clock();
    private readonly _ecs = new Ecs();
    private readonly _input = InputManager.instance;
    /** Built in load(): Rapier's WebAssembly has to be compiled before a world can exist. */
    private _physics!: PhysicsWorld;

    /** The scenes that N cycles through. Add stages here. */
    private readonly _stages: Stage[] = [new SandboxStage(), new FalconStage()];
    private _stageIndex = 0;

    private _renderer!: WebGLRenderer;
    private _cameraManager!: CameraManager;
    private _stats!: Stats;
    private _hud!: Hud;

    private _systems: System[] = [];
    private _playerSystem!: PlayerSystem;

    private readonly _view: ViewTarget = { position: new Vector3(), yaw: 0, pitch: 0 };
    private _pausedByVisibility = false;
    /** True while a stage's assets are still loading, so R and N are ignored until it is in. */
    private _building = false;

    private constructor() {
        window.addEventListener("resize", this.resize);
        document.addEventListener("visibilitychange", this.handleVisibilityChange);
        this._input.onKeyDown("KeyR", this.rebuildStage);
        this._input.onKeyDown("KeyN", this.nextStage);
        this._input.onKeyDown("KeyP", this.toggleProfiler);
        this._input.onKeyDown("KeyC", this.copyProfile);
    }

    // ---- Setup ---------------------------------------------------------------------------

    public async load(): Promise<void> {
        this.initializeRenderer();
        this._input.attach(this._renderer.domElement);
        this._input.onPointerLockChange(this.handlePointerLockChange);

        // Rapier is WebAssembly, so the simulation has to be compiled before anything can be put
        // in it. Everything downstream of here assumes a world exists.
        this._physics = await PhysicsWorld.create();

        this._stats = new Stats();
        this._stats.showPanel(0);
        document.body.appendChild(this._stats.dom);

        this._hud = new Hud();
        this.setupEnvironment();

        // Look over the map from above until the player is spawned
        this._view.position.set(-MAP_SIZE / 3, -MAP_SIZE / 3, START_HEIGHT);
        this._view.yaw = Math.PI / 4;
        this._view.pitch = START_PITCH;
        this._cameraManager = new CameraManager(new FirstPersonStrategy(this._renderer, this._view));

        setGame({
            ecs: this._ecs,
            physics: this._physics,
            scene: this._scene,
            camera: this._cameraManager,
            hud: this._hud,
        });

        this.registerComponentCleanup();
        this.buildPipeline();
        this.setupLights();
        await this.buildStage();
    }

    private initializeRenderer(): void {
        // Measuring, with no GPU to draw on. Everything downstream is untouched, which is the
        // whole value of it — see scene/Headless.ts.
        if (isHeadless()) {
            this._renderer = nullRenderer();
            return;
        }

        this._renderer = new WebGLRenderer({ antialias: true });
        this._renderer.setPixelRatio(window.devicePixelRatio);
        this._renderer.setSize(window.innerWidth, window.innerHeight);
        this._renderer.shadowMap.enabled = true;
        // VSM draws every shadow receiver into the sun's shadow map and blurs it in two extra
        // passes. PCF keeps the Falcon's receiver-only bricks out of the shadow pass.
        this._renderer.shadowMap.type = PCFSoftShadowMap;

        const target = document.querySelector<HTMLDivElement>("#app");
        if (!target) throw new Error("Unable to find #app element");
        target.appendChild(this._renderer.domElement);
    }

    /** Blue sky, matching fog, and enough fill light that white props never go flat black. */
    private setupEnvironment(): void {
        this._scene.background = new Color(SKY_COLOR);
        this._scene.fog = new Fog(SKY_COLOR, FOG_NEAR, FOG_FAR);
        // Sky above, bounced light from the pale ground below: what makes a white scene read
        this._scene.add(new HemisphereLight(SKY_COLOR, Palette.ground, 1.1));
        this._scene.add(new AmbientLight(0xffffff, 0.35));
    }

    /** The lights. Persistent, so they survive a stage rebuild. */
    private setupLights(): void {
        const size = this.stage.mapSize;
        spawnSun(new Vector3(size * 0.45, -size * 0.35, size * 0.9), 0xfff6e8, {
            intensity: 2.1,
            target: new Vector3(0, 0, 0),
            shadowRadius: size * 0.8,
        });
        spawnLamp(new Vector3(10, 10, 5), 0xffd9a8, { intensity: 40, range: 24 });
        spawnLamp(new Vector3(-14, 8, 5), 0xa8d4ff, { intensity: 40, range: 24 });
    }

    /**
     * How a component frees what it owns. Registered once here so no call site can forget it: the
     * Ecs runs these whenever a component is dropped or its entity destroyed.
     */
    private registerComponentCleanup(): void {
        Renderable.onRemove = releaseRenderable;
        PhysicsBody.onRemove = ({ body }) => this._physics.remove(body);
        // A streamed collider belongs to the prop it was built for, so it goes when the prop does.
        // Without this, shooting a brick that happened to be under your feet would leave its
        // collider behind for good — an invisible wall where a brick used to be.
        DeferredBody.onRemove = ({ body }) => {
            if (body) this._physics.remove(body);
        };
        LightSource.onRemove = releaseLight;
        Disposable.onRemove = ({ dispose }) => dispose();
        // Something drawn by a batch has to give its slot back, or the batch would keep drawing
        // geometry whose entity is long gone
        Batched.onRemove = ({ handle }) => staticBatcher.remove(handle);
    }

    /**
     * The order the frame runs in, and why:
     * 1. colliderStream gives the scenery around the player and rubble a collider, and takes it back
     * 2. player        reads input and sets the velocity the simulation is about to use
     * 3. motion        flies projectiles, which may destroy things
     * 4. physics       steps the simulation and writes where everything ended up
     * 5. freeze        pins rubble that has come to rest, and looses what was disturbed
     * 6. lifetime      ages out effects and debris, and shrinks what is on its way out
     * 7. particles     animates what's left of them
     * 8. break         cuts up what was destroyed, within its frame budget
     * 9. batch         writes the matrix of everything a batch draws that moved this frame
     *
     * Streaming goes first, so the ground under the player is solid before anything steps onto it.
     * Freezing reads the velocities the step just produced. Batching goes last, after everything
     * that can move a thing or change its size has had its say, so what is drawn is this frame's
     * position and not last frame's.
     */
    private buildPipeline(): void {
        this._playerSystem = new PlayerSystem();
        this._systems = [
            new ColliderStreamSystem(),
            this._playerSystem,
            new MotionSystem(),
            new PhysicsSystem(),
            new FreezeSystem(),
            new LifetimeSystem(),
            new ParticleSystem(),
            new BreakSystem(),
            new BatchSystem(),
        ];
    }

    // ---- Accessors -----------------------------------------------------------------------

    public get stage(): Stage {
        return this._stages[this._stageIndex];
    }

    public get paused(): boolean {
        return this._pausedByVisibility;
    }

    // ---- Frame ---------------------------------------------------------------------------

    public render = (): void => {
        scheduleFrame(this.render);
        this._stats.begin();

        const deltaT = Math.min(this._clock.getDelta(), MAX_FRAME_DELTA);
        frameProfiler.begin();
        if (!this.paused) {
            // Timed one boundary at a time: each mark() both closes the part before it and hands
            // back the clock reading the next part starts from. Costs nothing while the profiler
            // is off, which is how it ships.
            let since = performance.now();
            for (const system of this._systems) {
                system.update(deltaT);
                since = frameProfiler.mark(system.name, since);
            }
            this._ecs.flush();
            frameProfiler.mark("flush", since);
        }

        // After the systems, so the camera shows where the player is now and not a frame ago
        const view = this._playerSystem.view;
        if (view) {
            this._view.position.copy(view.position);
            this._view.yaw = view.yaw;
            this._view.pitch = view.pitch;
        }
        this._cameraManager.update(deltaT, this._clock.elapsedTime, this._view);

        // The queue only shows a number when breaking is actually running behind, which is the
        // one thing worth watching while tuning BREAK_BUDGET_MS
        const queued = breakQueueLength();
        this._hud.setTitle(queued > 0 ? `${this.stage.title} · breaking ${queued}` : this.stage.title);
        this._hud.setWeapon(this._playerSystem.weaponName);

        const beforeRender = performance.now();
        this._renderer.render(this._scene, this._cameraManager.camera);
        // What three spends on the CPU getting the frame to the driver — the per-instance culling
        // and sorting every batch does, and the draw submission. Not what the GPU then spends.
        frameProfiler.mark("render", beforeRender);
        frameProfiler.end();

        // Read after rendering: the counters describe the frame that was just drawn
        const drawn = this._renderer.info.render;
        this._hud.setRenderStats(drawn.calls, drawn.triangles, this._physics.bodyCount);
        this._hud.setProfile(frameProfiler.summary);
        this._stats.end();
    };

    // ---- Stage flow ----------------------------------------------------------------------

    /**
     * Loads whatever the stage needs, then builds it.
     *
     * The load is awaited outside the frame loop, which keeps running: a stage with a big model to
     * parse shows an empty world for a moment rather than freezing the tab.
     */
    private async buildStage(): Promise<void> {
        if (this.stage.prepare) {
            this._building = true;
            this._hud.flash(`Loading ${this.stage.name}…`, 60_000);
            try {
                await this.stage.prepare();
            } finally {
                this._building = false;
            }
            this._hud.flash(this.stage.name, 1200);
        }
        this.stage.build();

        const { x, y, yaw } = this.stage.playerStart;
        spawnPlayer(new Vector3(x, y, 0), yaw);
    }

    /** Puts everything back (handy once you've blown the sandbox apart). */
    private rebuildStage = (): void => {
        void this.showStage(this._stageIndex);
    };

    /** Switches to the next scene. */
    private nextStage = (): void => {
        if (this._building) return;

        this._hud.flash(`${this._stages[this.nextIndex].name} (N: next scene)`, 1600);
        void this.showStage(this.nextIndex);
    };

    private get nextIndex(): number {
        return (this._stageIndex + 1) % this._stages.length;
    }

    /** The scenes N cycles through, in order. For the bench — see bench/main.ts. */
    public get stageNames(): string[] {
        return this._stages.map((stage) => stage.name);
    }

    /**
     * Builds a stage from scratch, and resolves once it is actually standing.
     *
     * The awaitable form of what R and N do. The bench needs to know when a stage is really in
     * before it can measure anything on it, and a loaded set takes a moment to parse.
     */
    public async showStage(index: number): Promise<void> {
        // Ignored while a stage is still loading, so two presses can't build the same stage twice
        if (this._building) return;

        this._stageIndex = index % this._stages.length;
        for (const system of this._systems) system.reset?.();
        // The lights stay; the player is rebuilt along with the rest so it returns to its start
        this._ecs.clear((entity) =>
            this._ecs.has(entity, Persistent) && !this._ecs.has(entity, PlayerControl));
        await this.buildStage();
    }

    /** P: shows what the worst frame of the last few seconds was spent on. */
    private toggleProfiler = (): void => {
        const on = frameProfiler.toggle();
        this._hud.setProfile("");
        this._hud.flash(on ? "profiler on (C: copy)" : "profiler off", 1200);
    };

    /** C: the readout onto the clipboard, since a HUD behind a pointer lock cannot be selected. */
    private copyProfile = (): void => {
        void frameProfiler.copy().then((copied) => {
            this._hud.flash(copied ? "profile copied" : "nothing to copy (P first)", 1200);
        });
    };

    // ---- Events --------------------------------------------------------------------------

    private handlePointerLockChange = (): void => {
        this._hud.setPlaying(this._input.pointerLocked);
    };

    private handleVisibilityChange = (): void => {
        // A headless run has no screen to be hidden from, and a benchmark that quietly stops when
        // the tab goes to the background is worse than none
        this._pausedByVisibility = isHeadless() ? false : document.hidden;
    };

    private resize = (): void => {
        if (!this._renderer) return;
        const width = window.innerWidth;
        const height = window.innerHeight;
        this._renderer.setSize(width, height);
        this._cameraManager.resize(width, height);
    };
}

export default World;
