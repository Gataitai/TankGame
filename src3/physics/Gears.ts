import { Quaternion, Vector3 } from "three";
import type { Hinge } from "@3/physics/JointLimits";
import type PhysicsWorld from "@3/physics/PhysicsWorld";
import type { Rigid } from "@3/physics/Rigid";
import { GEAR_MAX_ACCEL, GEAR_MAX_DRIFT_RATE, GEAR_MAX_RATE, GEAR_POSITION_GAIN } from "@3/config";

// Targets for Rapier's getters, one per call site so no two live results ever share one: without a
// target each call allocates a fresh object (see Rigid.position).
const _rs1 = { x: 0, y: 0, z: 0 };

/*
 * GEARS — meshed gears (and a pinion on a rack) are one mechanism, whichever end the hand is on.
 *
 * The asset says which gear bricks mesh and at what ratio: ω_b · axisB = ratio · ω_a · axisA (for a
 * rack, v_b along its slide axis = ratio · ω_a). While a mechanism is grabbed, every end in the
 * plan (Assemblies.planMechanism) sits on a body of its own and this module is what makes the
 * bodies move in step.
 *
 * Each mesh is a SYMMETRIC two-body velocity constraint, solved the way a physics engine solves a
 * joint, only by hand because Rapier's multibody joints have no motors from JavaScript (see
 * physics/JointLimits.ts) and gear meshes are not Rapier joints at all (they would close loops):
 *
 *   e = w_b − ratio · w_a + GEAR_POSITION_GAIN · (θ_b − ratio · θ_a)
 *
 * is the error of the rates this step is about to give the two ends (their rate now plus what the
 * hand's drive and the limits have already pushed this step: "predicted rate"), with a term that
 * closes any drift of the angles. The impulse that removes it, divided between the ends by their
 * effective inertias, is λ = −e / (1/I_b + ratio² / I_a): b gets +λ and a gets −ratio · λ, equal
 * and opposite as generalised work, so whichever end is driven the other follows and the driver
 * feels the load of what it drives. Several sweeps over all meshes (Gauss-Seidel) let a train
 * of gears settle within one step: a driven middle gear moves both its neighbours.
 *
 * A worm (non-reversible mesh) is the same with the worm's side made infinitely heavy: it drives the
 * wheel, and a wheel that is pushed is held to the worm's motion, so a still worm locks it.
 */

/**
 * One degree of freedom of the mechanism: a joint of the articulation's tree that the gears can
 * turn or slide, with the hinge that reads it and limits it. A gear's motion is the sum of the
 * rates of the joints between it and the root (a gear on a carrier that is itself turning), which
 * is what makes a differential work: a mesh constrains a gear *relative to the body it is mounted
 * on*, not relative to the world.
 */
export type Dof = {
    hinge: Hinge;
    /** The body that hangs from the joint, and the body it hangs from. */
    child: Rigid;
    parentRigid: Rigid;
    /** The nearest joint above this one that is a degree of freedom, or null. */
    parent: Dof | null;
    /** The body hanging from the joint and every body hanging from those. */
    bodies: Rigid[];
    /** The hinge angle (rad or tiles) when the grab began. */
    turn0: number;
    /** Scratch of the current step: the axis in the world, predicted rate, inertia, pending push. */
    axis: Vector3;
    rate: number;
    inertia: number;
    pushed: number;
    parentMoves: boolean;
};

/** One end of a mesh: a gear on a body, its axle (or a rack's slide axis) in the body's frame. */
export type GearEnd = {
    rigid: Rigid;
    axis: Vector3;
    /** A rack: moves along `axis` instead of turning about it. */
    linear: boolean;
    /** The degree of freedom that carries the body (its own joint, or the nearest one above); null if it cannot move. */
    dof: Dof | null;
    /** Scratch: the axle in the world. */
    axisW: Vector3;
};

export type GearCoupling = {
    a: GearEnd;
    b: GearEnd;
    /** b's rate per a's rate. */
    ratio: number;
    /** a drives b and b cannot back-drive a (a worm). */
    oneWay: boolean;
};

