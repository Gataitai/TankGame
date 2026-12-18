// Central place for tuning values that are shared across the sandbox.
// One world unit is one tile, and Z is up.

/** Props are scattered over roughly MAP_SIZE x MAP_SIZE tiles. The ground reaches much further. */
export const MAP_SIZE = 32;

/** Size of the visible ground plane. Big enough that the fog hides its edge. */
export const GROUND_SIZE = 400;

/** Clamp for the frame delta so a long stall doesn't make things tunnel through each other. */
export const MAX_FRAME_DELTA = 0.1;

/**
 * World units per LDraw unit, for models loaded from an LDraw file (see loaders/Ldraw.ts).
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
 * Counted by FreezeSystem as it walks the loose rubble anyway, so this costs nothing to know.
 */
export const PHYSICS_BUSY_BRICKS = 40;

/**
 * A push or a blast never changes a body's speed by more than this, in tiles per second. An
 * impulse is shared out by mass, so a cap keeps the smallest bricks from leaving the map.
 */
export const PHYSICS_MAX_IMPULSE_SPEED = 10;

/** Seconds after its last footing that the player still counts as standing on something. */
export const PLAYER_SUPPORT_GRACE = 0.15;

// ---- Breaking things -------------------------------------------------------------------

/** Rocket damage radius in tiles. */
export const ROCKET_BLAST_RADIUS = 7;

/** Bricks affected per cubic tile, based on the original radius-3, 24-brick blast. */
export const ROCKET_BLAST_DENSITY = 0.212;

/** Upper bound on the number of bricks one rocket takes off the model. */
export const ROCKET_BLAST_MAX_BRICKS = 256;

/** Radius in tiles for pushing existing rubble. */
export const ROCKET_PUSH_RADIUS = 5.5;

/**
 * Seconds after a blast within which every brick it hit has left the model. Bricks are released
 * in order of distance from the impact across this window (farthest at the end), so the blast
 * reads as an outward burst instead of a line of dominoes. It is not a load throttle: it only
 * avoids creating a whole blast's rigid bodies in one frame. 0 releases everything next frame.
 */
export const BREAK_RELEASE_WINDOW = 0.1;

/** Fastest spin, in radians per second on each axis, a mounted brick is given when it is released. */
export const BRICK_RELEASE_MAX_SPIN = 8;

/**
 * Upward bias in tiles per second added to a released brick's outward direction before it is
 * normalised, so even a brick on the underside of the model is thrown a little up and clear.
 */
export const BRICK_RELEASE_LIFT = 0.3;

/**
 * A released brick leaves at the blast's force times a random factor in
 * [BRICK_RELEASE_SPEED_MIN, BRICK_RELEASE_SPEED_MIN + 1), so neighbours do not fly as a block.
 */
export const BRICK_RELEASE_SPEED_MIN = 0.5;

/** Relative fit of a moving brick's collider, leaving space for studs and interlocking parts. */
export const BRICK_BOX_FIT = 0.8;

/** Smallest half-extent in tiles for a degenerate mesh bound. */
export const BRICK_MIN_HALF_EXTENT = 0.001;

/** Contact shell in tiles around a fitted brick collider. */
export const BRICK_CONTACT_SKIN = 0.015;

/** Cap the shell at this fraction of the thinnest half-extent to preserve thin plates. */
export const BRICK_CONTACT_SKIN_FIT = 0.25;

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
 * Freezing requires a supporting contact with scenery or another frozen brick, so a stack settles
 * from its footing upwards (see FreezeSystem).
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
 * the pile calms itself by becoming floor. A brick in free flight can only stay this slow for
 * about a thirtieth of a second. Freezing also requires a supporting contact.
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
 * Seconds a piece that earned rest but found no footing waits before asking again. A moving
 * neighbour may freeze first and become the footing, so asking every frame would only repeat the
 * answer; this is also about as long as that takes, and the same as FREEZE_DWELL so a retry costs
 * no more patience than the first try.
 */
export const FREEZE_FOOTING_RETRY = 0.2;

/**
 * Width of a column of the grid frozen rubble is filed in, in tiles. A frozen piece only needs
 * looking at when something happens near it — a disturbance, or the player — so instead of asking
 * every piece "is it near you?" every frame, the few columns around the event are read. Wider
 * than any piece, so a lookup is a handful of columns, and narrow enough that a column holds a few
 * dozen pieces rather than the whole pile.
 */
export const FREEZE_COLUMN_SIZE = 1;

/** Maximum solver separation in tiles for an existing contact to count as footing. */
export const FREEZE_CONTACT_GAP = 0.01;

/** Smallest upward component of a contact normal that can count as footing. */
export const FREEZE_SUPPORT_NORMAL = 0.1;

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
export const BRICK_DAMPING = { linear: 0.4, angular: 2 } as const;

/**
 * Fastest a loose piece of rubble is allowed to travel, in tiles per second.
 *
 * A thing falling the height of the Falcon reaches about 35 and a rocket flies at 24, so nothing
 * honest goes faster. What does is the solver: a tiny brick (mass ~0.03) squeezed under a
 * structure of hundreds of times its mass, with a single solver pass at the peak of a blast, is
 * ejected from the contact at 100-300 tiles a second and then sails hundreds of tiles away, wide of
 * the ground, to fall into the void for ever. Each such piece stays dynamic and in flight, with
 * bounds stretched by its soft-CCD reach, so a handful of them cost several milliseconds a step
 * and the bill grew with every blast. Capping at a speed nobody can tell from the real thing
 * turns the ejection into a hop instead. FreezeSystem enforces it, from the body snapshots it
 * already has.
 */
export const DEBRIS_MAX_SPEED = 45;

/**
 * Height in tiles below which a piece is out of the world: the ground's top is at 0, so a piece
 * this far under it has gone off the edge of the ground (or through it) and nothing will ever
 * land under it. FreezeSystem parks such a piece where it is, as it would a piece at rest, rather
 * than let it fall and be simulated for ever. It is kept, not despawned.
 */
export const WORLD_FLOOR_Z = -20;

/**
 * How far ahead of itself a piece of rubble watches for things to land on, as a multiple of its own
 * bounding radius. This is what stops a falling brick passing clean through a LEGO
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
export const BRICK_SOFT_CCD_REACH = 1.5;

// ---- Assemblies -------------------------------------------------------------------------

/*
 * The model is not scenery. Every brick belongs to an *assembly*: a connected component of the
 * model over every connection in assets/models/<id>/connections.json, one dynamic Rapier body with one
 * cuboid collider per brick (see physics/Assemblies.ts). Movable joints are locked while nothing
 * grabs them, so the whole ship falls, lands and rests as one rigid thing, and shooting bricks out
 * of it splits it into the pieces that are still connected.
 */

/**
 * Height in tiles a model's underside is held above the ground when its stage is built, and so how
 * far it falls. The default for a model whose model.json gives no `hover`.
 */
export const MODEL_HOVER = 3;

/**
 * How far in tiles the default player start stands off the -X end of a model's footprint, for a
 * model whose model.json gives no `playerStart`. Far enough to see the whole model's length from
 * the ground, near enough that it is not a walk.
 */
export const PLAYER_START_MARGIN = 14;

/** Extra ground-grid margin in tiles around a model's footprint, so a big model is not built on the grid's edge. */
export const GROUND_GRID_MARGIN = 20;

/** Mass per unit of a brick's bounding-box volume. Only the ratios between bricks matter. */
export const BRICK_DENSITY = 0.5;

/** Lightest a brick may be, so a thin plate is not a numerically hopeless body. */
export const BRICK_MIN_MASS = 0.02;

/**
 * Largest assembly, in bricks, that still counts as loose debris: a rocket flies through it (it is
 * in the `brick` collision group) and a bullet shoves it instead of breaking it. Anything bigger is
 * structure: solid to rockets and breakable. Three, so a couple of bricks still knotted together
 * after a break read as rubble rather than as something worth a rocket.
 */
export const ASSEMBLY_DEBRIS_MAX_BRICKS = 3;

