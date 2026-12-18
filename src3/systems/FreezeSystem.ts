import { Box3, Vector3 } from "three";
import type System from "@3/ecs/System";
import { Transform } from "@3/components/Spatial";
import { AssemblyRef, Loose, PlayerControl, Resting } from "@3/components/Gameplay";
import type { EntityId } from "@3/ecs/Ecs";
import type { Assembly } from "@3/physics/Assemblies";
import type { Removal } from "@3/physics/PhysicsWorld";
import type { Rigid } from "@3/physics/Rigid";
import { game } from "@3/scene/Game";
import {
    DISTURB_ABOVE,
    DISTURB_MARGIN,
    DEBRIS_MAX_SPEED,
    DISTURB_STRUCTURE_BAND,
    FREEZE_STRUCTURE_BOUND,
    FREEZE_COLUMN_SIZE,
    FREEZE_DWELL,
    FREEZE_FOOTING_RETRY,
    FREEZE_SPEED,
    FREEZE_SPIN,
    FREEZE_WANDER,
    FREEZE_WANDER_DWELL,
    PLAYER_RADIUS,
    PLAYER_STEP_HEIGHT,
    WORLD_FLOOR_Z,
} from "@3/config";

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
 * - *Proof of footing.* A contact below the piece must show that it is resting on scenery or
 *   on another frozen brick. A shape can make that contact anywhere along a face or at a corner,
 *   and a piece riding on a dynamic body stays dynamic as the support moves.
 * - *Frozen.* Pinned exactly where it stopped, velocities zeroed. Costs nothing per frame: it
 *   leaves the Loose set the per-frame systems walk, and is filed in a grid of columns that is
 *   only looked up around something that happened — a disturbance, or the player.
 * - *Knocked loose.* Four things disturb a frozen piece: a removal disturbance (the body it was
 *   resting on left the world, for example a mounted brick that was released); a departure
 *   disturbance (the frozen piece it was resting on was knocked away and has actually left); the
 *   player wading through it; or a blast or shot, which unfreezes the body directly in the physics
 *   layer — reported here through PhysicsWorld.drainLoosened. A loosed piece starts from
 *   perfect stillness, falls or flies as the disturbance dictates, and earns its rest again the
 *   same way it did the first time.
 *
 * What freezes is an *assembly* (see physics/Assemblies.ts): a single loose brick, a broken-off
 * piece of the model, or the whole Falcon. They go through the same life. A structure — an assembly
 * wider than FREEZE_STRUCTURE_BOUND — differs in three ways: the player standing next to it neither
 * stops it freezing nor wakes it; it is filed by its bounding box instead of in the columns (one ship
 * would widen every column search to its whole size); and a vanished body only wakes it if the body
 * was beneath it (within DISTURB_STRUCTURE_BAND of its lowest point). A structure that is being
 * held by hand is none of this system's business.
 *
 * Disturbances deliberately travel one layer at a time: knocking out the bottom of a tower wakes
 * the layer that rested on it, and the layers above only hear about it once that layer actually
 * falls away. A pile slumps floor by floor, which is both the honest physics and the cheap
 * bookkeeping — no graph of who rests on whom is kept anywhere.
 */
class FreezeSystem implements System {
    public readonly name = "freeze";

    /** Disturbances being acted on this frame. */
    private readonly _active: Removal[] = [];
    /** Disturbances found during this frame's pass, to act on next frame. */
    private readonly _pending: Removal[] = [];
    /** Frozen pieces a shot or blast thawed in the physics layer since the last frame. */
    private readonly _thawed: Rigid[] = [];

    private readonly _playerAt = new Vector3();
    private _playerNear = false;

