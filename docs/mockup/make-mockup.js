'use strict';
/* SY IPTV mockup - renders the planned app screens with the car's own M Track kit
 * (sy_cardash's tele-widgets) on a PC, like BeeMTube2's README screenshots.
 *   node docs/mockup/make-mockup.js   ->  01-kanallar.png, 02-oynatici.png, 03-ayarlar.png */
const path = require('path');
const fs = require('fs');
const TREE = 'C:/Users/lordi/sy-cardash/apps/sy_cardash/sy_cardash@1.0.0/renderer';
const { Canvas } = require(path.join(TREE, 'kit', 'canvas.js'));
const TW = require(path.join(TREE, 'tele-widgets.js'));
const DRAW = TW.DRAW, C = TW.C, caps = TW.caps, fit = TW.fit, hair = TW.hair;
const A = (x) => (o) => x * o; // (unused helper placeholder for math clarity)
const APP = { x: 0, y: 76, w: 2880, h: 764 };
const OUT = __dirname;

function canvas() { return new Canvas(2880, 960); }
function shell(cv, sel, opts) {
    cv.fillRect(0, APP.y, 2880, APP.h, C.bg);
    DRAW.mtrackBg(cv, {}, APP, { veil: 0.5 });
    DRAW.mtrackShell(cv, {}, APP, Object.assign({
        app: 'SY IPTV', tabs: 'Kanallar, Favoriler, Ayarlar', sel, hu: 'id8', back: false, credit: '',
    }, opts || {}));
}
function save(cv, name) { fs.writeFileSync(path.join(OUT, name), cv.png(1)); console.log('written', name); }

/* ---------- 01: Kanallar - the channel grid ---------- */
(function () {
    const cv = canvas();
    shell(cv, 0, { title: 'Kanallar', sub: '1424 kanal · Spor', chips: 'TRT 1 canli,info' });
    // the group rail (left): the M3U group-title values
    const groups = [['Ulusal', 0], ['Spor', 1], ['Haber', 0], ['Belgesel', 0], ['Cocuk', 0], ['Muzik', 0], ['Yerel', 0]];
    let gy = 220;
    groups.forEach(([g, sel]) => {
        const col = sel ? C.text : TW.C.dim;
        caps(cv, g, 88, gy, col, { size: 26 });
        if (sel) cv.fillRect(88, gy + 12, cv.textWidth(g.toUpperCase(), 26, TW.CAPS) || 120, 3, C.crit);
        gy += 76;
    });
    hair(cv, 380, 210, 2, C.edge);
    cv.fillRect(380, 210, 2, 540, C.edge);
    // the tiles: 5 per row x 2, the selected one outlined in M blue with a PLAY pill
    const chans = [
        ['beIN SPOR 1', 1], ['TRT SPOR', 0], ['S SPOR', 0], ['TIVIBU SPOR 1', 0], ['EUROLIG', 0],
        ['SMART SPOR', 0], ['GS TV', 0], ['FB TV', 0], ['NBA TV', 0], ['AUTO MOTOR', 0],
    ];
    let i = 0;
    for (let row = 0; row < 2; row++) for (let colu = 0; colu < 5; colu++, i++) {
        const [name, sel] = chans[i];
        const x = 430 + colu * 480, y = 240 + row * 260, w = 440, h = 220;
        if (sel) cv.strokeRoundRect(x - 2, y - 2, w + 4, h + 4, 6, 3, C.accent);
        DRAW.mtrackPanel(cv, {}, { x, y, w, h }, { fill: '#0a0a0b' });
        // the logo placeholder: the channel's initials in an M blue box, like a missing logo
        cv.strokeRoundRect(x + 20, y + 18, 120, 96, 4, 1, TW.C.faint);
        const ini = name.split(' ').map((s) => s[0]).join('').slice(0, 3);
        cv.text(ini, x + 80, y + 80, 44, C.accent, { font: 'bold', align: 'center', literal: true });
        // HD badge + name + group
        cv.roundRect(x + w - 78, y + 24, 58, 34, 4, TW.C.faint);
        cv.text('HD', x + w - 49, y + 48, 20, C.accent, { font: 'bold', align: 'center', literal: true });
        cv.text(fit(cv, name, w - 40, 30, { font: 'bold' }), x + 20, y + 160, 30, sel ? C.text : C.text, { font: 'bold', literal: true });
        cv.text(fit(cv, 'Spor', 200, 22), x + 20, y + 192, 22, TW.C.dim, { literal: true });
        if (sel) {
            cv.roundRect(x + 20, y - 16, 150, 44, 22, C.accent);
            cv.text('OYNAT', x + 95, y + 14, 22, '#03121c', { font: 'bold', align: 'center', literal: true });
        }
    }
    // the bottom strip: what plays now (the zap target from anywhere)
    DRAW.mtrackPanel(cv, {}, { x: 48, y: 790, w: 2784, h: 40 }, { line: 1, edge: 0.45 });
    cv.circle(70, 810, 7, C.crit);
    cv.text('SIMDI OYNIYOR', 100, 818, 20, C.dim, { spacing: 2 });
    cv.text('TRT 1', 330, 818, 22, C.text, { font: 'bold', literal: true });
    cv.text('Haber · 1080p · 3.1 Mbit/s', 2780, 818, 20, C.dim, { align: 'right', literal: true });
    save(cv, '01-kanallar.png');
}());

