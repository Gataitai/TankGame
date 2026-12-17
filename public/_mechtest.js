const G = await import('/src3/scene/Game.ts');
const C = await import('/src3/config.ts');
export const T = {};
let A, P, V, Q;
T.init = async (id) => { await window.bench.stage(id); const g = G.game(); A = g.assemblies; P = g.physics;
  const any = [...A.all][0].bricks.values().next().value; V = any.local.position.constructor; Q = any.local.quaternion.constructor; T.A = A; T.P = P; T.V = V; T.Q = Q;
  T.bricks = new Map(); for (const a of A.all) for (const b of a.bricks) if (b.instance >= 0) T.bricks.set(b.instance, b); };
T.step = (n = 1) => { for (let i = 0; i < n; i++) P.step(1 / 60 + 1e-9); };
// vigorous scripted drive of every movable section (or a sample)
T.sweep = async (id, maxSections = 60, secs = 2.5, strength = 1229, skipInit = false) => {
  if (!skipInit) await T.init(id);
  const big = [...A.all].sort((a, b) => b.size - a.size)[0]; const graph = A.sectionGraph(big);
  const secs_ = graph.sections.filter(s => s !== graph.root && s.bricks.length).slice(0, 4000);
  const stride = Math.max(1, Math.floor(secs_.length / maxSections)); const pick = secs_.filter((_, i) => i % stride === 0).slice(0, maxSections);
  const res = []; let worstSpeed = 0, escapes = 0, nans = 0, errs = 0;
  for (const sec of pick) {
    try {
      const g2 = A.sectionGraph([...A.all].sort((a, b) => b.size - a.size)[0]); const s2 = g2.sectionOf.get(sec.bricks[0]); if (!s2 || s2 === g2.root) continue;
      const plan = A.planArticulation(g2, s2); if (!plan.groups.length) continue;
      const art = A.articulate(g2, plan.groups, plan.gears); const brick = sec.bricks[0]; const body = brick.assembly;
      const bodies = [body, ...art.bodies]; const start = new Map(bodies.map(b => [b, b.rigid.position(new V())]));
      const radius = Math.max(...bodies.map(b => b.rigid.boundRadius));
      const pt = brick.local.position.clone().applyQuaternion(body.rigid.quaternion(new Q())).add(body.rigid.position(new V()));
      const last = new Map(bodies.map(b => [b, start.get(b).clone()])); let maxSpeed = 0, maxDisp = 0, bad = false;
      for (let i = 0; i < secs * 60; i++) {
        const th = i / 60 * 7; const tgt = pt.clone().add(new V(Math.cos(th) * 3, Math.sin(th) * 3, Math.sin(th * 0.5) * 2));
        const cur = brick.assembly.rigid.position(new V()); const q = brick.assembly.rigid.quaternion(new Q()); const now = brick.local.position.clone().applyQuaternion(q).add(cur);
        const d = C.GRAB_JOINT_DRIVE; A.driveTowards(brick.assembly, now, tgt, d.gain, d.maxSpeed, d.maxAccel, C.GRAB_JOINT_RELAX); P.capDrive(brick.assembly.rigid, strength);
        T.step(1);
        for (const b of bodies) { if (!A.all.has(b)) continue; const p = b.rigid.position(new V()); if (!Number.isFinite(p.x + p.y + p.z)) { bad = true; continue; } maxSpeed = Math.max(maxSpeed, p.distanceTo(last.get(b)) * 60); last.get(b).copy(p); maxDisp = Math.max(maxDisp, p.distanceTo(start.get(b))); }
      }
      const escaped = bad || maxDisp > radius + 6; if (escaped) escapes++; if (bad) nans++; worstSpeed = Math.max(worstSpeed, maxSpeed);
      res.push([sec.id, sec.bricks.length, +maxSpeed.toFixed(1), +maxDisp.toFixed(2), escaped ? 'ESCAPE' : '']);
      if (art.ended === false) A.consolidate(art, 'freeze');
    } catch (e) { errs++; res.push([sec.id, 'ERR', String(e).slice(0, 60)]); break; }
  }
  return { id, tried: res.length, worstSpeed: +worstSpeed.toFixed(1), escapes, nans, errs, worst: res.filter(r => r[4] === 'ESCAPE' || r[2] > 30).slice(0, 12), sample: res.slice(0, 5) };
};
window.T = T;
