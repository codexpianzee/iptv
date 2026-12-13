'use strict';
/* SY IPTV mockup v2 - usability pass: search-first, dense channel lists, driver-side zap,
 * in-player channel rail (zap without leaving the picture). Rendered with the car's own
 * M Track kit, like BeeMTube2's README screenshots.
 *   node docs/mockup/make-mockup.js  -> 01..04 PNGs */
const path = require('path');
const fs = require('fs');
const TREE = 'C:/Users/lordi/sy-cardash/apps/sy_cardash/sy_cardash@1.0.0/renderer';
const { Canvas } = require(path.join(TREE, 'kit', 'canvas.js'));
const TW = require(path.join(TREE, 'tele-widgets.js'));
const DRAW = TW.DRAW, C = TW.C, caps = TW.caps, fit = TW.fit, hair = TW.hair, T = TW.T;
const APP = { x: 0, y: 76, w: 2880, h: 764 };
const OUT = __dirname;
const save = (cv, n) => { fs.writeFileSync(path.join(OUT, n), cv.png(1)); console.log('written', n); };
const cv0 = () => { const cv = new Canvas(2880, 960); cv.fillRect(0, APP.y, 2880, APP.h, C.bg); DRAW.mtrackBg(cv, {}, APP, { veil: 0.5 }); return cv; };
const shell = (cv, sel, opts) => DRAW.mtrackShell(cv, {}, APP, Object.assign({
    app: 'SY IPTV', tabs: 'Kanallar, Favoriler, Ayarlar', sel, hu: 'id8', back: false, credit: '',
}, opts || {}));

/* the shared channel-row renderer: logo box, name, HD chip, live dot, selected outline */
function chanRow(cv, x, y, w, name, sel, star) {
    const h = 62;
    if (sel) cv.strokeRoundRect(x - 2, y - 2, w + 4, h + 4, 6, 2, C.accent);
    DRAW.mtrackPanel(cv, {}, { x, y, w, h }, { fill: '#0a0a0b' });
    cv.strokeRoundRect(x + 12, y + 11, 44, 40, 4, 1, TW.C.faint);
    const ini = name.split(' ').map((s) => s[0]).join('').slice(0, 3);
    cv.text(ini, x + 34, y + 39, 20, C.accent, { font: 'bold', align: 'center', literal: true });
    cv.text(fit(cv, name, w - 220, 28, { font: 'bold' }), x + 72, y + 40, 28, sel ? C.text : C.text, { font: 'bold', literal: true });
    cv.circle(x + w - 66, y + 30, 6, C.crit);
    cv.text('HD', x + w - 46, y + 40, 18, C.dim, { font: 'bold', align: 'center', literal: true });
    if (star) cv.text('\u2605', x + w - 118, y + 40, 24, C.accent, { align: 'center', literal: true });
}

/* the bottom "playing now" strip: one tap back to the picture */
function playingBar(cv, name, info) {
    DRAW.mtrackPanel(cv, {}, { x: 48, y: 786, w: 2784, h: 48 }, { line: 1, edge: 0.45 });
    cv.circle(72, 810, 7, C.crit);
    cv.text('SIMDI OYNIYOR', 96, 818, 19, C.dim, { spacing: 2 });
    cv.text(name, 330, 818, 21, C.text, { font: 'bold', literal: true });
    cv.text(info, 2768, 818, 19, C.dim, { align: 'right', literal: true });
    cv.text('EKRNA DON  \u203a', 2280, 818, 19, C.accent, { align: 'right', spacing: 1 });
}

