// Central place for tuning values that are shared across the sandbox.
// One world unit is one tile, and Z is up.

/** Props are scattered over roughly MAP_SIZE x MAP_SIZE tiles. The ground reaches much further. */
export const MAP_SIZE = 48;

/** Size of the visible ground plane. Big enough that the fog hides its edge. */
export const GROUND_SIZE = 400;

/** Z position of a 1x1x1 block resting on the ground. */
export const BLOCK_Z = 0.5;

/** Clamp for the frame delta so a long stall doesn't make things tunnel through each other. */
export const MAX_FRAME_DELTA = 0.1;

/**
 * World units per LDraw unit, for models loaded from an LDraw file (see prefabs/bricks.ts).
 *
 * LDraw measures in LDU, where one stud is 20 LDU across. At this scale a stud is a quarter of a
 * tile, so four studs make a tile and a 2x4 brick is half a tile long — small enough that a set
 * reads as built out of bricks, big enough to walk around and shoot at. The Millennium Falcon is
 * about 2150 LDU from end to end, which lands it at roughly 27 tiles.
 */
export const LDRAW_SCALE = 0.0125;

// ---- Physics (Rapier) ------------------------------------------------------------------

/** Downward acceleration. Stronger than real gravity so things feel snappy at this scale. */
export const GRAVITY = 20;

/**
 * How long a slice of time the simulation advances by, every time it advances.
 *
 * Fixed, and deliberately not tied to the frame rate. Most of what a step costs is finding out what
 * touches what, which a shorter step does not make cheaper: measured over 5345 bodies, 0.051 ms at
 * 1/60 against 0.092 ms at 1/240. Stepping once per frame on a 240 Hz screen therefore costs 22 ms
 * a second where sixty fixed steps cost 3 ms, for an identical simulation.
 *
 * So time is accumulated and spent in slices of this size instead, and what is drawn is
 * interpolated between the last two of them (see systems/PhysicsSystem.ts). Physics then costs the
 * same per second whatever the monitor does.
 */
export const PHYSICS_STEP = 1 / 60;

/**
 * Most slices one frame may run.
 *
 * The backstop against the spiral where a frame that ran long asks for more steps, which makes the
 * next frame longer still. Past this the leftover time is dropped: the simulation runs slow for a
 * moment, which is far better than locking up.
 */
export const MAX_PHYSICS_STEPS_PER_FRAME = 4;

/**
 * Milliseconds a frame may spend catching the simulation up before it stops trying.
 *
 * MAX_PHYSICS_STEPS_PER_FRAME alone is the wrong backstop for a blast, because it counts steps
 * rather than time: when a step is cheap, four of them are nothing, and when a step is expensive —
 * exactly the moment a tower comes apart — four of them are the frame. The count was therefore a
 * multiplier on the worst frames in the game and a no-op on all the rest.
 *
 * So the first step of a frame always runs, and further steps only run while the stepping so far
 * has stayed under this. A frame that was going to cost four expensive steps costs one, and the
 * simulation falls briefly behind real time instead. Slowing rubble down by a tenth for a few
 * frames is invisible; a hundred-millisecond stall is not.
 */
export const PHYSICS_CATCHUP_BUDGET_MS = 4;

/**
 * Solver passes per step, in a world that is standing still.
 *
 * Fewer means contacts are resolved less exactly, and costs proportionally less. This is Rapier's
 * default. It used to be raised to 6 to help deep piles of rubble settle, but rubble at rest is
 * frozen solid now rather than solved (see systems/FreezeSystem.ts), so the solver only ever sees
 * the brief flying part of a piece's life.
 */
export const PHYSICS_SOLVER_ITERATIONS = 4;

/**
 * Solver passes per step while a blast's worth of rubble is still in the air.
 *
 * Accuracy is worth paying for when things are coming to rest against each other, and worth very
 * little while they are tumbling: a piece mid-flight only has to look chaotic, and a contact
 * resolved loosely on the way down is a contact nobody can see. The expensive case and the case
 * that needs the accuracy are therefore *opposites*, which is what makes trading one for the other
 * nearly free — and by the time the pile is settling, the count below has fallen and the passes
 * are back.
 */
export const PHYSICS_SOLVER_ITERATIONS_BUSY = 1;

/**
 * Loose pieces of rubble at which the solver has wound all the way down to
 * PHYSICS_SOLVER_ITERATIONS_BUSY. It ramps between the two counts rather than switching, so
 * nothing changes character at a threshold.
 *
 * Counted by FreezeSystem as it walks the rubble anyway, so this costs nothing to know.
 */
export const PHYSICS_BUSY_DEBRIS = 40;

// ---- Breaking things -------------------------------------------------------------------

