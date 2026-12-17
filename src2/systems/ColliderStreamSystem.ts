import { Vector3 } from "three";
import type System from "@2/ecs/System";
import { DeferredBody, Transform } from "@2/components/Spatial";
import { Debris } from "@2/components/Gameplay";
import { game } from "@2/scene/Game";
import {
    COLLIDER_RELEASE_DISTANCE,
    COLLIDER_STREAM_BUDGET_MS,
    COLLIDER_STREAM_DISTANCE,
    COLLIDER_STREAM_INTERVAL,
    COLLIDER_STREAM_STEP,
    COLLIDERS_PER_PASS,
    DEBRIS_ANCHOR_ABOVE,
    DEBRIS_ANCHOR_BELOW,
    DEBRIS_ANCHOR_CELL,
    DEBRIS_ANCHOR_SIDEWAYS,
} from "@2/config";

/**
 * Packs a cell's three integer coordinates into one number a Set can hold. The offset keeps
 * negative coordinates apart from positive ones; ±512 cells covers the ground several times over.
 */
const CELL_OFFSET = 512;
const CELL_SPAN = 1024;
const cellKey = (x: number, y: number, z: number): number =>
    ((x + CELL_OFFSET) * CELL_SPAN + (y + CELL_OFFSET)) * CELL_SPAN + (z + CELL_OFFSET);

const cellOf = (value: number): number => Math.floor(value / DEBRIS_ANCHOR_CELL);

/**
 * Gives the scenery around the player a collider, and takes it back once the player has gone.
 *
 * A loaded set is five thousand bricks, and you are only ever standing on a few of them. Having a
 * body for all of them costs a Rapier body and collider each to build while the stage loads, a
 * broad-phase entry each forever after, and a row PhysicsSystem walks every frame — all so that
 * the handful under your feet can hold you up. So the props that asked for it (`collide: false`,
 * see prefabs/props.ts) keep their shape on a DeferredBody instead, and this builds one from it
 * when you come near and frees it when you leave. You can walk onto a wing; the far side of the
 * model costs nothing.
 *
 * The player is not the only thing bricks have to be solid for. A piece of rubble is a real
 * simulated body, and it can only land on colliders that exist — so a brick shot off the top of a
 * model would fall straight through the hull below it whenever that hull was further from the
 * camera than the stream distance, which across a 27-tile set is nearly always. So rubble anchors
 * colliders too: every piece marks the grid cells it could reach (mostly downwards, because
 * falling is what a piece does), and a brick in a marked cell keeps its collider however far away
 * the player stands. A settled pile holds the plating under it solid for as long as it lies there,
 * and the colliders go when the pile does.
 *
 * None of this touches being shot at. A brick is found by its AreaCollider box whether or not it
 * happens to have a collider at the time (see physics/AreaQuery.ts), so what you can hit never
 * depends on where you are standing — which it must not, or shooting across a model would behave
 * differently from shooting across a room.
 *
 * Two thresholds rather than one, so a thing at the boundary does not have a body built and freed
 * every time you shift your weight — the same reason the levels of detail had two. The cells get
 * the same grace from the other direction: a brick is only released once its cell has been cold
 * for two passes, so a piece wobbling across a cell edge does not churn colliders.
 */
class ColliderStreamSystem implements System {
    public readonly name = "colliderStream";

    /** Where the last pass was worked out from. */
    private readonly _at = new Vector3();
    private _passed = false;
    /** Whether the last pass ran out of budget, and so has to be finished next frame. */
    private _unfinished = false;
    /** Seconds since the last pass, against COLLIDER_STREAM_INTERVAL. */
    private _since = 0;

    /** The cells rubble can reach, this pass and the one before. */
    private _hot = new Set<number>();
    private _wasHot = new Set<number>();
    /**
     * Whether the last pass ran with the two cell sets differing. Bricks whose cell had just
     * cooled were held by the grace then, so one more pass has to run to actually free them —
     * otherwise a pile that despawned would leave its colliders behind until the camera moved.
     */
    private _graceHeld = false;
    /** How many pieces of rubble the last pass saw, to tell a pile at rest from one that changed. */
    private _debrisSeen = -1;
    /** Whether `_wasHot` still holds an older set than `_hot`. See keepHotCells. */
    private _wasHotStale = false;