/* ---------- 01: Kanallar - search first, dense list ---------- */
(function () {
    const cv = cv0();
    shell(cv, 0, { title: 'Kanallar', sub: '2368 canli kanal', chips: 'BAGLI,info' });
    // the search bar: the primary control (the keyboard opens on tap, as BeeMTube2's)
    DRAW.mtrackPanel(cv, {}, { x: 48, y: 254, w: 2784, h: 66 }, { fill: '#0a0a0b' });
    cv.strokeRoundRect(48, 254, 2784, 66, 6, 1, TW.C.faint);
    cv.text('\u2315', 90, 298, 34, C.accent, { font: 'bold', align: 'center', literal: true });
    cv.text(fit(cv, 'bein', 2400, 32), 140, 298, 32, C.text, { font: 'bold', literal: true });
    cv.text('2 sonuc', 2680, 298, 22, C.dim, { align: 'right', literal: true });
    cv.roundRect(2760, 266, 56, 42, 6, C.accent);
    cv.text('ABC', 2788, 296, 20, '#03121c', { font: 'bold', align: 'center', literal: true });
    // the group rail: the useful groups pinned, with counts
    const groups = [['\u2605 Favoriler', 12, 0], ['Ulusal', 50, 1], ['beIN Sports', 43, 0], ['Spor', 38, 0],
        ['Sinema Salon', 233, 0], ['Cocuk', 250, 0], ['Haber', 46, 0], ['7/24 Diziler', 155, 0], ['Radyo', 142, 0], ['Tumu', 2368, 0]];
    let gy = 350;
    groups.forEach(([g, c, sel]) => {
        caps(cv, g, 72, gy, sel ? C.text : C.dim, { size: 23 });
        cv.text(String(c), 420, gy, 21, sel ? C.accent : TW.C.faint, { align: 'right', font: 'num', literal: true });
        if (sel) cv.fillRect(72, gy + 10, Math.max(90, cv.textWidth(g.toUpperCase(), 23, TW.CAPS)), 3, C.crit);
        gy += 44;
    });
    hair(cv, 470, 340, 2, C.edge); cv.fillRect(470, 340, 2, 440, C.edge);
    // the dense list: two columns, favorites (of the search "bein") - found channels
    const found = [
        ['TR: beIN SPORTS 1 [PREMIUM]', 1], ['TR: beIN SPORTS 2 [PREMIUM]', 0],
        ['TR: beIN SPORTS 3', 0], ['TR: beIN SPORTS 4', 0],
        ['TR: beIN SPORTS MAX 1', 0], ['TR: beIN SPORTS HABER', 0],
        ['beIN SPORTS 1 (YERLI)', 0], ['beIN GURME', 0],
    ];
    let i = 0;
    for (let col = 0; col < 2; col++) for (let row = 0; row < 4; row++, i++) {
        chanRow(cv, 520 + col * 1156, 350 + row * 74, 1104, found[i][0], found[i][1], row < 2 && col === 0);
    }
    playingBar(cv, 'TRT 1 HD', 'Ulusal · 1080p · 3.1 Mb/s');
    save(cv, '01-kanallar.png');
}());

