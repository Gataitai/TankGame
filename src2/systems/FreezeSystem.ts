import { Vector3 } from "three";
import type System from "@2/ecs/System";
import { PhysicsBody, Transform } from "@2/components/Spatial";
import { Debris, Moving, PlayerControl } from "@2/components/Gameplay";
import type { EntityId } from "@2/ecs/Ecs";
import type { Removal } from "@2/physics/PhysicsWorld";
import type { Rigid } from "@2/physics/Rigid";
import { game } from "@2/scene/Game";
import {
    DISTURB_ABOVE,
    DISTURB_MARGIN,
    FREEZE_DWELL,
    FREEZE_PROBE_CLEARANCE,
    FREEZE_SPEED,
    FREEZE_SPIN,
    FREEZE_WANDER,
    FREEZE_WANDER_DWELL,
    PLAYER_KICK_KNEE,
    PLAYER_RADIUS,
} from "@2/config";

/**
 * Freezes rubble solid the moment it has come to rest, and knocks it loose the moment anything
 * disturbs it.
 *
 * This is the whole answer to the question "why doesn't the pile jitter": a piece at rest is not a
 * slow body, it is a *fixed* one — the same thing the ground is. The solver cannot move it, so a
 * settled pile cannot vibrate, creep, or pass a chain of corrections around, whatever lands on it
 * and however deep it is stacked. Sleeping could never promise that, because a sleeping body is
 * still dynamic: still in the contact graph, woken by any neighbour that brushes it, and nudged by
 * every correction the solver makes around it. Rest built on sleep was a truce; rest built on
 * freezing is a fact.
 *
 * It also makes a pile cheap in the same stroke — a fixed body is a broad-phase entry and nothing
 * more — and it is what lets a pile *support* things honestly: later pieces land on frozen ones
 * exactly as they land on the floor, so heaps stack up piece by solid piece, from the bottom.
 *
 * The life of a piece, in this system's terms:
 *
 * - *Flying.* A dynamic body like any other. It earns freezing by being still (slow and barely
 *   spinning for FREEZE_DWELL), or — for a piece wedged between dynamic neighbours whose speed
 *   never settles — by going nowhere (inside a small circle for FREEZE_WANDER_DWELL).
 * - *Proof of footing.* Before it may freeze, a short ray looks straight down through its own
 *   shape: only footing that cannot move — scenery, a brick, a frozen piece — will do. This is
 *   what makes freezing in mid-air impossible, and what keeps a piece riding a crate dynamic (a
 *   crate can be shoved out from under it; such a piece is left to Rapier's own island sleeping,
 *   which is sound for the handful of bodies involved).
 * - *Frozen.* Pinned exactly where it stopped, velocities zeroed. Costs nothing per frame: it
 *   leaves the Moving set the other per-frame systems walk, and is filed in a grid of columns
 *   that is only looked up around something that happened — a disturbance, or the player.
 * - *Knocked loose.* Four things disturb a frozen piece: a removal disturbance (the body it was
 *   resting on left the world — a brick broken, the bottom of the pile aged out); a departure
 *   disturbance (the frozen piece it was resting on was knocked away and has actually left); the
 *   player wading through it; or a blast or shot, which unfreezes the body directly in the physics
 *   layer — noticed here by the body and the component disagreeing. A loosed piece starts from
 *   perfect stillness, falls or flies as the disturbance dictates, and earns its rest again the
 *   same way it did the first time.
 *
 * Disturbances deliberately travel one layer at a time: knocking out the bottom of a tower wakes
 * the layer that rested on it, and the layers above only hear about it once that layer actually
 * falls away. A pile slumps floor by floor, which is both the honest physics and the cheap
 * bookkeeping — no graph of who rests on whom is kept anywhere.
 */
class FreezeSystem implements System {
    public readonly name = "freeze";

    /** Disturbances being acted on this frame. */
    private _active: Removal[] = [];
    /** Disturbances found during this frame's pass, to act on next frame. */
    private _pending: Removal[] = [];

