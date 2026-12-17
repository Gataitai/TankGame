#!/usr/bin/env node
/**
 * Extracts the part of the LDCad Shadow Library that a model needs.
 *
 *   node src3/tools/ldcad-snaps.mjs <model.mpd> <shadow-library-dir> [--name <model id>] [--replace]
 *
 * The shadow library (https://github.com/RolandMelkert/LDCadShadowLibrary, CC BY-SA 4.0) is a tree of
 * `parts/xxx.dat`, `parts/s/xxx.dat` and `p/xxx.dat` text files that carry only `0 !LDCAD SNAP_*` meta
 * lines. LDCad appends each one to the LDraw file of the same name. This script keeps ONLY those meta lines,
 * ONLY for files the model references (recursively, through the MPD's own sub-files) plus whatever those
 * metas SNAP_INCL, and writes them to src3/assets/ldcad-snaps.json. Nothing else of the library is needed
 * afterwards. The shadow files are read as text and never executed.
 *
 * By default the result is MERGED into the existing src3/assets/ldcad-snaps.json: one file serves every model under
 * src3/assets/models/, so adding a model must never drop another model's entries. Entries for the same file are
 * replaced by the fresh extraction (same library, same content); `source.models` lists every model that contributed.
 * `--replace` starts from an empty file instead. `--name` is what goes into `source.models` (default: the file name).
 *
 * Output: { version, source, licence, files: { "<ldraw path>": [ "SNAP_CYL [gender=F] ...", ... ] } }
 * Paths are lower case with forward slashes, `p/48/` and `p/8/` folded onto `p/` (the library has one
 * shadow file per primitive, not one per resolution). A SNAP_INCL line gets a `[resolved=<path>]` token so the
 * reader never has to repeat the lookup.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const assets = path.join(here, '..', 'assets');
const argv = process.argv.slice(2);
const replace = argv.includes('--replace');
if (replace) argv.splice(argv.indexOf('--replace'), 1);
const nameIdx = argv.indexOf('--name');
const modelName = nameIdx >= 0 ? argv.splice(nameIdx, 2)[1] : undefined;
const [mpdPath, shadowDir] = argv;
if (!mpdPath || !shadowDir) {
    console.error('usage: node ldcad-snaps.mjs <model.mpd> <shadow-library-dir> [--name <model id>] [--replace]');
    process.exit(1);
}

/** lower case, forward slashes, resolution folders folded away */
export const normName = (s) =>
    s.trim().toLowerCase().replace(/\\/g, '/').replace(/^p\/(48|8)\//, 'p/');

// ---- index the library (text files only)
const lib = new Map();
(function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name), rel + e.name.toLowerCase() + '/');
        else if (e.isFile() && /\.dat$/i.test(e.name)) lib.set(rel + e.name.toLowerCase(), path.join(dir, e.name));
    }
})(shadowDir, '');
for (const k of [...lib.keys()]) if (!/^(p|parts)\//.test(k)) lib.delete(k);

// ---- the model's file names and which sub-files each references (only needed to know which files exist)
const modelFiles = new Set();
for (const line of fs.readFileSync(mpdPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^0 FILE\s+(.*)$/);
    if (m) modelFiles.add(normName(m[1]));
    else if (line.startsWith('1 ')) {
        const t = line.trim().split(/\s+/);
        if (t.length >= 15) modelFiles.add(normName(t.slice(14).join(' ')));
    }
}
// a bare `s/x.dat` or `48/x.dat` in a reference means parts/s/ and p/48/ (LDraw convention)
const canon = (n) => (n.startsWith('s/') ? 'parts/' + n : n);

const out = {};
const missingIncl = new Set();
function take(name, depth = 0) {
    if (out[name] || depth > 6) return;
    const file = lib.get(name);
    if (!file) return;
    const metas = [];
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = raw.match(/^0\s+!LDCAD\s+(SNAP_\w+)\s*(.*)$/);
        if (!m) continue;
        let line = m[1] + (m[2] ? ' ' + m[2].trim() : '');
        if (m[1] === 'SNAP_INCL') {
            const r = line.match(/\[ref=([^\]]+)\]/);
            if (r) {
                const ref = normName(r[1]);
                const dir = name.slice(0, name.lastIndexOf('/') + 1);
                const hit = [dir + ref, 'parts/' + ref, 'p/' + ref, 'parts/s/' + ref, canon(ref)].find((c) => lib.has(c));
                if (hit) {
                    line += ` [resolved=${hit}]`;
                    take(hit, depth + 1);
                } else missingIncl.add(name + ' -> ' + ref);
            }
        }
        metas.push(line);
    }
    if (metas.length) out[name] = metas;
}
let covered = 0;
for (const n of modelFiles) {
    const c = canon(n);
    if (lib.has(c)) covered++;
    take(c);
}

