'use strict';
/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * SY IPTV app (iDrive 8, Node 8): the canvas half of IPTV on the car's screen.
 * Talks to the service (sy-iptv-d, native/sy-iptv-d) on /run/sy-iptv-d/ctl.sock.
 * Pages: Kanallar (search + group rail + dense list), Oynatici (picture + zap rail + vitals),
 * Favoriler, Ayarlar (Xtream login + parked-only toggle). The service does the internet,
 * the demux and the decoders; this app draws.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');
const os = require('os');

const W = 2880, H = 960;
const APP_H = 764;                       // the app area on the ID8 screen
const APP_Y = 76;
const CTL = '/run/sy-iptv-d/ctl.sock';
const VIDEO_FILE = '/dev/shm/mgu-video-iptv';

/* ---- the renderer kit (in the tree, runs on mgu-render) -------------------------------------- */
let screens = null;
try { screens = require(path.join(__dirname, '..', '..', 'sy_iptv@0.1.0', 'renderer', 'screenapp.js')); } catch (e) { screens = null; }

/* ---- the service link: JSON lines on ctl.sock -------------------------------------------------- */
const svc = { sock: null, connected: false, pending: new Map(), nextId: 1 };
function svcConnect() {
    if (svc.sock) return;
    try { fs.unlinkSync(CTL); } catch (e) {}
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
}
function svcSend(cmd) {
    if (!svc.connected || !svc.sock) return;
    try { svc.sock.write(JSON.stringify(cmd) + '\n'); } catch (e) {}
}

/* ---- app state ---------------------------------------------------------------------------------- */
let page = 0;                            // 0=Kanallar, 1=Oynatici, 2=Favoriler, 3=Ayarlar
let channels = null;                     // the channel list
let groups = {};                         // group -> count
let selGroup = '';
let query = '';
let playing = null;                      // the channel playing
let playState = 'idle';                  // idle | starting | playing | ended
let favs = loadFavs();
const TABS = ['Kanallar', 'Oynatici', 'Favoriler', 'Ayarlar'];

function loadFavs() {
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'favs.json'), 'utf8')); }
    catch (e) { return []; }
}
function saveFavs() {
    try { fs.mkdirSync(path.join(__dirname, '..', 'data'), { recursive: true }); } catch (e) {}
    try { fs.writeFileSync(path.join(__dirname, '..', 'data', 'favs.json'), JSON.stringify(favs)); } catch (e) {}
}