/* ---------- 02: Oynatici - the live player ---------- */
(function () {
    const cv = canvas();
    shell(cv, 0, { title: 'beIN SPOR 1', sub: 'Canli · 1080p', chips: 'CANLI,crit' });
    // the video area (16:9, like the app area's width minus the zap rail)
    const vx = 48, vy = 210, vw = 1960, vh = vw * 9 / 16;
    DRAW.mtrackPanel(cv, {}, { x: vx, y: vy, w: vw, h: vh }, { fill: '#0e1a26' });
    cv.strokeRoundRect(vx, vy, vw, vh, 0, 1, TW.C.faint);
    // where the stream's picture will be (the PC demo placeholder, as the kit's tests draw it)
    cv.fillRect(vx + 8, vy + 8, vw - 16, vh - 16, '#123456');
    cv.text('CANLI YAYIN', vx + vw / 2, vy + vh / 2 - 8, 52, '#ffffff', { font: 'bold', align: 'center', spacing: 4 });
    cv.text('1960 x 1103', vx + vw / 2, vy + vh / 2 + 44, 26, '#cdd7e0', { align: 'center' });
    // the zap rail: the next channels (up/down)
    DRAW.mtrackPanel(cv, {}, { x: 2070, y: vy, w: 762, h: vh }, { fill: '#0a0a0b' });
    caps(cv, 'Zap listesi', 2110, vy + 40, C.dim, { size: 22 });
    const next = ['TRT SPOR', 'S SPOR', 'TIVIBU SPOR 1', 'EUROLIG', 'SMART SPOR'];
    next.forEach((n, k) => {
        const y = vy + 100 + k * 170;
        cv.strokeRoundRect(2110, y, 682, 140, 6, 1, TW.C.faint);
        const ini = n.split(' ').map((s) => s[0]).join('').slice(0, 3);
        cv.text(ini, 2170, y + 86, 40, TW.C.faint, { font: 'bold', align: 'center', literal: true });
        cv.text(n, 2260, y + 86, 30, C.text, { font: 'bold', literal: true });
        if (k === 0) cv.text('SONRAKI', 2740, y + 86, 20, C.dim, { align: 'right', spacing: 2 });
    });
    // under the video: the stream's vitals as M Track small bars (mtrackStat)
    const stat = (name, val, unit, max, x) => DRAW.mtrackStat(cv, {}, { x, y: 950 - 172 + 130, w: 620, h: 130 },
        { label: name, value: val, unit, dec: 1, min: 0, max, color: '', size: 64 });
    hair(cv, 48, 948, 2784, C.edge);
    stat('Bit hizi', 3.1, 'Mbit/s', 5, 48);
    stat('Gecikme', 4.2, 's', 12, 740);
    stat('Tampon', 12.0, 's', 30, 1432);
    // zap buttons right, in reach
    cv.roundRect(2130, 900, 300, 44, 22, TW.C.track);
    cv.text('‹ ONCEKI', 2280, 930, 22, C.text, { font: 'bold', align: 'center', literal: true });
    cv.roundRect(2460, 900, 300, 44, 22, C.accent);
    cv.text('SONRAKI ›', 2610, 930, 22, '#03121c', { font: 'bold', align: 'center', literal: true });
    save(cv, '02-oynatici.png');
}());

/* ---------- 03: Ayarlar - the playlist ---------- */
(function () {
    const cv = canvas();
    shell(cv, 2, { title: 'Ayarlar', sub: 'M3U listesi', chips: '' });
    const row = (y, label, value, active) => {
        DRAW.mtrackPanel(cv, {}, { x: 48, y, w: 2784, h: 96 }, { fill: '#0a0a0b' });
        caps(cv, label, 88, y + 40, C.dim, { size: 22 });
        cv.text(value, 88, y + 76, 30, active ? C.text : TW.C.dim, { font: 'bold', literal: true });
    };
    caps(cv, 'M3U LISTESI', 88, 240, C.text, { size: 30 });
    hair(cv, 88, 262, 200, C.crit);
    row(300, 'ABONELIK LISTESI', 'http://iptv.example.com/get.php?user=...&pass=...&type=m3u_plus', true);
    row(420, 'KANAL SAYISI', '1424 kanal · 63 grup · son guncelleme 12:40', true);
    row(540, 'BASLIK YENILEME', 'Her acilista (otomatik)', false);
    cv.roundRect(2450, 556, 340, 60, 8, C.accent);
    cv.text('YENILE', 2620, 596, 24, '#03121c', { font: 'bold', align: 'center', spacing: 2 });
    caps(cv, 'OYNATMA', 88, 720, C.text, { size: 30 });
    hair(cv, 88, 742, 200, C.crit);
    row(780, 'SADECE PARK HALINDE (SURUSTE GORUNTU GIZLE)', 'Kapali - deneysel: suruste de oynatir', false);
    cv.circle(2760, 820, 9, C.crit);   // the "off" state's warning dot, like the parked check's
    save(cv, '03-ayarlar.png');
}());
