import { Mesh, MeshBasicMaterial, Quaternion, Vector3 } from "three";
import WeaponStrategy, { type Aim, type Shot } from "@3/weapons/WeaponStrategy";
import type { Articulation, Assembly, Brick } from "@3/physics/Assemblies";
import type { Hinge } from "@3/physics/JointLimits";
import { BEAM_GEOMETRY } from "@3/render/Geometries";
import { game } from "@3/scene/Game";
import { clamp, MODEL_FORWARD } from "@3/utils/MathUtils";
import {
    GRAB_BEAM_COLOR,
    GRAB_BEAM_ORIGIN,
    GRAB_BEAM_RADIUS,
    GRAB_HELD_ANGULAR_DAMPING,
    GRAB_JOINT_DRIVE,
    GRAB_JOINT_RELAX,
    GRAB_MAX_DISTANCE,
    GRAB_MIN_LEVER,
    SPIN_LEVER,
    GRAB_MIN_DISTANCE,
    GRAB_RANGE,
    GRAB_RELEASE_MAX_SPEED,
    GRAB_RELEASE_MAX_SPIN,
    GRAB_SCROLL_FRACTION,
    GRAB_SCROLL_STEP,
    GRAB_SECTION_STRENGTH,
    GRAB_STRENGTH_FLOOR,
    GRAVITY,
} from "@3/config";

const _eye = new Vector3();
const _point = new Vector3();
const _target = new Vector3();
const _start = new Vector3();
const _right = new Vector3();
const _up = new Vector3();
const _body = new Vector3();
const _bodyQuat = new Quaternion();
const _wanted = new Quaternion();

/**
 * The grabber: hold the right mouse button and a beam takes hold of the brick under the crosshair.
 * It moves what it holds the way a hand would and never breaks anything off.
 *
 * What gets moved depends on what the brick is connected to (see physics/Assemblies):
 *
 *   free        the brick's section is the main body of its assembly (a loose brick, a shot-off
 *               piece, the ship's hull): the point that was grabbed is pulled to `eye + view ×
 *               distance` by a FORCE applied at that point (PhysicsWorld.pullAt), clamped to the
 *               strength of the SECTION that was grabbed (GRAB_SECTION_STRENGTH x its
 *               mass x gravity). Gravity stays on. This is deliberately not the old "set the
 *               velocity" hand, which lifted a whole ship by one edge brick like a feather: the
 *               hull carries the whole set, but a small section only has its own weight's worth
 *               of pull, so it tugs and tilts a big set and cannot drag it. Orientation is not steered.
 *   articulated the section hangs off the main body through hinges, pins or turntables (the radar
 *               dish, a wall panel): only the section moves, pulled by the held point, and the
 *               joints, which Rapier enforces (multibody joints: the parts cannot come apart),
 *               make everything between it and the hull swing the way it could in real life, as
 *               far as the joints' limits allow. Gears that mesh with the section's turn with it.
 *               The hull itself is held still. Pull until the part cannot move any further (a
 *               hinge at its limit, the part against something) and the grab becomes a free grab
 *               of the whole assembly, from the same point: see lift().
 *
 * Letting go (button up, a shot that breaks the held thing, a stage reset):
 *
 *   free        gravity comes back (`unhold(..., "thaw")`) and the thing keeps the velocity it
 *               had, so it is thrown or left swinging; FreezeSystem freezes it again when it
 *               lands. The speed is capped (GRAB_RELEASE_MAX_SPEED): the drive chases a target at up
 *               to 35 tiles/s and a ship must not be fired across the map.
 *   articulated the moved section is merged back into its body at the angle it was swung to, and
 *               the body is thawed too (see release()): a ship that was in the air falls, one that
 *               stands on the ground stays standing and freezes again after a moment.
 *
 * A grab is made on the press of the button only; a grab that is ended from outside stays ended
 * until the button is let go and pressed again, rather than snatching at whatever the crosshair
 * crosses next.
 *
 * It is not a selectable weapon: the right mouse button is always the grabber, whichever
 * left-click weapon is out (see PlayerSystem). Scrolling while holding something pushes and pulls
 * it (the wheel does not change weapon while something is held).
 */
class Grabber implements WeaponStrategy {
    public readonly name = "Grabber";
    public readonly automatic = false;
    public readonly recoil = 0;