/**
 * Milliseconds per frame the break queue may spend cutting meshes into pieces.
 *
 * This is what keeps a big explosion from stalling a frame. Cutting a mesh up and building a
 * geometry and a physics body for every piece is far too much work to do for a dozen objects at
 * once, so it is spread over the next few frames instead. At least one object is always broken per
 * frame, however tight the budget.
 *
 * Lowering it stretches a big explosion over more frames, but measuring says that barely helps:
 * what a huge blast really costs is the pieces existing and colliding once they are there, not the
 * cutting. So this is set to finish quickly and keep the rubble responsive.
 */
export const BREAK_BUDGET_MS = 2.5;

/**
 * Objects waiting to be broken. Past this they are removed without leaving pieces.
 *
 * Must stay at or above the most one blast can catch (MAX_BREAKABLES_PER_BLAST in prefabs/rocket.ts),
 * with room for a second rocket arriving while the first is still draining. Below that, the
 * overflow of a big explosion is destroyed with no rubble at all — bricks blinking out of a model
 * leaving nothing behind, which reads as a bug rather than as damage. It was 32, from when a blast
 * was capped at a flat 24; a blast's reach now comes from its radius and can be far larger.
 */
export const MAX_BREAK_QUEUE = 320;

/**
 * Seconds a piece lies around before it shrinks away (randomised a little, so a pile doesn't
 * vanish all at once).
 *
 * Pieces are solid for all of that time, so this is what decides how much rubble the simulation is
 * carrying. There is no cap on the number of them: pieces are the only thing in the world that
 * *has* a body, and settled rubble is frozen into fixed scenery (see the freezing constants
 * below), so the pile pays for itself while it is being thrown about and costs almost nothing
 * once it has landed.
 */
export const DEBRIS_LIFETIME = 60;

/*
 * Note there is deliberately no switch for whether rubble collides with rubble. There were two —
 * a global one, then one by distance to the player — and both produced the same artefact: pieces
 * that settled without the contacts settled inside each other, and the stored overlap popped
 * visibly whenever the contacts came back. Everything simulated collides with everything, and
 * what keeps that affordable is freezing: a piece at rest is turned into fixed scenery (see
 * below), which keeps its collider but costs the solver nothing at all.
 */

// ---- Freezing ---------------------------------------------------------------------------

/*
 * How rubble rests. A piece that has come to rest is *frozen*: its body is switched to fixed, the
 * same thing the ground is, and switched back the moment anything disturbs it (a shot, a blast,
 * the player wading in, or its support vanishing). This replaced putting pieces to sleep, and the
 * difference is structural, not a matter of tuning. A sleeping body is still dynamic — still in
 * the contact graph, still the solver's to move, woken by any neighbour that touches it — so a
 * slept pile could always be made to seethe, each piece's correction shoving the next piece
 * awake, however hard it was damped. A fixed body cannot be moved by the solver at all. A frozen
 * pile is as quiet as a floor, by construction, and a piece in it is exactly as cheap.
 *
 * What makes that honest is that freezing is only ever granted on proof of footing: a piece may
 * freeze only while something that cannot move — scenery, a brick, another frozen piece — is
 * found directly beneath it (see FreezeSystem). So nothing can freeze in mid-air, and nothing
 * freezes standing on a crate that might be shoved out from under it.
 */

/**
 * Speed and spin under which a piece of rubble counts as having stopped.
 *
 * A piece this slow would take four seconds to cross its own width. Both are needed: a piece at
 * the top of its arc has almost no speed but plenty of spin, and one sliding flat across the
 * floor has the opposite.
 */
export const FREEZE_SPEED = 0.3;
export const FREEZE_SPIN = 0.8;

/**
 * How long a piece has to stay that slow before it is frozen.
 *
 * Deliberately short. Every piece that freezes stops touching the simulation, so the faster a
 * landing pile freezes from the bottom up, the fewer piece-on-piece contacts ever exist at once —
 * the pile calms itself by becoming floor. Mid-air is already ruled out twice over: the support
 * probe has to find footing beneath the piece, and a piece thrown straight up is slower than
 * FREEZE_SPEED for only 2 × 0.3 / 20 ≈ a thirtieth of a second around the top of its arc,
 * against the fifth of a second asked for here.
 */
export const FREEZE_DWELL = 0.2;

/**
 * How far a piece has to actually get, and within how long, to count as going somewhere.
 *
 * The velocity test above can starve for a piece wedged between neighbours that are still
 * dynamic: boxes the solver keeps apart vibrate — always moving, never going anywhere, never slow.
 * This is the second way to rest: a piece that has not left a small circle around where it was
 * last seen is frozen whatever its velocities are doing, shaking and all. The radius has to
 * contain the shaking it exists to catch, and anything genuinely falling clears it in well under
 * the dwell, so nothing in flight can qualify.
 *
 * The same circle serves the other direction. A piece that was frozen and has been knocked loose
 * is watched against its old resting spot, and only once it has actually left this circle is the
 * rubble stacked above that spot told its support has gone (see FreezeSystem).
 */
