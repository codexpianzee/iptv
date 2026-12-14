'use strict';
/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * SY IPTV app (iDrive 8, Node 8): the canvas half of IPTV on the car's screen.
 * Talks to the service (sy-iptv-d, native/sy-iptv-d) on /run/sy-iptv-d/ctl.sock.
 * Pages: Kanallar, Oynatici, Favoriler, Ayarlar. The service does the internet,
 * the demux and the decoders; this app draws.
 *
 * On the architecture of SY Car Data (sy_cardash, GPL): the renderer is the builder's
 * export (screenapp.js) loaded with a computed path from the linked bundle's own place,
 * the SDK's OnlineApp lifecycle starts and shows the app, and the drawing goes to
 * mgu-render through the renderer's canvas.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');

/* the app's source package root (the linked bundle is at javascript/, one level down).
 * After the head unit's build, the renderer sits in <source>/renderer/. */
const SOURCE = typeof __dirname === 'string' ? path.join(__dirname, '..') : '/var/opt/public/oap/oap_' + (process.getuid ? process.getuid() : 0) + '/source';
const RENDERER = path.join(SOURCE, 'renderer');
const runtime = (f) => require(path.join(RENDERER, f));

const W = 2880, H = 960;
const APP_H = 764, APP_Y = 76;
const CTL = '/run/sy-iptv-d/ctl.sock';
const TABS = ['Kanallar', 'Oynatici', 'Favoriler', 'Ayarlar'];

/* ---- the service link: JSON lines on ctl.sock -------------------------------------------------- */
const svc = { sock: null, connected: false };
function svcConnect() {
    if (svc.sock) return;
    try {
        svc.sock = net.createConnection(CTL, () => {
            svc.connected = true;
            const rl = readline.createInterface({ input: svc.sock });
            rl.on('line', (l) => {
                let m;
                try { m = JSON.parse(l); } catch (e) { return; }
                if (m.ev) handleEvent(m);
            });
        });
        svc.sock.on('error', () => { svc.connected = false; svc.sock = null; setTimeout(svcConnect, 3000); });
        svc.sock.on('close', () => { svc.connected = false; svc.sock = null; setTimeout(svcConnect, 3000); });
    } catch (e) { /* not there yet */ }
}
function svcSend(cmd) {
    if (!svc.connected || !svc.sock) return;
    try { svc.sock.write(JSON.stringify(cmd) + '\n'); } catch (e) {}
}

/* ---- app state ---------------------------------------------------------------------------------- */
let page = 0, channels = null, groups = {}, selGroup = '', query = '';
let playing = null, playState = 'idle', chanRows = [], chanTotal = 0, dirty = true;
let lastErr = '', favs = [];
let screens = null;

function loadFavs() {
    try { favs = JSON.parse(fs.readFileSync(path.join(SOURCE, 'data', 'favs.json'), 'utf8')); }
    catch (e) { favs = []; }
}
function saveFavs() {
    try { fs.writeFileSync(path.join(SOURCE, 'data', 'favs.json'), JSON.stringify(favs)); } catch (e) {}
}

/* ---- the service events ------------------------------------------------------------------------ */
function handleEvent(m) {
    if (m.ev === 'channels') {
        channels = m.n;
        groups = m.groups || {};
        if (!selGroup) selGroup = Object.keys(groups).sort((a, b) => groups[b] - groups[a])[0] || '';
    } else if (m.ev === 'list') {
        chanRows = m.rows || [];
        chanTotal = m.total || 0;
    } else if (m.ev === 'status') {
        playState = m.state || 'idle';
        if (m.chan) playing = m.chan;
    } else if (m.ev === 'error') {
        lastErr = m.err || '';
    }
    dirty = true;
}

/* ---- the canvas drawing (M Track, using the kit's canvas via screenapp) -------------------------- */
function render() {
    if (!screens) return;
    try {
        const cv = screens.canvas(W, H);
        if (!cv) return;
        cv.clear('#000000');
        // the shell: tabs left
        cv.fillRect(0, APP_Y, W, APP_H, '#000000');
        let x = 72;
        TABS.forEach((t, i) => {
            const on = i === page;
            cv.text(t.toUpperCase(), x, 96, 22, on ? '#f2f3f5' : 'rgba(129,196,255,0.75)', { spacing: 2, literal: true });
            if (on) cv.fillRect(x, 106, 200, 3, '#e7222e');
            x += 220;
        });
        cv.fillRect(72, 118, W - 144, 1, 'rgba(27,58,85,0.6)');
        if (page === 0) drawKanallar(cv);
        else if (page === 1) drawOynatici(cv);
        else if (page === 2) drawFavoriler(cv);
        else drawAyarlar(cv);
        screens.image('MAIN_GFX', cv);
    } catch (e) { /* drawing errors should not kill the app */ }
}

