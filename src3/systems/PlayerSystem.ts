import { Vector2, Vector3 } from "three";
import type System from "@3/ecs/System";
import { PhysicsBody, Transform } from "@3/components/Spatial";
import { PlayerControl } from "@3/components/Gameplay";
import type { Aim, Shot } from "@3/weapons/WeaponStrategy";
import type { ViewTarget } from "@3/scene/cameraStrategies/CameraStrategy";
import GravityGun from "@3/weapons/GravityGun";
import InputManager from "@3/scene/managers/InputManager";
import { game } from "@3/scene/Game";
import { clamp, directionFromYawPitch } from "@3/utils/MathUtils";
import {
    AIR_BLEND_RATE,
    AIR_CONTROL,
    EXTRA_FALL_GRAVITY,
    EYE_HEIGHT,
    FLY_LIFT_SPEED,
    FLY_SPEED,
    FLY_TOGGLE_WINDOW,
    GRAB_RANGE,
    HAND_RANGE,
    JUMP_SPEED,
    MAX_FALL_SPEED,
    MAX_PITCH,
    MOUSE_SENSITIVITY,
    PLAYER_MAX_SPEED,
    PLAYER_RADIUS,
    PLAYER_STEP_HEIGHT,
    SPRINT_SPEED,
    STEP_UP_MIN_SPEED,
    STEP_UP_RATE,
    STEP_UP_REACH,
    STEP_UP_SPEED,
    WALK_SPEED,
} from "@3/config";

const _move = new Vector3();
const _forward = new Vector3();
const _right = new Vector3();
const _velocity = new Vector3();

/**
 * Turns the keyboard and mouse into looking around, walking, jumping and shooting.
 *
 * It runs before PhysicsSystem, so the velocity it writes is what the simulation then integrates.
 * The yaw and pitch live on PlayerControl rather than on the camera: the camera only follows the
 * view this system publishes (see World and FirstPersonStrategy).
 */
class PlayerSystem implements System {
    public readonly name = "player";

    private readonly _input = InputManager.instance;
    private readonly _mouseDelta = new Vector2();
    private readonly _view: ViewTarget = { position: new Vector3(), yaw: 0, pitch: 0 };
    private readonly _shot: Shot = {
        origin: new Vector3(),
        direction: new Vector3(),
        muzzle: new Vector3(),
    };
    private readonly _aim: Aim = { origin: new Vector3(), direction: new Vector3(), yaw: 0, pitch: 0 };
    /** Movement keys as 0 or 1, sampled once per drive. Reused so the frame allocates nothing. */
    private readonly _keys = { forward: 0, back: 0, left: 0, right: 0, up: 0, down: 0 };
    private _hasView = false;
    private _weaponName = "";
    private _noclip = false;
    /** Seconds since the system started running, for timing the double tap that toggles flight. */
    private _elapsed = 0;

    /** Where the camera should be and which way it should look. The object is reused. */
    public get view(): ViewTarget | null {
        return this._hasView ? this._view : null;
    }

    /** Whether the (first) player is in noclip, for the HUD. */
    public get noclip(): boolean {
        return this._noclip;
    }

    /** The name of the weapon in hand, for the HUD. */
    public get weaponName(): string {
        return this._weaponName;
    }

    public update(deltaT: number): void {
        const { ecs } = game();
        this._hasView = false;
        this._weaponName = "";
        this._noclip = false;
        this._elapsed += deltaT;

        ecs.each(PlayerControl, (entity, control) => {
            const transform = ecs.get(entity, Transform);
            const body = ecs.get(entity, PhysicsBody)?.body;
            if (!transform) return;

            this.look(control);
            this.drive(control, body, deltaT);

            for (const weapon of control.weapons) weapon.update(deltaT);
            this._weaponName = control.weapons[control.weaponIndex].name;
            this._noclip = control.noclip;
            this.publishView(control, transform.position);
            this.pullTrigger(control, deltaT);
            this.holdSecondary(control, deltaT);
            this.updateCue(control);
            control.viewModel.update(deltaT);
        });
    }

    // ---- Looking -------------------------------------------------------------------------

    private look(control: PlayerControl): void {
        this._input.consumeMouseDelta(this._mouseDelta);
        if (this._mouseDelta.x === 0 && this._mouseDelta.y === 0) return;

        control.yaw = (control.yaw - this._mouseDelta.x * MOUSE_SENSITIVITY) % (Math.PI * 2);
        control.pitch = clamp(
            control.pitch - this._mouseDelta.y * MOUSE_SENSITIVITY,
            -MAX_PITCH,
            MAX_PITCH,
        );
    }