    /** What the grabber is doing. `idle` has no other state; the rest is only meaningful otherwise. */
    private _mode: "idle" | "free" | "articulated" = "idle";
    /** The brick under the crosshair when it was grabbed. */
    private _brick: Brick | null = null;
    /** The body that is moved: the assembly (free), or the articulation's body holding the brick. */
    private _assembly: Assembly | null = null;
    private _articulation: Articulation | null = null;
    /** The wheels of a freely held set, rolling on joints under the held body (see begin); null otherwise. */
    private _wheelArticulation: Articulation | null = null;
    /** The grabbed point in the moved body's own frame, so it stays on the same spot of the brick. */
    private readonly _local = new Vector3();
    private _distance = 0;
    /** Strongest pull on the grabbed point (see GRAB_SECTION_STRENGTH), worked out from the grabbed section at the press. */
    private _strength = 0;
    /** Whether the button has been down since the last time the grabber was idle with it up. */
    private _pressed = false;
    /** The turn of a rotation-only grab: the reference direction, the angle last seen, the unwrapped total and the joint's angle at the start. */
    private _spinBasis: { u: Vector3; hinge: Hinge; prev: number; sum: number; base: number } | null = null;

    private readonly _beam: Mesh;
    private readonly _material = new MeshBasicMaterial({
        color: GRAB_BEAM_COLOR,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        fog: false,
    });

    constructor() {
        this._beam = new Mesh(BEAM_GEOMETRY, this._material);
        this._beam.visible = false;
        // Reaches from the hand to wherever the thing is, so a bounding sphere of the unit cylinder is wrong
        this._beam.frustumCulled = false;
        game().scene.add(this._beam);
    }

    /** Whether something is held. */
    public get grabbing(): boolean {
        return this._mode !== "idle";
    }

    /** Which kind of grab, for tests and the HUD. */
    public get mode(): "idle" | "free" | "articulated" {
        return this._mode;
    }

    /** The moved body's assembly, for tests. */
    public get heldAssembly(): Assembly | null {
        return this._assembly;
    }

    /** Strongest force the beam pulls with, in mass x tiles/s^2: grabbed section's weight x GRAB_SECTION_STRENGTH. For tests. */
    public get strength(): number {
        return this._strength;
    }

    public get distance(): number {
        return this._distance;
    }

    public fire(_shot: Shot): boolean {
        return false;
    }

    public update(_deltaT: number): void {}

    // ---- The hold ---------------------------------------------------------------------------

    /**
     * Once per frame, before the physics step: starts a grab on the press, steers it while the
     * button is down, ends it on release.
     */
    public secondary(aim: Aim, down: boolean, deltaT: number): void {
        if (!down) {
            this._pressed = false;
            this.release();
            return;
        }
        if (!this._pressed) {
            this._pressed = true;
            this.begin(aim);
        }
        if (this._mode !== "idle") this.drive(aim, deltaT);
    }

    /**
     * Wheel while holding: up (negative) pushes away, down pulls closer. A notch moves it by a
     * fraction of the distance it already is (at least GRAB_SCROLL_STEP), so far away it is fast.
     */
    public scroll(deltaY: number): void {
        const notches = deltaY / 100;
        const step = Math.max(GRAB_SCROLL_STEP, this._distance * GRAB_SCROLL_FRACTION);
        this._distance = clamp(this._distance - notches * step, GRAB_MIN_DISTANCE, GRAB_MAX_DISTANCE);
    }

    /** Lets go: what was held falls and refreezes where it lands. Safe to call at any time. */
    public release(): void {
        if (this._mode === "idle") return;
        const { assemblies, physics } = game();

        if (this._mode === "free" && this._assembly) game().physics.releaseGrab(this._assembly.rigid);
        if (this._mode === "free" && this._assembly && assemblies.all.has(this._assembly)) {
            // Handed back to gravity with the velocity it has, capped: thrown or swinging, not dropped dead
            physics.capVelocity(this._assembly.rigid, GRAB_RELEASE_MAX_SPEED, GRAB_RELEASE_MAX_SPIN);
            if (this._wheelArticulation && !this._wheelArticulation.ended) {
                for (const body of this._wheelArticulation.bodies) physics.capVelocity(body.rigid, GRAB_RELEASE_MAX_SPEED, GRAB_RELEASE_MAX_SPIN);
                // Merges the wheels back at the angle they were turned to, and lets go as unhold does
                assemblies.consolidate(this._wheelArticulation, "thaw");
            } else assemblies.unhold(this._assembly, "thaw");
        } else if (this._mode === "articulated" && this._articulation && !this._articulation.ended) {
            for (const body of this._articulation.bodies) physics.capVelocity(body.rigid, GRAB_RELEASE_MAX_SPEED, GRAB_RELEASE_MAX_SPIN);
            // "thaw", not "freeze": the root was held fixed for the whole grab, and freezing it
            // would pin a ship that was in the air right there. Thawed it falls if nothing holds
            // it up, and FreezeSystem freezes it again as soon as it rests on something, with
            // the section's new angle already part of it.
            assemblies.consolidate(this._articulation, "thaw");
        }
        this.forget();
    }