function drawKanallar(cv) {
    const y = 140;
    if (!channels) {
        if (!svc.connected) cv.text('Servis bulunamadi - kurulu mu?', 100, y + 60, 30, '#f2f3f5', { literal: true, font: 'bold' });
        else cv.text('Giris yapin (Ayarlar)', 100, y + 60, 30, '#81c4ff', { literal: true, font: 'bold' });
        return;
    }
    cv.text(channels + ' kanal', 2800, 96, 20, 'rgba(129,196,255,0.65)', { align: 'right', literal: true });
    cv.fillRect(100, y, W - 200, 66, '#0a0a0b');
    cv.text('\u2315 ' + (query || 'kanal ara...'), 130, y + 42, 32, query ? '#f2f3f5' : 'rgba(129,196,255,0.3)', { literal: true, font: 'bold' });
    // the group rail
    let gy = y + 100;
    Object.keys(groups).slice(0, 14).forEach((g) => {
        const on = g === selGroup;
        cv.text(String(g).toUpperCase(), 100, gy, 23, on ? '#f2f3f5' : 'rgba(129,196,255,0.75)', { spacing: 2, literal: true });
        cv.text(String(groups[g]), 360, gy, 21, on ? '#81c4ff' : 'rgba(22,88,142,0.8)', { align: 'right', literal: true });
        if (on) cv.fillRect(100, gy + 10, 200, 3, '#e7222e');
        gy += 44;
    });
    cv.fillRect(420, y + 90, 2, 560, 'rgba(27,58,85,0.6)');
    // the channel list
    const cols = 2, colW = (W - 500) / cols;
    chanRows.slice(0, 14).forEach((c, i) => {
        const cx = 480 + (i % cols) * colW, cy = y + 100 + Math.floor(i / cols) * 74;
        const sel = playing && playing.id === c.id;
        if (sel) cv.fillRect(cx, cy, colW - 20, 62, 'rgba(129,196,255,0.15)');
        else cv.fillRect(cx, cy, colW - 20, 62, '#0a0a0b');
        cv.circle(cx + 24, cy + 31, 6, '#e7222e');
        cv.text(String(c.name).slice(0, 38), cx + 48, cy + 40, 28, '#f2f3f5', { font: 'bold', literal: true });
    });
    if (playing) {
        cv.fillRect(100, 820, W - 200, 48, 'rgba(10,10,11,0.8)');
        cv.circle(124, 844, 7, '#e7222e');
        cv.text('SIMDI OYNIYOR: ' + playing.name, 148, 852, 21, '#f2f3f5', { font: 'bold', literal: true });
    }
}

function drawOynatici(cv) {
    const y = 140;
    if (!playing) {
        cv.text('Kanal secin (Kanallar)', 100, y + 100, 40, 'rgba(129,196,255,0.5)', { literal: true, font: 'bold' });
        return;
    }
    cv.text(String(playing.name), 100, y + 40, 36, '#f2f3f5', { font: 'bold', literal: true });
    cv.circle(700, y + 28, 8, '#e7222e');
    cv.text('CANLI', 720, y + 40, 22, '#f2f3f5', { spacing: 2 });
    cv.fillRect(100, y + 80, 946, 532, '#123456');
    cv.text(playState, 100 + 473, y + 345, 40, '#ffffff', { font: 'bold', align: 'center' });
    cv.fillRect(1100, y + 80, W - 1200, 532, '#0a0a0b');
    cv.text('ZAP', 1130, y + 120, 20, 'rgba(129,196,255,0.6)', { spacing: 2 });
    chanRows.slice(0, 8).forEach((c, i) => {
        const cy = y + 160 + i * 56;
        const sel = c.id === playing.id;
        cv.fillRect(1130, cy, W - 1250, 48, sel ? 'rgba(129,196,255,0.15)' : '#0a0a0b');
        cv.text(String(c.name).slice(0, 30), 1150, cy + 32, 24, sel ? '#f2f3f5' : 'rgba(129,196,255,0.7)', { font: sel ? 'bold' : 'normal', literal: true });
    });
}

