'use strict';
/**
 * fonts.js - loads the pre-baked glyph atlases (kit/runtime/fonts/*.json,
 * made by kit/tools/bake_fonts.py) and picks the best size for a request.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DIR = path.join(__dirname, 'fonts');
const families = Object.create(null);

function family(name) {
    if (families[name] !== undefined) return families[name];
    let fam = null;
    try {
        const j = JSON.parse(fs.readFileSync(path.join(DIR, name + '.json'), 'utf8'));
        fam = j.sizes.map((s) => ({
            size: s.size, ascent: s.ascent, descent: s.descent, atlasW: s.atlasW, atlasH: s.atlasH,
            glyphs: s.glyphs, _alpha: s.alpha, alpha: null,
        }));
    } catch (e) { fam = null; }
    families[name] = fam;
    return fam;
}

/** Smallest baked size >= requested (downscaling looks better), else largest. */
function get(name, size) {
    // Buyuk rakamlar ayri ailede: 150/190 px atlas tam karakter setiyle 1024 px yuksekligi asiyor
    // (cihaz 2048 genisligindeki atlasi hic yuklemiyordu). mont kucuk boylarda tam karakterliyor,
    // mbig yalnizca rakam/noktalama ve 120-190 px.
    if (name === 'mont' && size >= 110) name = 'mbig';
    const fam = family(name) || family('label');
    if (!fam) return null;
    let best = null;
    for (const f of fam) if (f.size >= size && (!best || f.size < best.size)) best = f;
    if (!best) best = fam[fam.length - 1];
    if (!best.alpha) best.alpha = zlib.inflateSync(Buffer.from(best._alpha, 'base64'));
    return best;
}

function measure(f, s) {
    let w = 0;
    for (const ch of s) { const g = f.glyphs[ch.codePointAt(0)] || f.glyphs[63]; if (g) w += g[6]; }
    return w;
}

/** A glyph for one code point: the family's own; else the same size from 'mont' (it has the Turkish
 *  Ğ ğ İ ı Ş ş ... the other families lack); else the '?' glyph.
 *  Returns [font, glyph, scale] - scale turns the glyph's atlas units into px at `size`. */
function pick(f, fb, cp, size) {
    if (f.glyphs[cp]) return [f, f.glyphs[cp], size / f.size];
    if (fb && fb !== f && fb.glyphs[cp]) return [fb, fb.glyphs[cp], size / fb.size];
    return [f, f.glyphs[63], size / f.size];
}

/** Advance width (px) of one code point at `size`, with the mont fallback. */
function advance(f, fb, cp, size) {
    const p = pick(f, fb, cp, size);
    return p[1] ? p[1][6] * p[2] : 0;
}

module.exports = { get, measure, pick, advance };
