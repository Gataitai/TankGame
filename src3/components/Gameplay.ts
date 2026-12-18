import { Light, type Vector3 } from "three";
import { defineComponent, type Tag } from "@3/ecs/Ecs";
import type { Assembly, Brick } from "@3/physics/Assemblies";
import type ViewModel from "@3/weapons/ViewModel";
import type Hand from "@3/weapons/Hand";
import type WeaponStrategy from "@3/weapons/WeaponStrategy";

/** A brick of the model. The entity draws it; its assembly simulates it (see physics/Assemblies.ts). */
export type BrickRef = {
    brick: Brick;
};

export const BrickRef = defineComponent<BrickRef>("brickRef");

/**
 * An assembly: one rigid body made of bricks. This lives on the assembly's own entity, which also
 * carries the PhysicsBody and a Transform that is the pose of the body.
 */
export type AssemblyRef = {
    assembly: Assembly;
};

export const AssemblyRef = defineComponent<AssemblyRef>("assemblyRef");

/**
 * The rest bookkeeping of an assembly (a loose brick, a broken-off wing, or the whole ship): flying,
 * then frozen where it comes to rest (see FreezeSystem).
 */
export type Resting = {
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
     * Seconds until a piece that earned rest but had no footing may ask again. Its own clock, so
     * the stillness and wander clocks above keep meaning only what they say.
     */
    retry: number;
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
    /**
     * Freeze it where it is at the next opportunity, with no dwell and no footing required. For
     * something a hand has put down in mid-air (see Assemblies.freezeInPlace).
     */
    forceFreeze: boolean;
};

export const Resting = defineComponent<Resting>("resting");

/**
 * An assembly whose pose can still change: flying, knocked loose, or frozen this frame and owed
 * one last matrix write. An assembly carries it from creation until BatchSystem has drawn it
 * frozen, and gets it back when FreezeSystem knocks it loose.
 *
 * This is what lets a settled pile cost nothing per frame. FreezeSystem and BatchSystem walk this
 * tag rather than every Resting, and a pile of thousands of frozen assemblies is not in it.
 */
export const Loose = defineComponent<Tag>("loose");

/**
 * Marks what a stage rebuild keeps: the lights. The player is Persistent too, but World.resetStage
 * deliberately destroys it with the rest so it returns to its start.
 */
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
    /** The left-click weapons (1, 2, 3, wheel). */
    weapons: WeaponStrategy[];
    weaponIndex: number;
    /** Always on the right mouse button, whichever weapon is out: works a mechanism within arm's length. */
    hand: Hand;
    viewModel: ViewModel;
    /** Whether the mouse was already down last frame, so single-shot weapons need a fresh click. */
    triggerHeld: boolean;

    /** Noclip (N): flying, with the player's collider switched off so it passes through everything. */
    noclip: boolean;

    /** Creative-style flight: weightless, with Space and Shift for up and down. */
    flying: boolean;
    /** Whether Space was already down last frame, so a tap can be told from a hold. */
    jumpHeld: boolean;
    /** When Space was last tapped, for spotting the double tap that toggles flight. */
    lastJumpTap: number;
};

export const PlayerControl = defineComponent<PlayerControl>("playerControl");
