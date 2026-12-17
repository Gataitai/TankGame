/**
 * Finds out where a bad frame actually went.
 *
 * Averages are useless for the question this exists to answer. A rocket going off costs a handful
 * of frames out of a hundred, so whatever it did is divided away by the ninety-odd quiet frames
 * around it — and the number on screen barely twitches while the game visibly hitches. What matters
 * is the *worst* frame, and what it spent its time on.
 *
 * So each frame's parts are timed, and the most expensive frame of the last few seconds is kept and
 * displayed, broken down. Fire a rocket, read the line, and the guessing is over. The window then
 * expires, so the readout follows what the game is doing now rather than the worst thing that ever
 * happened.
 *
 * The timing itself is a dozen performance.now() calls a frame, which is nothing next to what it
 * measures — but it is only paid while the profiler is on. Off, every call here returns immediately.
 */

import { PROFILE_LOG_MS } from "@3/config";

/** How long the worst frame stays on screen before the window starts again. */
const WINDOW_MS = 4000;

/** Parts quicker than this are rolled into the total rather than listed, to keep the line short. */
const INTERESTING_MS = 0.3;

type Part = { name: string; ms: number };

/** What a benchmark run adds up to. See FrameProfiler.totals. */
export type BenchTotals = {
    frames: number;
    p95Ms: number;
    worstMs: number;
    framesOverBudget: number;
    worstFrame: string;
    parts: Record<string, { total: number; mean: number; worst: number }>;
};

class FrameProfiler {
    private _enabled = false;

    /** This frame's parts, reused between frames so a profiled frame allocates nothing. */
    private readonly _parts: Part[] = [];
    private _count = 0;
    private _frameStart = 0;

    /** The worst frame of the current window, and when the window began. */
    private _worst: Part[] = [];
    private _worstTotal = -1;
    private _windowStart = 0;

    private _line = "";

    /** Running sums per part, for the bench. Untouched by the worst-frame window. */
    private readonly _totals = new Map<string, { sum: number; worst: number }>();
    private _frames = 0;
    private _sample?: number[];
    private _runWorst = 0;
    private _runWorstLine = "";

    public get enabled(): boolean {
        return this._enabled;
    }

    /** Turns timing on or off. Off, the readout is blank and nothing is measured. */
    public toggle(): boolean {
        this._enabled = !this._enabled;
        this._worst = [];
        this._worstTotal = -1;
        this._windowStart = 0;
        this._line = "";
        return this._enabled;
    }

    public begin(): void {
        if (!this._enabled) return;
        this._count = 0;
        this._frameStart = performance.now();
    }

    /**
     * Records a part of the frame. `since` is a performance.now() taken before the work, which is
     * also what the next part measures from — so a frame is timed with one call per boundary rather
     * than two per part.
     */
    public mark(name: string, since: number): number {
        if (!this._enabled) return 0;

        const now = performance.now();
        const slot = this._parts[this._count];
        if (slot) {
            slot.name = name;
            slot.ms = now - since;
        } else {
            this._parts.push({ name, ms: now - since });
        }
        this._count++;
        return now;
    }

    /** Closes the frame, and keeps it if it was the worst of the window. */
    public end(): void {
        if (!this._enabled) return;

        const total = performance.now() - this._frameStart;
        const now = performance.now();

        this._frames++;
        for (let i = 0; i < this._count; i++) {
            const part = this._parts[i];
            const tally = this._totals.get(part.name);
            if (tally) {
                tally.sum += part.ms;
                if (part.ms > tally.worst) tally.worst = part.ms;
            } else {
                this._totals.set(part.name, { sum: part.ms, worst: part.ms });
            }
        }

        if (this._sample) {
            this._sample.push(total);
            if (total > this._runWorst) {
                this._runWorst = total;
                this._runWorstLine = this.describe(total, this._parts.slice(0, this._count));
            }
        }

        // A window that has run its course starts again from this frame, whatever it cost: the
        // readout is meant to describe what the game is doing now
        // Below zero rather than zero: performance.now() is deliberately coarse, so a frame with
        // nothing in it measures exactly 0, and a window that started with one would show nothing
        // at all until something slow happened
        if (now - this._windowStart > WINDOW_MS) {
            this._windowStart = now;
            this._worstTotal = -1;
        }
        if (total <= this._worstTotal) return;

        this._worstTotal = total;
        this._worst = this._parts.slice(0, this._count).map((part) => ({ ...part }));
        this._line = this.describe(total, this._worst);
        // Also to the console, because the readout is behind a pointer lock and a line you cannot
        // select is a line you cannot send to anyone. Only for real hitches: a window's worst
        // frame climbs several times as it fills, and logging each step would bury the one that
        // matters.
        if (total >= PROFILE_LOG_MS) console.log(`[profile] ${this._line}`);
    }

    /**
     * Puts the current readout on the clipboard.
     *
     * Needs the keypress it is called from to count as a user gesture, which is why this is wired
     * to a key rather than called from the frame loop.
     */
    public async copy(): Promise<boolean> {
        if (!this._line) return false;
        try {
            await navigator.clipboard.writeText(this._line);
            return true;
        } catch {
            // Denied, or no clipboard in this context: the console copy above is the fallback
            return false;
        }
    }

    /** The worst frame of the window, as one line. Empty while the profiler is off. */
    public get summary(): string {
        return this._line;
    }

    // ---- Totals, for the bench ------------------------------------------------------------

    /**
     * Running totals per part since the last clear, which is what a benchmark wants and the
     * worst-frame line is not: one bad frame tells you what spiked, the totals tell you what the
     * change you just made actually did. Kept alongside rather than instead, because each answers
     * a question the other cannot.
     */
    public get totals(): BenchTotals {
        const parts: BenchTotals["parts"] = {};
        for (const [name, tally] of this._totals) {
            parts[name] = {
                total: +tally.sum.toFixed(1),
                mean: +(tally.sum / Math.max(1, this._frames)).toFixed(3),
                worst: +tally.worst.toFixed(2),
            };
        }
        const sample = this._sample ?? [];
        const sorted = sample.slice().sort((a, b) => a - b);
        return {
            frames: this._frames,
            parts,
            p95Ms: +(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0).toFixed(2),
            worstMs: +this._runWorst.toFixed(2),
            framesOverBudget: sample.filter((ms) => ms > 1000 / 60).length,
            worstFrame: this._runWorstLine,
        };
    }

    public clearTotals(): void {
        this._totals.clear();
        this._frames = 0;
        this._sample = [];
        this._runWorst = 0;
        this._runWorstLine = "";
    }

    public stopTotals(): void {
        this._sample = undefined;
    }

    private describe(total: number, parts: Part[]): string {
        const listed = parts
            .filter((part) => part.ms >= INTERESTING_MS)
            .sort((a, b) => b.ms - a.ms)
            .map((part) => `${part.name} ${part.ms.toFixed(1)}`);

        const fps = total > 0 ? Math.round(1000 / total) : 0;
        return `worst ${total.toFixed(1)}ms (${fps} fps) · ${listed.join(" · ") || "nothing above 0.3ms"}`;
    }
}

/** One profiler for the frame loop. */
const frameProfiler = new FrameProfiler();

export default frameProfiler;
