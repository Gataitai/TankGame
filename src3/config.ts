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

// ---- Grabber -----------------------------------------------------------------------------

/** How far the grabber's ray reaches, in tiles: far enough to take a model and carry it across the map. */
export const GRAB_RANGE = 400;

/** Closest the held point may be pulled to the eye, in tiles. Closer and a big piece fills the screen. */
export const GRAB_MIN_DISTANCE = 1.5;

/** Furthest the held point may be pushed from the eye, in tiles. */
export const GRAB_MAX_DISTANCE = 400;

/**
 * Grab distance change per mouse-wheel notch (the wheel reports about 100 per notch; see Grabber):
 * the larger of GRAB_SCROLL_STEP tiles and GRAB_SCROLL_FRACTION of the current distance, so the
 * hold is fine near the hand and quick when far (a notch at 200 tiles moves it 24).
 */
export const GRAB_SCROLL_STEP = 1.2;
export const GRAB_SCROLL_FRACTION = 0.12;

/**
 * Free grab (a whole assembly in the hand): how the held point is steered to the crosshair.
 *
 * It is a velocity drive, not a force one: each frame the point's velocity is set to `gain` times
 * the way to the target (so the error decays exponentially, which is critically damped: it arrives
 * without overshooting), capped at `maxSpeed`, and never changed by more than `maxAccel` per second,
 * so a 250 kg ship is lifted smoothly and a loose brick is not snapped to the cursor. Because it
 * sets velocities, mass does not enter into it: the ship and a single brick follow the same law.
 * Units: gain 1/s, speeds tiles/s, accel tiles/s².
 */
export const GRAB_FREE_DRIVE = { gain: 8, maxSpeed: 35, maxAccel: 220 } as const;

/**
 * Free grab, orientation: the same law for rotation. The body is turned towards "the way the view
 * has turned since the grab, applied to how the body was turned at the grab". gain 1/s, speeds rad/s,
 * accel rad/s². Slow on purpose: a ship swung round at the end of a 30 tile beam moves fast.
 */
export const GRAB_FREE_TURN = { gain: 5, maxSpin: 2.5, maxSpinAccel: 12 } as const;

/**
 * Articulated grab (a hinged or turntable section): the drive on the grabbed body at the held
 * point (PhysicsWorld.driveTowards). It is a *force*, because the parts are links of multibody
 * joints, which discard impulses and velocity changes; the joints are reduced-coordinate, so
 * however hard the pull the parts cannot separate. The force is mass times the acceleration that
 * closes the gap between the point's velocity and `gain` x the way to the target (capped at
 * `maxSpeed`) in GRAB_JOINT_RELAX seconds, capped at `maxAccel`. gain 1/s, speed tiles/s, accel tiles/s².
 */
export const GRAB_JOINT_DRIVE = { gain: 5, maxSpeed: 12, maxAccel: 40 } as const;

/**
 * Seconds in which the articulated drive tries to close the gap between the held point's velocity
 * and the wanted one. The force is computed from the body's own mass, but a swinging panel
 * answers a push as if it were lighter than that (a lever moves more at its tip than a point mass
 * would), so the correction has to be spread over several 1/60 s steps or it overshoots every step
 * and buzzes: 0.1 s is six steps, which stays stable for a part down to a sixth of its nominal mass.
 */
export const GRAB_JOINT_RELAX = 0.1;

/**
 * When a section is pulled "until it can't move any more", and then the whole assembly is picked up.
 *
 * An articulated grab turns into a free grab of the whole assembly when the held point stays
 * more than GRAB_LIFT_ERROR tiles from where the hand wants it for GRAB_LIFT_DWELL seconds while
 * closing the gap slower than GRAB_LIFT_SPEED tiles/s: the hinge is at its limit, or the part is
 * blocked. The error is large enough that ordinary lag behind a quick flick of the crosshair
 * does not count (the drive is at 12 tiles/s there, far above the speed bar), and the dwell is
 * long enough to ride out the first frames of a pull, where the part is still accelerating.
 */
export const GRAB_LIFT_ERROR = 0.6;
export const GRAB_LIFT_SPEED = 0.4;
export const GRAB_LIFT_DWELL = 0.15;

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
 * Whether the sliding link kinds slide while a section is being grabbed: a pin (`cylindrical`:
 * free to turn and to slide along its axis) and `prismatic` (slide only). Off: pins only turn and
 * prismatic links are welded (so such a section is grabbed together with its parent). Rapier's
 * generic and prismatic joints have no travel limits here, so a sliding section gets pulled out
 * of its holes without end (measured: 3 tiles of slide on the radar dish in a few seconds), which
 * is a detached part, not a moving one. On means unlimited travel.
 */