/* ---------- 02: Oynatici - picture left, the channel rail inside the player ---------- */
(function () {
    const cv = cv0();
    shell(cv, 0, { title: 'beIN SPORTS 1', sub: 'Canli', chips: 'CANLI,crit' });
    // the picture: 16:9 fitted on the left (the driver's half)
    const vw = 946, vh = 532, vx = 48, vy = 254;
    DRAW.mtrackPanel(cv, {}, { x: vx, y: vy, w: vw, h: vh }, { fill: '#0e1a26' });
    cv.strokeRoundRect(vx, vy, vw, vh, 0, 1, TW.C.faint);
    cv.fillRect(vx + 8, vy + 8, vw - 16, vh - 16, '#123456');
    cv.text('CANLI YAYIN', vx + vw / 2, vy + vh / 2 - 8, 40, '#ffffff', { font: 'bold', align: 'center', spacing: 4 });
    cv.text('946 x 532', vx + vw / 2, vy + vh / 2 + 38, 22, '#cdd7e0', { align: 'center' });
    // under the picture: big zap buttons on the DRIVER'S side + one info line
    hair(cv, 48, 800, 946, C.edge);
    cv.roundRect(48, 812, 440, 62, 10, C.accent);
    cv.text('\u2039  ONCEKI', 268, 852, 26, '#03121c', { font: 'bold', align: 'center', literal: true });
    cv.roundRect(506, 812, 440, 62, 10, TW.C.track);
    cv.text('SONRAKI  \u203a', 726, 852, 26, C.text, { font: 'bold', align: 'center', literal: true });
    cv.text('\u2605', 1018, 852, 30, C.accent, { align: 'center', literal: true });
    cv.text('1080p · 50 fps · 4.8 Mb/s · AAC', 48, 245 - 8, 20, C.dim, { literal: true });
    // the in-player channel rail: zap from the list itself, no page change
    const rx = 1050;
    cv.text('KANALLAR', rx + 12, 246, 20, C.dim, { spacing: 2 });
    cv.text('Ulusal · Spor', 2832 - 12, 246, 20, C.accent, { align: 'right', literal: true });
    hair(cv, rx + 12, 258, 1770, C.edge);
    const rail = [
        ['TRT 1 HD', 0], ['ATV HD', 0], ['Show TV HD', 0], ['Star TV HD', 0],
        ['Fox TV HD', 0], ['TV8 HD', 0], ['beIN SPORTS 1', 1], ['beIN SPORTS 2', 0],
        ['S Sport 1', 0], ['Tivibu Spor 1', 0], ['TRT SPOR', 0], ['Smart Spor', 0],
    ];
    let k = 0;
    for (let col = 0; col < 2; col++) for (let row = 0; row < 6; row++, k++) {
        chanRow(cv, rx + 12 + col * 906, 274 + row * 74, 854, rail[k][0], rail[k][1], false);
    }
    cv.text('grubu degistir: dokun', rx + 12, 766, 19, TW.C.faint, { literal: true });
    save(cv, '02-oynatici.png');
}());

/* ---------- 03: Favoriler ---------- */
(function () {
    const cv = cv0();
    shell(cv, 1, { title: 'Favoriler', sub: '12 kanal', chips: '' });
    const favs = [
        ['beIN SPORTS 1', 'Spor'], ['TRT 1 HD', 'Ulusal'], ['S Sport 1', 'Spor'], ['TRT SPOR', 'Spor'],
        ['Sinema Salon 1', 'Sinema'], ['TRT BELGESEL', 'Belgesel'], ['Cartoon Network', 'Cocuk'],
        ['CNN Turk', 'Haber'], ['F1 TV', 'Formula 1'], ['Power Turk', 'Muzik'], ['Nat Geo HD', 'Belgesel'],
        ['Discovery HD', 'Belgesel'],
    ];
    let i = 0;
    for (let col = 0; col < 2; col++) for (let row = 0; row < 6 && i < favs.length; row++, i++) {
        const x = 48 + col * 1404, y = 300 + row * 74;
        chanRow(cv, x, y, 1380, favs[i][0], i === 0, true);
        cv.text(favs[i][1], x + 1380 - 210, y + 40, 20, TW.C.faint, { align: 'right', literal: true });
    }
    cv.text('uzun basili tut: zap sirasini degistir', 48, 780, 19, TW.C.faint, { literal: true });
    playingBar(cv, 'TRT 1 HD', 'Ulusal · 1080p · 3.1 Mb/s');
    save(cv, '03-favoriler.png');
}());