    private publishView(control: PlayerControl, position: Vector3): void {
        this._view.position.set(position.x, position.y, position.z + EYE_HEIGHT);
        this._view.yaw = control.yaw;
        this._view.pitch = control.pitch;
        this._hasView = true;
    }

    // ---- Walking and flying --------------------------------------------------------------

    private drive(control: PlayerControl, body: PhysicsBody["body"] | undefined, deltaT: number): void {
        if (!body) return;

        const { physics, hud } = game();
        // Noclip: nothing to collide with, so the player is a sensor for as long as it is on
        body.setCollides(!control.noclip);
        this.readKeys();
        const keys = this._keys;

        const supported = physics.isSupported(body);
        const lift = keys.up - keys.down;

        // Noclip keeps you flying: a double tap there would drop you through the world
        if (this.tappedJump(control, keys.up === 1) && !control.noclip) {
            control.flying = !control.flying;
            // A third tap should start a fresh pair rather than toggle straight back
            control.lastJumpTap = -Infinity;
            // Dropping into flight out of a fall shouldn't keep the fall's speed
            if (control.flying) {
                body.velocity(_velocity);
                body.setVelocity(_velocity.x, _velocity.y, 0);
            }
            hud.flash(control.flying ? "Flying (double-tap Space)" : "Walking");
        }

        // Setting yourself down lands you, the way creative flight does. It has to be a deliberate
        // descent: isSupported stays true for a moment after you leave the ground, so landing on
        // merely "not climbing" would cancel flight the instant you took off.
        if (control.flying && !control.noclip && supported && lift < 0) {
            control.flying = false;
            hud.flash("Walking");
        }
        physics.setWeightless(body, control.flying);

        // Shift means down while flying, so it is not also a sprint up there
        const speed = control.flying ? FLY_SPEED : keys.down ? SPRINT_SPEED : WALK_SPEED;
        this.wantedHorizontal(control.yaw, keys.forward - keys.back, keys.right - keys.left, speed);

        // On the ground — and in the air while flying — you move exactly as fast as you ask. Only
        // a fall leaves you with partial control of your course.
        const blend = supported || control.flying
            ? 1
            : 1 - Math.exp(-AIR_CONTROL * AIR_BLEND_RATE * deltaT);

        body.velocity(_velocity);
        _velocity.x += (_move.x - _velocity.x) * blend;
        _velocity.y += (_move.y - _velocity.y) * blend;

        if (control.flying) {
            // Weightless, so the vertical speed is simply whatever is being asked for
            _velocity.z = lift * FLY_LIFT_SPEED;
        } else if (supported && keys.up) {
            _velocity.z = JUMP_SPEED;
        } else if (!supported && _velocity.z < 0) {
            // Falling is hurried along, so a jump comes back down instead of floating. Only while
            // actually airborne: standing still leaves a little negative vertical speed in the
            // contact, and piling acceleration onto that just fights the solver.
            _velocity.z = Math.max(_velocity.z - EXTRA_FALL_GRAVITY * deltaT, -MAX_FALL_SPEED);
        }

        // A ledge of up to a brick in the way is climbed rather than pushed against: walking only, and only
        // when the keys ask for movement into it
        if (!control.flying && supported && !keys.up && (_move.x !== 0 || _move.y !== 0)) {
            const rise = physics.ledgeAhead(body, _move.x, _move.y, PLAYER_RADIUS, PLAYER_STEP_HEIGHT, STEP_UP_REACH);
            // Lifted at a speed that matches the ledge, so a plate is a nudge and a brick is a climb, not a hop
            if (rise > 0) _velocity.z = Math.max(_velocity.z, Math.min(STEP_UP_SPEED, STEP_UP_MIN_SPEED + rise * STEP_UP_RATE));
        }

        // One ball radius a step at most, so nothing the solver sees can be skipped over
        const speed2 = _velocity.lengthSq();
        if (speed2 > PLAYER_MAX_SPEED * PLAYER_MAX_SPEED) _velocity.multiplyScalar(PLAYER_MAX_SPEED / Math.sqrt(speed2));

        body.setVelocity(_velocity.x, _velocity.y, _velocity.z);
    }