export const ARTICULATION_PINS_SLIDE = false;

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
export const GRAB_BEAM_ORIGIN = { right: 0.2, down: 0.16, forward: 0.3 } as const;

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
 * (thrown, swinging), but a hand that was chasing a target at GRAB_PULL_MAX_SPEED would otherwise
 * fire a ship across the map; 30 is a hard throw, 8 a quick tumble.
 */
export const GRAB_RELEASE_MAX_SPEED = 30;
export const GRAB_RELEASE_MAX_SPIN = 8;

/**
 * How the held point is pulled to the target: the point's velocity is steered towards
 * GRAB_PULL_GAIN x the way to go (1/s, at most GRAB_PULL_MAX_SPEED tiles/s) within GRAB_PULL_RELAX
 * seconds, by an acceleration of at most GRAB_PULL_MAX_ACCEL tiles/s^2. A gain of 4 with a relax of
 * 0.06 s is critically damped (natural frequency 8 rad/s): the smooth approach of the old
 * velocity-setting hand, but made of force, so the strength cap is what limits it.
 */
export const GRAB_PULL_GAIN = 4;
export const GRAB_PULL_RELAX = 0.06;
export const GRAB_PULL_MAX_SPEED = 35;
export const GRAB_PULL_MAX_ACCEL = 220;

/**
 * Angular damping a held body gets (1/s of spin lost), restored when it is let go. It keeps a thing
 * hanging off the beam from swinging forever; orientation is not steered, so a heavy set still
 * pivots and hangs from the point it was taken by.
 */
export const GRAB_HELD_ANGULAR_DAMPING = 2.5;

/**
 * Impact breaking. A body that suddenly loses more than IMPACT_BREAK_SPEED tiles/s of its speed
 * breaks; below that nothing happens at all (no chipping). Bodies have linear damping, so a fall
 * tops out near 25 tiles/s: measured impact speeds (police and falcon alike, +-1) are 11 from a
 * 5 tile drop (the spawn drop, MODEL_HOVER 3, is a little under that), 14 from 8, 20 from 15, 24
 * from 25. 16 sits between "dropped from 8" and "dropped from 15": spawning, tumbling and being set
 * down never break; lifting a set well above the ground with the grabber and letting go does.
 */
export const IMPACT_BREAK_SPEED = 16;

/** Seconds after a stage is built in which nothing breaks from impact, whatever the model's hover. */
export const IMPACT_SPAWN_GRACE = 3;

/** Seconds after a break during which the same body cannot break again (bounces after one landing are one impact). */
export const IMPACT_COOLDOWN = 0.5;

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
 * link's limits, not the neighbours. Unlimited slides are not slid at all (welded; see ARTICULATION_PINS_SLIDE).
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
 * holds a hanging piece's own weight with room to spare, and well under the beam's acceleration
 * cap of GRAB_PULL_MAX_ACCEL, so the hand separates any piece however light). At MAGNET_FREQUENCY that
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
export const CLOSURE_MAX_ACCEL = 400;

/** Fastest a hand-driven joint may go: turn (rad/s) and slide (tiles/s). Past it something has run away (see Hinge.update). */
export const ARTICULATION_MAX_TURN_RATE = 60;
export const ARTICULATION_MAX_SLIDE_RATE = 8;

/** Fastest the far end of a hand-driven turning part may go, tiles/s (the joint's rate is capped at this over its reach). */
export const ARTICULATION_MAX_TIP_SPEED = 30;

/**
 * Hand on a part that can only turn (see Assemblies.spinTowards): the angle of the hold target about the
 * axis is the joint's target angle. SPIN_GAIN (1/s) times the angle error is the rate asked for, at most
 * SPIN_MAX_RATE rad/s, reached by at most SPIN_MAX_ACCEL rad/s^2; the torque is capped at the beam's
 * strength times SPIN_LEVER tiles (a lever of the hand's own, since the axle has none).
 */
export const SPIN_GAIN = 8;
export const SPIN_MAX_RATE = 20;
export const SPIN_MAX_ACCEL = 300;
export const SPIN_LEVER = 0.25;

/**
 * An articulation whose body ever strays further than MECHANISM_ESCAPE tiles (plus its own reach)
 * from where it was at the start of the grab is put back as it was (Assemblies.watchdog): something has
 * run away. A body's mass is never less than MECHANISM_MIN_MASS (kg): a multibody solves a 0.02 kg gear
 * on a 9 kg hull poorly.
 */
export const MECHANISM_ESCAPE = 4;
export const MECHANISM_MIN_MASS = 0.05;