/**
 * How far ahead of itself a structure (anything with more than one brick) watches for things to
 * land on, in tiles. Debris uses BRICK_SOFT_CCD_REACH times its own size instead; a structure is
 * far too big for that to be a sensible number, and a plate-thin brick under it still has to
 * be seen coming. Landing speed from MODEL_HOVER is about 11 tiles a second, 0.18 a step.
 */
export const ASSEMBLY_SOFT_CCD_REACH = 0.3;

/**
 * Seconds a freshly split-off piece ignores the structure it came from (and every other structure).
 *
 * The brick boxes of one assembly overlap each other freely — interlocking parts, a tile sunk into
 * a hollow brick, slopes whose bounding boxes cut across their neighbours — because nothing inside
 * a body collides with itself. The moment a piece gets a body of its own those overlaps become
 * contacts, and the solver would throw the two apart. For this long the piece lives in a collision
 * group that touches only the ground, the player and loose debris, which is long enough for it to
 * have fallen or flown clear of what it was attached to. A large piece that is split off has more
 * overlap than anything, but also more to gain: ASSEMBLY_FRESH_MAX_BRICKS caps the cost of the group
 * swap, which touches every collider twice.
 */
export const BREAK_FRESH_GRACE = 0.3;
export const ASSEMBLY_FRESH_MAX_BRICKS = 400;

/**
 * Bounding radius (tiles) above which an assembly counts as a *structure* for resting purposes. A
 * structure freezes whatever the player is doing next to it, is not shoved by blasts (they break it
 * instead), and is looked up by its bounding box rather than filed in the frozen-piece columns —
 * one 15-tile-wide ship in those columns would make every disturbance search 30 columns each way.
 */
export const FREEZE_STRUCTURE_BOUND = 4;

/**
 * For a frozen structure: how far above its lowest point (tiles) a vanished body still counts as
 * something it may have been resting on, so a ship is only woken by what disappears from beneath it.
 */
export const DISTURB_STRUCTURE_BAND = 1;

/**
 * When asking whether a structure has footing, only the colliders within this height (tiles) of its
 * lowest point are probed. A structure rests on its lowest parts, and probing all five thousand
 * colliders of the ship would cost more than the frame that asks.
 */
export const FREEZE_SUPPORT_BAND = 0.3;

/**
 * Bodies bigger than this (bounding radius, tiles) are not thrown by blasts' push (PhysicsWorld.explode).
 * A blast breaks structure; moving it is for rubble.
 */
export const PHYSICS_PUSH_MAX_BOUND = 3;

// ---- Player ----------------------------------------------------------------------------

/**
 * Radius of the player's physics ball: minifigure scale. A minifigure is about 0.5 tiles wide
 * (LDRAW_SCALE 0.0125, 40 LDU across the shoulders), so you fit through the gaps a minifigure does.
 */
export const PLAYER_RADIUS = 0.25;

/**
 * Height of the camera above the middle of the player's ball. The ball rests on the ground, so the eye
 * is PLAYER_RADIUS + this = 1.0 tile up: a minifigure's eyes are about 80 LDU (1.0 tile) above its feet.
 */
export const EYE_HEIGHT = 0.75;

export const PLAYER_MASS = 70;

/**
 * A body this heavy (kg, as Rapier sums its bricks) cannot be moved by the player at all: it is put
 * in dominance group PLAYER_IMMOVABLE_DOMINANCE, above the player's ball and all light rubble at 0, so
 * a contact with the ball moves only the ball, and FreezeSystem does not thaw it when the player
 * wades in. Below it, bodies are shoved as before: a handful of bricks is knocked aside, and the
 * line is set so that anything the player could not credibly push (a ship, a tower) is on the heavy side.
 * Re-evaluated whenever an assembly's mass changes (Rigid.refreshMass).
 */
export const PLAYER_IMMOVABLE_MASS = 5;
export const PLAYER_IMMOVABLE_DOMINANCE = 1;
/** Tiles per second. About 7 minifigure-heights a second: brisk, since a sandbox is wide and a minifigure is small. */
export const WALK_SPEED = 3.5;
export const SPRINT_SPEED = 6.3;
/** Initial upward speed of a jump. With gravity and EXTRA_FALL_GRAVITY it clears about 1.2 tiles: four bricks. */
export const JUMP_SPEED = 6;

/**
 * Highest ledge, in tiles, the player walks up without jumping: one brick (24 LDU = 0.3 tiles). A ledge
 * is detected by PhysicsWorld.ledgeAhead and climbed at STEP_UP_SPEED.
 */
export const PLAYER_STEP_HEIGHT = 0.32;
/*
 * Half the same height decides what the player wades through: frozen rubble whose middle is within half a step of the
 * feet is ground, never thawed by the player's reach (FreezeSystem.inPlayerReach), so the pile you stand on
 * stays solid; anything taller is shoved as before.
 */

/**
 * Upward speed while climbing a ledge, tiles per second: STEP_UP_MIN_SPEED plus STEP_UP_RATE per tile of rise,
 * capped at STEP_UP_SPEED. A plate is a nudge and a brick a climb of a few frames; a constant speed made
 * every plate a hop of nearly a tile.
 */
export const STEP_UP_SPEED = 6;
export const STEP_UP_MIN_SPEED = 1.5;
export const STEP_UP_RATE = 12;

/** How far past the ball's own radius the ledge rays look, tiles. About one step of walking. */
export const STEP_UP_REACH = 0.1;

/**
 * Fastest the player's ball may go, tiles per second, in any direction. One ball radius per physics step
 * (0.25 * 60 = 15): the most a contact can be asked to catch in a step, so a fling cannot carry the ball
 * past what the solver sees. Reached only by being flung; walking, jumping and flying are all slower.
 */
export const PLAYER_MAX_SPEED = 15;

/**
 * Soft-CCD prediction distance of the player's ball, tiles: contacts are predicted this far ahead, so it
 * cannot tunnel through a plate at PLAYER_MAX_SPEED (0.25 a step). Soft rather than full CCD because full CCD
 * resolves the hit outside the contact solver, ignoring dominance: on the bench it pushed a 74 kg heavy set
 * along at the player's walking speed. Soft CCD goes through the solver, where heavy sets are immovable.
 */
export const PLAYER_SOFT_CCD = 0.5;

/**
 * Extra downward acceleration once you are falling, on top of GRAVITY.
 *
 * Only the player gets it, and only on the way down: the jump still goes up at the weight the rest
 * of the sandbox is tuned for, but the arc comes back sharply instead of floating. Props and rubble
 * are left on plain GRAVITY, where they look right.
 */
export const EXTRA_FALL_GRAVITY = 14;

/** Fastest the player may fall. Capped so a long drop can't tunnel through anything. */
export const MAX_FALL_SPEED = 15;

// ---- Creative flight -------------------------------------------------------------------

/** Horizontal speed while flying. Quicker than sprinting, which is how creative flight reads. */
export const FLY_SPEED = 7;

/** How fast Space and Shift take you straight up and down while flying. */
export const FLY_LIFT_SPEED = 5;

/** Seconds inside which a second tap of Space counts as a double tap and toggles flight. */
export const FLY_TOGGLE_WINDOW = 0.3;

/** Radians of rotation per pixel of mouse movement. */
export const MOUSE_SENSITIVITY = 0.0022;

/** Looking further up or down than this would flip the camera over. */
export const MAX_PITCH = Math.PI / 2 - 0.01;

/** How much of the walking speed you keep control of while in the air (0 = none, 1 = full). */
export const AIR_CONTROL = 0.5;

// ---- Weapons, feedback and props ---------------------------------------------------------

/** Camera shake used when something explodes. */
export const HIT_SHAKE = { duration: 0.25, intensity: 0.07 } as const;

/** Frequency in rad/s of the camera shake's sine wobble. Fast enough to read as a jolt, not a sway. */
export const SHAKE_FREQUENCY = 50;

/** Seconds between hitscan shots while the trigger is held: about nine rounds a second. */
export const GUN_COOLDOWN = 0.11;

/** How far a hitscan shot reaches, in tiles. Past the edge of the fog. */
export const GUN_RANGE = 150;