    /**
     * Every frozen piece, filed by the column of ground it lies over.
     *
     * A frozen piece only ever needs looking at when something happens near it, so instead of
     * walking the whole pile every frame to ask each piece "is it near you?", the question is
     * turned round: look up the few columns around the thing that happened. Columns rather than
     * cubes because every disturbance reaches further up than down, and a pile is never tall
     * enough for that to matter. A frozen piece cannot move, so it stays in the column it was
     * filed under until it is knocked loose; dead ones are dropped lazily, the next time their
     * column is read.
     */
    private readonly _columns = new Map<number, Set<EntityId>>();
    /** The biggest piece ever filed, so a lookup reaches far enough to find its middle. */
    private _largestBound = 0;
    /** Frozen structures, each with the box it froze in. Few enough to walk for every disturbance. */
    private readonly _structures = new Map<EntityId, Box3>();

    /** Scratch lists, so a frame with nothing to do allocates nothing. */
    private readonly _woken: EntityId[] = [];
    private readonly _found: EntityId[] = [];

    /** What the per-piece visitor needs from update(), which cannot hand it arguments. */
    private _deltaT = 0;
    private _loose = 0;

    public update(deltaT: number): void {
        const { physics } = game();

        this.gatherDisturbances();
        this.readPlayer();
        this.wakeDisturbed();

        // How much rubble is actually being simulated, which is what decides how hard the solver
        // works (see PhysicsWorld.reportLooseBricks). Counted by the walk over the loose pieces,
        // which is the only walk there is.
        this._deltaT = deltaT;
        this._loose = 0;
        game().ecs.each(Loose, this._settleLoose);
        physics.reportLooseBricks(this._loose);
    }

    // ---- Frozen pieces something has happened to ------------------------------------------

    /** This frame's disturbances: every body removed since last frame, plus last frame's departures. */
    private gatherDisturbances(): void {
        const active = this._active;
        active.length = 0;
        game().physics.drainRemovals(active);
        for (const departure of this._pending) active.push(departure);
        this._pending.length = 0;
    }

    /** Wakes every frozen piece a shot, a blast, a vanished support or the player has reached. */
    private wakeDisturbed(): void {
        const { ecs, physics } = game();
        const woken = this._woken;
        woken.length = 0;

        // Shoved by a shot or a blast, in the physics layer (see PhysicsWorld.push)
        const thawed = this._thawed;
        thawed.length = 0;
        physics.drainLoosened(thawed);
        for (const rigid of thawed) woken.push(rigid.entity);

        // The body under a piece left the world, or the piece under it was knocked away
        for (const spot of this._active) {
            const reach = spot.reach + DISTURB_MARGIN + this._largestBound;
            for (const entity of this.frozenAround(spot.x, spot.y, reach)) {
                const brick = ecs.get(entity, Resting);
                const body = ecs.get(entity, AssemblyRef)?.assembly.rigid;
                if (brick && body && this.nearDisturbance(spot, brick.anchor, body.boundRadius)) woken.push(entity);
            }
            for (const [entity, box] of this._structures) {
                if (this.nearStructure(spot, box)) woken.push(entity);
            }
        }

        // The player wading into a pile
        if (this._playerNear) {
            const reach = PLAYER_RADIUS + this._largestBound;
            for (const entity of this.frozenAround(this._playerAt.x, this._playerAt.y, reach)) {
                const brick = ecs.get(entity, Resting);
                const body = ecs.get(entity, AssemblyRef)?.assembly.rigid;
                // A body the player cannot move (Rigid.heavy: it is above the player in dominance) is not
                // thawed by being touched either: the contact would only cost it its rest
                if (brick && body && !body.heavy && this.inPlayerReach(brick.anchor, body.boundRadius)) woken.push(entity);
            }
        }

        for (const entity of woken) this.wake(entity);
    }

