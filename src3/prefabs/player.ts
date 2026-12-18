import { Quaternion, Vector3 } from "three";
import type { EntityId } from "@3/ecs/Ecs";
import { PhysicsBody, Transform } from "@3/components/Spatial";
import { Disposable } from "@3/components/Visual";
import { Persistent, PlayerControl } from "@3/components/Gameplay";
import { CollisionGroups } from "@3/physics/PhysicsWorld";
import { game } from "@3/scene/Game";
import HitscanGun from "@3/weapons/HitscanGun";
import RocketLauncher from "@3/weapons/RocketLauncher";
import type WeaponStrategy from "@3/weapons/WeaponStrategy";
import GravityGun from "@3/weapons/GravityGun";
import Hand from "@3/weapons/Hand";
import ViewModel from "@3/weapons/ViewModel";
import InputManager from "@3/scene/managers/InputManager";
import { PLAYER_MASS, PLAYER_RADIUS, PLAYER_SOFT_CCD } from "@3/config";

/**
 * How far past the bottom of the player's ball the support probe looks.
 *
 * Small: enough to find the floor it is resting on through the contact gap the solver leaves, and
 * not enough to call you grounded while you are still falling towards it.
 */
const SUPPORT_PROBE_MARGIN = 0.08;

/**
 * You. There is no mesh and no model: the camera sits in the player's head, so the only thing you
 * ever see of it is the weapon in your hands (see ViewModel).
 *
 * Physically it's a ball that doesn't roll, driven by setting its velocity directly, so it walks
 * exactly as fast as it wants and slides along walls instead of sticking to them. PlayerSystem
 * does the driving; nothing shoots back yet, so it isn't breakable.
 *
 * @param start where the player stands on the ground (the body is raised to rest on it)
 * @param yaw which way it faces to begin with
 */
export function spawnPlayer(start: Vector3, yaw = 0): EntityId {
    const { ecs, physics, camera } = game();
    const input = InputManager.instance;

    const entity = ecs.create();

    // No mesh, so unlike the props this transform owns its own vectors
    ecs.add(entity, Transform, {
        position: new Vector3(start.x, start.y, start.z + PLAYER_RADIUS),
        quaternion: new Quaternion(),
        scale: new Vector3(1, 1, 1),
    });

    const viewModel = new ViewModel();
    camera.viewRoot.add(viewModel.object);

    const hand = new Hand();
    const weapons: WeaponStrategy[] = [new HitscanGun(), new RocketLauncher(), new GravityGun()];
    const control = ecs.add(entity, PlayerControl, {
        yaw,
        pitch: 0,
        weapons,
        weaponIndex: 0,
        hand,
        viewModel,
        triggerHeld: false,
        noclip: false,
        flying: false,
        jumpHeld: false,
        lastJumpTap: -Infinity,
    });

    const body = physics.create(entity, {
        shape: { kind: "sphere", radius: PLAYER_RADIUS },
        mass: PLAYER_MASS,
        surface: "actor",
        group: CollisionGroups.actor,
        position: new Vector3(start.x, start.y, start.z + PLAYER_RADIUS),
        linearDamping: 0,
        // A ball that must not roll, and must never stop responding to the keyboard
        lockRotation: true,
        canSleep: false,
        // Never tunnels through a thin plate. Soft CCD, not full: full CCD's substep ignores dominance and
        // measurably shoved a 74 kg heavy set along at walking speed (see PLAYER_SOFT_CCD)
        softCcd: PLAYER_SOFT_CCD,
    });
    // Weighs more than PLAYER_IMMOVABLE_MASS, but is what that line is drawn against, not a set
    body.makeActor();
    ecs.add(entity, PhysicsBody, { body });
    // So isSupported() can answer whether we may jump. Just past the bottom of the ball, so the
    // ground it is resting on is found and nothing further down is.
    physics.trackSupport(body, PLAYER_RADIUS + SUPPORT_PROBE_MARGIN);

    // Weapon switching, and the cleanup that goes with it
    const unsubscribe = [
        input.onKeyDown("Digit1", () => selectWeapon(control, 0)),
        input.onKeyDown("Digit2", () => selectWeapon(control, 1)),
        input.onKeyDown("Digit3", () => selectWeapon(control, 2)),
        // N: noclip. It implies flight; leaving it leaves you flying (Shift to land, or double-tap Space)
        input.onKeyDown("KeyN", () => {
            control.noclip = !control.noclip;
            if (control.noclip) control.flying = true;
            game().hud.flash(control.noclip ? "Noclip on" : "Noclip off");
        }),
        // The wheel switches weapon, except while the gravity gun holds something: then it pushes
        // and pulls what is held. Scrolling must not swap the gun while you are holding the ship.
        input.onWheel((deltaY) => {
            const weapon = control.weapons[control.weaponIndex];
            if (weapon.holding) weapon.scroll?.(deltaY);
            else selectWeapon(control, control.weaponIndex + Math.sign(deltaY));
        }),
    ];
    ecs.add(entity, Disposable, {
        dispose: () => {
            unsubscribe.forEach((off) => off());
            hand.dispose();
            for (const weapon of control.weapons) weapon.dispose?.();
            viewModel.dispose();
        },
    });

    ecs.add(entity, Persistent, true);
    return entity;
}

/** Puts a different weapon in the player's hands, keeping the view model in step. */
export function selectWeapon(control: PlayerControl, index: number): void {
    const count = control.weapons.length;
    const next = ((index % count) + count) % count;
    if (next === control.weaponIndex) return;

    control.weapons[control.weaponIndex].deactivate?.();
    control.weaponIndex = next;
    control.viewModel.select(next);
    game().hud.flash(control.weapons[next].name);
}