/** Half the cone a hitscan shot can stray into, in radians (about a third of a degree). */
export const GUN_SPREAD = 0.006;

/** Impulse (kg tiles/s) given to a loose object a bullet hits and does not break. */
export const GUN_HIT_IMPULSE = 2.5;

/** Launch speed (tiles/s) of a brick a bullet detaches. A nudge: it just comes away. */
export const GUN_BREAK_FORCE = 4;

/** How far the held weapon kicks back per shot, in camera-space tiles. Gun: light, rapid. */
export const GUN_RECOIL = 0.035;

/** Rocket launcher kick. Heavier than the gun because it fires one big shot at a time. */
export const LAUNCHER_RECOIL = 0.1;

/** Rockets that may be in flight at once; further trigger pulls do nothing until one lands. */
export const MAX_LIVE_ROCKETS = 8;

/** How far behind the muzzle the back-blast comes out of the tube, in tiles. */
export const BACK_BLAST_DISTANCE = 0.7;

/** Rocket flight speed in tiles/s: slow enough to watch it go, fast enough to feel like a rocket. */
export const ROCKET_SPEED = 24;

/** Seconds a rocket flies before going off wherever it is. Covers 144 tiles, past the fog. */
export const ROCKET_LIFETIME = 6;

/** Impulse strength of the blast on loose rubble within ROCKET_PUSH_RADIUS. */
export const ROCKET_PUSH_STRENGTH = 16;

/** Launch speed (tiles/s) of bricks detached by a rocket blast. Faster than a bullet's: it is a blast. */
export const ROCKET_BREAK_FORCE = 7;

/** Default linear damping of a loose prop: air drag light enough that a thrown crate still carries. */
export const PROP_LINEAR_DAMPING = 0.08;

/** Default angular damping of a loose prop; higher than linear so a tumbling crate settles. */
export const PROP_ANGULAR_DAMPING = 0.2;

/**
 * Half the thickness of the ground's collider, in tiles.
 *
 * Rapier has no infinite plane in 3D, so the floor collides as a very large slab. It is sunk by its
 * own half-thickness, which puts its top face at exactly z = 0 and matches the slab you can see.
 */
export const GROUND_HALF_THICKNESS = 0.5;

// ---- Gravity gun and hand ----------------------------------------------------------------

/** How far the gravity gun's ray reaches, in tiles: far enough to take a model and carry it across the map. */
export const GRAB_RANGE = 400;

/** Closest the held point may be pulled to the eye, in tiles. Closer and a big piece fills the screen. */
export const GRAB_MIN_DISTANCE = 1.5;

/** Furthest the held point may be pushed from the eye, in tiles. */
export const GRAB_MAX_DISTANCE = 400;

/**
 * Grab distance change per mouse-wheel notch while the gravity gun holds something (the wheel reports about 100 per notch; see GravityGun):
 * the larger of GRAB_SCROLL_STEP tiles and GRAB_SCROLL_FRACTION of the current distance, so the
 * hold is fine near the hand and quick when far (a notch at 200 tiles moves it 36).
 */
export const GRAB_SCROLL_STEP = 2;
export const GRAB_SCROLL_FRACTION = 0.18;

/**
 * The hand (a hinged or turntable section; see Hand): the drive on the grabbed body at the held
 * point (PhysicsWorld.driveTowards). It is a *force*, because the parts are links of multibody
 * joints, which discard impulses and velocity changes; the joints are reduced-coordinate, so
 * however hard the pull the parts cannot separate. The force is mass times the acceleration that
 * closes the gap between the point's velocity and `gain` x the way to the target (capped at
 * `maxSpeed`) in GRAB_JOINT_RELAX seconds, capped at `maxAccel`. gain 1/s, speed tiles/s, accel tiles/s².
 * A gain of 12 follows the hand within about 1/12 s; the old 5 trailed it by a fifth of a second and
 * read as a rubber band. Stability is GRAB_JOINT_RELAX's business, not the gain's.
 */
export const GRAB_JOINT_DRIVE = { gain: 12, maxSpeed: 30, maxAccel: 120 } as const;

/**
 * Seconds in which the articulated drive tries to close the gap between the held point's velocity
 * and the wanted one. The force is computed from the body's own mass, but a swinging panel
 * answers a push as if it were lighter than that (a lever moves more at its tip than a point mass
 * would), so the correction has to be spread over several 1/60 s steps or it overshoots every step
 * and buzzes: 0.1 s is six steps, which stays stable for a part down to a sixth of its nominal mass.
 */
export const GRAB_JOINT_RELAX = 0.1;

/**
 * Force cap of the articulated drive, as a multiple of the WHOLE set's weight (mass x GRAVITY),
 * used when larger than the section's own cap (GRAB_SECTION_STRENGTH). The joints push against
 * the hull, so a small panel on a heavy ship needs more than its own weight to move it fast.
 */
export const GRAB_ARTICULATED_STRENGTH = 1.5;

/**
 * How far the hand reaches, in tiles from the eye: a short beam (HAND_BEAM_COLOR), not the gravity gun's
 * whole-map ray (GRAB_RANGE). It is for working a mechanism from a few strides away, a door, a flap, a
 * crank, or carrying something small; 10 tiles is about what a player standing next to a set can cover
 * without stepping back, and still far shorter than the gun so the two never compete for a target.
 * Further than this a right click does nothing. The "pickup" and "interact" cues use the same figure.
 */
export const HAND_RANGE = 10;

/** The hand beam's colour: a warm orange, so the hand reads as a different tool from the cyan gravity gun (GRAB_BEAM_COLOR). */
export const HAND_BEAM_COLOR = 0xff8a2a;

/** Where the hand beam leaves, in camera space (right, down, forward): the mirror of GRAB_BEAM_ORIGIN, on the left of the view. */
export const HAND_BEAM_ORIGIN = { right: -0.18, down: 0.14, forward: 0.3 } as const;

/**
 * For this long after a gravity-gun press, a press that found nothing to take hold of tries again every
 * frame, seconds. A set's colliders are made again when a hand's articulation is merged back or a fracture
 * finishes, and the ray misses them until the next physics step, so a press that lands on such a frame is
 * not a press on nothing. Short enough that sweeping the crosshair onto a set while holding the button
 * does not snatch it.
 */
export const GRAB_RETRY_TIME = 0.15

/**
 * What the hand can pick up whole (see Hand): the pointed brick's assembly must have at most
 * HAND_CARRY_MAX_BRICKS bricks and weigh at most HAND_CARRY_MAX_MASS kg (a brick is 0.02 to 0.05, so
 * the 1.5 kg of about thirty is a small model's worth of loose pieces). Anything bigger is a set, not
 * a thing in your hand: its hull is left alone and its hinged sections are worked as before. Kept
 * well under PLAYER_IMMOVABLE_MASS, so nothing the hand lifts is something the player cannot shove.
 */
export const HAND_CARRY_MAX_BRICKS = 30;
export const HAND_CARRY_MAX_MASS = 1.5;

/**
 * The hand on a gear or an axle turns it at a constant speed for as long as the button is held,
 * instead of dragging it: HAND_SPIN_SPEED rad/s (3 is a brisk half turn a second, slow enough to
 * watch a gear train mesh). HAND_SPIN_LEAD rad is how far ahead of the part the target may run, so
 * a part held back (at a stop, by its load) does not wind the drive up and then lurch.
 */
export const HAND_SPIN_SPEED = 3;
export const HAND_SPIN_LEAD = 1;

/**
 * Which way the spin goes is the mouse's: a sum of the yaw travelled lately (it forgets with time
 * constant HAND_SPIN_MEMORY seconds) has to exceed HAND_SPIN_DEADZONE radians to change the sense.
 * 0.03 rad is about 14 pixels of mouse travel at MOUSE_SENSITIVITY: a deliberate nudge, not a tremor. A stopped mouse keeps the last one.
 */
export const HAND_SPIN_MEMORY = 0.25;
export const HAND_SPIN_DEADZONE = 0.03;