type Term = { dof: Dof; inA: number; inB: number; inR: number };
type Row = { terms: Term[]; c: Float64Array; ref: Dof | null };

const _q = new Quaternion();
const _pos = new Vector3();
const _pivot = new Vector3();
const _com = new Vector3();
const _f = new Vector3();
const _r = new Vector3();

export function newDof(hinge: Hinge, parent: Dof | null, bodies: Rigid[]): Dof {
    return {
        hinge,
        child: hinge.child,
        parentRigid: hinge.parent,
        parent,
        bodies,
        turn0: hinge.angle,
        axis: new Vector3(),
        rate: 0,
        inertia: 1,
        pushed: 0,
        parentMoves: false,
    };
}

export function newGearEnd(rigid: Rigid, axis: Vector3, dof: Dof | null, linear = false): GearEnd {
    return { rigid, axis: axis.clone().normalize(), linear, dof, axisW: new Vector3() };
}

function chainOf(dof: Dof | null): Dof[] {
    const out: Dof[] = [];
    for (let d = dof; d; d = d.parent) out.push(d);
    return out;
}

export class GearTrain {
    private readonly _dofs: Dof[];
    private readonly _ends: GearEnd[];
    private readonly _rows: Row[];
    private readonly _matrix: Float64Array;
    private readonly _rhs: Float64Array;
    private readonly _rhs0: Float64Array;

    constructor(public readonly couplings: GearCoupling[]) {
        const ends = new Set<GearEnd>();
        const dofs = new Set<Dof>();
        this._rows = couplings.map(({ a, b }) => {
            ends.add(a);
            ends.add(b);
            // The mesh happens in the frame of the body the gears are mounted on: the carrier above b
            // (or above a), if there is one
            const ref = b.dof?.parent ?? a.dof?.parent ?? null;
            const cA = new Set(chainOf(a.dof));
            const cB = new Set(chainOf(b.dof));
            const cR = new Set(chainOf(ref));
            const terms: Term[] = [];
            for (const dof of new Set([...cA, ...cB, ...cR])) {
                terms.push({ dof, inA: cA.has(dof) ? 1 : 0, inB: cB.has(dof) ? 1 : 0, inR: cR.has(dof) ? 1 : 0 });
                dofs.add(dof);
            }
            return { terms, c: new Float64Array(terms.length), ref };
        });
        this._ends = [...ends];
        this._dofs = [...dofs];
        this._matrix = new Float64Array(couplings.length * couplings.length);
        this._rhs = new Float64Array(couplings.length);
        this._rhs0 = new Float64Array(couplings.length);
    }

