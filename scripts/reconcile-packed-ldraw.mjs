/**
 * Makes a packed LDraw file's part references agree with the names of the parts embedded in it.
 *
 * Why this is needed. A model from the Official Model Repository may carry modified parts of its
 * own, embedded in the file and named with a plain "0 FILE s\10179 - 6057s04_bended.dat". The
 * packer resolves references against the parts library, where anything starting with "s/" lives
 * under "parts/", so it rewrites the *reference* to "parts/s/10179 - ...". The embedded section
 * keeps its original name, and the two can no longer find each other.
 *
 * LDrawLoader then goes looking for the part over HTTP, prefixing "parts/" of its own, and asks the
 * dev server for "/parts/parts/s/10179 - 6057s04_bended.dat". It gets index.html back and warns
 * 'Unknown line type "<!doctype"'. Three parts of the Falcon arrive this way, and they come out
 * missing.
 *
 * Worse than the missing parts: an unresolvable reference makes LDrawLoader.parse() reach for the
 * network at all, which is what stops the model from being parsed outside a browser — and baking it
 * offline is the whole reason scripts/bake-ldraw.mjs exists.
 *
 * So: every reference that names nothing in the file is matched against the embedded names with the
 * library's prefixes added or removed, and rewritten to whichever one actually exists.
 *
 * Usage: node scripts/reconcile-packed-ldraw.mjs <packed.mpd>
 */

import fs from 'fs';

const PREFIXES = ['parts/', 'p/', 'models/'];

const file = process.argv[2];
if (!file) {
    console.error('Usage: node scripts/reconcile-packed-ldraw.mjs <packed.mpd>');
    process.exit(1);
}

const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

// LDrawLoader standardises a reference that starts with "s/" to "parts/s/" (and "48/" to "p/48/")
// before it looks in its cache of embedded files, so an embedded "0 FILE s/x.dat" can never be found
// by any spelling of the reference. Rename such sections to the loader's own form first; the
// reference pass below then rewrites "s/x.dat" to "parts/s/x.dat" through its prefix candidates.
let renamedSections = 0;
const lines = text.split('\n').map((line) => {
    const m = /^(\s*0 FILE\s+)(.*)$/.exec(line);
    if (!m) return line;
    const name = m[2].trim().replace(/\\/g, '/');
    const lower = name.toLowerCase();
    if (lower.startsWith('s/')) { renamedSections++; return m[1] + 'parts/' + name; }
    if (lower.startsWith('48/')) { renamedSections++; return m[1] + 'p/' + name; }
    // Trimmed: some hand-written models end lines with a space, which then becomes part of the name
    return m[1] + name;
});

/** Embedded section names, as LDrawLoader will key them: forward slashes, trimmed, lower case. */
const embedded = new Map();
for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('0 FILE ')) continue;
    const name = trimmed.slice(7).trim().replace(/\\/g, '/');
    embedded.set(name.toLowerCase(), name);
}

/** The spellings of `name` that might be the one the file actually embeds. */
function candidates(name) {
    const found = [name];
    for (const prefix of PREFIXES) {
        if (name.toLowerCase().startsWith(prefix)) found.push(name.slice(prefix.length));
        else found.push(prefix + name);
    }
    return found;
}

let rewritten = 0;
const unresolved = new Set();

const output = lines.map((line) => {
    const indent = line.slice(0, line.length - line.trimStart().length);
    const trimmed = line.trim();
    if (!trimmed.startsWith('1 ')) return line;

    // 1 <colour> x y z a b c d e f g h i <file>: the name is everything past the 14th token, and
    // may contain spaces, so it cannot simply be split off
    const parts = trimmed.split(/\s+/);
    if (parts.length < 15) return line;
    const head = parts.slice(0, 14).join(' ');
    const name = parts.slice(14).join(' ').replace(/\\/g, '/');

    // Spelled exactly as embedded: LDrawLoader matches an embedded sub-model case-sensitively before
    // it ever falls back to lower case, so "6386 - BUILDING.LDR" never finds "6386 - building.ldr"
    const exact = embedded.get(name.toLowerCase());
    if (exact !== undefined) {
        if (exact !== name) rewritten++;
        return `${indent}${head} ${exact}`;
    }

    const match = candidates(name).find((candidate) => embedded.has(candidate.toLowerCase()));
    if (!match) {
        unresolved.add(name);
        return line;
    }
    rewritten++;
    return `${indent}${head} ${embedded.get(match.toLowerCase())}`;
});

fs.writeFileSync(file, output.join('\n'));

console.log(`Reconciled ${embedded.size} embedded parts, renamed ${renamedSections} sections, rewrote ${rewritten} references.`);
if (unresolved.size > 0) {
    console.log(`Still unresolved (${unresolved.size}) — these will be fetched at runtime and lost:`);
    for (const name of unresolved) console.log(`  ${name}`);
    process.exit(1);
}