/**
 * What counts as an axle for the hand's auto-spin when it is not a gear or a wheel: a brick no
 * thicker than HAND_AXLE_THICKNESS half-extent on its two short sides (axles and pins are round
 * and thin) and at least HAND_AXLE_MIN_HALF_LENGTH on the long one (3 studs: shorter ones are
 * hinge pins, and a door on pins must not spin).
 */
export const HAND_AXLE_THICKNESS = 0.12;
export const HAND_AXLE_MIN_HALF_LENGTH = 1.4;

/**
 * A gravity-gun set whose parts hang from it on joints (see PhysicsWorld.pullAt): the root of a
 * multibody cannot be driven by setting its velocity (Rapier discards it: measured, the root of
 * a car on its wheels did not move a millimetre), so the stick pushes it with a force and a torque
 * sized to the velocity change it wants, with the mass of everything that hangs from it (and the
 * parts' weight, which the root carries) and the inertia of the chain about the root's centre.
 *
 * The change is asked for over GRAB_CHAIN_RELAX physics steps, not one: a push of exactly the
 * mass it moves would be a one-step "deadbeat" move, but a hanging part that rests on the ground, or
 * lags on its hinge, makes the root answer as if it were lighter, and a push sized for more than is
 * moved overshoots (the error is multiplied by 1 - estimate / true mass: inside +-1 only while the
 * estimate is under twice the truth). At 1 step the volcano's 9 kg doors made it run away; at 1.5 it
 * is steady, and the push follows the hand within about two steps. For the same reason the inertia
 * is at most GRAB_CHAIN_MAX_RATIO times the root's own.
 *
 * The push and the turn are also capped at GRAB_CHAIN_MAX_ACCEL tiles/s^2 and GRAB_CHAIN_MAX_SPIN_ACCEL
 * rad/s^2 (the parts' weight excluded). A rigid stick may jump from rest to any speed within a step;
 * a set with doors on hinges must not: a snap of 10 g (the volcano's 0.4 kg flaps on 9 kg doors,
 * measured) swings the parts at hundreds of rad/s relative to the hull and the watchdog ends the
 * grab. 60 tiles/s^2 is 3 g: a hand takes a ship from rest to a brisk walk in a tenth of a second
 * and the parts swing behind it as heavy things on hinges do; a flick of the mouse trails a little.
 */
export const GRAB_CHAIN_RELAX = 1.5;
export const GRAB_CHAIN_MAX_RATIO = 3;
/**
 * How hard the stick on a chain closes the gap to the hand, per second: the velocity it asks for is the
 * hand's own plus this times the gap. The velocity change is then the push above. A gap closed within a
 * physics step (60 per second) is a stiffness the chain's lag turns into a runaway: the castle's
 * 19 kg doors on a 24 kg hull sent the held point 8 tiles off. 20 closes a gap in about 50 ms and,
 * with the hand's velocity added, trails nothing while the hand moves steadily.
 */
export const GRAB_CHAIN_GAIN = 30;

export const GRAB_CHAIN_MAX_ACCEL = 60;
export const GRAB_CHAIN_MAX_SPIN_ACCEL = 30;

/**
 * Which hinged parts of a set held on the gravity gun hang from it on joints (Assemblies.planDangle):
 * the heaviest GRAB_DANGLE_MAX_PARTS sections of at least GRAB_DANGLE_MIN_MASS kg each. Below 0.1 kg
 * (the single-brick pins and hinge plates that make up most of a set's "movable" sections) a part is a
 * mass ratio of a thousand to the hull, which a multibody solves with its parts spinning at hundreds of
 * rad/s. Only sections hanging directly from the hull dangle: a part hung from a part hung from the hull
 * blew up under the stick in every set where the two differed much in weight (measured on the volcano:
 * 9 kg doors with 0.4 kg flaps on them reached 185 tiles/s relative to the hull within 5 steps, but each
 * level alone was steady), so the lower level goes with its parent. The cap bounds the cost of a huge set
 * (measured on the Falcon, 5279 bricks, per physics step while carried: 3.7 ms with no parts, 5.5 ms with 8,
 * 8.1 ms with 24, about 0.18 ms a part; taking it costs 97 ms once for 24 parts, 13 ms to give them back).
 * What is left is the heaviest doors, flaps, turrets and wheels.
 */
export const GRAB_DANGLE_MIN_MASS = 0.1;

/**
 * A stick can only hold up what hangs from it while the hanging weight is small against its own: it is a
 * force-driven root with a load on hinges that swing, and when the two are comparable the root and its
 * parts trade swings until the held point is tiles off (measured: the castle's 19 kg and 15 kg doors on a
 * 24 kg hull put it 3-4 tiles off after a sweep, with a tenth of a tile of jitter just lifting). So a part
 * heavier than GRAB_DANGLE_MAX_PART_RATIO of the hull's section, or one that takes the total hanging weight
 * past GRAB_DANGLE_MAX_TOTAL_RATIO of it, goes with the hull (welded) instead.
 */
export const GRAB_DANGLE_MAX_PART_RATIO = 0.5;

/**
 * If the held point of a set carrying hanging parts trails the beam by more than GRAB_DANGLE_MAX_LAG tiles for
 * GRAB_DANGLE_LAG_TIME seconds, the parts are more than the stick can carry (they have snagged on the
 * ground, swung into a heap, set it swinging): they are merged back at the angles they are at and the set
 * goes on as one rigid piece on the plain stick, which holds exactly. A held thing must follow the beam.
 * A tenth of a tile of lag is normal for a chain and a flick can make a few; a tile for a quarter of a
 * second is not.
 */
export const GRAB_DANGLE_MAX_LAG = 1;
export const GRAB_DANGLE_LAG_TIME = 0.25;
export const GRAB_DANGLE_MAX_TOTAL_RATIO = 1;
export const GRAB_DANGLE_MAX_PARTS = 12;

/**
 * Joint limits (an optional `limits: [lo, hi]` in radians on a link) are enforced by torque,
 * because rapier 0.21's multibody revolute joint cannot be limited from JavaScript. Every physics
 * step the angle and its rate are read, and if the joint would be past a limit by the end of the
 * step (angle + rate x step) a torque cancels the outward part of the rate (a hard stop, as far
 * as the joint's own inertia is known: the chain behind it is not, so the stop gives a little).
 * A joint already past a limit is pushed back at up to ARTICULATION_LIMIT_RECOVER rad/s.
 * ARTICULATION_LIMIT_FIRMNESS is the share of the outward rate cancelled per step (1 = all of it
 * at once; less than 1 stays stable when the inertia is underestimated).
 */
export const ARTICULATION_LIMIT_RECOVER = 2;
export const ARTICULATION_LIMIT_FIRMNESS = 1;

/**
 * Gear coupling (physics/Gears.ts). A gear's partner is turned by a torque about its axle, a
 * spring-damper on "ratio x the driver's turn since the grab" with a natural frequency
 * (rad/s: 30 settles in about 0.1 s, and at 1/60 s steps (30 x 1/60 = 0.5) stays inside the explicit
 * integrator's stability limit) and a damping ratio (1 = critical). GEAR_MAX_ACCEL (rad/s²) caps
 * the torque, as inertia times acceleration, so a jammed pair cannot build up an unbounded torque.
 */
export const GEAR_COUPLING = { frequency: 30, damping: 1 } as const;
export const GEAR_MAX_ACCEL = 600;

/**
 * Damping of the bodies of an articulation (1/s). Rubble's BRICK_DAMPING is a drag that Rapier
 * applies to a multibody link's joint velocity without scaling it by the part's inertia, so on a
 * light part it is a brake the hand cannot beat: a 0.02 kg gear reached a terminal 0.07 rad/s
 * under the full drive, however long it was pulled. Hand-held parts have the drive's own
 * velocity feedback to settle them, so they need none.
 */
export const ARTICULATION_DAMPING = { linear: 0, angular: 0 } as const;

/**
 * The drag rapier 0.21 builds into every multibody joint, N m s/rad (torque per unit of joint
 * rate; measured at 0.1 with a node script, for bodies from 0.01 to 1.6 kg). It does not scale with
 * the part, so a light part is held back by it, and JointLimits.Hinge.compensate adds the same torque
 * back. Set 0 to leave the drag in.
 */