    /**
     * Knocks a frozen piece loose: dynamic, awake, perfectly still, watched for actual departure.
     * The anchor is left on the resting spot — it is what departure is measured against.
     */
    private wake(entity: EntityId): void {
        const { ecs, physics } = game();
        const brick = ecs.get(entity, Resting);
        const body = ecs.get(entity, AssemblyRef)?.assembly.rigid;
        if (!brick || !body || !brick.frozen || ecs.isDoomed(entity)) return;
        // Just put down by the gravity gun or the hand (freezeInPlace): the pieces it moved were taken out and put
        // back, which reports removals right on top of the assembly. That must not thaw what is
        // being frozen where it was placed, least of all in mid-air.
        if (brick.forceFreeze) {
            brick.forceFreeze = false;
            return;
        }

        // Already dynamic when a shot or blast did it; unfreeze is a no-op then. A held body is
        // left as it is: whoever holds it is in charge of whether it moves.
        if (!body.held) physics.unfreeze(body);
        brick.frozen = false;
        brick.departWatch = true;
        brick.still = 0;
        brick.wander = 0;
        brick.retry = 0;
        brick.forceFreeze = false;

        this._columns.get(columnKey(brick.anchor.x, brick.anchor.y))?.delete(entity);
        this._structures.delete(entity);
        // Safe here: the walk over Loose has not started yet this frame
        if (!ecs.has(entity, Loose)) ecs.add(entity, Loose, true);
    }

    // ---- Pieces that are moving ---------------------------------------------------------------

    /** Visits one loose piece: watches where it goes, and freezes it once it has earned rest. */
    private readonly _settleLoose = (entity: EntityId): void => {
        const { ecs } = game();
        const brick = ecs.get(entity, Resting);
        // Frozen this frame and only here for BatchSystem's last matrix write
        if (!brick) return;
        if (brick.frozen) {
            // Already frozen when it was put down (see wake): the request has done its job, and
            // must not outlive this frame or it would swallow the next real disturbance
            brick.forceFreeze = false;
            return;
        }
        const assembly = ecs.get(entity, AssemblyRef)?.assembly;
        const transform = ecs.get(entity, Transform);
        if (!assembly || !transform) return;
        const body = assembly.rigid;
        // In somebody's hand: it moves as they say, and rests where they put it down
        if (body.held) return;

        if (brick.forceFreeze) {
            this.freeze(entity, brick, assembly, transform);
            return;
        }

        // Off the edge of the world: parked where it is, never to be simulated again (still drawn)
        if (transform.position.z < WORLD_FLOOR_Z) {
            this.freeze(entity, brick, assembly, transform);
            return;
        }

        this._loose++;
        // Rubble flung faster than anything honest travels is slowed (see DEBRIS_MAX_SPEED)
        body.limitSpeed(DEBRIS_MAX_SPEED);
        this.trackMotion(brick, body, transform.position);

        if (brick.retry > 0) {
            brick.retry -= this._deltaT;
            return;
        }
        if (brick.still < FREEZE_DWELL && brick.wander < FREEZE_WANDER_DWELL) return;
        this.tryFreeze(entity, brick, assembly, transform);
    };

    /**
     * Updates the two clocks that earn rest: how long the piece has been slow, and how long it has
     * stayed in one place. The Transform is the blended render position, but neither is a
     * measurement that needs the exact one, and it is already in hand.
     */
    private trackMotion(brick: Resting, body: Rigid, position: Vector3): void {
        if (position.distanceToSquared(brick.anchor) > WANDER_SQ) {
            // A piece knocked loose has now actually left its resting spot, so whatever was
            // stacked on it there has lost its support: tell it next frame. Only now — a
            // loosed piece that never moves never disturbs anything.
            if (brick.departWatch) {
                brick.departWatch = false;
                this._pending.push({
                    x: brick.anchor.x,
                    y: brick.anchor.y,
                    z: brick.anchor.z,
                    reach: body.boundRadius,
                });
            }
            brick.anchor.copy(position);
            brick.wander = 0;
        } else {
            brick.wander += this._deltaT;
        }

        if (body.isNearlyStill(FREEZE_SPEED, FREEZE_SPIN)) brick.still += this._deltaT;
        else brick.still = 0;
    }

