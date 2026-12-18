import { AmbientLight, Clock, Color, Fog, HemisphereLight, PCFSoftShadowMap, Scene, Vector3, WebGLRenderer } from "three";
import Stats from "stats.js";
import Ecs from "@3/ecs/Ecs";
import type System from "@3/ecs/System";
import { Batched, Disposable, Renderable } from "@3/components/Visual";
import { LightSource, Persistent, PlayerControl } from "@3/components/Gameplay";
import staticBatcher from "@3/render/StaticBatch";
import { PhysicsBody } from "@3/components/Spatial";
import Assemblies from "@3/physics/Assemblies";
import PhysicsWorld from "@3/physics/PhysicsWorld";
import { Palette } from "@3/render/Materials";
import { releaseRenderable } from "@3/prefabs/props";
import { releaseLight, spawnLamp, spawnSun } from "@3/prefabs/lights";
import { spawnPlayer } from "@3/prefabs/player";
import BreakSystem, { queuedBrickCount } from "@3/systems/BreakSystem";
import SectionView from "@3/render/SectionView";
import BatchSystem from "@3/systems/BatchSystem";
import TreadSystem from "@3/systems/TreadSystem";
import AssemblySystem from "@3/systems/AssemblySystem";
import LifetimeSystem from "@3/systems/LifetimeSystem";
import MotionSystem from "@3/systems/MotionSystem";
import ParticleSystem from "@3/systems/ParticleSystem";
import PhysicsSystem from "@3/systems/PhysicsSystem";
import ImpactSystem from "@3/systems/ImpactSystem";
import PlayerSystem from "@3/systems/PlayerSystem";
import FreezeSystem from "@3/systems/FreezeSystem";
import CameraManager from "@3/scene/managers/CameraManager";
import InputManager from "@3/scene/managers/InputManager";
import FirstPersonStrategy from "@3/scene/cameraStrategies/FirstPersonStrategy";
import type { ViewTarget } from "@3/scene/cameraStrategies/CameraStrategy";
import { setGame } from "@3/scene/Game";
import { isHeadless, nullRenderer, scheduleFrame } from "@3/scene/Headless";
import AllSetsStage from "@3/scene/stages/AllSetsStage";
import ModelStage from "@3/scene/stages/ModelStage";
import { MODELS } from "@3/scene/stages/models";
import frameProfiler from "@3/utils/FrameProfiler";
import Hud from "@3/ui/Hud";
import { HUD_STATS_INTERVAL, MAP_SIZE, MAX_FRAME_DELTA, MAX_PIXEL_RATIO } from "@3/config";