export const ARTICULATION_JOINT_DRAG = 0.1;

/**
 * While a section is swung, two pieces that already touch or overlap at the moment of the grab
 * (studs in holes, hinge knuckles, bricks fitted to bounds that still kiss) must not collide, or
 * the solver fights the joints. A pair is ignored for the whole grab if its two boxes are closer
 * than their contact skins plus this many tiles at the start (the skins are what makes Rapier
 * start a contact); every other pair collides normally, so the moving part is stopped by the rest
 * of the ship. Small on purpose: every pair ignored is a pair the part can pass through.
 */
export const ARTICULATION_PAIR_MARGIN = 0.04;

/**
 * Solver iterations while a section is being swung (at least this many, whatever the rubble
 * count asks for). A part pressed against the hull is a chain of joints and contacts fighting the
 * drive; with 4 iterations the hinges stretched by up to 0.018 tiles (a visible gap), with 8 they
 * hold. Only a few bodies are involved, so the extra iterations are cheap.
 */
export const ARTICULATION_SOLVER_ITERATIONS = 8;

/** The beam's radius in tiles: a thin line. */
export const GRAB_BEAM_RADIUS = 0.01;

/** The beam's colour: a cool cyan, unlike the warm tracer, so it reads as a different tool. */
export const GRAB_BEAM_COLOR = 0x55ddff;

/** Where the beam leaves, in camera space (right, down, forward): just under where a weapon would be held. */
export const GRAB_BEAM_ORIGIN = { right: 0.18, down: 0.14, forward: 0.3 } as const;

/** How quickly (1/s) a course change takes effect while in the air; scaled by AIR_CONTROL. */
export const AIR_BLEND_RATE = 8;

// ---- Rendering -------------------------------------------------------------------------

/**
 * Ceiling on the renderer's pixel ratio. A 1.67 display ratio with 4x MSAA measured a
 * 3439x1148 drawing buffer, which is fill rate the white-on-white scene gets nothing back for.
 * 1.5 stays visibly sharp and costs about a fifth fewer pixels than 1.67.
 */
export const MAX_PIXEL_RATIO = 1.5;

/** Seconds between HUD counter refreshes (draws, triangles, bodies). The body count is a WASM call. */
export const HUD_STATS_INTERVAL = 0.25;

/** Most spare effect meshes and materials kept for reuse. Beyond this they are let go. */
export const EFFECT_POOL_MAX = 256;

/** Frames slower than this (ms) are also logged by the profiler; faster ones only show in the readout. */
export const PROFILE_LOG_MS = 33;

// ---- Section view (V) ------------------------------------------------------------------

/**
 * Section view: every section (bricks welded by fixed connections) is drawn in one flat colour.
 * Hue steps by the golden ratio fraction (0.618...) of a stable per-section key, so sections made
 * together get hues that are as far apart as a one-dimensional sequence can place them.
 */
export const SECTION_VIEW_HUE_STEP = 0.6180339887;

/** Saturation and the three lightness steps (cycled by key) of a section's colour, 0..1. */
export const SECTION_VIEW_SATURATION = 0.75;
export const SECTION_VIEW_LIGHTNESS = [0.42, 0.55, 0.68] as const;

/**
 * An assembly's biggest section is drawn neutral grey once the assembly has at least this many
 * bricks (the ship's hull), so the interesting small sections stand out against it. Smaller
 * assemblies (debris) have no "hull" and every section gets a hue.
 */
export const SECTION_VIEW_HULL_BRICKS = 500;

/** The hull's neutral colour, and the one colour shared by every one-brick section ("loose"). */
export const SECTION_VIEW_HULL_COLOR = 0x9aa0a6;
export const SECTION_VIEW_LOOSE_COLOR = 0xe8e2d0;

// --- Grab strength and impact breaking ---

/**
 * Strongest pull of the beam, as a multiple of the WEIGHT of the section that was grabbed (the
 * section: bricks welded together, see Assemblies; not the whole set). Force is mass x
 * tiles/s^2, so the limit is GRAB_SECTION_STRENGTH x sectionMass x GRAVITY.
 *
 * It is what makes a set's parts each have a weight of their own: grab the hull and the whole set
 * comes along, grab a wing tip and only that section's worth of pull exists, so the set is tugged
 * and tilted, not dragged. Measured hull section mass / whole set mass: ferrari 0.26 (the lowest),
 * excavator 0.39, ex 0.47, star 0.56, falcon 0.61, tow truck 0.67, police 0.83, y-wing 0.86. The
 * hull must carry the whole set, so the multiplier has to be at least 1 / 0.26 = 3.85; 4.5 leaves
 * the ferrari's hull a little headroom (it lifts its car, slowly) while the excavator's second
 * biggest section (20% of the set) still cannot lift it.
 */
export const GRAB_SECTION_STRENGTH = 4.5;

/** Weakest the beam is, as a force (mass x tiles/s^2): a loose brick (mass 0.02) still snaps to the hand. About a mass of 1.5. */
export const GRAB_STRENGTH_FLOOR = 30;

/**
 * Fastest a let-go set may be moving (tiles/s) and spinning (rad/s). It keeps the velocity it had
 * (thrown, swinging), but a stick swung at up to GRAB_STICK_MAX_SPEED would otherwise
 * fire a ship across the map; 30 is a hard throw, 8 a quick tumble.
 */
export const GRAB_RELEASE_MAX_SPEED = 30;
export const GRAB_RELEASE_MAX_SPIN = 8;

/**
 * The gravity gun holds a set on a rigid stick (PhysicsWorld.pullAt): every physics step the held
 * point is given exactly the velocity that puts it on the end of the stick by the end of that step,
 * and the body the spin that keeps it turned the way it was relative to the player's view. The only
 * limits are these caps, so a hard flick of the mouse cannot fire a body through a wall in one
 * step: GRAB_STICK_MAX_SPEED tiles/s (at 60 steps/s that is 2.5 tiles a step, still far quicker
 * than any hand) and GRAB_STICK_MAX_SPIN rad/s.
 */
export const GRAB_STICK_MAX_SPEED = 150;
export const GRAB_STICK_MAX_SPIN = 40;

/**
 * Seconds over which the stick's end velocity is averaged for a throw. Let go, a free set leaves
 * with the velocity the hand had over about this long (then GRAB_RELEASE_MAX_SPEED caps it), rather
 * than whatever the last physics step happened to need — which is zero on a frame that ran two.
 */
export const GRAB_THROW_SMOOTHING = 0.05;

/**
 * Impact breaking. A body that suddenly loses more than IMPACT_BREAK_SPEED tiles/s of its speed
 * breaks; below that nothing happens at all (no chipping). Bodies have linear damping, so a fall
 * tops out near 25 tiles/s: measured impact speeds (police and falcon alike, +-1) are 11 from a
 * 5 tile drop (the spawn drop, MODEL_HOVER 3, is a little under that), 14 from 8, 20 from 15, 24
 * from 25. 16 sits between "dropped from 8" and "dropped from 15": spawning, tumbling and being set
 * down never break; lifting a set well above the ground with the gravity gun and letting go does.
 */
export const IMPACT_BREAK_SPEED = 16;

/** Seconds after a stage is built in which nothing breaks from impact, whatever the model's hover. */
export const IMPACT_SPAWN_GRACE = 3;

/** Seconds after a break during which the same body cannot break again (bounces after one landing are one impact). */
export const IMPACT_COOLDOWN = 0.5;

/**
 * A set on the gravity gun's stick breaks on the speed its swing lost, but the swing counted is never more
 * than the speed the body was seen moving at before the contact plus this, tiles/s: the stick tracks a
 * hand with a small error, and a body held back by something was not carrying the hand's momentum.
 */
export const IMPACT_HELD_SLACK = 4;

/**
 * A set on the gravity gun's stick breaks only while it is touching something that is not part of itself
 * (the ground, other bricks, a frozen pile), never in the air. The contact counts when a collider of the set
 * has a contact point within this many tiles of touching, in the step the loss of speed is judged. 0.05 tile
 * is about a fifth of a plate: the solver keeps resting contacts at a skin's distance, so anything pressed
 * against something is well inside it, and a set a plate above the floor is not.
 */
