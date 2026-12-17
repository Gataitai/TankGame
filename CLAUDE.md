# TankGame

A three.js + Rapier first-person sandbox where LEGO-like brick structures are shot apart into
debris. Vite, TypeScript strict, no framework.

## Repo layout: three independent games

| Folder | Alias | Entry | Dev script | State |
| ------ | ----- | ----- | ---------- | ----- |
| `src/`  | `@/`  | `index.html` → `/src/main.ts`    | `npm run dev`  | older tank game |
| `src2/` | `@2/` | `sandbox.html` → `/src2/main.ts` | `npm run dev2` | **the live one — work here unless told otherwise** |
| `src3/` | `@3/` | `sandbox3.html` → `/src3/main.ts`| `npm run dev3` | planned port of src2's Falcon scene to cannon-es; **directory does not exist yet** |

**No source folder imports from another.** Shared code would have to move to a new top-level
folder; copying between them is the current convention. Aliases are declared in both
[vite.config.ts](vite.config.ts) and [tsconfig.json](tsconfig.json) — add to both or neither.

Always import within src2 via `@2/...`, never relative paths that climb out of a folder.

## Conventions

- **Z is up.** Not three.js's default Y-up. `position.z` is height everywhere; ground plane is XY.
- **1 unit = 1 tile.** `GRAVITY = 20` (deliberately heavier than real for game feel).
- Every tunable lives in [src2/config.ts](src2/config.ts) as a documented `export const`. Magic
  numbers in systems are a smell — add a named constant with a comment explaining the units and
  why that value.
- Comments explain *why*, in prose, at the top of the file or above a non-obvious block. Match that
  density; this codebase is heavily commented by intent.
- `noUnusedLocals` / `noUnusedParameters` are on, so dead imports break the build.

## Architecture

### ECS

[src2/ecs/Ecs.ts](src2/ecs/Ecs.ts) — hand-rolled, ~230 lines. An entity is a number; a `Component<T>`
is only a typed key, and the Ecs instance owns the data (one `Map` store per component type).

Two rules that matter:
- `destroy()` only *marks*; `flush()` at frame end really removes. Destroying entities while
  iterating is therefore safe.
- `onRemove` on a component type frees whatever the value owns (geometry, physics body). Cleanup
  belongs there, never at the call site. `take()` is the deliberate escape hatch — it hands the
  value over *without* cleanup, which is how a destroyed mesh survives to be fractured
  ([BreakSystem.ts](src2/systems/BreakSystem.ts)).

Component definitions live in [components/](src2/components) (`Spatial.ts`, `Visual.ts`,
`Gameplay.ts`). Prefabs in [prefabs/](src2/prefabs) assemble entities.

### Globals

[scene/Game.ts](src2/scene/Game.ts) holds `ecs`, `physics`, `scene`, `camera`, `hud`. Systems,
prefabs and weapons reach them through `game()` — importing `World` instead would create a cycle.

### System pipeline

Order is fixed in [scene/World.ts](src2/scene/World.ts) and is load-bearing:

`PlayerSystem` → `ColliderStreamSystem` → `MotionSystem` → `PhysicsSystem` → `FreezeSystem` →
`LifetimeSystem` → `ParticleSystem` → `BreakSystem` → `BatchSystem`

### Physics

- Rapier 3D via `@dimforge/rapier3d-compat` (WASM).
- **Step via `world.physicsPipeline.step(...)` directly, not `World.step()`.** Rapier's wrapper
  makes four per-body WASM passes; at 5000+ bodies that measured 1.55 ms/step versus ~0.05 ms for
  the raw pipeline. Don't "simplify" this back.
- Fixed timestep `PHYSICS_STEP = 1/60` with banked time, capped at
  `MAX_PHYSICS_STEPS_PER_FRAME`; render poses are an `alpha` blend between two snapshots, so a
  `Transform` can trail the body by up to one step.
- [physics/Rigid.ts](src2/physics/Rigid.ts) wraps a body + collider and is the entire physics
  vocabulary used outside `physics/`. Nothing outside that folder should touch Rapier types.
- Collision groups are packed `(membership << 16) | filter`.
- **Debris uses soft CCD, not full CCD.** Full CCD shape-casts every fast body and substeps the
  ones that hit something, which a blast's worth of rubble cannot afford. Don't switch `softCcd`
  back to `ccd: true` in [debris.ts](src2/prefabs/debris.ts).
- **Solver iterations are graded by how much rubble is loose** (`PhysicsWorld.tuneSolver`, fed by
  `FreezeSystem` via `reportLooseDebris`), and extra catch-up steps are gated on
  `PHYSICS_CATCHUP_BUDGET_MS` so an expensive step is never multiplied by four.
- There is deliberately **no debris-vs-debris collision switch**. It was tried twice (globally, and
  by distance to the player); both let pieces settle inside each other and pop when contacts came
  back. See the note in [config.ts](src2/config.ts).

