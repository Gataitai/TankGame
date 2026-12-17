import { Vector3 } from "three";
import WeaponStrategy, { type Shot } from "@3/weapons/WeaponStrategy";
import ActiveLimit from "@3/weapons/ActiveLimit";
import { spawnRocket } from "@3/prefabs/rocket";
import { spawnSmoke, spawnSparks } from "@3/prefabs/effects";
import { BACK_BLAST_DISTANCE, LAUNCHER_RECOIL, MAX_LIVE_ROCKETS } from "@3/config";

/**
 * Sends a rocket on its way: unlike the gun it takes time to reach what you aimed at, and it
 * explodes when it gets there (see prefabs/rocket.ts). Firing puffs smoke out of both ends.
 *
 * There is no reload: the only limit is how many rockets may be in flight at once.
 */
class RocketLauncher implements WeaponStrategy {
    public readonly name = "Rocket launcher";
    public readonly automatic = false;
    public readonly recoil = LAUNCHER_RECOIL;

    private readonly _rockets = new ActiveLimit(MAX_LIVE_ROCKETS);
    private readonly _backBlast = new Vector3();

    public fire(shot: Shot): boolean {
        if (!this._rockets.hasRoom()) return false;

        this._rockets.track(spawnRocket(shot.muzzle, shot.direction));

        spawnSparks(shot.muzzle, shot.direction, 1.5);
        spawnSmoke(shot.muzzle, 2, 1.2);

        this._backBlast.copy(shot.muzzle).addScaledVector(shot.direction, -BACK_BLAST_DISTANCE);
        spawnSmoke(this._backBlast, 1.6, 1.1);
        return true;
    }

    public update(_deltaT: number): void {}
}

export default RocketLauncher;