export const IMPACT_CONTACT_GAP = 0.05;

/**
 * Kinetic energy (mass x tiles^2/s^2 / 2) beyond the break threshold that one brick costs to
 * tear out. Police set (21) dropped from 15 tiles (impact 19.6): 1300 -> 13 bricks; the falcon (250, 20.2):
 * 19000 -> 190 bricks; capped at IMPACT_MAX_BRICKS. A heavier set shatters more because it carries more energy.
 */
export const IMPACT_ENERGY_PER_BRICK = 100;

/** Most bricks one impact may release; the rest of a big structure stays together around the wound. */
export const IMPACT_MAX_BRICKS = 300;

/** Launch speed of released bricks, per tile/s of impact speed (a 24 tiles/s impact throws at 7.2, like a rocket's 7). */
export const IMPACT_BREAK_FORCE_PER_SPEED = 0.3;

/**
 * Seconds over which speed lost to a landing is added up (a contact takes a body's speed off across
 * a few frames, not one), and the loss in tiles/s below which a frame is not braking at all (gravity
 * and drag change speed by a fraction of a tile/s per frame; a hard stop by a dozen).
 */
export const IMPACT_BRAKING_WINDOW = 0.15;
export const IMPACT_BRAKING_MIN_LOSS = 1;

/**
 * Whole-structure fracture (systems/ImpactSystem.ts). The landing's deceleration loads every
 * connection between the brick that hits and the brick that is carried; a connection fails when the
 * mass it has to stop, times the deceleration, exceeds its strength. Strengths are in the same unit
 * as that load: mass x tiles/s^2, i.e. the largest mass one link can pull to a halt at a
 * deceleration of 1 tile/s^2. A typical brick weighs 0.02 and a landing decelerates at some hundreds
 * of tiles/s^2 (20 tiles/s lost in 0.05 s = 400). Scaling is physical: the load on a part grows with
 * its volume and its strength with the few links that hold it, so big sets break into more pieces.
 * Tuned on a 20 tile drop: the falcon (5279 bricks) goes to about 100 pieces with a main body of 1000-2600
 * and chunks of 100-600; the Ferrari (1400) sheds a few chunks of 20-110; spawn height breaks nothing.
 */
export const IMPACT_LINK_STRENGTH = 1600;

/** Strength of a movable link (hinge, ball, slide, clip): it holds a model together far worse than studs do. */
export const IMPACT_JOINT_STRENGTH = 240;

/**
 * Bricks within this many tiles of the contact point, measured along the direction of travel, are
 * the ones the ground stops directly: the roots the load is carried from. Wider than a plate so a
 * landing on one edge or a corner still grips a layer, not one brick.
 */
export const IMPACT_CONTACT_BAND = 1;

/**
 * Bending: a hanging part's load grows with how far its centre of mass sits sideways of the joint
 * that holds it, as 1 + lever / IMPACT_BEND_ARM. The arm is the width a joint resists a moment over
 * (about a 4-stud connection), so a wing 20 tiles out is carried at 1 + 20/2 = 11x a part straight
 * above its joint: cantilevers go first, towers stay.
 */
export const IMPACT_BEND_ARM = 8;

/**
 * Bounds on the stopping time the deceleration is worked out from, s. A one-frame stop is a
 * measuring artefact; a longer one is the solver smearing a hard stop over a few frames (the speed
 * comes off over IMPACT_BRAKING_WINDOW, but the peak a joint feels is a stop that is nearer the
 * contact's own stiffness), so the average over the window would understate the load.
 */
export const IMPACT_MIN_STOP_TIME = 0.03;
export const IMPACT_MAX_STOP_TIME = 0.06;

/** Speed, tiles/s per tile/s of impact speed, with which a chunk that broke off leaves the contact. */
export const IMPACT_CHUNK_KICK = 0.15;

/**
 * Colliders one frame may rebuild when a structure fractures along its weak joints.
 *
 * Every brick of a new piece needs a collider of its own on the piece's new body (Rapier cannot
 * move one between bodies), and a dropped Falcon sheds some five thousand bricks into well over a
 * hundred pieces at once: measured at 3.8 microseconds a collider, 20 to 70 ms of one frame.
 * The labels are decided in that frame, but the pieces are cut loose over the frames that follow,
 * this many bricks at a time, so the break plays out as a wave over about a tenth of a second
 * rather than as one hitch. A piece is never split across frames, so a frame can overshoot by
 * one piece. 1000 is about 4 ms.
 */
export const FRACTURE_COLLIDER_BUDGET = 1000;

// --- Mechanisms ---

/**
 * Gear and rack coupling (physics/Gears.ts). Every mesh is a two-sided velocity constraint solved
 * solved together, so whichever end is driven the other follows and the driver feels the
 * load. The meshes of a mechanism are solved together exactly (a small dense system), so a train of
 * any length settles inside one step. GEAR_POSITION_GAIN (1/s) closes the angle drift the velocity constraint leaves behind
 * (error x gain is added to the velocity error; 20 recovers a radian of lag in about 0.1 s without
 * ringing at 60 Hz). GEAR_MAX_ACCEL still bounds the torque, as inertia x acceleration.
 */
export const GEAR_POSITION_GAIN = 20;
/** Most the drift term may ask of a mesh's rate error, rad/s (see GearTrain.update). */
export const GEAR_MAX_DRIFT_RATE = 4;

/**
 * Most sections one grab may turn into moving bodies by following gears, racks and the joints
 * behind them (steering arms behind a rack, wheels behind an arm). Every body costs a multibody
 * link; past this the remainder stays merged with the section it hangs from, as before.
 */
export const MECHANISM_MAX_SECTIONS = 24;

/** Travel either way of a rack whose data gives no prismatic link, tiles (24 LDU: a steering rack's few studs). */
export const MECHANISM_RACK_TRAVEL = 0.3;

/**
 * Pair margin of a sliding section (ARTICULATION_PAIR_MARGIN's counterpart): a door in its rails
 * or a rack in its housing is a part that is guided by what it touches, and its boxes (fitted
 * inside the part's bounds) catch on every rail along the way. Every brick of the model within
 * this many tiles of a slider's brick at the start of the grab is passed through; the stops are the
 * link's limits, not the neighbours. Unlimited slides are not slid at all (welded).
 */
export const MECHANISM_SLIDE_PAIR_MARGIN = 0.15;

/**
 * Magnet pairs (two magnet bricks of different bodies, e.g. a star destroyer's detachable
 * pieces). While joined, a spring-damper pulls the two anchors together and the bodies back to
 * their built relative orientation, with natural frequency MAGNET_FREQUENCY (rad/s; 30 is stiff
 * but inside the integrator's limit at 1/60 s). The pair separates when the anchors are
 * MAGNET_BREAK_DISTANCE tiles apart: the spring force at that stretch (reduced mass x freq^2 x
 * distance) is the "break force", expressed as a distance so that it does not depend on how
 * heavy the pieces are, which is how a hand feels it. A separated pair re-joins when the anchors
 * come within MAGNET_SNAP_DISTANCE (smaller than the break distance, so it does not chatter) and
 * the bodies are turned within MAGNET_SNAP_ANGLE radians of how they were built. Within
 * MAGNET_ATTRACT_DISTANCE a loose pair is also turned towards that orientation (the hand does not
 * steer orientation, so a yanked piece arrives any way up).
 */
export const MAGNET_FREQUENCY = 30;
/**
 * Break at a spring pull of MAGNET_BREAK_ACCEL x the reduced mass (tiles/s^2: 150 is 7.5 g, so a magnet
 * holds a hanging piece's own weight with room to spare; the gravity gun's stick sets velocities
 * outright, so the gravity gun separates any piece however light). At MAGNET_FREQUENCY that
 * is a stretch of MAGNET_BREAK_ACCEL / freq^2 tiles. MAGNET_PASS_MARGIN (tiles) is how close two
 * bricks of the halves must be to be made to pass through each other while joined, and for
 * MAGNET_GRACE_STEPS physics steps after the break.
 */