    /**
     * Samples the movement keys into `_keys`. Releasing the mouse (leaving pointer lock) reads as
     * everything let go, which stops the player and doubles as a pause.
     */
    private readKeys(): void {
        const input = this._input;
        const active = input.pointerLocked;
        const keys = this._keys;
        keys.forward = active && input.isKeyDown("KeyW") ? 1 : 0;
        keys.back = active && input.isKeyDown("KeyS") ? 1 : 0;
        keys.left = active && input.isKeyDown("KeyA") ? 1 : 0;
        keys.right = active && input.isKeyDown("KeyD") ? 1 : 0;
        keys.up = active && input.isKeyDown("Space") ? 1 : 0;
        keys.down = active && input.isKeyDown("ShiftLeft") ? 1 : 0;
    }

    /** Writes the horizontal velocity the keys ask for, along the facing direction, into `_move`. */
    private wantedHorizontal(yaw: number, forward: number, strafe: number, speed: number): void {
        _move.set(0, 0, 0);
        if (forward === 0 && strafe === 0) return;

        _forward.set(Math.cos(yaw), Math.sin(yaw), 0);
        _right.set(Math.sin(yaw), -Math.cos(yaw), 0);
        _move.addScaledVector(_forward, forward)
            .addScaledVector(_right, strafe)
            .normalize()
            .multiplyScalar(speed);
    }

    /** Whether Space went down this frame having been up the frame before. */
    private tappedJump(control: PlayerControl, down: boolean): boolean {
        const tapped = down && !control.jumpHeld;
        control.jumpHeld = down;
        if (!tapped) return false;

        const isDouble = this._elapsed - control.lastJumpTap <= FLY_TOGGLE_WINDOW;
        if (!isDouble) control.lastJumpTap = this._elapsed;
        return isDouble;
    }

    /**
     * Where we look, for what works on a held button. The object is reused.
     */
    private aimOf(control: PlayerControl): Aim {
        const aim = this._aim;
        aim.origin.copy(this._view.position);
        directionFromYawPitch(control.yaw, control.pitch, aim.direction);
        aim.yaw = control.yaw;
        aim.pitch = control.pitch;
        return aim;
    }

    /**
     * Tells the hand where we look and whether the right button is down. The hand is not one of the
     * selectable weapons: it is on the right button whichever of them is out.
     */
    private holdSecondary(control: PlayerControl, deltaT: number): void {
        control.hand.secondary(this.aimOf(control), this._input.pointerLocked && this._input.rightMouseDown, deltaT);
    }

    /**
     * The crosshair's cue, from one ray along the view per frame: "pickup" when the gravity gun is out
     * and the ray lands on a model's brick within its range (or is holding something), or the hand could
     * pick the pointed set up; "interact" when the hand is in reach of a movable section. The ray is as
     * long as the longest reach that is in play, and a brick it hits beyond the hand's reach is the gun's.
     */
    private updateCue(control: PlayerControl): void {
        const { assemblies, hud } = game();
        const gun = control.weapons[control.weaponIndex] instanceof GravityGun;
        if (control.weapons[control.weaponIndex].holding || control.hand.carrying) {
            hud.setCue("pickup");
            return;
        }
        if (control.hand.grabbing) {
            hud.setCue("interact");
            return;
        }
        const aim = this.aimOf(control);
        const hit = assemblies.castRay(aim.origin, aim.direction, gun ? GRAB_RANGE : HAND_RANGE);
        const brick = hit ? assemblies.brickOfCollider(hit.collider) : undefined;
        if (!hit || !brick || brick.assembly.held) {
            hud.setCue(null);
            return;
        }
        if (gun) {
            hud.setCue("pickup");
            return;
        }
        const hand = hit.distance <= HAND_RANGE ? control.hand.cue(brick) : null;
        hud.setCue(hand === "carry" ? "pickup" : hand === "work" ? "interact" : null);
    }

    // ---- Shooting ------------------------------------------------------------------------

    private pullTrigger(control: PlayerControl, deltaT: number): void {
        const weapon = control.weapons[control.weaponIndex];
        const down = this._input.pointerLocked && this._input.mouseDown;
        // A weapon that works by holding the button (the gravity gun) is told the button's state, not clicked
        if (weapon.hold) {
            control.triggerHeld = down;
            weapon.hold(this.aimOf(control), down, deltaT);
            return;
        }
        const pull = down && (weapon.automatic || !control.triggerHeld);
        control.triggerHeld = down;
        if (!pull) return;

        // Aim from the eyes, so shots go exactly where the crosshair points
        this._shot.origin.copy(this._view.position);
        directionFromYawPitch(control.yaw, control.pitch, this._shot.direction);
        control.viewModel.muzzleWorldPosition(control.weaponIndex, this._shot.muzzle);

        if (weapon.fire(this._shot)) control.viewModel.kick(weapon.recoil);
    }
}

export default PlayerSystem;