/** localStorage key remembering the model played last. */
const LAST_MODEL_KEY = "tankgame3.model";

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
    private _assemblies!: Assemblies;

    /** One stage per model under assets/models/, in cycle order; each keeps its own loaded copy. */
    private readonly _stages: (ModelStage | AllSetsStage)[] = [...MODELS.map((info) => new ModelStage(info)), new AllSetsStage()];
    private _stageIndex = 0;
    private readonly _sections = new SectionView();

    private _renderer!: WebGLRenderer;
    private _cameraManager!: CameraManager;
    private _stats!: Stats;
    private _hud!: Hud;

    private _systems: System[] = [];
    private _playerSystem!: PlayerSystem;

    private readonly _view: ViewTarget = { position: new Vector3(), yaw: 0, pitch: 0 };
    private _pausedByVisibility = false;
    /** Ignore reset and model switches while a model is still loading. */
    private _building = false;
    /** Seconds until the HUD counters are read and drawn again. */
    private _statsDue = 0;
    private _lastQueued = -1;

    private constructor() {
        window.addEventListener("resize", this.resize);
        document.addEventListener("visibilitychange", this.handleVisibilityChange);
        if (this._stages.length === 0) throw new Error("No models found under src3/assets/models/<id>/");
        this._stageIndex = this.initialStageIndex();
        this._input.onKeyDown("KeyR", this.rebuildStage);
        this._input.onKeyDown("BracketLeft", () => void this.switchStage(-1));
        this._input.onKeyDown("BracketRight", () => void this.switchStage(1));
        this._input.onKeyDown("KeyP", this.toggleProfiler);
        this._input.onKeyDown("KeyV", this.toggleSections);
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
        this._assemblies = new Assemblies(this._physics);
        this._assemblies.attach(this._ecs);

        this._stats = new Stats();
        this._stats.showPanel(0);
        document.body.appendChild(this._stats.dom);

        this._hud = new Hud();
        this._hud.setSets(this._stages.map((stage, index) => stage instanceof AllSetsStage
            ? { title: "Spawn all sets", showcase: true }
            : { title: stage.title, thumbnailUrl: stage.thumbnailUrl, theme: MODELS[index].theme }), (index) => void this.pickStage(index));
        this.setupEnvironment();

        // Look over the map from above until the player is spawned
        this._view.position.set(-MAP_SIZE / 3, -MAP_SIZE / 3, START_HEIGHT);
        this._view.yaw = Math.PI / 4;
        this._view.pitch = START_PITCH;
        this._cameraManager = new CameraManager(new FirstPersonStrategy(this._renderer, this._view));

        setGame({
            ecs: this._ecs,
            physics: this._physics,
            assemblies: this._assemblies,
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

        this._renderer = new WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
        this._renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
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
        const size = MAP_SIZE;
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
        LightSource.onRemove = releaseLight;
        Disposable.onRemove = ({ dispose }) => dispose();
        // Something drawn by a batch has to give its slot back, or the batch would keep drawing
        // geometry whose entity is long gone
        Batched.onRemove = ({ handle }) => staticBatcher.remove(handle);
    }

    /**
     * The order the frame runs in, and why:
     * 1. assembly      ends the collision grace of pieces that were split off a while ago
     * 2. player        reads input and sets the velocity the simulation is about to use
     * 3. motion        flies projectiles, which may destroy things
     * 4. physics       steps the simulation and writes where everything ended up
     * 4b. impact     breaks sets that were dropped hard (reads the speed the step just lost)
     * 5. freeze        pins assemblies that have come to rest, and looses what was disturbed
     * 6. lifetime      fades and removes temporary effects
     * 7. particles     animates what's left of them
     * 8. break         releases queued bricks, splits what they leave behind, applies queued pushes
     * 9. batch         writes the matrix of every brick of every assembly that moved this frame
     *
     * Freezing reads the velocities the step just produced. Batching goes last, after everything
     * that moves a brick has run, so the batch reflects the current frame.
     */
    private buildPipeline(): void {
        this._playerSystem = new PlayerSystem();
        this._systems = [
            new AssemblySystem(),
            this._playerSystem,
            new MotionSystem(),
            new PhysicsSystem(),
            new ImpactSystem(),
            new FreezeSystem(),
            new LifetimeSystem(),
            new ParticleSystem(),
            new BreakSystem(),
            new TreadSystem(),
            new BatchSystem(),
        ];
    }

    // ---- Accessors -----------------------------------------------------------------------

    public get stage(): ModelStage | AllSetsStage {
        return this._stages[this._stageIndex];
    }

    /** Every stage there is: one per model, then All sets last. */
    public get stageCount(): number {
        return this._stages.length;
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
            since = frameProfiler.mark("flush", since);
            // After the flush, so it paints what is really there; a no-op while the view is off
            this._sections.update();
            frameProfiler.mark("sections", since);
        }

        // After the systems, so the camera shows where the player is now and not a frame ago
        const view = this._playerSystem.view;
        if (view) {
            this._view.position.copy(view.position);
            this._view.yaw = view.yaw;
            this._view.pitch = view.pitch;
        }
        this._cameraManager.update(deltaT, this._clock.elapsedTime, this._view);

        // Show how many mounted bricks are still waiting to detach.
        const queued = queuedBrickCount();
        if (queued !== this._lastQueued) {
            this._lastQueued = queued;
            this._hud.setTitle(queued > 0 ? `${this.stage.title} · releasing ${queued}` : this.stage.title);
        }
        this._hud.setWeapon(this._playerSystem.weaponName);
        this._hud.setModes([this._playerSystem.noclip ? "NOCLIP" : "", this._sections.on ? "SECTION VIEW" : ""]
            .filter(Boolean).join(" · "));

        // Which cells of settled bricks are drawn, and in what detail: judged here, against the camera as it now is
        const beforeLod = performance.now();
        staticBatcher.update(this._cameraManager.camera);
        frameProfiler.mark("lod", beforeLod);

        const beforeRender = performance.now();
        this._renderer.render(this._scene, this._cameraManager.camera);
        // What three spends on the CPU getting the frame to the driver — the per-instance culling
        // every batch does, the sorting transparent pages and effects need, and the draw
        // submission. Not what the GPU then spends.
        frameProfiler.mark("render", beforeRender);
        frameProfiler.end();

        // A few times a second is plenty for a counter to be read by eye, and the body count is a
        // call into WebAssembly. Read after rendering: they describe the frame just drawn.
        this._statsDue -= deltaT;
        if (this._statsDue <= 0) {
            this._statsDue = HUD_STATS_INTERVAL;
            const drawn = this._renderer.info.render;
            this._hud.setRenderStats(drawn.calls, drawn.triangles, this._physics.bodyCount);
            this._hud.setProfile(frameProfiler.summary);
        }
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
        this._building = true;
        this._hud.setCurrentSet(this._stageIndex);
        this._hud.flash(`Loading ${this.stage.name}…`, 60_000);
        try {
            await this.stage.prepare();
        } finally {
            this._building = false;
        }
        this._hud.flash(this.stage.name, 1200);
        this._hud.setTitle(this.stage.title);
        document.title = `${this.stage.title} · TankGame`;
        this._lastQueued = -1;
        this.stage.build();

        const { x, y, yaw } = this.stage.playerStart;
        spawnPlayer(new Vector3(x, y, 0), yaw);
    }

    /** `?model=<id>` if it names a model, else the one played last time, else the first. */
    private initialStageIndex(): number {
        const known = (id: string | null | undefined): number =>
            id ? this._stages.findIndex((stage) => stage.id === id) : -1;
        let index = known(new URLSearchParams(window.location.search).get("model"));
        if (index < 0) {
            try {
                index = known(window.localStorage.getItem(LAST_MODEL_KEY));
            } catch {
                // Storage can be blocked; the first model is a fine answer
            }
        }
        return Math.max(index, 0);
    }

    /** [ and ]: the previous or next model, built from scratch the way R rebuilds the current one. */
    private async switchStage(step: number): Promise<void> {
        if (this._stages.length < 2) return;
        const count = this._stages.length;
        await this.pickStage((this._stageIndex + step + count) % count);
    }

    /** A set picked from the list on the left (or by [ ]): built from scratch, as R does. */
    private async pickStage(index: number): Promise<void> {
        if (this._building) return;
        this.selectStage(index);
        await this.resetStage();
    }

    /** Makes a model the current one, remembers it for the next visit. */
    public selectStage(index: number): void {
        this._stageIndex = index;
        // The showcase is heavy: a reload should come back to a set, not rebuild all of them
        if (this.stage instanceof AllSetsStage) return;
        try {
            window.localStorage.setItem(LAST_MODEL_KEY, this.stage.id);
        } catch {
            // Remembering is a convenience only
        }
    }

    private rebuildStage = (): void => {
        void this.resetStage();
    };

    /** Resolves once the rebuilt model is standing again. */
    public async resetStage(): Promise<void> {
        if (this._building) return;

        // A showcase still filling must stop before the ECS is cleared under it
        for (const stage of this._stages) if (stage instanceof AllSetsStage) stage.cancel();
        for (const system of this._systems) system.reset?.();
        this._sections.reset();
        // The lights stay; the player is rebuilt along with the rest so it returns to its start
        this._ecs.clear((entity) =>
            this._ecs.has(entity, Persistent) && !this._ecs.has(entity, PlayerControl));
        await this.buildStage();
    }

    /** V: draws every section in a colour of its own (see render/SectionView). */
    private toggleSections = (): void => {
        const on = this._sections.toggle();
        this._hud.flash(on ? "Section view on" : "Section view off", 1200);
    };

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