    public deactivate(): void {
        this._pressed = false;
        this.release();
    }

    /** Throws the beam away with the player. A stage reset has already emptied the assemblies. */
    public dispose(): void {
        this.release();
        this._beam.removeFromParent();
        this._material.dispose();
    }

    // ---- Start ------------------------------------------------------------------------------

    private begin(aim: Aim): void {
        const { assemblies } = game();
        const hit = assemblies.castRay(aim.origin, aim.direction, GRAB_RANGE);
        if (!hit) return;
        let brick = assemblies.brickOfCollider(hit.collider);
        // Only the model's bricks can be taken. A brick already in a hand (or the hull an
        // articulation hangs from) is somebody's.
        if (!brick || brick.assembly.held) return;

        const assembly = brick.assembly;
        const graph = assemblies.sectionGraph(assembly);
        let section = graph.sectionOf.get(brick);
        // An axle, gear or wheel that the data leaves in the hull is still an input of its mechanism:
        // the grab goes to the turning part it belongs to (itself, or what it is welded to)
        if (section === graph.root) {
            const input = assemblies.mechanismInput(graph, brick);
            if (input) {
                brick = input;
                section = graph.sectionOf.get(input);
            }
        }
        const plan = section ? assemblies.planArticulation(graph, section) : null;
        const groups = plan ? plan.groups : [];

        this._brick = brick;
        // Exactly how far it is, not clamped: the target must start on the grabbed point, or the
        // set jumps towards the clamped distance the moment the button goes down
        this._distance = hit.distance;
        // The pull is the weight of the section that was taken, however much more is attached
        let sectionMass = 0;
        if (section) for (const member of section.bricks) sectionMass += member.mass;
        else sectionMass = brick.mass;
        this._strength = Math.max(GRAB_STRENGTH_FLOOR, GRAB_SECTION_STRENGTH * sectionMass * GRAVITY);

        if (groups.length === 0) {
            this._mode = "free";
            this._assembly = assembly;
            this.hold(assembly);
            // A set with wheels is carried on them: the wheel sections (and the axles and gears
            // they turn) are split off as a mechanism hanging from the held body, so dragging a
            // car along the ground rolls its wheels and turns what they drive. Only while held.
            const wheels = assemblies.planWheels(graph);
            if (wheels.groups.length > 0) {
                this._wheelArticulation = assemblies.articulate(graph, wheels.groups, wheels.gears, true);
                this._wheelArticulation.onEnd = () => this.forget();
            }
        } else {
            const articulation = assemblies.articulate(graph, groups, plan!.gears);
            // A shot that takes a brick off the model consolidates it first and tells us here
            articulation.onEnd = () => this.forget();
            this._mode = "articulated";
            this._articulation = articulation;
            // The section's bricks are on a body of their own now
            this._assembly = brick.assembly;
        }

        // Where on the body it was taken, and how everything was turned
        const rigid = this._assembly!.rigid;
        rigid.position(_body);
        rigid.quaternion(_bodyQuat);
        this._local.copy(hit.point).sub(_body).applyQuaternion(_wanted.copy(_bodyQuat).invert());
        this._spinBasis = null;
    }

    // ---- Steering ---------------------------------------------------------------------------