// Hand-written additions for parts the library has no file for. These are NOT LDCad data (they are ours, same
// shadow syntax so the reader needs no special case) and are listed under "supplement" in the output.
// Turntable 4x4 locking (base 30516, top is the unofficial part "10179 - 30658"): the library only covers the old 2x2
// turntable (3680/3679). Both halves spin about the part's own Y axis through x=z=0; the top is placed 16 LDU above
// the base in the model, so the two pins overlap by 16 LDU. R 5 is a plain round fit for a revolute joint.
const SUPPLEMENT = {
    'parts/30516.dat': ['SNAP_CYL [group=ccTurntable4] [gender=F] [caps=none] [secs=R 5 24] [center=true]'],
    '10179 - 30658.dat': ['SNAP_CYL [group=ccTurntable4] [gender=M] [caps=none] [secs=R 5 24] [center=true] [pos=0 8 0]'],
};
for (const [k, v] of Object.entries(SUPPLEMENT)) if (!out[k]) out[k] = v;

// ---- merge with what earlier models already contributed
const snapsFile = path.join(assets, 'ldcad-snaps.json');
let prev = null;
if (!replace && fs.existsSync(snapsFile)) prev = JSON.parse(fs.readFileSync(snapsFile, 'utf8'));
const merged = { ...(prev?.files ?? {}), ...out };
const models = [...new Set([...(prev?.source?.models ?? (prev?.source?.model ? [prev.source.model] : [])), modelName ?? path.basename(mpdPath)])];
const supplements = [...new Set([...(prev?.supplement ?? []), ...Object.keys(SUPPLEMENT)])];

const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
const json = {
    version: 1,
    source: {
        library: 'LDCad Shadow Library',
        author: 'Roland Melkert',
        url: 'https://github.com/RolandMelkert/LDCadShadowLibrary',
        licence: 'CC BY-SA 4.0',
        models,
        note: 'Subset: only the SNAP_* meta lines of files the model references. See LDCAD-SNAPS-LICENSE.txt.',
    },
    supplement: supplements,
    files: sorted,
};
fs.mkdirSync(assets, { recursive: true });
fs.writeFileSync(snapsFile, JSON.stringify(json, null, 0).replace(/\],"/g, '],\n"').replace(/"files":\{/, '"files":{\n'));

const licSrc = path.join(shadowDir, 'LICENSE.md');
const licText = fs.existsSync(licSrc) ? fs.readFileSync(licSrc, 'utf8') : '(LICENSE.md not found in the shadow library directory)';
fs.writeFileSync(
    path.join(assets, 'LDCAD-SNAPS-LICENSE.txt'),
    `ATTRIBUTION

ldcad-snaps.json and the models/*/connections.json files contain material adapted from the
"LDCad Shadow Library" by Roland Melkert and contributors
(https://github.com/RolandMelkert/LDCadShadowLibrary), licensed under the
Creative Commons Attribution-ShareAlike 4.0 International licence
(https://creativecommons.org/licenses/by-sa/4.0/).

Changes: of the ~4,300 shadow files only the "0 !LDCAD SNAP_*" meta lines of the files used by the
models in src3/assets/models/ (plus files they SNAP_INCL) were copied, lower-cased by file path, with a [resolved=]
token added to SNAP_INCL lines. Each models/*/connections.json is derived from that data by src3/tools/connectivity.mjs
(connection kinds, anchors and axes computed from snap matches). All of these files are therefore shared
under the same licence, CC BY-SA 4.0. No endorsement by the original authors is implied.

Original licence text (LICENSE.md of the shadow library) follows.

=======================================================================

${licText}
`,
);
const lines = Object.values(out).reduce((s, a) => s + a.length, 0);
console.log(`model references ${modelFiles.size} files, ${covered} have shadow data; wrote ${Object.keys(out).length} files / ${lines} snap lines (incl. INCL targets) to src3/assets/ldcad-snaps.json (${Object.keys(sorted).length} files in total after merging ${models.length} model(s))`);
if (missingIncl.size) console.log('unresolved SNAP_INCL:', [...missingIncl].join(', '));