export const MAGNET_BREAK_ACCEL = 150;
export const MAGNET_PASS_MARGIN = 0.05;
export const MAGNET_GRACE_STEPS = 30;
/** Steps a joined pair must be still before it is frozen where it is (0.5 s). */
export const MAGNET_REST_STEPS = 30;
export const MAGNET_SNAP_DISTANCE = 0.05;
export const MAGNET_SNAP_ANGLE = 1.2;
/** Pull towards a loose partner within MAGNET_ATTRACT_DISTANCE: acceleration, tiles/s^2. */
export const MAGNET_ATTRACT_DISTANCE = 0.6;
export const MAGNET_ATTRACT_ACCEL = 40;

/**
 * Wheels (data `wheels`): a tyre or rim gets a cylinder collider of the data's radius and width,
 * with this friction (the minimum rule of the brick surface would otherwise give a slick tyre).
 */
export const WHEEL_FRICTION = 1.2;

/** Built-in drag of a multibody prismatic joint, N s/tile (force per unit slide rate); see ARTICULATION_JOINT_DRAG. Measured in Mechanisms testing; 0 leaves it in. */
export const ARTICULATION_SLIDE_DRAG = 0;

/**
 * Hand on a thin axle: the grabbed point of a section turning on a hinge is treated as at least
 * GRAB_MIN_LEVER tiles from the hinge axis (a wheel's rim is about 0.5), and the pull's error is
 * magnified by the same ratio, up to DRIVE_LEVER_AMPLIFY, so that the angle asked for is the one
 * the real, tiny arm would ask. Without it an axle 0.03 tiles across turned a fifth of a radian
 * in 2.5 s under the full drive.
 */
export const GRAB_MIN_LEVER = 0.25;
export const DRIVE_LEVER_AMPLIFY = 8;

/** Fastest a gear or slider joint of a mechanism may be driven to, rad/s (tiles/s): about one radian per step. The solver's explicit torques go unstable past a few steps' worth. */
export const GEAR_MAX_RATE = 50;

/**
 * Loop-closing links (asset `closure`) during a grab are springs between their two pin points, not
 * joints: natural frequency CLOSURE_FREQUENCY (rad/s) and at most CLOSURE_MAX_ACCEL (tiles/s^2 on the
 * reduced mass), so a loop built a hair out of true gives rather than tearing the mechanism apart.
 */
export const CLOSURE_FREQUENCY = 6;
/**
 * The same for a `stiff` closure: a ball joint that closes a steering or suspension loop through a sliding rack (the tool marks
 * them). Its two sections turn about a ball whose dry friction (BALL_STICTION, 12 rad/s^2) swallows a pull below about
 * w^2 * error / lever = 12; at 6 rad/s that needs 13 LDU of error, which is the whole travel of a rack, so a spindle never turned.
 * 20 rad/s breaks the stiction at about 1 LDU of error and is still well inside the explicit solver's stable range at 60 Hz.
 */
export const CLOSURE_STIFF_FREQUENCY = 30;
export const CLOSURE_MAX_ACCEL = 400;

/** Fastest a hand-driven joint may go: turn (rad/s) and slide (tiles/s). Past it something has run away (see Hinge.update). */
export const ARTICULATION_MAX_TURN_RATE = 60;
export const ARTICULATION_MAX_SLIDE_RATE = 8;

/**
 * Fastest the far end of a hand-driven turning part may go, tiles/s (the joint's rate is capped at this over
 * its reach). The reach is measured from the body's origin, which for a part of a big set is the set's, so
 * a gear on a ship has a "reach" of its distance from the ship's middle: at 30 the hand's HAND_SPIN_SPEED
 * of 3 rad/s was capped to 1.8 on the titanium rig.
 */
export const ARTICULATION_MAX_TIP_SPEED = 60;

/**
 * Hand on a part that can only turn (see Assemblies.spinTowards): the angle of the hold target about the
 * axis is the joint's target angle. SPIN_GAIN (1/s) times the angle error is the rate asked for, at most
 * SPIN_MAX_RATE rad/s, reached by at most SPIN_MAX_ACCEL rad/s^2; the torque is capped at the beam's
 * strength times SPIN_LEVER tiles (a lever of the hand's own, since the axle has none).
 */
export const SPIN_GAIN = 8;
export const SPIN_MAX_RATE = 20;
export const SPIN_MAX_ACCEL = 300;
/**
 * The servo's integral term (Hinge.driveTo): it ramps up at DRIVE_RAMP times the hand's torque cap per second while the joint is
 * stalled (under a quarter of the rate asked for, which must exceed DRIVE_LAG_RATE rad/s or tiles/s), so a joint that carries a load through gears is
 * eventually turned with the full strength of the hand instead of inertia * SPIN_MAX_ACCEL, which for a light axle is next to nothing.
 */
export const DRIVE_RAMP = 0.5;
export const DRIVE_LAG_RATE = 0.2;
export const SPIN_LEVER = 0.25;

/**
 * An articulation whose body ever strays further than MECHANISM_ESCAPE tiles (plus its own reach)
 * from where it was at the start of the grab is put back as it was (Assemblies.watchdog): something has
 * run away. A body's mass is never less than MECHANISM_MIN_MASS (kg): a multibody solves a 0.02 kg gear
 * on a 9 kg hull poorly.
 */
export const MECHANISM_ESCAPE = 4;

/**
 * Fastest any body of a mechanism may be going, tiles/s and rad/s, before the watchdog calls it a
 * runaway. For a set carried on the gravity gun's stick (whose own body is allowed GRAB_STICK_MAX_SPEED),
 * it is the speed RELATIVE to the stick's body that counts: a ship flung across the room is not a runaway.
 */
export const MECHANISM_MAX_SPEED = 100;
export const MECHANISM_MAX_SPIN = 100;
export const MECHANISM_MIN_MASS = 0.05;
/**
 * Least mass, kg, of a body that carries the end of a `stiff` closure (a steering tie rod). The closure spring's reduced mass is
 * that of the lighter end, so a 0.02 kg rod pulling a 5 kg wheel on its spindle was too weak to turn it. About a wheel's own weight.
 */
export const MECHANISM_STEERING_MIN_MASS = 1;

// ---- Ropes: chains, strings, hoses and tubes (src3/tools/ropes.mjs makes the links, Assemblies runs them) ----

/**
 * Most rope segments one articulation makes live at once. A rope is 4 to 10 segments (the tool merges consecutive
 * links into groups). Every rope hangs from the same body (the hull), which puts all of a grab's ropes in ONE Rapier
 * multibody, and a multibody's cost grows with the square of its links: measured on the Volcano set (bench3.html, gravity
 * gun) 7 live segments cost 0.9 ms per physics step, 38 cost 31 ms. Soft impulse joints are linear but blew up (watchdog
 * ended the grab in under a second) even with segments weighed up to 0.4 kg. So: a rope is live whole or not at all, the
 * shortest first, up to this many segments in all; the rest stay rigid for that grab. A rope held in the hand alone is
 * always within it.
 */
export const ROPE_MAX_LIVE_SEGMENTS = 12;

/**
 * Damping of the relative turn of two neighbouring rope segments, 1/s (the torque is inertia times this times the
 * relative rate, so it does not depend on how heavy a segment is). A limp chain with none whips; 6 settles a swing in
 * about half a second, which looks like links dragging on each other.
 */
export const ROPE_DAMPING = 6;

/**
 * A stiff rope (hose, tube: `stiff` on its links) is a spring back to the bend it had when it was picked up: natural
 * frequency in Hz and damping ratio of the torque on each joint, again scaled by inertia so any mass behaves the same.
 * 2.5 Hz sags under its own tip's weight and springs back; the explicit integrator is stable to about 1/(2*dt) = 30 Hz.
 */
export const ROPE_STIFF_FREQUENCY = 2.5;
export const ROPE_STIFF_DAMPING_RATIO = 0.7;