/* ---------- 05: Oynatici, tam ekran - tap on the picture enters this ---------- */
(function () {
    const cv = cv0();
    // the whole app area is the picture: Fill mode (cropped to the width), as BeeMTube2's Fill
    cv.fillRect(0, APP.y, 2880, APP.h, '#123456');
    cv.text('CANLI YAYIN - DOLU MOD', 1440, 430, 52, '#ffffff', { font: 'bold', align: 'center', spacing: 4 });
    cv.text('16:9 akis, ultragenis ekrana kirpilir: ust/alt ~%23 kayip', 1440, 480, 24, '#cdd7e0', { align: 'center', literal: true });
    // the crop guides (what Fill cuts off): thin dashed hints at top and bottom
    [0, 1].forEach((k) => { cv.fillRect(0, APP.y + (k ? APP.h - 14 : 0), 2880, 14, '#000000c0'); });
    cv.text('kirpilan bant', 1424, APP.y + 30, 18, '#cdd7e0', { align: 'center', literal: true });
    cv.text('kirpilan bant', 1424, APP.y + APP.h - 24, 18, '#cdd7e0', { align: 'center', literal: true });
    // the tap bar (a tap on the picture shows it for a few seconds, as the SY AirPlay player):
    cv.fillRect(0, APP.y, 2880, 110, '#000000b4');
    cv.roundRect(30, APP.y + 20, 220, 70, 35, '#ffffff22');
    cv.text('\u2039 GERI', 140, APP.y + 66, 30, '#ffffff', { font: 'bold', align: 'center', literal: true });
    cv.circle(330, APP.y + 55, 8, C.crit);
    cv.text('CANLI', 352, APP.y + 66, 26, '#ffffff', { font: 'bold', spacing: 2 });
    cv.text('beIN SPORTS 1', 480, APP.y + 66, 30, '#ffffff', { font: 'bold', literal: true });
    cv.text('1080p · 50 fps · 4.8 Mb/s', 1750, APP.y + 66, 22, '#cdd7e0', { literal: true });
    // the picture-size cycle chip, as BeeMTube2's one button
    cv.roundRect(2100, APP.y + 20, 340, 70, 35, C.accent);
    cv.text('DOLU \u25be', 2270, APP.y + 66, 26, '#03121c', { font: 'bold', align: 'center', literal: true });
    // zap buttons and the favorite star, right end
    cv.roundRect(2470, APP.y + 20, 170, 70, 35, '#ffffff22');
    cv.text('\u2039', 2555, APP.y + 70, 40, '#ffffff', { font: 'bold', align: 'center', literal: true });
    cv.roundRect(2660, APP.y + 20, 170, 70, 35, '#ffffff22');
    cv.text('\u203a', 2745, APP.y + 70, 40, '#ffffff', { font: 'bold', align: 'center', literal: true });
    cv.text('\u2605', 2870, APP.y + 68, 34, C.accent, { align: 'center', literal: true });
    save(cv, '05-oynatici-tam.png');
}());

/* ---------- 04: Ayarlar ---------- */
(function () {
    const cv = cv0();
    shell(cv, 2, { title: 'Ayarlar', sub: 'M3U listesi', chips: 'BAGLI,info' });
    const row = (y, label, value) => {
        DRAW.mtrackPanel(cv, {}, { x: 48, y, w: 2784, h: 96 }, { fill: '#0a0a0b' });
        caps(cv, label, 88, y + 40, C.dim, { size: 22 });
        cv.text(value, 88, y + 76, 30, C.text, { font: 'bold', literal: true });
    };
    caps(cv, 'ABONELIK (XTREAM)', 88, 300, C.text, { size: 30 });
    hair(cv, 88, 322, 200, C.crit);
    row(360, 'HOST ADRESI', 'http://xtest.rxlive.cfd:8080');
    row(478, 'KULLANICI ADI', '9dc92ec7');
    row(596, 'SIFRE', '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022');
    cv.roundRect(2450, 612, 340, 64, 8, C.accent);
    cv.text('BAGLAN', 2620, 654, 24, '#03121c', { font: 'bold', align: 'center', spacing: 2 });
    cv.text('veya dogrudan M3U linki: ayarla > gelismis', 88, 726, 19, TW.C.faint, { literal: true });
    caps(cv, 'OYNATMA', 88, 780, C.text, { size: 30 });
    hair(cv, 88, 662, 200, C.crit);
    row(700, 'SADECE PARK HALINDE (SURUSTE GORUNTU GIZLE)', 'Kapali - deneysel: suruste de oynatir');
    row(818, 'KALITE', 'Otomatik (1080p sonrasi dusur)');
    save(cv, '04-ayarlar.png');
}());