function drawFavoriler(cv) {
    const y = 140;
    cv.text('FAVORILER', 100, y + 40, 30, '#f2f3f5', { spacing: 2 });
    if (!favs.length) {
        cv.text('Henuz favori yok', 100, y + 100, 24, 'rgba(129,196,255,0.5)', { literal: true });
        return;
    }
    favs.forEach((id, i) => {
        const c = chanRows.filter((x) => x.id === id)[0] || { name: id };
        const cy = y + 80 + i * 74;
        cv.fillRect(100, cy, W - 200, 62, '#0a0a0b');
        cv.text('\u2605', 130, cy + 40, 24, '#81c4ff', { align: 'center', literal: true });
        cv.text(String(c.name), 180, cy + 40, 28, '#f2f3f5', { font: 'bold', literal: true });
    });
}

function drawAyarlar(cv) {
    const y = 140;
    cv.text('AYARLAR', 100, y + 40, 30, '#f2f3f5', { spacing: 2 });
    cv.text('ABONELIK (XTREAM)', 100, y + 100, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
    const rows = [['Host', ''], ['Kullanici', ''], ['Sifre', '']];
    rows.forEach((r, i) => {
        const ry = y + 140 + i * 96;
        cv.fillRect(100, ry, W - 200, 96, '#0a0a0b');
        cv.text(r[0].toUpperCase(), 140, ry + 36, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
        cv.text(r[1] || '...', 140, ry + 72, 30, '#f2f3f5', { font: 'bold', literal: true });
    });
    cv.fillRect(W - 500, y + 140, 340, 64, '#81c4ff');
    cv.text('BAGLAN', W - 330, y + 180, 24, '#03121c', { font: 'bold', align: 'center', spacing: 2 });
    if (channels) cv.text(channels + ' kanal bagli', 100, y + 460, 24, '#81c4ff', { literal: true });
    if (lastErr) cv.text(lastErr, 100, y + 500, 22, '#e7222e', { literal: true });
}

/* ---- the app lifecycle (the oap-sdk's, as sy_cardash) -------------------------------------------- */
let renderTimer = null;
process.on('uncaughtException', (e) => {
    try { console.error('SY IPTV: uncaught: ' + (e && e.stack || e)); } catch (x) {}
});

// The SDK calls this when the app starts (the module's export is the app's definition).
// The head unit's build system links this file against the oap-sdk and calls it.
module.exports = function (OnlineApp) {
    const app = new OnlineApp({
        loggingId: 'SIPT',
        entryPoint: 'MAIN',
    });
    // the renderer (screenapp.js from the tree, as sy_cardash loads it)
    try {
        const ScreenApp = runtime('screenapp.js');
        screens = ScreenApp.create({ screen: 'MAIN', width: W, height: H });
        screens.onTap = function (x, y_) {
            // tab switching
            let tx = 72;
            TABS.forEach((t, i) => {
                if (x >= tx && x <= tx + 200 && y_ >= 60 && y_ <= 120) { page = i; dirty = true; }
                tx += 220;
            });
            // the connect button
            if (page === 3 && x >= W - 500 && x <= W - 160 && y_ >= 280 && y_ <= 344) {
                svcSend({ cmd: 'login', host: 'http://xtest.rxlive.cfd:8080', user: '9dc92ec7', pass: '6ed95cd8' });
            }
            // channel play (simplified: any tap in the list)
            if (page === 0 && chanRows.length) {
                const cols = 2, colW = (W - 500) / cols;
                for (let i = 0; i < Math.min(chanRows.length, 14); i++) {
                    const cx = 480 + (i % cols) * colW, cy = 240 + Math.floor(i / cols) * 74;
                    if (x >= cx && x <= cx + colW - 20 && y_ >= cy && y_ <= cy + 62) {
                        svcSend({ cmd: 'play', id: chanRows[i].id });
                        playing = chanRows[i];
                        page = 1;
                        break;
                    }
                }
            }
            render();
        };
    } catch (e) {
        console.error('SY IPTV: renderer not found at ' + RENDERER + ': ' + e.message);
    }
    // connect and start
    svcConnect();
    loadFavs();
    // the render loop
    renderTimer = setInterval(() => {
        svcSend({ cmd: 'status' });
        if (channels) svcSend({ cmd: 'list', group: selGroup, q: query, from: 0, to: 300 });
        render();
    }, 2000);
    render();
    return app;
};