    /** A piece that has earned rest is frozen — if nothing stands in the way and it has footing. */
    private tryFreeze(entity: EntityId, brick: Resting, assembly: Assembly, transform: Transform): void {
        const body = assembly.rigid;
        const structure = body.boundRadius > FREEZE_STRUCTURE_BOUND;

        // A piece the player is touching is not allowed to rest: frozen it would only be
        // knocked loose again next frame, and dynamic it is honestly shoved around by the
        // ball. It freezes the moment the player steps away. (A structure is not shoved by
        // the player, so for it this would only be a reason never to rest.)
        if (!structure && !body.heavy && this.inPlayerReach(transform.position, body.boundRadius)) {
            brick.still = 0;
            brick.wander = 0;
            return;
        }

        const { physics, assemblies } = game();
        // Only the colliders at the bottom of an assembly can be what it stands on
        // A heavy set that Rapier itself has put to sleep needs no proof: a body only falls asleep by lying
        // still under gravity for a good while, so it is held up by something, even when that something is
        // another body that is not frozen yet (a set resting on its own detached parts finds no fixed support to
        // point at, and would stay dynamic for ever). Frozen, the player walking and standing on it costs nothing.
        const sleptHeavy = body.heavy && body.atRest;
        if (!sleptHeavy && !physics.hasSettledSupport(body, assemblies.supportColliders(assembly))) {
            // A moving neighbour may freeze first. Give the solver time before trying again.
            brick.retry = FREEZE_FOOTING_RETRY;
            return;
        }

        this.freeze(entity, brick, assembly, transform);
        this._loose--;
    }

    /** Pins a piece where it stopped. See Rigid.freeze for what this means and why it is safe. */
    private freeze(entity: EntityId, brick: Resting, assembly: Assembly, transform: Transform): void {
        const body = assembly.rigid;
        // Through the physics world rather than body.freeze(): it also sheds the contacts the
        // piece made while it was moving, which would otherwise be walked every step forever
        game().physics.freeze(body);
        // Snap the drawn pose to the exact resting one: the Transform holds a blend that can trail
        // the body by a step, and this is the pose everything will see for as long as it lies here
        body.snapTo(transform);

        brick.frozen = true;
        brick.departWatch = false;
        brick.still = 0;
        brick.wander = 0;
        brick.retry = 0;
        brick.forceFreeze = false;
        brick.anchor.copy(transform.position);

        if (body.boundRadius > FREEZE_STRUCTURE_BOUND) {
            this._structures.set(entity, game().assemblies.worldBounds(assembly, new Box3()));
        } else {
            this.file(entity, brick.anchor, body.boundRadius);
        }
        // It keeps its Loose tag for now: BatchSystem still owes it one last matrix write, and
        // takes the tag off once that is done
    }

    // ---- The frozen grid ----------------------------------------------------------------------