/**
 * Largest bend a rope joint may be pulled to before it is pushed back, radians, and how hard (spring frequency, Hz,
 * on the overshoot only). A real chain link folds about 60 degrees on its neighbour, a hose less. Beyond this the
 * segments would fold through each other.
 */
export const ROPE_MAX_BEND = 1.1;
export const ROPE_LIMIT_FREQUENCY = 5;

/** Cap on the rope spring/damper acceleration, rad/s^2: a joint kicked by a contact must not be answered with a torque that flings the segment. */
export const ROPE_MAX_ACCEL = 1500;

/**
 * Least mass of a rope segment's body, kg (MECHANISM_MIN_MASS for everything else that is articulated). Soft joints hold a
 * chain of equal masses well and a chain hanging from a heavy hull badly, so the segments are weighed up to a fraction of
 * what they hang from; a real 17-stud hose weighs a few grams, a game one a few hundred.
 */
export const ROPE_MIN_MASS = 0.4;

// ---- Ball joints and treads (P4: Assemblies.steerBall, systems/TreadSystem) --------------------------------

/**
 * Viscous friction of a ball joint, 1/s: the torque is inertia times this times the two sections' relative rate, so a
 * 0.02 kg Bionicle limb and a 2 kg arm settle alike. 4 lets a limb swing a couple of times and come to rest in about a
 * second, which is what a stiff plastic ball does; rope joints use ROPE_DAMPING = 6 because links drag on one another.
 */
export const BALL_DAMPING = 4;

/**
 * Dry friction of a ball joint, rad/s^2 (times inertia gives the torque): it holds a pose a hand posed, and stops the
 * creep that viscous friction alone leaves under gravity. Deliberately below what gravity asks of a long limb (g / reach,
 * about 60 rad/s^2 for a 0.3-tile arm), so a limb hanging out to the side still drops, but a nearly hanging one stays.
 */
export const BALL_STICTION = 12;

/**
 * How hard a ball's cone limit pushes back, as the natural frequency in Hz of a spring on the overshoot (the same
 * scaling as ROPE_LIMIT_FREQUENCY: inertia times omega^2 times the overshoot, so mass does not matter). Beyond the
 * cone the sockets' rims would pass through the ball's stem. 6 Hz is stiff but, with the damping, stable at 60 Hz steps.
 */
export const BALL_LIMIT_FREQUENCY = 6;

/** Cap on the ball spring/damper acceleration, rad/s^2, for the same reason as ROPE_MAX_ACCEL. */
export const BALL_MAX_ACCEL = 1500;

/** Cone half-angle, radians, given to a spherical link whose data has none: a Technic ball's 45 degrees. */
export const BALL_DEFAULT_CONE = 0.785;

/**
 * The slowest a sprocket must turn against its band before the tread runs, rad/s. Below this the band is taken to
 * be still (a body at rest reports a few thousandths from solver noise); a tread that crept at that rate would
 * rewrite sixty link matrices a frame for nothing.
 */
export const TREAD_MIN_SPIN = 0.02;

/**
 * Smallest change of travel, LDU along the path, that is worth re-posing a loop for. A link is about 16 LDU long, so
 * 0.05 LDU (0.0006 tile) is invisible and keeps a creeping sprocket from costing a frame's worth of matrices.
 */
export const TREAD_MIN_TRAVEL = 0.05;

// ---- All-sets showcase (scene/stages/AllSetsStage) ---------------------------------------------------------

/** Widest a row of sets may grow before the next row starts, tiles. The ground is GROUND_SIZE (400) across, so rows centred on x = 0 stay on it. */
export const ALL_SETS_ROW_WIDTH = 340;

/** Clear ground kept between neighbouring sets, in a row and between rows, tiles: room to walk and to fly a rocket between two. */
export const ALL_SETS_MARGIN = 6;

/** Height of a showcase set's underside above the ground, tiles. Not zero, so the lowest brick is not coplanar with the floor; frozen at once, so it never falls. */
export const ALL_SETS_HOVER = 0.02;

/** Half-width of the ground grid drawn under the showcase, tiles: the ground itself (GROUND_SIZE / 2), as the layout is not known until the sets have loaded. */
export const ALL_SETS_MAP_SIZE = 200;

/** Where the player starts, tiles in front of the first row (and so the nearest row's -Y edge): far enough back to see the row's sets whole. */
export const ALL_SETS_PLAYER_BACK = 24;

/** The most time one slice of the showcase build may hold the frame, ms; a set that is bigger than this is built whole anyway (it cannot be split), and the overshoot is what the bench reports as the worst build frame. */
export const ALL_SETS_SLICE_MS = 8;

/**
 * How many shared geometry files (public/parts/<id>.bin) one set fetches at once. The browser caps
 * connections per host (6 over HTTP/1.1) and queues the rest anyway; the cap stops a set with a
 * thousand shapes from filling that queue ahead of the next set's requests, so the next set's file
 * is not stuck behind them.
 */
export const BRICKS_FETCH_CONCURRENCY = 12;

/**
 * How many sets ahead of the one being built the showcase starts loading. The load is network and
 * a little typed-array work, the build is the main thread, so they overlap; more than a few ahead
 * only holds memory for sets that are not wanted yet.
 */
export const ALL_SETS_LOOKAHEAD = 3;

/** A set whose synchronous build takes longer than this, ms, is listed by name in the bench's report (each is a frame the player would feel). */
export const ALL_SETS_HEAVY_MS = 50;

// ---- Level of detail and culling of the batched bricks (render/StaticBatch) ---------------------------------

/**
 * Side of a cell of the grid the settled bricks are filed in, tiles. A cell is the unit of culling and of level of detail:
 * what is tested against the camera is one cell's bounds, never a brick. Measured on the all-sets field (47 000 bricks) a
 * pass over 16-tile cells (110 of them) and over 8-tile cells (358) both cost well under a millisecond and only on the
 * frames the camera has moved a few tiles; 8 draws a fifth less from the side, because a cell is never judged farther
 * than its nearest brick and a bigger cell has a nearer nearest brick. Smaller cells cull tighter and cost more per pass.
 */
export const RENDER_CELL_SIZE = 8;

/**
 * Distance from the camera, tiles, at which a cell's bricks go from full detail to the cheaper shape without logos and
 * with 8-sided studs (level 1; only shapes that level 1 trims by a third or more have one). A stud is a quarter of a tile
 * across, so at 30 tiles it is about six pixels at 1080p and 16 sides against 8 cannot be told apart. Measured from the
 * cell's nearest point, so a cell is never cheaper than its closest brick deserves.
 */
export const RENDER_LOD1_DISTANCE = 30;

/**
 * Distance, tiles, at which a cell loses its studs and underside tubes altogether and its heavy parts are decimated to a
 * hundred triangles or so (level 2): outline and colour only. A stud is three pixels here and the fog is starting (60 tiles,
 * scene/World), which blurs the change.
 */
export const RENDER_LOD2_DISTANCE = 65;

/**
 * Past this distance, tiles, a cell is not drawn at all. Just beyond the fog's far plane (260, scene/World), where the
 * scene is the fog colour anyway.
 */
export const RENDER_MAX_DISTANCE = 280;

/**
 * Hysteresis on every distance above, as a fraction of it: a cell changes level at distance*(1+h) going outwards and
 * distance*(1-h) coming back, so a camera standing on a boundary does not flicker the cell between two shapes.
 */
export const RENDER_LOD_HYSTERESIS = 0.08;

/**
 * Cells are re-judged only when the camera has moved this far, tiles, or turned RENDER_REEVAL_ANGLE, since the last time
 * (or a cell appeared). Between passes the frame costs nothing for any of this.
 */
export const RENDER_REEVAL_DISTANCE = 3;

/** Degrees of camera turn that make the cells be re-judged. Kept below RENDER_CULL_MARGIN so a cell never shows late. */
export const RENDER_REEVAL_ANGLE = 4;

/**
 * Degrees added to every side of the camera's view when cells are tested against it, so a cell just outside the screen is
 * already drawn when the camera turns by less than RENDER_REEVAL_ANGLE and no re-judging has happened yet.
 */
export const RENDER_CULL_MARGIN = 8;
