import { THEMES } from "@3/scene/stages/models";

/**
 * Minimal DOM overlay: the crosshair, the stage title, the weapon you're holding, short
 * notifications, and — while the mouse isn't captured — the "click to look around" prompt and the
 * list of sets down the left side.
 *
 * The set list is the one part of the HUD that takes clicks. It is only shown while the mouse is
 * free: once the pointer is locked there is no cursor to click it with, and it would sit over the
 * view for nothing.
 */
/** One row of the set list. `theme` files it under a heading; `showcase` makes it the button at the top instead (All sets). */
export type SetEntry = { title: string; thumbnailUrl?: string; theme?: string; showcase?: boolean };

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
    private readonly _sets = document.createElement("div");
    private _setItems: HTMLButtonElement[] = [];
    /** The theme group each set sits in (by index; undefined for the top button), to open it when its set becomes current. */
    private _setGroups: (HTMLElement | undefined)[] = [];
    private _toastTimer?: number;
    private _cue: "pickup" | "interact" | null = null;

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
        this._sets.className = "hud-sets";
        this._hint.textContent = "Click to look around — WASD move · Shift run · Space jump · "
            + "Mouse shoot (gravity gun: hold to carry a whole set, scroll then pushes/pulls) · 1/2/3 or scroll switch weapon · "
            + "hold right mouse for the orange hand beam: works only the part you point at, carries small pieces (gears, axles and sprockets spin: move the mouse left/right to reverse) · N noclip · V section colours · R reset · [ ] or the list on the left: model · P profiler · C copy profile";
        this._root.append(
            this._crosshair, this._title, this._weapon, this._modes, this._hint, this._toast,
            this._stats, this._profile, this._sets,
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

    /**
     * Fills the set list: the `showcase` entry (if any) as a button at the top, then the other sets
     * under a collapsible heading per theme, headings in THEMES order, each with its set count and the
     * sets in the order given. A click calls `onPick` with the set's index in `sets`; the game decides
     * what that means (World rebuilds the stage). A set with a `thumbnailUrl` shows its picture beside
     * the title; the image is lazy, so a long list loads only what has been scrolled to. A set whose
     * theme is not one of THEMES is listed under Misc.
     */
    public setSets(sets: readonly SetEntry[], onPick: (index: number) => void): void {
        const heading = document.createElement("div");
        heading.className = "hud-sets-heading";
        heading.textContent = `Sets (${sets.filter((set) => !set.showcase).length})`;
        const list = document.createElement("div");
        list.className = "hud-sets-list";

        const makeButton = ({ title, thumbnailUrl, showcase }: SetEntry, index: number): HTMLButtonElement => {
            const item = document.createElement("button");
            item.type = "button";
            item.className = showcase ? "hud-set hud-set-showcase" : "hud-set";
            if (!showcase) {
                const picture = document.createElement("span");
                picture.className = "hud-set-picture";
                if (thumbnailUrl) {
                    const image = document.createElement("img");
                    image.src = thumbnailUrl;
                    image.alt = "";
                    image.loading = "lazy";
                    image.decoding = "async";
                    image.draggable = false;
                    picture.append(image);
                }
                item.append(picture);
            }
            const label = document.createElement("span");
            label.className = "hud-set-title";
            label.textContent = title;
            item.append(label);
            item.title = title;
            item.addEventListener("click", (event) => {
                // Not a click on the game: the canvas would take it as "start playing" and lock the pointer
                event.stopPropagation();
                // A focused button is clicked again by Space, which is also jump
                item.blur();
                onPick(index);
            });
            return item;
        };

        this._setItems = sets.map(makeButton);
        this._setGroups = sets.map(() => undefined);

        const top = sets.flatMap((set, index) => (set.showcase ? [this._setItems[index]] : []));
        const byTheme = new Map<string, number[]>(THEMES.map((theme) => [theme, []]));
        sets.forEach((set, index) => {
            if (set.showcase) return;
            const theme = byTheme.has(set.theme ?? "") ? set.theme! : "Misc";
            byTheme.get(theme)!.push(index);
        });

        const groups: HTMLElement[] = [];
        for (const [theme, indices] of byTheme) {
            if (indices.length === 0) continue;
            const group = document.createElement("div");
            group.className = "hud-group collapsed";
            const title = document.createElement("button");
            title.type = "button";
            title.className = "hud-group-title";
            title.setAttribute("aria-expanded", "false");
            const name = document.createElement("span");
            name.textContent = theme;
            const count = document.createElement("span");
            count.className = "hud-group-count";
            count.textContent = String(indices.length);
            title.append(name, count);
            title.addEventListener("click", (event) => {
                event.stopPropagation();
                title.blur();
                this.toggleGroup(group);
            });
            const items = document.createElement("div");
            items.className = "hud-group-items";
            for (const index of indices) {
                items.append(this._setItems[index]);
                this._setGroups[index] = group;
            }
            group.append(title, items);
            groups.push(group);
        }
        list.append(...top, ...groups);
        this._sets.replaceChildren(heading, list);
    }

    private toggleGroup(group: HTMLElement, open = group.classList.contains("collapsed")): void {
        group.classList.toggle("collapsed", !open);
        group.querySelector(".hud-group-title")?.setAttribute("aria-expanded", String(open));
    }

    /** Marks the set being played in the list, opens its theme group if it was folded, and scrolls it into view. */
    public setCurrentSet(index: number): void {
        this._setItems.forEach((item, i) => item.classList.toggle("current", i === index));
        const group = this._setGroups[index];
        if (group) this.toggleGroup(group, true);
        this._setItems[index]?.scrollIntoView({ block: "nearest" });
    }

    /**
     * What the crosshair is on, as a style: "pickup" (a ring: the gravity gun or the hand can take it) or
     * "interact" (brackets: the hand can work a movable part), null for nothing. A class is only touched
     * when the cue changes, so calling it every frame costs a string compare.
     */
    public setCue(cue: "pickup" | "interact" | null): void {
        if (cue === this._cue) return;
        this._cue = cue;
        this._crosshair.classList.toggle("pickup", cue === "pickup");
        this._crosshair.classList.toggle("interact", cue === "interact");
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