    /** Files a frozen piece under the column it lies over. */
    private file(entity: EntityId, position: Vector3, bound: number): void {
        const key = columnKey(position.x, position.y);
        let column = this._columns.get(key);
        if (!column) {
            column = new Set();
            this._columns.set(key, column);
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
        if (this._columns.size === 0) return found;

        const x0 = Math.floor((x - reach) / FREEZE_COLUMN_SIZE);
        const x1 = Math.floor((x + reach) / FREEZE_COLUMN_SIZE);
        const y0 = Math.floor((y - reach) / FREEZE_COLUMN_SIZE);
        const y1 = Math.floor((y + reach) / FREEZE_COLUMN_SIZE);
        for (let cx = x0; cx <= x1; cx++) {
            for (let cy = y0; cy <= y1; cy++) {
                const column = this._columns.get(columnIndex(cx, cy));
                if (!column) continue;
                for (const entity of column) {
                    if (ecs.isAlive(entity) && !ecs.isDoomed(entity)) found.push(entity);
                    else column.delete(entity);
                }
            }
        }
        return found;
    }

    // ---- Questions --------------------------------------------------------------------------------

    /**
     * Whether a spot where a body vanished (or a frozen support fell away) reaches this piece.
     *
     * The reach combines both bodies' sizes, stretched further upwards than sideways: what a
     * disturbance has to find is the rubble that was *resting on* the vanished thing.
     */
    private nearDisturbance(spot: Removal, position: Vector3, bound: number): boolean {
        const reach = spot.reach + bound + DISTURB_MARGIN;
        const dz = position.z - spot.z;
        if (dz < -reach || dz > reach + DISTURB_ABOVE) return false;
        const dx = position.x - spot.x;
        const dy = position.y - spot.y;
        return dx * dx + dy * dy <= reach * reach;
    }

    /**
     * Whether a vanished body was beneath a frozen structure: inside its footprint, and no higher
     * than a little above its lowest point.
     */
    private nearStructure(spot: Removal, box: Box3): boolean {
        const reach = spot.reach + DISTURB_MARGIN;
        if (spot.x < box.min.x - reach || spot.x > box.max.x + reach) return false;
        if (spot.y < box.min.y - reach || spot.y > box.max.y + reach) return false;
        return spot.z >= box.min.z - reach && spot.z <= box.min.z + DISTURB_STRUCTURE_BAND + reach;
    }

    /**
     * Whether the player's ball is touching (or about to touch) this piece, at a height where
     * touching means kicking.
     *
     * Only pieces that stand taller than a step above the player's feet count — whatever the player
     * stands on, and the layer lying flat underfoot, is ground (and what it climbs by PlayerSystem's
     * step-up), and unfreezing it would make every pile quicksand and sink the player through it. A
     * player in noclip touches nothing. Deliberately not gated on
     * the player's speed: a player pushing into a pile is stopped by it in the very step the
     * contact forms, so a speed test would read exactly the player it is for as standing still.
     * Reach without push is harmless — a loosed piece nobody actually shoves goes nowhere and
     * refreezes the moment the player steps away.
     */
    private inPlayerReach(position: Vector3, bound: number): boolean {
        if (!this._playerNear) return false;
        // A piece whose middle is no higher above the feet than half a step is at most a step tall if it rests on
        // the floor the feet are on (a piece's middle is half its height up): ground, or a step. The bound is not
        // used for this: it is a sphere round the middle, so a flat brick's reads as twice its height and the
        // layer being stood on was thawed and shoved aside.
        if (position.z - (this._playerAt.z - PLAYER_RADIUS) <= PLAYER_STEP_HEIGHT / 2) return false;
        const range = PLAYER_RADIUS + bound;
        return position.distanceToSquared(this._playerAt) <= range * range;
    }

    /** Finds the player once per frame. */
    private readPlayer(): void {
        const { ecs } = game();
        this._playerNear = false;

        ecs.each(PlayerControl, this._readPlayer);
    }

    private readonly _readPlayer = (entity: EntityId): void => {
        const position = game().ecs.get(entity, Transform)?.position;
        if (!position) return;
        // Noclip passes through everything and so touches nothing: it wades through nothing either
        if (game().ecs.get(entity, PlayerControl)?.noclip) return;
        this._playerAt.copy(position);
        this._playerNear = true;
    };

    /** Forgets stale disturbances, and the frozen grid, with the stage they happened on. */
    public reset(): void {
        this._active.length = 0;
        this._pending.length = 0;
        this._thawed.length = 0;
        this._playerNear = false;
        this._columns.clear();
        this._structures.clear();
        this._largestBound = 0;
    }
}

const WANDER_SQ = FREEZE_WANDER * FREEZE_WANDER;

function columnIndex(cx: number, cy: number): number {
    // Unique for any column within 32k tiles of the origin, which is far past any map
    return (cx + 32768) * 65536 + (cy + 32768);
}

function columnKey(x: number, y: number): number {
    return columnIndex(Math.floor(x / FREEZE_COLUMN_SIZE), Math.floor(y / FREEZE_COLUMN_SIZE));
}

export default FreezeSystem;
