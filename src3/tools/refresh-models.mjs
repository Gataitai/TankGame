#!/usr/bin/env node
/**
 * Regenerates connections.json and report.md of EXISTING model folders in place, from their model.mpd.
 *
 *   npm run models:refresh              every folder under src3/assets/models
 *   npm run models:refresh -- <id> ...  only those
 *   --shadow <dir>                      LDCad shadow library (default assets/ldcad-shadow, env LDCAD_SHADOW)
 *
 * Use it after changing anything in src3/tools or src3/assets/ldcad-snaps.json. Nothing is repacked, model.mpd and model.json
 * are never touched, and the `source` recorded in connections.json is kept. When the shadow library is on disk the snap lines
 * of each model's parts are merged into ldcad-snaps.json first (nothing already there is removed), as add-model does.
 * Each folder also gets bricks.bin (and the shared public/parts/*.bin geometry) from bricks-bin.mjs: what the game loads
 * instead of parsing model.mpd, which takes seconds a set, and the level-of-detail shapes (public/parts/<id>.lod1.bin / .lod2.bin and
 * lod.json, for the geometries not in lod.json yet: delete lod.json or pass `--force-lods` to bricks-bin.mjs to redo them). Run
 * `node src3/tools/bricks-bin.mjs [id ...]` alone to redo only that.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const models = path.join(here, '..', 'assets', 'models');
const argv = process.argv.slice(2);
const si = argv.indexOf('--shadow');
const shadowArg = si >= 0 ? argv.splice(si, 2)[1] : undefined;
const shadow = path.resolve(shadowArg ?? process.env.LDCAD_SHADOW ?? path.join(root, 'assets', 'ldcad-shadow'));
const haveShadow = fs.existsSync(path.join(shadow, 'parts'));
const ids = argv.length ? argv : fs.readdirSync(models, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
if (!haveShadow) console.warn(`note: no shadow library at ${shadow}; using the snap data already in ldcad-snaps.json`);

let failed = 0;
for (const id of ids) {
    const dir = path.join(models, id);
    const mpd = path.join(dir, 'model.mpd');
    if (!fs.existsSync(mpd)) { console.error(`${id}: no model.mpd, skipped`); failed++; continue; }
    let source = 'model.mpd';
    try { source = JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8')).source || source; } catch { /* first run: keep default */ }
    if (haveShadow) {
        const r = spawnSync(process.execPath, [path.join(here, 'ldcad-snaps.mjs'), mpd, shadow, '--name', id], { encoding: 'utf8' });
        if (r.status !== 0) { console.error(`${id}: snap merge failed\n${r.stderr}`); failed++; continue; }
    }
    const r = spawnSync(process.execPath, [path.join(here, 'connectivity.mjs'), mpd, '--out', dir, '--source', source], { encoding: 'utf8' });
    if (r.status !== 0) { console.error(`${id}: connectivity failed\n${r.stderr}`); failed++; continue; }
    console.log(`${id}: ${r.stdout.trim().split('\n').pop()}`);
    // The game's precomputed part list (bricks-bin.mjs): a pure function of model.mpd, so only worth redoing when the mpd is new
    const b = spawnSync(process.execPath, [path.join(here, 'bricks-bin.mjs'), id], { encoding: 'utf8' });
    if (b.status !== 0) { console.error(`${id}: bricks-bin failed (the game falls back to parsing model.mpd)\n${b.stderr}`); failed++; }
}
process.exit(failed ? 1 : 0);
