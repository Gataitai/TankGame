/**
 * Minimal DOM overlay: the crosshair, the stage title, the weapon you're holding, short
 * notifications and the "click to look around" prompt shown while the mouse isn't captured.
 */
class Hud {
    private readonly _root = document.createElement("div");
    private readonly _crosshair = document.createElement("div");
    private readonly _title = document.createElement("div");
    private readonly _weapon = document.createElement("div");
    private readonly _modes = document.createElement("div");
    private readonly _hint = document.createElement("div");
    private readonly _toast = document.createElement("div");
    private readonly _stats = document.createElement("div");
    private readonly _profile = document.createElement("div");
    private _toastTimer?: number;

    constructor() {
        this._root.className = "hud";
        this._crosshair.className = "hud-crosshair";
        this._title.className = "hud-title";
        this._weapon.className = "hud-weapon";
        this._modes.className = "hud-modes";
        this._hint.className = "hud-hint";
        this._toast.className = "hud-toast";
        this._stats.className = "hud-stats";
        this._profile.className = "hud-profile";
        this._hint.textContent = "Click to look around — WASD move · Shift run · Space jump · "
            + "Mouse shoot · 1/2 or scroll switch weapon · hold right mouse to grab (scroll then pushes/pulls) · N noclip · V section colours · R reset · [ ] model · P profiler · C copy profile";
        this._root.append(
            this._crosshair, this._title, this._weapon, this._modes, this._hint, this._toast,
            this._stats, this._profile,
        );
        document.body.appendChild(this._root);
    }

    /**
     * The renderer's own counters, under the FPS graph.
     *
     * Draw calls are the number worth watching: a scene can be trivial by triangle count and still
     * crawl, because every separate object costs the driver a bind and a draw whatever is in it.
     */
    public setRenderStats(calls: number, triangles: number, bodies: number): void {
        const text = `${calls} draws · ${(triangles / 1000).toFixed(0)}k tris · ${bodies} bodies`;
        if (this._stats.textContent !== text) this._stats.textContent = text;
    }

    /**
     * Where the worst recent frame went, under the render counters. Blank unless the profiler is
     * on (P) — see utils/FrameProfiler.
     */
    public setProfile(text: string): void {
        if (this._profile.textContent !== text) this._profile.textContent = text;
    }

    /** Text in the top right corner, e.g. the stage's name. */
    public setTitle(text: string): void {
        if (this._title.textContent !== text) this._title.textContent = text;
    }

    /** The weapon currently in hand, shown in the bottom right corner. */
    public setWeapon(text: string): void {
        if (this._weapon.textContent !== text) this._weapon.textContent = text;
    }

    /** Active toggles (noclip, section view), shown above the weapon in the bottom right; blank when none. */
    public setModes(text: string): void {
        if (this._modes.textContent !== text) this._modes.textContent = text;
    }

    /** Shows the controls (and hides the crosshair) while the mouse isn't captured. */
    public setPlaying(playing: boolean): void {
        this._root.classList.toggle("playing", playing);
    }

    /** Shows a short notification in the middle of the screen. */
    public flash(text: string, durationMs = 1000): void {
        this._toast.textContent = text;
        this._toast.classList.add("visible");
        window.clearTimeout(this._toastTimer);
        this._toastTimer = window.setTimeout(() => this._toast.classList.remove("visible"), durationMs);
    }
}

export default Hud;