    public update(deltaT: number): void {
        const { ecs, physics, camera } = game();

        // Last frame's camera: it is moved after the systems run, and the set of bricks within
        // five tiles is not something a frame's worth of walking changes
        const eye = camera.camera.position;
        const cameraMoved =
            this._at.distanceToSquared(eye) >= COLLIDER_STREAM_STEP * COLLIDER_STREAM_STEP;

        // Rubble asks for passes far faster than it needs them — a piece in flight changes the
        // cells it could reach every single frame — so a pass it alone would have triggered waits
        // for the interval. Anything the camera or an unfinished pass asks for goes now. Note this
        // returns *before* markHotCells, which is itself a walk over every piece of rubble in the
        // world and the other half of what an explosion used to cost here.
        this._since += deltaT;
        const mustRun = cameraMoved || this._unfinished || !this._passed;
        if (!mustRun && this._since < COLLIDER_STREAM_INTERVAL) return;
        this._since = 0;

        // A pile at rest reaches exactly the cells it reached last time, so there is no need to
        // walk every piece of it to find that out: nothing awake and nothing born or gone means
        // the same cells. Rubble at rest used to pay for that walk on every pass regardless.
        const debrisCount = ecs.count(Debris);
        const rubbleStill =
            this._passed && physics.awakeDebris === 0 && debrisCount === this._debrisSeen;
        this._debrisSeen = debrisCount;
        const rubbleMoved = rubbleStill ? this.keepHotCells() : this.markHotCells();

        // Standing still is the common case and costs nothing: nothing can have come into range
        // if neither the camera nor any rubble has moved. A settled pile passes this too — its
        // cells come out the same every pass — so rubble only costs passes while it is in flight.
        if (this._passed && !this._unfinished && !rubbleMoved && !this._graceHeld && !cameraMoved) {
            return;
        }

        this._at.copy(eye);
        this._passed = true;
        this._unfinished = false;
        this._graceHeld = rubbleMoved;

        const build = COLLIDER_STREAM_DISTANCE * COLLIDER_STREAM_DISTANCE;
        const release = COLLIDER_RELEASE_DISTANCE * COLLIDER_RELEASE_DISTANCE;
        let budget = COLLIDERS_PER_PASS;
        const deadline = performance.now() + COLLIDER_STREAM_BUDGET_MS;
        let built = 0;

        ecs.each(DeferredBody, (entity, deferred) => {
            const transform = ecs.get(entity, Transform);
            if (!transform) return;

            const { position } = transform;
            const distance = this._at.distanceToSquared(position);
            const cell = cellKey(cellOf(position.x), cellOf(position.y), cellOf(position.z));

            if (deferred.body) {
                // Held by the camera, or by rubble — this pass or the last, so one piece
                // flickering across a cell edge cannot free and rebuild a cell's worth of bodies
                if (distance <= release || this._hot.has(cell) || this._wasHot.has(cell)) return;

                physics.remove(deferred.body);
                deferred.body = null;
                return;
            }

            if (distance > build && !this._hot.has(cell)) return;

            // Out of budget for this frame, by count or by the clock — whichever runs out first.
            // Flying into the middle of a dense model asks for hundreds of colliders at once,
            // which is a stalled frame; the rest arrive over the next few, and the flag makes sure
            // the pass runs again even if you then stand still. One is always built, so a frame
            // that is already over budget before it starts can still make progress.
            if (budget <= 0 || (built > 0 && performance.now() >= deadline)) {
                this._unfinished = true;
                return;
            }
            budget--;
            built++;

            deferred.body = physics.create(entity, {
                shape: deferred.shape,
                surface: deferred.surface,
                // The prop's own vectors, and it has never moved: this is where the file put it
                position: transform.position,
                quaternion: transform.quaternion,
            });
        });
    }

    /**
     * Marks the cells every piece of rubble could reach, and says whether the set changed.
     *
     * The reach is a box rather than a sphere, and lopsided: long below, because what a piece does
     * is fall, and the bricks beneath it need their colliders built before it arrives. Marking is a
     * few integer divisions and set inserts per piece, so even a big pile costs little — and while
     * the pile is asleep the set comes out identical, which is what lets update() skip the real
     * work.
     */
    private markHotCells(): boolean {
        const { ecs } = game();

        const next = this._wasHot;
        next.clear();

        ecs.each(Debris, (entity) => {
            const position = ecs.get(entity, Transform)?.position;
            if (!position) return;

            const x1 = cellOf(position.x + DEBRIS_ANCHOR_SIDEWAYS);
            const y1 = cellOf(position.y + DEBRIS_ANCHOR_SIDEWAYS);
            const z1 = cellOf(position.z + DEBRIS_ANCHOR_ABOVE);
            for (let x = cellOf(position.x - DEBRIS_ANCHOR_SIDEWAYS); x <= x1; x++) {
                for (let y = cellOf(position.y - DEBRIS_ANCHOR_SIDEWAYS); y <= y1; y++) {
                    for (let z = cellOf(position.z - DEBRIS_ANCHOR_BELOW); z <= z1; z++) {
                        next.add(cellKey(x, y, z));
                    }
                }
            }
        });

        let changed = next.size !== this._hot.size;
        if (!changed) {
            for (const key of next) {
                if (!this._hot.has(key)) {
                    changed = true;
                    break;
                }
            }
        }

        this._wasHot = this._hot;
        this._hot = next;
        this._wasHotStale = true;
        return changed;
    }

    /**
     * Stands in for markHotCells when no rubble has moved: the cells are the same as last pass.
     *
     * What it must still do is what an identical pass would have done to the grace set. Bricks are
     * held by this pass's cells *or* the last pass's, so the last pass's must catch up with this
     * one — or the bricks only the old set held would keep their colliders until rubble next moved.
     */
    private keepHotCells(): boolean {
        if (this._wasHotStale) {
            this._wasHot.clear();
            for (const key of this._hot) this._wasHot.add(key);
            this._wasHotStale = false;
        }
        return false;
    }

    /**
     * Forces a fresh pass for the next stage.
     *
     * The bodies themselves need no undoing: each one belongs to its entity's DeferredBody, and
     * goes when that does (see World's component cleanup).
     */
    public reset(): void {
        this._passed = false;
        this._unfinished = false;
        this._graceHeld = false;
        this._debrisSeen = -1;
        this._wasHotStale = false;
        this._since = 0;
        this._hot.clear();
        this._wasHot.clear();
    }
}

export default ColliderStreamSystem;