    private readonly _playerAt = new Vector3();
    private _playerNear = false;

    /**
     * Every frozen piece, filed by the column of ground it lies over.
     *
     * A frozen piece only ever needs looking at when something happens near it — a disturbance, or
     * the player wading in — so instead of walking the whole pile every frame to ask each piece
     * "is it near you?", the question is turned round: look up the few columns around the thing
     * that happened. Columns rather than cubes because every disturbance reaches further up than
     * down, and a pile is never tall enough for that to matter. A frozen piece cannot move, so it
     * stays in the column it was filed under until it is knocked loose or dies; dead ones are
     * dropped lazily, the next time their column is read.
     */
    private readonly _frozen = new Map<number, Set<EntityId>>();
    /** The biggest piece ever filed, so a lookup reaches far enough to find its middle. */
    private _largestBound = 0;

    /** Scratch lists, so a frame with nothing to do allocates nothing. */
    private readonly _woken: EntityId[] = [];
    private readonly _found: EntityId[] = [];

    public update(deltaT: number): void {
        const { ecs, physics } = game();

        // This frame's disturbances: every body removed since last frame, plus the departures
        // noticed during last frame's pass
        const active = this._active;
        active.length = 0;
        for (const removal of physics.drainRemovals()) active.push(removal);
        for (const departure of this._pending) active.push(departure);
        this._pending.length = 0;

        this.readPlayer();

        // ---- Frozen pieces something has happened to -----------------------------------------
        const woken = this._woken;
        woken.length = 0;

        // Shoved by a shot or a blast, in the physics layer (see PhysicsWorld.push and explode)
        for (const rigid of physics.drainLoosened()) {
            if (rigid.entity !== undefined) woken.push(rigid.entity);
        }

        // The body under a piece left the world, or the piece under it was knocked away
        for (const spot of active) {
            const reach = spot.reach + DISTURB_MARGIN + this._largestBound;
            for (const entity of this.frozenAround(spot.x, spot.y, reach)) {
                const position = ecs.get(entity, Transform)?.position;
                const body = ecs.get(entity, PhysicsBody)?.body;
                if (position && body && this.nearSpot(spot, position, body.boundRadius)) woken.push(entity);
            }
        }

        // The player wading into a pile
        if (this._playerNear) {
            const reach = PLAYER_RADIUS + this._largestBound;
            for (const entity of this.frozenAround(this._playerAt.x, this._playerAt.y, reach)) {
                const position = ecs.get(entity, Transform)?.position;
                const body = ecs.get(entity, PhysicsBody)?.body;
                if (position && body && this.inPlayerReach(position, body.boundRadius)) woken.push(entity);
            }
        }

        for (const entity of woken) this.wake(entity);

        // ---- Pieces that are moving ------------------------------------------------------------
        const wanderSq = FREEZE_WANDER * FREEZE_WANDER;
        // How much rubble is actually being simulated, which is what decides how hard the solver
        // works (see PhysicsWorld.reportLooseDebris). Counted here because this is the one place
        // that already walks every loose piece.
        let loose = 0;
        // ...and how much of it is awake, which is what says whether any rubble can be moving at
        // all (see ColliderStreamSystem)
        let awake = 0;

        ecs.each(Moving, (entity) => {
            const debris = ecs.get(entity, Debris);
            // Frozen and only here to shrink away: nothing for this system to do
            if (!debris || debris.frozen) return;
            const body = ecs.get(entity, PhysicsBody)?.body;
            const transform = ecs.get(entity, Transform);
            if (!body || !transform) return;
            const { position } = transform;

            loose++;
            if (!body.isSleeping) awake++;

            // Going somewhere? The Transform is the blended render position, but neither circle is
            // a measurement that needs the exact one — and it is already in hand, where the body's
            // would be another trip into WebAssembly.
            if (position.distanceToSquared(debris.anchor) > wanderSq) {
                // A piece knocked loose has now actually left its resting spot, so whatever was
                // stacked on it there has lost its support: tell it next frame. Only now — a
                // loosed piece that never moves never disturbs anything.
                if (debris.departWatch) {
                    debris.departWatch = false;
                    this._pending.push({
                        x: debris.anchor.x,
                        y: debris.anchor.y,
                        z: debris.anchor.z,
                        reach: body.boundRadius,
                    });
                }
                debris.anchor.copy(position);
                debris.wander = 0;
            } else {
                debris.wander += deltaT;
            }

            // Still?
            if (body.isNearlyStill(FREEZE_SPEED, FREEZE_SPIN)) {
                debris.still += deltaT;
            } else {
                debris.still = 0;
            }

            const byStillness = debris.still >= FREEZE_DWELL;
            const byWander = debris.wander >= FREEZE_WANDER_DWELL;
            if (!byStillness && !byWander) return;

            // A piece the player is touching is not allowed to rest: frozen it would only be
            // knocked loose again next frame, and dynamic it is honestly shoved around by the
            // ball. It freezes the moment the player steps away.
            if (this.inPlayerReach(position, body.boundRadius)) {
                debris.still = 0;
                debris.wander = 0;
                return;
            }

            // Rest is earned — but granted only on proof of footing
            const support = physics.supportOf(body, body.boundRadius + FREEZE_PROBE_CLEARANCE);
            if (support === "moving") {
                // Resting on a crate that could be shoved out from under it: never frozen. Both
                // clocks start over, so the probe costs a ray per dwell, not per frame, and the
                // piece is left to Rapier's own island sleeping.
                debris.still = 0;
                debris.wander = 0;
                return;
            }
            if (support === "nothing" && !byWander) {
                // The ray found no footing — a piece perched on neighbours' corners can miss. Not
                // proof enough for stillness alone; but the wander clock keeps running, and a
                // piece that stays in its circle the full dwell is provably resting *somehow*
                // (nothing in free fall can), so byWander is allowed to overrule a blind ray.
                debris.still = 0;
                return;
            }

            // It keeps its Moving tag for now: BatchSystem still owes it one last matrix write,
            // and takes the tag off once that is done
            this.freeze(entity, debris, body, transform);
        });

        physics.reportLooseDebris(loose, awake);
    }