export const FREEZE_WANDER = 0.3;
export const FREEZE_WANDER_DWELL = 0.5;

/**
 * How far below a piece's middle the freeze probe looks for footing, beyond the piece's own size.
 *
 * Generous enough to see through the contact skin and an awkward resting angle to whatever is
 * underneath; short enough that it can only find things the piece is genuinely resting on.
 */
export const FREEZE_PROBE_CLEARANCE = 0.3;

/**
 * The reach of the disturbance left behind when a body is removed or a frozen piece is knocked
 * away: how far beyond the vanished thing's own size it wakes frozen rubble, sideways and upwards.
 *
 * Waking is cheap to overdo — a woken piece that was resting on something else entirely falls
 * nowhere, re-qualifies within a dwell and freezes again without visibly moving — where
 * under-reaching leaves rubble hanging in the air over a gap. So both margins are generous.
 */
export const DISTURB_MARGIN = 0.35;
export const DISTURB_ABOVE = 0.6;

/**
 * Damping for rubble on the move — thrown, falling, kicked. Light on speed so flight looks thrown,
 * heavy on spin so a piece that lands stops tumbling and comes to rest on a face.
 */
export const DEBRIS_DAMPING = { linear: 0.4, angular: 2 } as const;

/**
 * How far ahead of itself a piece of rubble watches for things to land on, as a multiple of its own
 * bounding radius. This is what stops a splinter at falling speed passing clean through a LEGO
 * plate thinner than the distance it covers in one step.
 *
 * It replaced full CCD, which solved the same problem by shape-casting each fast body along its
 * path and *substepping* the ones that hit something. Rubble is the only thing in the game that
 * needs any of this, and a blast makes several hundred fast rubble bodies at once — so the frame a
 * tower came apart was paying for hundreds of sweeps and a pile of extra substeps, every step, for
 * as long as anything was still moving fast. That is precisely why the frame rate used to recover
 * the moment the pile landed: the sweeps are only paid for while bodies are fast, so settling
 * switched them off. Soft CCD buys the same protection with predictive constraints instead, which
 * is a cost on the broad-phase rather than a multiplier on the solver.
 *
 * Kept to a little over the piece's own size: enough to see a plate in its path, short enough that
 * the broad-phase does not have to grow every rubble box into a long box.
 */
export const DEBRIS_SOFT_CCD_REACH = 1.5;

/**
 * How high on the player's body a piece of frozen rubble has to sit to be knocked loose by
 * touching it, measured down from the middle of the player's ball.
 *
 * Pieces at knee height or above come loose when the player presses into them, which is what lets
 * you wade through a pile. Pieces below are steps, not obstacles: the layer lying flat underfoot
 * stays frozen however you stand on it, or every pile would be quicksand. Deliberately *not*
 * gated on the player's speed — a player pushing into a pile is stopped dead by it in the same
 * step the contact forms, so a speed test reads exactly the player it exists for as standing
 * still. Proximity alone is safe: a loosed piece that is not actually being pushed goes nowhere
 * and quietly refreezes.
 */
export const PLAYER_KICK_KNEE = 0.15;

// ---- Streaming colliders ----------------------------------------------------------------

/**
 * How close the camera has to be for a brick to be given a real collider.
 *
 * Five tiles, which is about two of the player's strides past where it could possibly be standing.
 * Bigger means more of a model is solid at once, and costs a collider for every brick of it.
 */
export const COLLIDER_STREAM_DISTANCE = 5;

/**
 * How far away it has to get before that collider is given back.
 *
 * Deliberately further out than COLLIDER_STREAM_DISTANCE: with a single threshold, a brick sitting
 * exactly on it would have a body built and freed every time you shifted your weight.
 */
export const COLLIDER_RELEASE_DISTANCE = 7;

/**
 * Most colliders built in one pass.
 *
 * Flying into the middle of a dense model brings hundreds of bricks into range at once, and
 * building them all in one frame is a stall. The rest arrive over the next few frames instead,
 * which at this budget is a few hundredths of a second.
 */
export const COLLIDERS_PER_PASS = 48;

/**
 * Milliseconds a pass may spend, whatever the count above says.
 *
 * The count is the wrong unit on its own, the same way a step count was for physics: a collider is
 * a body and a collider built across the WebAssembly boundary and then inserted into the broad
 * phase, and what that costs depends on how busy the broad phase already is. Forty-eight of them
 * into an empty world is nothing; forty-eight into a world that is also carrying a blast's worth of
 * rubble is a visible stall, which is exactly when streaming is busiest. Whichever limit is reached
 * first ends the pass, and the rest arrives next frame.
 */