### Rest is freezing, not sleeping

The single most important design decision in the project, and easy to undo by accident.

Debris at rest has its body type switched **Dynamic → Fixed** (`Rigid.freeze()`), making it
immovable in exactly the way the ground is. Sleeping cannot substitute: a sleeping Rapier body is
still *dynamic* — in the contact graph, solver-movable, and wakeable by any neighbour — which is
what caused piles to jitter and creep in chain reactions. Freezing also makes piles cheap (a fixed
body is a broad-phase entry and nothing more) and lets them honestly support things stacked on top.

[systems/FreezeSystem.ts](src2/systems/FreezeSystem.ts) owns the whole lifecycle; its header comment
is the real spec. In brief:
- Freezing is earned by stillness (`FREEZE_SPEED`/`FREEZE_SPIN` for `FREEZE_DWELL`) or by going
  nowhere (`FREEZE_WANDER` circle for `FREEZE_WANDER_DWELL`), for pieces wedged between neighbours.
- It is granted only on **proof of footing**: a short downward ray (`PhysicsWorld.supportOf`)
  must find immovable support. Freezing mid-air is impossible by construction.
- Four things knock a piece loose: a removal disturbance, a departure disturbance, the player
  wading in, or a blast/shot unfreezing the body in the physics layer. Disturbances propagate **one
  layer at a time** — no graph of who-rests-on-whom is kept anywhere.
- **Freeze through `PhysicsWorld.freeze()`, never bare `Rigid.freeze()`.** A body that was ever
  dynamic keeps every contact pair it made while moving, plus a slot in Rapier's per-step
  bookkeeping, after `setBodyType(Fixed)` — measured at ~5 ms/step for a settled Falcon pile.
  `PhysicsWorld.freeze()` switches the body off for exactly one step, which makes Rapier drop all
  of it.
- `Rigid.isDynamic` reports the body's *nature*, so frozen rubble still answers `true` and blasts
  reach it. Checks for "can I skip this body" use `body.frozen || body.isSleeping`.

Player interaction is deliberately **not** gated on player speed: a player pressing into a pile is
stopped in the same step the contact forms, so a speed test would read the very player it exists for
as standing still.

### Rendering

- [render/StaticBatch.ts](src2/render/StaticBatch.ts) + [BatchSystem](src2/systems/BatchSystem.ts) —
  instanced batching for static/frozen geometry.
- [systems/ColliderStreamSystem.ts](src2/systems/ColliderStreamSystem.ts) — streams colliders in and
  out around the player, so a 5000-brick LDraw model doesn't need 5000 live colliders. **Rubble-driven
  passes are throttled to `COLLIDER_STREAM_INTERVAL`**: airborne debris changes its hot-cell set every
  frame, so without the throttle every explosion re-walks all 5345 deferred bricks every frame. That
  was measured at 10.9 ms/frame — more than the physics it was feeding.
- [loaders/Ldraw.ts](src2/loaders/Ldraw.ts) + `public/models/*.mpd`. `scripts/pack-ldraw.sh` and
  `scripts/packLDrawModel.mjs` produce the `*_packed.mpd` variants; `LDRAW_SCALE = 0.0125`.

## Working on this

Typecheck (there are no tests):

```bash
npx tsc --noEmit
```

The dev server on port 5173 is often already running from the user's own terminal — check before
starting one, and reuse it rather than fighting for the port.

**`/bench.html` runs the whole game headless** ([bench/main.ts](src2/bench/main.ts),
[Headless.ts](src2/scene/Headless.ts)) — real World, real stages, real pipeline, a stub renderer.
`window.bench`: `await bench.stage("falcon")`, `await bench.blast()`, `bench.idle()`. Returns
per-system totals plus the worst frame. **Use this instead of hand-built harnesses** — an ad-hoc
harness missing `ColliderStreamSystem` once measured the frame as 8× cheaper than it is and sent a
whole investigation the wrong way. Caveats: it cannot see GPU time, and **the first blast after a
stage build is dominated by JIT warmup** — always discard it and measure repeated shots on a
standing scene.

**Press P in game for the frame profiler** ([FrameProfiler.ts](src2/utils/FrameProfiler.ts)). It
shows what the *worst* frame of the last 4 seconds was spent on, broken down per system plus
`render`. Averages are useless for diagnosing hitches — a rocket costs a handful of frames out of a
hundred and gets averaged away. Off by default and free when off.

**The in-app browser pane has no WebGL**, so the game cannot be rendered or screenshotted there and
`World.initializeRenderer` throws. To verify physics behaviour, build a headless harness inside the
page with `javascript_tool`: import the real modules and step `PhysicsSystem` / `FreezeSystem`
manually. One trap — Vite serves modules with `?t=` cache-bust stamps, and a plain-path import
produces a *different* `Component` object with a different store id, so every query silently reads
zero. Fetch a prefab's source as text, regex out its exact stamped import URLs, and import those.