    /** Once per physics step, before it (and after the hinges' own limit torques). */
    public update(physics: PhysicsWorld, deltaT: number): void {
        for (const dof of this._dofs) this.readDof(physics, dof, deltaT);
        for (const end of this._ends) {
            end.rigid.quaternion(_q);
            end.axisW.copy(end.axis).applyQuaternion(_q);
        }

        const n = this.couplings.length;
        const lag = GEAR_POSITION_GAIN;
        const K = this._matrix;
        const rhs = this._rhs;
        // Each mesh is one row: e = Σ c · (rate of the joint), the error of the rates this step is
        // about to give. c says how much of each joint's motion shows up in the mesh: the joint's
        // axis along the gear's axle, for the joints between the gear and the root, less the same
        // for the carrier the mesh is mounted on (those joints' motion carries both gears alike).
        for (let i = 0; i < n; i++) {
            const { a, b, ratio, oneWay } = this.couplings[i];
            const row = this._rows[i];
            let e = 0;
            let drift = 0;
            for (let t = 0; t < row.terms.length; t++) {
                const { dof, inA, inB, inR } = row.terms[t];
                const sb = b.linear === dof.hinge.linear ? dof.axis.dot(b.axisW) : 0;
                const sa = !a.linear && !dof.hinge.linear ? dof.axis.dot(a.axisW) : 0;
                // A rack's slide is not carried by a turning carrier
                const cb = sb * (inB - (b.linear ? 0 : inR));
                const ca = sa * (inA - inR);
                const c = cb - ratio * ca;
                row.c[t] = c;
                e += c * dof.rate;
                drift += c * (dof.hinge.angle - dof.turn0);
            }
            // Catching up on drift is bounded: a mesh far out of step (a jam released, a limit hit) is
            // not to be corrected in one step, which at a gear's few-hundredths of a kilogram is a kick
            rhs[i] = -(e + Math.max(-GEAR_MAX_DRIFT_RATE, Math.min(GEAR_MAX_DRIFT_RATE, lag * drift)));
            for (let j = 0; j < n; j++) K[i * n + j] = 0;
            // The driving side of a worm does not give: it is not part of the mesh's inertia
            if (oneWay) {
                for (let t = 0; t < row.terms.length; t++) {
                    const { inA, inR, dof } = row.terms[t];
                    const sa = !a.linear && !dof.hinge.linear ? dof.axis.dot(a.axisW) : 0;
                    // Only what b alone is moved by: drop a's part of each coefficient
                    row.c[t] += ratio * sa * (inA - inR);
                }
            }
        }
        const rhs0 = this._rhs0;
        rhs0.set(rhs);
        // Solve; then any joint the answer pushes out through its limit is made immovable for this
        // step (infinite inertia) and the meshes are solved again, so what is driven against a
        // stop jams there instead of the other end running on through the mesh
        for (let pass = 0; pass < 2 && n > 0; pass++) {
            for (let i = 0; i < n; i++) {
                for (let j = i; j < n; j++) {
                    let sum = 0;
                    for (let ti = 0; ti < this._rows[i].terms.length; ti++) {
                        const dof = this._rows[i].terms[ti].dof;
                        const tj = this._rows[j].terms.findIndex((t) => t.dof === dof);
                        if (tj >= 0) sum += (this._rows[i].c[ti] * this._rows[j].c[tj]) / dof.inertia;
                    }
                    K[i * n + j] = sum;
                    K[j * n + i] = sum;
                }
            }
            rhs.set(rhs0);
            if (!solve(K, rhs, n)) break;
            for (const dof of this._dofs) dof.pushed = 0;
            for (let i = 0; i < n; i++) {
                const row = this._rows[i];
                for (let t = 0; t < row.terms.length; t++) row.terms[t].dof.pushed += (rhs[i] * row.c[t]) / row.terms[t].dof.inertia;
            }
            if (pass === 1) break;
            let locked = false;
            for (const dof of this._dofs) {
                const h = dof.hinge;
                const after = dof.rate + dof.pushed;
                const eps = h.linear ? 1e-3 : 2e-3;
                if ((h.hi !== null && h.angle >= h.hi - eps && after > 1e-6) || (h.lo !== null && h.angle <= h.lo + eps && after < -1e-6)) {
                    dof.inertia = Infinity;
                    locked = true;
                }
            }
            if (!locked) break;
        }

        for (const dof of this._dofs) {
            // Never past GEAR_MAX_RATE: the explicit torques of the mesh are not stable much beyond
            // a radian a step, and no hand gets a gear there
            const after = dof.rate + dof.pushed;
            if (Math.abs(after) > GEAR_MAX_RATE) dof.pushed -= after - Math.sign(after) * GEAR_MAX_RATE;
            // `pushed` is the rate change the solve gave the joint; the generalised force that does it
            if (!Number.isFinite(dof.inertia)) continue;
            let force = (dof.pushed / deltaT) * dof.inertia;
            const limit = dof.inertia * GEAR_MAX_ACCEL;
            force = Math.max(-limit, Math.min(limit, force));
            dof.pushed = 0;
            if (!Number.isFinite(force) || force === 0) continue;
            // A gear does not push its hinge past a limit: the mesh gives (jams) there instead
            const h = dof.hinge;
            if ((h.hi !== null && h.angle >= h.hi && force > 0) || (h.lo !== null && h.angle <= h.lo && force < 0)) continue;
            _f.copy(dof.axis).multiplyScalar(force);
            if (h.linear) {
                physics.addForce(dof.child, _f, null);
                if (dof.parentMoves) physics.addForce(dof.parentRigid, _f.multiplyScalar(-1), null);
            } else {
                physics.addTorque(dof.child, _f);
                if (dof.parentMoves) physics.addTorque(dof.parentRigid, _f.multiplyScalar(-1));
            }
        }
    }

