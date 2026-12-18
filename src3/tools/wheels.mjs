/**
 * Wheel detection for the offline import pipeline.
 *
 *   findWheels(instances, describe?)  ->  [{ instance, hub, axis, radius, width, centre, kind }]
 *
 * instances  the same list gears.mjs takes (.file.desc, .file.name, .M 12 numbers with translation at [9..11], .body, .hasBody).
 * describe   optional (i) => description string; default instances[i].file.desc.
 * Result, one entry per rolling wheel:
 *   instance  index of the tyre, or of the rim / wheel when nothing is mounted on it ("Wheel 48 x 76 with Tread", a bare rim)
 *   hub       index of the rim the tyre sits on (coaxial, inside the tyre's radius and axial span), or null
 *   axis      unit rolling axle direction, model frame
 *   radius    LDU, rolling surface (tyre outer radius; for a bare rim its own)
 *   width     LDU along the axis
 *   centre    model-frame centre of the tyre's body box
 *   kind      'tyre' | 'wheel' (no tyre on it)
 * Classes by description: Tyre / Tire = tyre; Wheel / Rim / "Wheel Centre" = rim. Skipped: steering wheels, gears, wheel covers,
 * spindles, arches, sprocket / pulley / belt wheels, bearings, holders. Axis = the body-box extent that differs from the other two
 * (a tyre / rim is a disc), exactly gears.mjs rotationAxis.
 */
import { rotationAxis } from './gears.mjs';

const SKIP = /steering|gear|crown|tooth|differential|cover|spindle|arch|sprocket|pulley|belt|bearing|holder|stand|fork|frame|chassis|bracket|turntable|tread\s+sprocket|plate|dish/i;
export const isTyre = (d) => /\b(tyre|tire)\b/i.test(d) && !SKIP.test(d);
export const isRim = (d) => /\b(wheel|rim)\b/i.test(d) && !/\b(tyre|tire)\b/i.test(d) && !SKIP.test(d);

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);

function disc(inst) {
    const f = rotationAxis(inst);
    const radius = Math.max(f.ext[(f.k + 1) % 3], f.ext[(f.k + 2) % 3]) / 2;
    return { axis: f.axis.map((v) => Math.round(v * 1000) / 1000), centre: f.centre, radius, width: f.ext[f.k] };
}

export function findWheels(instances, describe = (i) => instances[i].file.desc || '') {
    const tyres = [], rims = [];
    instances.forEach((inst, i) => {
        if (!inst.hasBody) return;
        const d = describe(i);
        if (isTyre(d)) tyres.push({ i, ...disc(inst) });
        else if (isRim(d)) rims.push({ i, ...disc(inst), used: false });
    });
    const out = [];
    for (const t of tyres) {
        let hub = null, bestD = Infinity;
        for (const r of rims) {
            if (r.used || Math.abs(dot(r.axis, t.axis)) < 0.985 || r.radius > t.radius + 1) continue;
            const w = sub(r.centre, t.centre);
            const off = len(sub(w, t.axis.map((v) => v * dot(w, t.axis))));
            const ax = Math.abs(dot(w, t.axis));
            if (off > 4 || ax > t.width / 2 + 2) continue;
            if (off + ax < bestD) { bestD = off + ax; hub = r; }
        }
        if (hub) hub.used = true;
        out.push({ instance: t.i, hub: hub ? hub.i : null, axis: t.axis, radius: t.radius, width: t.width, centre: t.centre, kind: 'tyre' });
    }
    for (const r of rims) if (!r.used) out.push({ instance: r.i, hub: null, axis: r.axis, radius: r.radius, width: r.width, centre: r.centre, kind: 'wheel' });
    return out.sort((a, b) => a.instance - b.instance);
}

/** Self-test helper: summary lines for a list of {name, instances}. */
export function wheelSummary(models) {
    return models.map(({ name, instances }) => {
        const w = findWheels(instances);
        const s = w[0] ? `  e.g. #${w[0].instance} hub ${w[0].hub} axis ${w[0].axis.join(',')} r ${w[0].radius.toFixed(1)} w ${w[0].width.toFixed(1)}` : '';
        return `${name}: ${w.length} wheels (${w.filter((x) => x.kind === 'tyre').length} tyres, ${w.filter((x) => x.hub != null).length} with hub)${s}`;
    });
}
