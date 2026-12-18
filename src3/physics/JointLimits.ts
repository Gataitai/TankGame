import { Quaternion, Vector3 } from "three";
import type PhysicsWorld from "@3/physics/PhysicsWorld";
import type { Rigid } from "@3/physics/Rigid";
import { ARTICULATION_MAX_TIP_SPEED, ARTICULATION_MAX_SLIDE_RATE, ARTICULATION_MAX_TURN_RATE, ARTICULATION_SLIDE_DRAG, ARTICULATION_JOINT_DRAG, ARTICULATION_LIMIT_FIRMNESS, ARTICULATION_LIMIT_RECOVER, DRIVE_LAG_RATE, DRIVE_RAMP } from "@3/config";

// Targets for Rapier's getters, one per call site so no two live results ever share one: without a
// target each call allocates a fresh object (see Rigid.position).
const _rs1 = { x: 0, y: 0, z: 0 };
const _rs2 = { x: 0, y: 0, z: 0 };
const _rs3 = { x: 0, y: 0, z: 0 };
const _rs4 = { x: 0, y: 0, z: 0 };
const _rs5 = { x: 0, y: 0, z: 0 };
/** A parent that does not move, read without allocating a zero vector per call. */
const STILL = Object.freeze({ x: 0, y: 0, z: 0 });

/*
 * HINGES — the angle of a multibody revolute joint, and its limits.
 *
 * A multibody joint (PhysicsWorld.createMultibodyJoint) cannot come apart, but rapier 0.21 gives
 * its JavaScript API no angle to read, no limits to set and no motor to drive, so all three are
 * done here, from the bodies' own poses and torques:
 *
 *   angle    The relative rotation of child against parent, read as a rotation about the hinge
 *            axis and accumulated step by step so that it does not wrap at a half turn. It starts
 *            from the angle the link was left at (Link.angle), because a section that was swung
 *            earlier is built at its new pose, with the joint at zero.
 *   limits   A link may carry `limits: [lo, hi]` in radians. Each step, a torque cancels the part
 *            of the joint's rate that would carry it past a limit during the step, so the joint
 *            stops at the limit rather than being sprung back from beyond it. The inertia that
 *            torque is divided by is the child's own about the hinge (and the parent's, if the
 *            parent moves too), not the whole chain behind it: an underestimate, so the stop
 *            gives a little rather than ever overshooting; see ARTICULATION_LIMIT_FIRMNESS.
 *
 *   drag     rapier's multibody joints have a built-in drag of about ARTICULATION_JOINT_DRAG
 *            (N m s/rad, whatever the part weighs; measured in a node script). On a 0.02 kg gear it is
 *            a wall: the part's terminal speed is torque / 0.1, and the full hand drive turned the
 *            tow truck's middle gear at 0.07 rad/s. compensate() adds the opposite torque, sized to
 *            where the joint will be at the end of the step (the drag acts on that velocity, not on
 *            this one, so cancelling the present velocity would leave a lag that eats a third of it).
 *
 * Where the rotation comes from does not matter to it: the drive's pull, a neighbour's push or a
 * gear (physics/Gears.ts).
 */

const _qp = new Quaternion();
const _qc = new Quaternion();
const _rel = new Quaternion();
const _axis = new Vector3();
const _pivot = new Vector3();
const _pos = new Vector3();
const _torque = new Vector3();

/** A turn wrapped into [-PI, PI]. */
export function wrapAngle(angle: number): number {
    return angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI));
}

/**
 * The rotation of `q` about the unit vector `axis`, in (-PI, PI]. Exact for a rotation about
 * that axis, which is all a revolute joint allows (the part perpendicular to it is the joint's
 * own, solved-away, error).
 */
export function twistAbout(q: Quaternion, axis: Vector3): number {
    const s = q.w < 0 ? -1 : 1;
    return 2 * Math.atan2(s * (q.x * axis.x + q.y * axis.y + q.z * axis.z), s * q.w);
}

export class Hinge {
    /** The joint's angle in radians: the child's turn about the axis relative to the parent, unwrapped. */
    public angle: number;
    /** Its rate, rad/s, as of the last update. */
    public omega = 0;
    /** The servo's integral term, N m: what driveTo has added on top of inertia * accel because the joint was not keeping up. */
    private _push = 0;
    /** The parent's axis-tilt-free angle at the last update, for unwrapping. */
    private _last: number;

    constructor(
        public readonly parent: Rigid,
        public readonly child: Rigid,
        /** The hinge axis and the anchor, in the frame the two bodies share (they are made aligned). */
        public readonly axis: Vector3,
        public readonly anchor: Vector3,
        angle0: number,
        /** The limits on `angle`, or null at either end for none. */
        public readonly lo: number | null,
        public readonly hi: number | null,
        /** A slide (prismatic joint): `angle` is a distance along the axis, in tiles. */
        public readonly linear = false,
    ) {
        this.angle = angle0;
        this._last = this.raw();
    }

