import { Light, type Vector3 } from "three";
import { defineComponent, type Tag } from "@2/ecs/Ecs";
import type ViewModel from "@2/weapons/ViewModel";
import type WeaponStrategy from "@2/weapons/WeaponStrategy";

/**
 * Can be broken into pieces made from its own mesh (see BreakSystem).
 *
 * Only whole props have this. The pieces they leave behind do not, so a thing comes apart exactly
 * once: shooting the rubble shoves it around rather than splitting it further.
 */
export type Breakable = {
    /** A single bullet is enough. Otherwise it takes an explosion. */
    fragile: boolean;
    /** How many pieces it comes apart into. */
    pieces: number;
};

export const Breakable = defineComponent<Breakable>("breakable");

/**
 * A piece of something that was broken. It leads a two-state life: *flying* — a dynamic body,
 * thrown, tumbling, colliding — and *frozen* — pinned where it rests as fixed scenery, which is
 * what makes a settled pile silent and nearly free (see systems/FreezeSystem.ts).
 *
 * A piece keeps its body for its whole life — it is never taken out of the physics world — so it
 * is always ready to be shoved by a shot, a blast or a boot. It is only ever removed by its
 * Lifetime running out. It is drawn by a batch from the moment it exists: see the Batched
 * component and systems/BatchSystem.ts.
 */
export type Debris = {
    /**
     * Seconds it has been moving too slowly to count as going anywhere. Reaching FREEZE_DWELL is
     * the ordinary way a piece earns freezing; reset the moment it picks up again.
     */
    still: number;
    /**
     * While flying: where the piece was last seen actually getting somewhere, and how long it has
     * stayed within FREEZE_WANDER of that spot — the second way to earn freezing, for a piece
     * vibrating between neighbours that never lets its speed drop. While frozen: the resting spot
     * itself. The anchor is the piece's own scratch vector, written only by FreezeSystem.
     */
    anchor: Vector3;
    wander: number;
    /**
     * Whether FreezeSystem froze this piece and has not yet seen it disturbed. Kept on the
     * component as well as the body because the two can briefly disagree: a blast or a shot
     * unfreezes the body directly, and the gap between the two is how FreezeSystem notices and
     * starts watching the piece for departure (see systems/FreezeSystem.ts).
     */
    frozen: boolean;
    /**
     * Whether the piece was recently unfrozen and has yet to actually leave its resting spot.
     * The moment it does, the rubble that was stacked on top of it is told its support has gone.
     */
    departWatch: boolean;
};

export const Debris = defineComponent<Debris>("debris");

/**
 * A piece of rubble whose drawn pose can still change: flying, knocked loose, or shrinking away at
 * the end of its life. A piece carries it from birth, drops it once it is frozen and its final
 * matrix is written (BatchSystem), and gets it back when it is knocked loose (FreezeSystem) or
 * starts to shrink (LifetimeSystem).
 *
 * This is what lets a settled pile cost nothing per frame. The systems that look after moving
 * rubble walk this tag instead of every Debris, and a pile of thousands of frozen pieces is not
 * in it. Before the tag, each of them walked the whole pile every frame only to skip it, which
 * on a broken-up Falcon added up to well over a millisecond a frame for rubble that never moved.
 */
export const Moving = defineComponent<Tag>("moving");

/**
 * What a prop is, when it came from a model worth asking about.
 *
 * This is what makes a loaded set readable as a set rather than as a lump of geometry: an LDraw
 * file is a list of part references, so every brick already knows which catalogue part it is and
 * what colour it was ordered in. On the entity, that survives into the game — count the parts
 * still on a model, tint one kind, make one kind indestructible.
 */
export type Identity = {
    /** Catalogue part number, e.g. "3001" for a 2x4 brick. */
    partId: string;
    /** Colour code in the source format, e.g. "4" for red. */
    colorCode: string;
};

export const Identity = defineComponent<Identity>("identity");

/** Survives a stage rebuild: the lights, and the player. */
export const Persistent = defineComponent<Tag>("persistent");

/** A light that lives in the world like anything else, so it is placed and freed the same way. */
export type LightSource = {
    light: Light;
};

export const LightSource = defineComponent<LightSource>("lightSource");

/**
 * The player: where it is looking, and what it is holding. Weapons are interchangeable strategies
 * (see weapons/WeaponStrategy); the view model shows the one that's out.
 */
export type PlayerControl = {
    /** Turn around +Z, starting at +X. */
    yaw: number;
    /** Tilt up towards +Z. */
    pitch: number;
    weapons: WeaponStrategy[];
    weaponIndex: number;
    viewModel: ViewModel;
    /** Whether the mouse was already down last frame, so single-shot weapons need a fresh click. */
    triggerHeld: boolean;

    /** Creative-style flight: weightless, with Space and Shift for up and down. */
    flying: boolean;
    /** Whether Space was already down last frame, so a tap can be told from a hold. */
    jumpHeld: boolean;
    /** When Space was last tapped, for spotting the double tap that toggles flight. */
    lastJumpTap: number;
};

export const PlayerControl = defineComponent<PlayerControl>("playerControl");
