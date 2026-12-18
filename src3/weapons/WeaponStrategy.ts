import { Vector3 } from "three";

/**
 * One pull of the trigger. The vectors belong to the caller and are reused between shots, so a
 * weapon must copy anything it wants to keep (prefabs copy what they are given, so passing these
 * straight into one is fine).
 */
export type Shot = {
    /** Where to aim from: the camera, so shots go exactly where the crosshair points. */
    origin: Vector3;
    /** Normalised aim direction. */
    direction: Vector3;
    /** The visible muzzle of the held weapon. Projectiles and muzzle effects start here. */
    muzzle: Vector3;
};

/** Where the player is looking, for whatever acts on a held button rather than a click (see GravityGun, Hand). */
export type Aim = {
    origin: Vector3;
    /** Normalised view direction. */
    direction: Vector3;
    yaw: number;
    pitch: number;
};

/**
 * How a weapon turns a trigger pull into something happening in the world. Swap the strategy and
 * the same holder shoots something else: a hitscan gun hits instantly, a launcher sends a
 * projectile on its way (see HitscanGun and RocketLauncher).
 */
interface WeaponStrategy {
    /** Name shown in the HUD. */
    readonly name: string;

    /** Whether holding the trigger keeps firing. Single-shot weapons need a fresh click. */
    readonly automatic: boolean;

    /** How far the weapon is pushed back in the holder's view when it goes off, in world units. */
    readonly recoil: number;

    /**
     * Fires. Returns whether it actually went off: false while reloading or at the limit of live
     * projectiles, so the holder knows not to play the recoil.
     */
    fire(shot: Shot): boolean;

    /** Advances reload timers. Called every frame by whoever holds the weapon. */
    update(deltaT: number): void;

    /**
     * Optional. For a weapon that works on holding the button instead of clicks (the gravity gun):
     * called every frame while it is in hand, before the physics step, with whether the left button
     * is down, INSTEAD of fire.
     */
    hold?(aim: Aim, down: boolean, deltaT: number): void;

    /** Optional. Whether the weapon is holding something: while it is, the wheel goes to `scroll`, not to the weapon switch. */
    readonly holding?: boolean;

    /** Optional. The wheel while `holding` (push or pull what is held). */
    scroll?(deltaY: number): void;

    /** Optional. The weapon is being put away (another was selected): let go of whatever it holds. */
    deactivate?(): void;

    /** Optional. The player is going away: release whatever the weapon owns. */
    dispose?(): void;
}

export default WeaponStrategy;