export const COLLIDER_STREAM_BUDGET_MS = 1.5;

/**
 * Least time between passes driven by rubble rather than by the camera.
 *
 * Rubble in flight changes the set of cells it could reach *every frame*, so without this the
 * system's own "has anything changed?" test answers yes on every frame of every explosion — and
 * the full walk over every deferred brick (five thousand of them on a loaded set) runs every frame
 * for as long as anything is falling. That walk was the single most expensive thing in the frame
 * when a rocket went off, costing more than the simulation it was feeding.
 *
 * It does not need to be that eager. A piece anchors cells DEBRIS_ANCHOR_BELOW ahead of where it
 * is, which at a piece's top falling speed is several times what it covers in this interval, so
 * the brick it is going to land on still has its collider built well before it arrives. Passes the
 * *camera* asks for are not throttled: walking is the case where being a frame late is felt.
 */
export const COLLIDER_STREAM_INTERVAL = 0.05;

/** How far the camera must move before the set of nearby bricks is worked out again. */
export const COLLIDER_STREAM_STEP = 0.5;

/**
 * Size of the grid cells rubble marks as needing solid bricks.
 *
 * The camera is not the only thing bricks have to be solid for: a piece of rubble is a real
 * simulated body, and it can only land on colliders that exist. A piece falling onto a part of a
 * model further from the camera than COLLIDER_STREAM_DISTANCE would fall straight through it. So
 * every piece marks the cells of this grid it could reach, and a brick in a marked cell keeps a
 * collider however far away the player is standing (see systems/ColliderStreamSystem.ts).
 *
 * Cells rather than exact distances because the marking has to be cheap per piece: a cell is a few
 * integer divisions and a set insert, where an exact test would be a distance check against every
 * brick of the model for every piece of a pile.
 */
export const DEBRIS_ANCHOR_CELL = 2;

/**
 * How far out from a piece the marking reaches, in world units.
 *
 * Below is the long one, because falling is what a piece mostly does: it is the warning a brick
 * gets that a piece is coming, and so how much time the build budget has to give it a collider
 * before the piece arrives. Two tiles at falling speed is over a dozen frames. Sideways covers how
 * far a piece slides or is knocked between passes, and above is only there so a piece resting on a
 * brick's edge keeps the brick beside it solid.
 */
export const DEBRIS_ANCHOR_SIDEWAYS = 1.25;
export const DEBRIS_ANCHOR_ABOVE = 0.5;
export const DEBRIS_ANCHOR_BELOW = 2;

// ---- Player ----------------------------------------------------------------------------

/** Radius of the player's physics ball. Under half a tile, so you fit through one-tile gaps. */
export const PLAYER_RADIUS = 0.35;

/** Height of the camera above the middle of the player's body. */
export const EYE_HEIGHT = 0.85;

export const PLAYER_MASS = 70;
export const WALK_SPEED = 5;
export const SPRINT_SPEED = 9;
export const JUMP_SPEED = 7.5;

/**
 * Extra downward acceleration once you are falling, on top of GRAVITY.
 *
 * Only the player gets it, and only on the way down: the jump still goes up at the weight the rest
 * of the sandbox is tuned for, but the arc comes back sharply instead of floating. Props and rubble
 * are left on plain GRAVITY, where they look right.
 */
export const EXTRA_FALL_GRAVITY = 14;

/** Fastest the player may fall. Capped so a long drop can't tunnel through anything. */
export const MAX_FALL_SPEED = 28;

// ---- Creative flight -------------------------------------------------------------------

/** Horizontal speed while flying. Quicker than sprinting, which is how creative flight reads. */
export const FLY_SPEED = 10;

/** How fast Space and Shift take you straight up and down while flying. */
export const FLY_LIFT_SPEED = 7;

/** Seconds inside which a second tap of Space counts as a double tap and toggles flight. */
export const FLY_TOGGLE_WINDOW = 0.3;

/** Radians of rotation per pixel of mouse movement. */
export const MOUSE_SENSITIVITY = 0.0022;

/** Looking further up or down than this would flip the camera over. */
export const MAX_PITCH = Math.PI / 2 - 0.01;

/** How much of the walking speed you keep control of while in the air (0 = none, 1 = full). */
export const AIR_CONTROL = 0.5;

// ---- Feedback --------------------------------------------------------------------------

/** Camera shake used when something explodes. */
export const HIT_SHAKE = { duration: 0.25, intensity: 0.07 } as const;