    /**
     * A joint's axis in the world, its effective inertia (everything hanging from it, about the axis
     * through the hinge) and the rate it is about to have: its own now, plus what everything already
     * pushing its bodies this step (the hand's drive, the limits) will do to it.
     */
    private readDof(physics: PhysicsWorld, dof: Dof, deltaT: number): void {
        const { hinge, child, parentRigid } = dof;
        parentRigid.quaternion(_q);
        dof.axis.copy(hinge.axis).applyQuaternion(_q);
        const parentMoves = !parentRigid.frozen && parentRigid.isDynamic;
        dof.parentMoves = parentMoves;
        dof.pushed = 0;

        child.position(_pos);
        child.quaternion(_q);
        _pivot.copy(hinge.anchor).applyQuaternion(_q).add(_pos);
        let inertia = 0;
        let external = 0;
        for (const body of dof.bodies) {
            if (hinge.linear) {
                inertia += body.mass;
                const f = body.body.userForce();
                external += f.x * dof.axis.x + f.y * dof.axis.y + f.z * dof.axis.z;
            } else {
                inertia += physics.axisInertia(body, dof.axis, _pivot);
                const t = body.body.userTorque();
                const f = body.body.userForce();
                const com = body.body.worldCom(_rs1);
                _r.set(com.x - _pivot.x, com.y - _pivot.y, com.z - _pivot.z).cross(_com.set(f.x, f.y, f.z));
                external += t.x * dof.axis.x + t.y * dof.axis.y + t.z * dof.axis.z + _r.dot(dof.axis);
            }
        }
        if (parentMoves) {
            // The parent is pushed the other way by whatever pushes the child: they share the joint
            let other: number;
            if (hinge.linear) other = parentRigid.mass;
            else {
                parentRigid.position(_pos);
                parentRigid.quaternion(_q);
                _pivot.copy(hinge.anchor).applyQuaternion(_q).add(_pos);
                other = physics.axisInertia(parentRigid, dof.axis, _pivot);
            }
            inertia = (inertia * other) / (inertia + other);
        }
        dof.inertia = Math.max(inertia, 1e-9);
        dof.rate = hinge.omega + (deltaT * external) / dof.inertia;
    }
}

/**
 * Solves K x = b in place (b becomes x) by Gaussian elimination with partial pivoting; K is n x n
 * row-major and is destroyed. A tiny regularisation on the diagonal keeps a redundant set of
 * meshes (a ring of gears, a differential) solvable. False when it is not.
 */
function solve(K: Float64Array, b: Float64Array, n: number): boolean {
    for (let i = 0; i < n; i++) K[i * n + i] = K[i * n + i] * (1 + 1e-6) + 1e-12;
    for (let col = 0; col < n; col++) {
        let best = col;
        for (let r = col + 1; r < n; r++) if (Math.abs(K[r * n + col]) > Math.abs(K[best * n + col])) best = r;
        const pivot = K[best * n + col];
        if (!(Math.abs(pivot) > 1e-300) || !Number.isFinite(pivot)) return false;
        if (best !== col) {
            for (let c = 0; c < n; c++) {
                const t = K[col * n + c];
                K[col * n + c] = K[best * n + c];
                K[best * n + c] = t;
            }
            const t = b[col];
            b[col] = b[best];
            b[best] = t;
        }
        for (let r = col + 1; r < n; r++) {
            const f = K[r * n + col] / pivot;
            if (f === 0) continue;
            for (let c = col; c < n; c++) K[r * n + c] -= f * K[col * n + c];
            b[r] -= f * b[col];
        }
    }
    for (let r = n - 1; r >= 0; r--) {
        let sum = b[r];
        for (let c = r + 1; c < n; c++) sum -= K[r * n + c] * b[c];
        b[r] = sum / K[r * n + r];
    }
    return true;
}