    /** Pins a piece where it stopped. See Rigid.freeze for what this means and why it is safe. */
    private freeze(entity: EntityId, debris: Debris, body: Rigid, transform: Transform): void {
        // Through the physics world rather than body.freeze(): it also sheds the contacts the
        // piece made while it was moving, which would otherwise be walked every step forever
        game().physics.freeze(body);
        // Snap the drawn pose to the exact resting one: the Transform holds a blend that can trail
        // the body by a step, and this is the pose everything will see for as long as it lies here
        body.position(transform.position);
        body.quaternion(transform.quaternion);

        debris.frozen = true;
        debris.departWatch = false;
        debris.still = 0;
        debris.wander = 0;
        debris.anchor.copy(transform.position);

        this.file(entity, transform.position, body.boundRadius);
    }

    /**
     * Knocks a frozen piece loose: dynamic, awake, perfectly still, watched for actual departure.
     * The anchor is left on the resting spot — it is what departure is measured against.
     */
    private wake(entity: EntityId): void {
        const { ecs } = game();
        const debris = ecs.get(entity, Debris);
        const body = ecs.get(entity, PhysicsBody)?.body;
        if (!debris || !body || !debris.frozen || ecs.isDoomed(entity)) return;

        // Already dynamic when a shot or blast did it; unfreeze() is a no-op then
        body.unfreeze();
        debris.frozen = false;
        debris.departWatch = true;
        debris.still = 0;
        debris.wander = 0;

        this._frozen.get(columnKey(debris.anchor.x, debris.anchor.y))?.delete(entity);
        // Safe here: the Moving walk has not started yet this frame
        if (!ecs.has(entity, Moving)) ecs.add(entity, Moving, true);
    }

