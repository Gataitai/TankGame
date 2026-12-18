#!/usr/bin/env node
/**
 * One command to add an LDraw model to the src3 game.
 *
 *   npm run model -- path/to/foo.{mpd,ldr,lxf,lxfml} [--id foo] [--title "10179 · Millennium Falcon"] [--shadow <dir>]
 *
 * Writes src3/assets/models/<id>/ (the layout the game reads, see src3/assets/models/README.md):
 *   model.mpd          packed, self-contained MPD (what LDrawLoader loads)
 *   connections.json   instances + connections (+ per-link `limits`, top-level `gears`) from src3/tools/connectivity.mjs;
 *                      which links may move is decided by joint-policy.mjs, limits by joint-limits.mjs, gears by gears.mjs
 *   thumbnail.png      the model's picture in the set list: the render inside an .lxf, or --thumbnail <png>
 *   model.json         metadata; created only if missing, NEVER overwritten (you may hand-edit it)
 *   report.md          the connectivity report
 *
 * model.json: { "title": "...", plus optional keys the game understands, which this script never writes:
 *   "hover":       number, tiles above the ground the model is spawned at (default from config)
 *   "playerStart": { "x": tiles, "y": tiles, "yaw": radians } (default: computed from the model's bounds)
 *   "order":       number, sort key in the model list ([ / ] switch models)
 *   "theme":       string, the set list group: Star Wars, Castle, Ninjago, Atlantis, Power Miners, Agents, Exo-Force, Technic, City or Misc
 *                  (`--theme X` writes it when model.json is first created) }
 *
 * Steps: (a) pack the MPD with scripts/pack-ldraw.sh if it still references parts it does not contain (needs
 * assets/ldraw/ldraw, see scripts/fetch-ldraw.sh); (b) if the LDCad shadow library is on disk (assets/ldcad-shadow,
 * env LDCAD_SHADOW or --shadow), merge the snap data of this model's parts into src3/assets/ldcad-snaps.json —
 * without it parts that are not in that file yet fall back to heuristic connectors; (c) run the connectivity
 * analysis with its outputs directed into the model folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const assets = path.join(here, '..', 'assets');
const ldrawParts = path.join(root, 'assets', 'ldraw', 'ldraw', 'parts');

// ---- arguments
const argv = process.argv.slice(2);
const opt = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv.splice(i, 2)[1];
};
const idArg = opt('--id');
const titleArg = opt('--title');
const shadowArg = opt('--shadow');
const thumbnailArg = opt('--thumbnail');
const themeArg = opt('--theme');
const inputArg = argv[0];
const die = (msg) => {
    console.error(`add-model: ${msg}`);
    process.exit(1);
};
if (!inputArg || inputArg.startsWith('--')) die('usage: npm run model -- <file.mpd|file.ldr|file.lxf|file.lxfml> [--id foo] [--title "Some title"] [--shadow <dir>]');
const input = path.resolve(inputArg);
if (!fs.existsSync(input)) die(`no such file: ${inputArg}`);

const baseName = path.basename(input).replace(/\.(mpd|ldr|lxf|lxfml)$/i, '').replace(/_packed$/i, '');
const id = (idArg ?? baseName).toLowerCase().replace(/[^a-z0-9-]/g, '-');
if (!/[a-z0-9]/.test(id)) die(`cannot derive an id from "${idArg ?? baseName}", pass --id`);
const title = titleArg ?? baseName.replace(/[_-]+/g, ' ').trim().replace(/\b[a-z]/g, (c) => c.toUpperCase());

const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
    if (r.error) die(`${path.basename(cmd)} failed to start: ${r.error.message}`);
    if (r.status !== 0) die(`${path.basename(cmd)} failed (exit ${r.status ?? r.signal})`);
};

// ---- (a) packed?
const norm = (s) => s.trim().toLowerCase().replace(/\\/g, '/');
function isPacked(file) {
    const defined = new Set();
    const refs = new Set();
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const f = line.match(/^0\s+FILE\s+(.*)$/);
        if (f) defined.add(norm(f[1]));
        else if (line.startsWith('1 ')) {
            const t = line.trim().split(/\s+/);
            if (t.length >= 15) refs.add(norm(t.slice(14).join(' ')));
        }
    }
    if (!defined.size) return false;
    return [...refs].every((r) => defined.has(r) || LSYNTH.test(r));
}
/** LSynth constraint markers (ls11.dat ...) are bookkeeping for flexible-part generators, not geometry: a model that
 * only lacks those is as packed as it will ever get (ex_packed.mpd has three). */