    private raw(): number {
        this.parent.quaternion(_qp);
        if (this.linear) {
            // Slide: the child origin's offset from the parent's, along the axis in the parent's frame
            this.child.position(_pos);
            this.parent.position(_pivot);
            _pos.sub(_pivot).applyQuaternion(_rel.copy(_qp).invert());
            return _pos.dot(this.axis);
        }
        this.child.quaternion(_qc);
        _rel.copy(_qp).invert().multiply(_qc);
        return twistAbout(_rel, this.axis);
    }

    /** The joint's rate along or about the axis (world axis in `axis`), as the child's minus the parent's. */
    private rate(axis: Vector3, parentMoves: boolean): number {
        const { parent, child } = this;
        if (this.linear) {
            const vc = child.body.linvel(_rs1);
            const vp = parentMoves ? parent.body.linvel(_rs2) : STILL;
            return (vc.x - vp.x) * axis.x + (vc.y - vp.y) * axis.y + (vc.z - vp.z) * axis.z;
        }
        const wc = child.body.angvel(_rs3);
        const wp = parentMoves ? parent.body.angvel(_rs4) : STILL;
        return (wc.x - wp.x) * axis.x + (wc.y - wp.y) * axis.y + (wc.z - wp.z) * axis.z;
    }

    /** Inertia (or mass, for a slide) the joint's generalized force acts on, the parent's in series when it moves. */
    private inertia(physics: PhysicsWorld, axis: Vector3, parentMoves: boolean): number {
        const { parent, child } = this;
        if (this.linear) return parentMoves ? (child.mass * parent.mass) / (child.mass + parent.mass) : child.mass;
        child.position(_pos);
        child.quaternion(_qc);
        _pivot.copy(this.anchor).applyQuaternion(_qc).add(_pos);
        let inertia = physics.axisInertia(child, axis, _pivot);
        if (parentMoves) {
            parent.position(_pos);
            parent.quaternion(_qp);
            _pivot.copy(this.anchor).applyQuaternion(_qp).add(_pos);
            const other = physics.axisInertia(parent, axis, _pivot);
            inertia = (inertia * other) / (inertia + other);
        }
        return inertia;
    }

    /** What is already pushing the child along or about the joint this step (generalised force). */
    private external(axis: Vector3): number {
        const { child } = this;
        const body = child.body;
        const f = body.userForce();
        if (this.linear) return f.x * axis.x + f.y * axis.y + f.z * axis.z;
        child.position(_pos);
        child.quaternion(_qc);
        _pivot.copy(this.anchor).applyQuaternion(_qc).add(_pos);
        const t = body.userTorque();
        const com = body.worldCom(_rs5);
        _torque.set(com.x - _pivot.x, com.y - _pivot.y, com.z - _pivot.z);
        _torque.cross(_pivot.set(f.x, f.y, f.z));
        return t.x * axis.x + t.y * axis.y + t.z * axis.z + _torque.dot(axis);
    }

    /** Pushes the child (and, reversed, the parent) along or about the axis by a generalized force. */
    private push(physics: PhysicsWorld, axis: Vector3, amount: number, parentMoves: boolean): void {
        const { parent, child } = this;
        _torque.copy(axis).multiplyScalar(amount);
        if (this.linear) {
            physics.addForce(child, _torque, null);
            if (parentMoves) physics.addForce(parent, _torque.multiplyScalar(-1), null);
        } else {
            physics.addTorque(child, _torque);
            if (parentMoves) physics.addTorque(parent, _torque.multiplyScalar(-1));
        }
    }

    /** Include the last simulated step when releasing between frames. */
    public readPosition(): void {
        const raw = this.raw();
        this.angle += this.linear ? raw - this._last : wrapAngle(raw - this._last);
        this._last = raw;
    }