    /** Files a frozen piece under the column it lies over. */
    private file(entity: EntityId, position: Vector3, bound: number): void {
        const key = columnKey(position.x, position.y);
        let column = this._frozen.get(key);
        if (!column) {
            column = new Set();
            this._frozen.set(key, column);
        }
        column.add(entity);
        if (bound > this._largestBound) this._largestBound = bound;
    }

    /**
     * The frozen pieces filed in the columns within `reach` of a spot, as a scratch list. Pieces
     * that have died since they were filed are dropped from their column on the way.
     */
    private frozenAround(x: number, y: number, reach: number): EntityId[] {
        const { ecs } = game();
        const found = this._found;
        found.length = 0;

        const x0 = Math.floor((x - reach) / COLUMN_SIZE);
        const x1 = Math.floor((x + reach) / COLUMN_SIZE);
        const y0 = Math.floor((y - reach) / COLUMN_SIZE);
        const y1 = Math.floor((y + reach) / COLUMN_SIZE);
        for (let cx = x0; cx <= x1; cx++) {
            for (let cy = y0; cy <= y1; cy++) {
                const column = this._frozen.get(cellKey(cx, cy));
                if (!column) continue;
                for (const entity of column) {
                    if (ecs.isAlive(entity) && !ecs.isDoomed(entity)) found.push(entity);
                    else column.delete(entity);
                }
            }
        }
        return found;
    }

    /**
     * Whether a spot where a body vanished (or a frozen support fell away) reaches this piece.
     *
     * The reach combines both bodies' sizes, stretched further upwards than sideways: what a
     * disturbance has to find is the rubble that was *resting on* the vanished thing.
     */
    private nearSpot(spot: Removal, position: Vector3, bound: number): boolean {
        const reach = spot.reach + bound + DISTURB_MARGIN;
        const dz = position.z - spot.z;
        if (dz < -reach || dz > reach + DISTURB_ABOVE) return false;
        const dx = position.x - spot.x;
        const dy = position.y - spot.y;
        return dx * dx + dy * dy <= reach * reach;
    }

    /**
     * Whether the player's ball is touching (or about to touch) this piece, at a height where
     * touching means kicking.
     *
     * Only pieces at knee height or above count — the layer lying flat underfoot is a step, not
     * an obstacle, and unfreezing it would make every pile quicksand. Deliberately not gated on
     * the player's speed: a player pushing into a pile is stopped by it in the very step the
     * contact forms, so a speed test would read exactly the player it is for as standing still.
     * Reach without push is harmless — a loosed piece nobody actually shoves goes nowhere and
     * refreezes the moment the player steps away.
     */
    private inPlayerReach(position: Vector3, bound: number): boolean {
        if (!this._playerNear) return false;
        if (position.z - this._playerAt.z < -PLAYER_KICK_KNEE) return false;
        const range = PLAYER_RADIUS + bound;
        return position.distanceToSquared(this._playerAt) <= range * range;
    }

    /** Finds the player once per frame. */
    private readPlayer(): void {
        const { ecs } = game();
        this._playerNear = false;

        ecs.each(PlayerControl, (entity) => {
            const position = ecs.get(entity, Transform)?.position;
            if (!position) return;
            this._playerAt.copy(position);
            this._playerNear = true;
        });
    }

    /** Forgets stale disturbances with the stage they happened on. */
    public reset(): void {
        this._active.length = 0;
        this._pending.length = 0;
        this._playerNear = false;
        this._frozen.clear();
        this._largestBound = 0;
    }
}

/**
 * Width of a column of the frozen-piece grid, in tiles. Comfortably wider than any piece, so a
 * lookup is a handful of columns, and narrow enough that a column holds a few dozen pieces rather
 * than the whole pile.
 */
const COLUMN_SIZE = 1;

function cellKey(cx: number, cy: number): number {
    // Unique for any column within 32k tiles of the origin, which is far past any map
    return (cx + 32768) * 65536 + (cy + 32768);
}

function columnKey(x: number, y: number): number {
    return cellKey(Math.floor(x / COLUMN_SIZE), Math.floor(y / COLUMN_SIZE));
}

export default FreezeSystem;