const LSYNTH = /^ls\d+\.dat$/;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'add-model-'));
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

let mpd = input;
/** The render an .lxf carries, extracted by lxf.py; copied to <id>/thumbnail.png below (--thumbnail <png> supplies one for any input). */
const thumbnailTmp = path.join(tmp, 'thumbnail.png');
if (/\.(lxf|lxfml)$/i.test(input)) {
    if (!fs.existsSync(ldrawParts)) {
        die('LDD conversion needs the LDraw parts library (assets/ldraw/ldraw). Run scripts/fetch-ldraw.sh, then try again.');
    }
    const xmlOverride = process.env.LDD_LDRAW_XML;
    const xml = path.resolve(xmlOverride ?? path.join(root, 'assets', 'ldraw.xml'));
    if (!fs.existsSync(xml) && xmlOverride === undefined) {
        run(path.join(root, 'scripts', 'fetch-ldraw-xml.sh'), [], { cwd: root });
    }
    if (!fs.existsSync(xml)) die(`LDD mapping file not found at ${xml}`);
    const conversionDir = path.join(tmp, 'converted');
    fs.mkdirSync(conversionDir);
    mpd = path.join(conversionDir, path.basename(input).replace(/\.(lxf|lxfml)$/i, '.mpd'));
    console.log(`Converting ${path.basename(input)} to MPD ...`);
    // Printed variants of decorated parts come from a table ldraw.xml lacks (scripts/fetch-ldd-decors.sh); without it prints are lost
    const decorsPath = path.resolve(process.env.LDD_DECORS ?? path.join(root, 'assets', 'lxf-decors.jsonp'));
    if (!fs.existsSync(decorsPath) && process.env.LDD_DECORS === undefined) {
        spawnSync(path.join(root, 'scripts', 'fetch-ldd-decors.sh'), [], { cwd: root, stdio: 'inherit' });
    }
    const args = [path.join(here, 'lxf.py'), input, mpd, ldrawParts, xml];
    if (fs.existsSync(decorsPath)) args.push('--decors', decorsPath);
    else console.warn('WARNING: no LDD decoration table (scripts/fetch-ldd-decors.sh): printed parts will come out plain.');
    if (/\.lxf$/i.test(input)) args.push('--thumbnail', thumbnailTmp);
    run('python3', args);
    if (!fs.existsSync(mpd)) die('LDD conversion did not produce an MPD file');
}

let packed;
let sourceName = path.basename(mpd);
if (isPacked(mpd)) {
    console.log(`${path.basename(mpd)} is already packed.`);
    // Packed by someone else, so its embedded sub-part names may not be the ones LDrawLoader looks
    // up (see scripts/reconcile-packed-ldraw.mjs); reconcile a private copy, as pack-ldraw.sh does.
    packed = path.join(tmp, path.basename(mpd));
    fs.copyFileSync(mpd, packed);
    const rec = spawnSync(process.execPath, [path.join(root, 'scripts', 'reconcile-packed-ldraw.mjs'), packed], { encoding: 'utf8' });
    process.stdout.write(rec.stdout ?? '');
    process.stderr.write(rec.stderr ?? '');
    // exit 1 only means "some references stay unresolved": fine when they are all LSynth markers
    const unresolved = (rec.stdout ?? '').split('\n').filter((l) => /^\s{2}\S/.test(l)).map((l) => norm(l));
    if (rec.status !== 0 && !(rec.status === 1 && unresolved.length && unresolved.every((u) => LSYNTH.test(u)))) die(`reconcile-packed-ldraw failed (exit ${rec.status ?? rec.signal})`);
} else {
    if (!fs.existsSync(ldrawParts)) {
        die('this MPD references parts it does not contain, so it must be packed first, which needs the LDraw parts library (assets/ldraw/ldraw). Run scripts/fetch-ldraw.sh, then try again.');
    }
    // pack-ldraw.sh writes next to its input, so give it a private copy rather than littering the user's folder
    const copy = path.join(tmp, path.basename(mpd).replace(/\.ldr$/i, '.mpd'));
    fs.copyFileSync(mpd, copy);
    console.log(`Packing ${path.basename(mpd)} ...`);
    run(path.join(root, 'scripts', 'pack-ldraw.sh'), [copy]);
    packed = copy.replace(/\.mpd$/i, '_packed.mpd');
    if (!fs.existsSync(packed)) die('packing did not produce an output file');
    sourceName = path.basename(packed);
}