    /** Reads the joint and applies the limit torque. Once per physics step, before it. */
    public update(physics: PhysicsWorld, deltaT: number): void {
        this.readPosition();
        const { parent } = this;
        // The axis in the world, from the parent's pose
        parent.quaternion(_qp);
        _axis.copy(this.axis).applyQuaternion(_qp);
        const parentMoves = !parent.frozen && parent.isDynamic;
        this.omega = this.rate(_axis, parentMoves);

        // A runaway joint (a loop that does not close, a contact that kicks) is held to a top rate
        // (a turn also has a tip speed: the far end of a long part must not be flung)
        const top = this.linear
            ? ARTICULATION_MAX_SLIDE_RATE
            : Math.min(ARTICULATION_MAX_TURN_RATE, ARTICULATION_MAX_TIP_SPEED / Math.max(0.3, this.child.boundRadius + this.anchor.length()));
        if (Math.abs(this.omega) > top) {
            const inertia = this.inertia(physics, _axis, parentMoves);
            this.push(physics, _axis, (-inertia * (this.omega - Math.sign(this.omega) * top)) / deltaT, parentMoves);
            return;
        }

        if (this.lo === null && this.hi === null) return;

        // The rate that would put the joint exactly on a limit by the end of the step; a joint
        // already beyond one is asked to come back at a bounded speed, not at once
        const inertia = this.inertia(physics, _axis, parentMoves);
        // The rate it is about to have: what it has plus what is already pushing it this step
        // (the hand's drive), which the limit has to cancel too or a hard pull creeps through it
        const predicted = this.omega + (deltaT * this.external(_axis)) / inertia;
        let wanted = predicted;
        const recover = this.linear ? ARTICULATION_LIMIT_RECOVER * 0.1 : ARTICULATION_LIMIT_RECOVER;
        if (this.lo !== null) {
            const gap = this.angle - this.lo;
            const floor = gap >= 0 ? -gap / deltaT : Math.min(-gap / deltaT, recover);
            if (wanted < floor) wanted = floor;
        }
        if (this.hi !== null) {
            const gap = this.hi - this.angle;
            const ceiling = gap >= 0 ? gap / deltaT : Math.max(gap / deltaT, -recover);
            if (wanted > ceiling) wanted = ceiling;
        }
        if (wanted === predicted) return;

        this.push(physics, _axis, (inertia * (wanted - predicted) * ARTICULATION_LIMIT_FIRMNESS) / deltaT, parentMoves);
    }

    /**
     * The hand turns (or slides) the joint towards `target` (an unwrapped angle in the joint's own
     * sense, like `angle`): a servo on angle and rate with the joint's inertia as its scale, at
     * most `maxAccel` (rad/s^2) and `maxTorque`. Adds to what is pushing the joint this step, so
     * call it before update(). Used for a part that can only turn: the mouse's circling about the
     * axis is the angle, not a point pulled about.
     */
    public driveTo(physics: PhysicsWorld, target: number, deltaT: number, gain: number, maxRate: number, maxAccel: number, maxTorque: number): void {
        const { parent } = this;
        parent.quaternion(_qp);
        _axis.copy(this.axis).applyQuaternion(_qp);
        const parentMoves = !parent.frozen && parent.isDynamic;
        const inertia = this.inertia(physics, _axis, parentMoves);
        const omega = this.rate(_axis, parentMoves);
        const want = Math.max(-maxRate, Math.min(maxRate, gain * (target - this.angle)));
        let accel = (want - omega) / Math.max(deltaT, 0.05);
        accel = Math.max(-maxAccel, Math.min(maxAccel, accel));
        // The joint's own inertia is that of the axle alone, so the proportional term cannot turn a mechanism that hangs on it through
        // gears (a steering wheel's axle against a rack, its tie rods and two wheels). An integral term grows while the joint lags the
        // rate it was asked for (stalled: under a quarter of it) and is capped by maxTorque, the hand's real strength; it is dropped as soon as the joint moves.
        const stalled = Math.abs(want) > DRIVE_LAG_RATE && Math.abs(omega) < 0.25 * Math.abs(want) && omega * want <= 0.25 * want * want;
        this._push = stalled ? Math.max(-maxTorque, Math.min(maxTorque, this._push + Math.sign(want) * DRIVE_RAMP * maxTorque * deltaT)) : this._push * 0.8;
        let torque = inertia * accel + this._push;
        torque = Math.max(-maxTorque, Math.min(maxTorque, torque));
        this.push(physics, _axis, torque, parentMoves);
    }

    /**
     * Cancels the joint's built-in drag. Call once per step after every other torque for this
     * step has been added (drive, limits, gears), because it forecasts the joint's velocity at the
     * end of the step from them.
     */
    public compensate(physics: PhysicsWorld, deltaT: number): void {
        const drag = this.linear ? ARTICULATION_SLIDE_DRAG : ARTICULATION_JOINT_DRAG;
        if (drag <= 0) return;
        const { parent } = this;
        const parentMoves = !parent.frozen && parent.isDynamic;
        parent.quaternion(_qp);
        _axis.copy(this.axis).applyQuaternion(_qp);
        const inertia = this.inertia(physics, _axis, parentMoves);
        const external = this.external(_axis);
        // Do not amplify neighbouring joint reactions indefinitely through a light
        // cross or a long lever. Retain some damping on an articulated chain.
        const predicted = this.omega + (deltaT * external) / inertia;
        const rate = Math.max(-ARTICULATION_MAX_TURN_RATE, Math.min(ARTICULATION_MAX_TURN_RATE, predicted));
        this.push(physics, _axis, drag * rate * (parentMoves ? 0.65 : 0.98), parentMoves);
    }
}