    private drive(aim: Aim, deltaT: number): void {
        const { assemblies } = game();
        const assembly = this._assembly;
        const brick = this._brick;
        // Something happened to what we hold that we were not told about: a shot split it, the
        // stage was rebuilt. Whatever is left of it is put down.
        if (!assembly || !brick || !assemblies.all.has(assembly) || brick.assembly !== assembly
            || (this._mode === "articulated" && (!this._articulation || this._articulation.ended))) {
            this.lostIt();
            return;
        }

        const rigid = assembly.rigid;
        rigid.position(_body);
        rigid.quaternion(_bodyQuat);
        _point.copy(this._local).applyQuaternion(_bodyQuat).add(_body);
        _target.copy(aim.origin).addScaledVector(aim.direction, this._distance);

        if (this._mode === "free") {
            game().physics.pullAt(rigid, _point, _target, this._strength, GRAB_HELD_ANGULAR_DAMPING);
        } else {
            // A part that can only turn (a gear, an axle, a wheel, a chain of hinges) is turned, not pulled
            // about: the angle of the hold target about the axle, from where it was at the grab's start and
            // followed round continuously, is the angle the joint is asked for, so circling the mouse keeps
            // it turning and crossing to the other side turns it back. It never turns into a lift of the
            // whole set: that is a grab of the set's main section.
            const spin = assemblies.spinInfo(assembly);
            if (spin) {
                _wanted.identity();
                _up.copy(spin.axis);
                _right.copy(_target).sub(spin.pivot);
                _right.addScaledVector(_up, -_right.dot(_up));
                if (!this._spinBasis) {
                    // A reference direction in the plane of the turn, and where everything began
                    _start.set(Math.abs(_up.x) < 0.9 ? 1 : 0, Math.abs(_up.x) < 0.9 ? 0 : 1, 0);
                    _start.addScaledVector(_up, -_start.dot(_up)).normalize();
                    this._spinBasis = { u: _start.clone(), hinge: spin.hinge, prev: Math.atan2(_right.dot(_eye.crossVectors(_up, _start)), _right.dot(_start)), sum: 0, base: spin.angle };
                }
                const basis = this._spinBasis;
                if (basis.hinge !== spin.hinge) this._spinBasis = null;
                else if (_right.length() > 1e-3) {
                    _eye.crossVectors(_up, basis.u);
                    const angle = Math.atan2(_right.dot(_eye), _right.dot(basis.u));
                    let delta = angle - basis.prev;
                    delta -= 2 * Math.PI * Math.round(delta / (2 * Math.PI));
                    basis.sum += delta;
                    basis.prev = angle;
                }
                game().physics.clearDrive(rigid);
                if (this._spinBasis) assemblies.spinTowards(assembly, spin.hinge, this._spinBasis.base + this._spinBasis.sum, this._strength * SPIN_LEVER);
            } else {
                this._spinBasis = null;
                const d = GRAB_JOINT_DRIVE;
                assemblies.driveTowards(assembly, _point, _target, d.gain, d.maxSpeed, d.maxAccel, GRAB_JOINT_RELAX);
                // The cap is on force as well as acceleration: a part of a heavy ship is no lighter for being small
                game().physics.capDrive(assembly.rigid, this._strength);
                // A thin axle has no lever to speak of: the pull turns it as if it were held at the rim
                const hinge = assemblies.handLever(assembly);
                game().physics.setDriveLever(assembly.rigid, hinge?.pivot ?? null, hinge?.axis ?? null, GRAB_MIN_LEVER);
            }
        }

        this.showBeam(aim, _point);
    }

    /** The held thing was taken from us (or went away): put down what remains and stay idle. */
    private lostIt(): void {
        const { assemblies } = game();
        if (this._mode === "free" && this._assembly) game().physics.releaseGrab(this._assembly.rigid);
        if (this._mode === "free" && this._assembly && assemblies.all.has(this._assembly)) {
            // The piece we held lost bricks, or the brick we held left it: let it fall as a shot piece would
            if (this._wheelArticulation && !this._wheelArticulation.ended) assemblies.consolidate(this._wheelArticulation, "thaw");
            else assemblies.unhold(this._assembly, "thaw");
        } else if (this._mode === "articulated" && this._articulation && !this._articulation.ended) {
            assemblies.consolidate(this._articulation, "thaw");
        }
        this.forget();
    }

    /** hold() takes gravity away; a free grab wants it, so the held thing has its weight. */
    private hold(assembly: Assembly): void {
        const { assemblies } = game();
        assemblies.hold(assembly);
        assemblies.setGravityScale(assembly, 1);
        // What was resting against it (frozen, so immovable) would pin it to the spot
        game().physics.thawNeighbours(assembly.rigid);
    }

    private forget(): void {
        this._wheelArticulation = null;
        this._mode = "idle";
        this._brick = null;
        this._assembly = null;
        this._articulation = null;
        this._spinBasis = null;
        this._beam.visible = false;
    }

    // ---- Beam -------------------------------------------------------------------------------

    /** A thin cylinder from just under the hand to the held point. */
    private showBeam(aim: Aim, end: Vector3): void {
        _eye.copy(aim.origin);
        _right.set(Math.sin(aim.yaw), -Math.cos(aim.yaw), 0);
        _up.crossVectors(_right, aim.direction);
        _start.copy(_eye)
            .addScaledVector(_right, GRAB_BEAM_ORIGIN.right)
            .addScaledVector(_up, -GRAB_BEAM_ORIGIN.down)
            .addScaledVector(aim.direction, GRAB_BEAM_ORIGIN.forward);

        _target.copy(end).sub(_start);
        const length = _target.length();
        if (length < 1e-4) {
            this._beam.visible = false;
            return;
        }
        this._beam.position.copy(_start);
        this._beam.quaternion.setFromUnitVectors(MODEL_FORWARD, _target.divideScalar(length));
        this._beam.scale.set(GRAB_BEAM_RADIUS, length, GRAB_BEAM_RADIUS);
        this._beam.visible = true;
    }
}

export default Grabber;
