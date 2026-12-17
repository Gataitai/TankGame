import { Vector3 } from "three";
import WeaponStrategy, { type Shot } from "@3/weapons/WeaponStrategy";
import { PhysicsBody } from "@3/components/Spatial";
import { game } from "@3/scene/Game";
import { queueBrickRelease } from "@3/systems/BreakSystem";
import { spawnSmoke, spawnSparks, spawnTracer } from "@3/prefabs/effects";
import { randomConeDirection } from "@3/utils/MathUtils";
import { GUN_BREAK_FORCE, GUN_COOLDOWN, GUN_HIT_IMPULSE, GUN_RANGE, GUN_RECOIL, GUN_SPREAD } from "@3/config";

/**
 * A plain gun: the shot lands the instant the trigger is pulled. Instead of spawning a projectile
 * it casts a ray through the world, so there is nothing to lead or wait for — only a tracer
 * streak, sparks and smoke to show where it went.
 */
class HitscanGun implements WeaponStrategy {
    public readonly name = "Gun";
    public readonly automatic = true;
    public readonly recoil = GUN_RECOIL;

    private readonly _direction = new Vector3();
    private readonly _end = new Vector3();
    private _cooldown = 0;

    public fire(shot: Shot): boolean {
        if (this._cooldown > 0) return false;
        this._cooldown = GUN_COOLDOWN;

        const { ecs, physics, assemblies } = game();
        randomConeDirection(shot.direction, GUN_SPREAD, this._direction);

        // Aim from the camera so the shot goes exactly where the crosshair points, but draw the
        // tracer from the muzzle of the weapon you can see in front of you.
        const hit = assemblies.castRay(shot.origin, this._direction, GUN_RANGE);
        if (hit) this._end.copy(hit.point);
        else this._end.copy(shot.origin).addScaledVector(this._direction, GUN_RANGE);

        spawnSparks(shot.muzzle, this._direction, 1);
        spawnSmoke(shot.muzzle, 0.7, 0.5);
        spawnTracer(shot.muzzle, this._end);

        if (!hit) return true;
        spawnSparks(hit.point, hit.normal, 0.8);

        // A brick of a structure comes off from a single bullet; loose debris is shoved instead
        const brick = assemblies.brickOfCollider(hit.collider);
        if (brick) {
            if (assemblies.isBreakable(brick)) queueBrickRelease(brick, hit.point, GUN_BREAK_FORCE, true);
            else physics.push(brick.assembly.rigid, this._direction, GUN_HIT_IMPULSE);
        } else if (hit.entity !== undefined) {
            const body = ecs.get(hit.entity, PhysicsBody)?.body;
            if (body) physics.push(body, this._direction, GUN_HIT_IMPULSE);
        }
        return true;
    }

    public update(deltaT: number): void {
        this._cooldown = Math.max(0, this._cooldown - deltaT);
    }
}

export default HitscanGun;