// ---- (b) snap data
const shadow = path.resolve(shadowArg ?? process.env.LDCAD_SHADOW ?? path.join(root, 'assets', 'ldcad-shadow'));
if (fs.existsSync(path.join(shadow, 'parts'))) {
    console.log(`Merging LDCad snap data from ${path.relative(root, shadow) || shadow} ...`);
    run(process.execPath, [path.join(here, 'ldcad-snaps.mjs'), packed, shadow, '--name', id]);
} else {
    console.warn(
        `\nWARNING: LDCad shadow library not found at ${shadow}.\n` +
            `Parts that are not in src3/assets/ldcad-snaps.json yet will get heuristic connectors only (studs, simple pins/axles;\n` +
            `no hinges, ball joints or clips). For full joint detection run scripts/fetch-ldcad-shadow.sh and repeat this command.\n`,
    );
}

// ---- (c) connectivity, straight into the model folder
const dir = path.join(assets, 'models', id);
fs.mkdirSync(dir, { recursive: true });
console.log('Analysing connectivity ...');
const mpdOut = path.join(dir, 'model.mpd');
if (path.resolve(packed) !== mpdOut) fs.copyFileSync(packed, mpdOut); // re-running on the model's own model.mpd is fine
run(process.execPath, [path.join(here, 'connectivity.mjs'), mpdOut, '--out', dir, '--source', sourceName], { stdio: ['inherit', 'pipe', 'inherit'] });

// ---- thumbnail: the .lxf's own render, or the PNG given with --thumbnail. MPDs without one: npm run thumbnails (src3/tools/thumbnails.mjs)
const thumbSource = thumbnailArg ? path.resolve(thumbnailArg) : thumbnailTmp;
let thumbNote = 'no thumbnail (npm run thumbnails renders one)';
if (fs.existsSync(thumbSource)) {
    fs.copyFileSync(thumbSource, path.join(dir, 'thumbnail.png'));
    thumbNote = 'thumbnail.png';
}

const metaPath = path.join(dir, 'model.json');
let metaNote = 'kept existing model.json';
if (!fs.existsSync(metaPath)) {
    fs.writeFileSync(metaPath, JSON.stringify({ title, ...(themeArg ? { theme: themeArg } : {}) }, null, 2) + '\n');
    metaNote = `wrote model.json (title "${title}")`;
}
// ---- summary
const conn = JSON.parse(fs.readFileSync(path.join(dir, 'connections.json'), 'utf8'));
const report = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
const asm = report.match(/Assemblies: \*\*(\d+)\*\*/);
const kinds = {};
for (const c of conn.connections) kinds[c.kind] = (kinds[c.kind] || 0) + 1;
console.log(`\nModel "${id}" added: ${conn.instances.length} instances, ${conn.connections.length} connections (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}), ${asm ? asm[1] : '?'} assemblies.`);
console.log(`  ${path.relative(root, dir)}/ : model.mpd, connections.json, report.md, ${thumbNote}, ${metaNote}`);
console.log('Restart/refresh the game; press [ / ] to switch models.');