/* ---- the service events ------------------------------------------------------------------------ */
function handleEvent(m) {
    if (m.ev === 'channels') {
        channels = m.n;
        groups = m.groups || {};
        if (!selGroup) {
            selGroup = Object.keys(groups).sort((a, b) => groups[b] - groups[a])[0] || '';
        }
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

let chanRows = [], chanTotal = 0, dirty = true;
let lastErr = '';

/* ---- the canvas drawing (simplified M Track, using the kit's Canvas) --------------------------- */
function render() {
    if (!screens || !screens.canvas) return;
    const cv = screens.canvas(W, H);
    cv.clear('#000000');
    // the shell: tabs left, the app area's frame
    cv.fillRect(0, APP_Y, W, APP_H, '#000000');
    let x = 72;
    TABS.forEach((t, i) => {
        const on = i === page;
        cv.text(t.toUpperCase(), x, 96, 22, on ? '#f2f3f5' : 'rgba(129,196,255,0.75)', { spacing: 2, literal: true });
        if (on) cv.fillRect(x, 106, cv.textWidth(t.toUpperCase(), 22, { spacing: 2, literal: true }), 3, '#e7222e');
        x += cv.textWidth(t.toUpperCase(), 22, { spacing: 2, literal: true }) + 60;
    });
    cv.fillRect(72, 118, W - 144, 1, 'rgba(27,58,85,0.6)');
    // the page
    if (page === 0) drawKanallar(cv);
    else if (page === 1) drawOynatici(cv);
    else if (page === 2) drawFavoriler(cv);
    else drawAyarlar(cv);
    screens.image('MAIN_GFX', cv);
}

function drawKanallar(cv) {
    const y = 140;
    if (!channels) {
        if (!svc.connected) {
            cv.text('Servis baglanamadi - kurulu mu? (Store > Tools)', 100, y + 60, 30, '#f2f3f5', { literal: true, font: 'bold' });
        } else {
            cv.text('Giris yapin (Ayarlar)', 100, y + 60, 30, '#81c4ff', { literal: true, font: 'bold' });
        }
        return;
    }
    cv.text(channels + ' kanal', 2800, 96, 20, 'rgba(129,196,255,0.65)', { align: 'right', literal: true });
    // the search box
    cv.fillRect(100, y, W - 200, 66, '#0a0a0b');
    cv.text('\u2315 ' + (query || 'kanal ara...'), 130, y + 42, 32, query ? '#f2f3f5' : 'rgba(129,196,255,0.3)', { literal: true, font: 'bold' });
    // the group rail
    let gy = y + 100;
    const gs = Object.keys(groups).slice(0, 14);
    gs.forEach((g) => {
        const on = g === selGroup;
        cv.text(g.toUpperCase(), 100, gy, 23, on ? '#f2f3f5' : 'rgba(129,196,255,0.75)', { spacing: 2, literal: true });
        cv.text(String(groups[g]), 360, gy, 21, on ? '#81c4ff' : 'rgba(22,88,142,0.8)', { align: 'right', font: 'num', literal: true });
        if (on) cv.fillRect(100, gy + 10, cv.textWidth(g.toUpperCase(), 23, { spacing: 2, literal: true }), 3, '#e7222e');
        gy += 44;
    });
    cv.fillRect(420, y + 90, 2, 560, 'rgba(27,58,85,0.6)');
    // the channel list (two columns)
    const cols = 2, colW = (W - 500) / cols;
    chanRows.slice(0, 14).forEach((c, i) => {
        const cx = 480 + (i % cols) * colW, cy = y + 100 + Math.floor(i / cols) * 74;
        const sel = playing && playing.id === c.id;
        if (sel) cv.strokeRect(cx - 2, cy - 2, colW - 16, 66, '#81c4ff');
        cv.fillRect(cx, cy, colW - 20, 62, '#0a0a0b');
        cv.circle(cx + 24, cy + 31, 6, '#e7222e');
        cv.text(c.name.slice(0, 38), cx + 48, cy + 40, 28, '#f2f3f5', { font: 'bold', literal: true });
        if (favs.indexOf(c.id) >= 0) cv.text('\u2605', cx + colW - 60, cy + 40, 24, '#81c4ff', { align: 'center', literal: true });
    });
    // the bottom bar
    if (playing) {
        cv.fillRect(100, 820, W - 200, 48, 'rgba(10,10,11,0.8)');
        cv.circle(124, 844, 7, '#e7222e');
        cv.text('SIMDI OYNIYOR', 148, 852, 19, 'rgba(129,196,255,0.6)', { spacing: 2 });
        cv.text(playing.name, 350, 852, 21, '#f2f3f5', { font: 'bold', literal: true });
    }
}

function drawOynatici(cv) {
    const y = 140;
    if (!playing) {
        cv.text('Kanal secin (Kanallar)', 100, y + 100, 40, 'rgba(129,196,255,0.5)', { literal: true, font: 'bold' });
        return;
    }
    cv.text(playing.name, 100, y + 40, 36, '#f2f3f5', { font: 'bold', literal: true });
    cv.circle(cv.textWidth(playing.name, 36, { font: 'bold', literal: true }) + 120, y + 28, 8, '#e7222e');
    cv.text('CANLI', cv.textWidth(playing.name, 36, { font: 'bold', literal: true }) + 140, y + 40, 22, '#f2f3f5', { spacing: 2 });
    // the video placeholder (the renderer draws the real video from the MGVF file)
    cv.fillRect(100, y + 80, 946, 532, '#123456');
    cv.text('CANLI YAYIN', 100 + 473, y + 345, 40, '#ffffff', { font: 'bold', align: 'center', spacing: 4 });
    cv.text(playState, 100 + 473, y + 390, 24, '#cdd7e0', { align: 'center' });
    // the zap rail
    cv.fillRect(1100, y + 80, W - 1200, 532, '#0a0a0b');
    cv.text('ZAP LISTESI', 1130, y + 120, 20, 'rgba(129,196,255,0.6)', { spacing: 2 });
    chanRows.slice(0, 8).forEach((c, i) => {
        const cy = y + 160 + i * 56;
        const sel = c.id === playing.id;
        cv.fillRect(1130, cy, W - 1250, 48, sel ? 'rgba(129,196,255,0.15)' : '#0a0a0b');
        cv.text(c.name.slice(0, 30), 1150, cy + 32, 24, sel ? '#f2f3f5' : 'rgba(129,196,255,0.7)', { font: sel ? 'bold' : 'normal', literal: true });
    });
    // the vitals
    cv.fillRect(100, y + 640, 946, 1, 'rgba(27,58,85,0.6)');
    cv.text('Bit hizi: --', 130, y + 680, 22, 'rgba(129,196,255,0.6)', { literal: true });
    cv.text('Gecikme: --', 500, y + 680, 22, 'rgba(129,196,255,0.6)', { literal: true });
    cv.text('Tampon: --', 900, y + 680, 22, 'rgba(129,196,255,0.6)', { literal: true });
    // the zap buttons
    cv.fillRect(100, y + 700, 440, 62, '#81c4ff');
    cv.text('\u2039 ONCEKI', 320, y + 740, 26, '#03121c', { font: 'bold', align: 'center', literal: true });
    cv.fillRect(556, y + 700, 440, 62, 'rgba(18,40,60,0.8)');
    cv.text('SONRAKI \u203a', 776, y + 740, 26, '#f2f3f5', { font: 'bold', align: 'center', literal: true });
}

function drawFavoriler(cv) {
    const y = 140;
    cv.text('FAVORILER', 100, y + 40, 30, '#f2f3f5', { spacing: 2 });
    if (!favs.length) {
        cv.text('Henuz favori yok - kanal listesinde \u2605 dokunun', 100, y + 100, 24, 'rgba(129,196,255,0.5)', { literal: true });
        return;
    }
    favs.forEach((id, i) => {
        const c = chanRows.filter((x) => x.id === id)[0] || { name: id };
        const cy = y + 80 + i * 74;
        cv.fillRect(100, cy, W - 200, 62, '#0a0a0b');
        cv.text('\u2605', 130, cy + 40, 24, '#81c4ff', { align: 'center', literal: true });
        cv.text(c.name, 180, cy + 40, 28, '#f2f3f5', { font: 'bold', literal: true });
    });
}

function drawAyarlar(cv) {
    const y = 140;
    cv.text('AYARLAR', 100, y + 40, 30, '#f2f3f5', { spacing: 2 });
    // the login form
    cv.text('ABONELIK (XTREAM)', 100, y + 100, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
    const rows = [['Host adresi', 'http://xtest.rxlive.cfd:8080'], ['Kullanici adi', '9dc92ec7'], ['Sifre', '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022']];
    rows.forEach(([label, val], i) => {
        const ry = y + 140 + i * 96;
        cv.fillRect(100, ry, W - 200, 96, '#0a0a0b');
        cv.text(label.toUpperCase(), 140, ry + 36, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
        cv.text(val, 140, ry + 72, 30, '#f2f3f5', { font: 'bold', literal: true });
    });
    // the connect button
    cv.fillRect(W - 500, y + 140, 340, 64, '#81c4ff');
    cv.text('BAGLAN', W - 330, y + 180, 24, '#03121c', { font: 'bold', align: 'center', spacing: 2 });
    // the parked toggle
    cv.text('OYNATMA', 100, y + 480, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
    cv.fillRect(100, y + 520, W - 200, 96, '#0a0a0b');
    cv.text('SADECE PARK HALINDE', 140, y + 556, 22, 'rgba(129,196,255,0.6)', { spacing: 2 });
    cv.text('Kapali - deneysel: suruste de oynatir', 140, y + 592, 30, '#f2f3f5', { font: 'bold', literal: true });
    if (lastErr) cv.text(lastErr, 100, y + 660, 22, '#e7222e', { literal: true });
}

/* ---- the touch handling (v1: tab switching + play) --------------------------------------------- */
let touchCb = null;
function onTap(x, y_) {
    // tab detection (simplified)
    let tx = 72;
    TABS.forEach((t, i) => {
        const tw = 120; // approximate
        if (x >= tx && x <= tx + tw && y_ >= 60 && y_ <= 120) page = i;
        tx += tw + 60;
    });
    // channel play (simplified: any tap in the channel list area)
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
    // the group rail
    if (page === 0) {
        let gy = 240;
        Object.keys(groups).slice(0, 14).forEach((g) => {
            if (x >= 80 && x <= 380 && y_ >= gy && y_ <= gy + 40) {
                selGroup = g;
                svcSend({ cmd: 'list', group: g, q: query, from: 0, to: 300 });
            }
            gy += 44;
        });
    }
    // the settings: the connect button
    if (page === 3) {
        if (x >= W - 500 && x <= W - 160 && y_ >= 280 && y_ <= 344) {
            svcSend({ cmd: 'login', host: 'http://xtest.rxlive.cfd:8080', user: '9dc92ec7', pass: '6ed95cd8' });
        }
    }
    dirty = true;
}

/* ---- the app lifecycle ------------------------------------------------------------------------- */
let renderTimer = null;
function start() {
    svcConnect();
    // ask for the status and channel list
    const poll = setInterval(() => {
        svcSend({ cmd: 'status' });
        if (channels) svcSend({ cmd: 'list', group: selGroup, q: query, from: 0, to: 300 });
        render();
    }, 2000);
    render();
}
if (screens && screens.start) {
    screens.start({ screen: 'MAIN', width: W, height: H, onTap: onTap, onBack: () => {
        if (page === 1) { page = 0; dirty = true; render(); return true; }
        return false;
    } });
    start();
} else {
    // headless test: start anyway
    start();
}
