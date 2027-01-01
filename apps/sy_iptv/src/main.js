'use strict';
/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * SY IPTV app (iDrive 8, Node 8): the canvas half of IPTV on the car's screen.
 * Talks to the service (sy-iptv-d, native/sy-iptv-d) on /run/sy-iptv-d/ctl.sock:
 *   login -> the Xtream panel, list -> a group's channels, play / stop / zap.
 * The service fetches the stream, demuxes it and runs the decoders (ytdec the
 * video on the GPU, iptaud the MP2/AAC audio); this app draws the screens.
 *
 * Pages (one RHMI host state each, the HMI's BACK / HOME work through them):
 *   kanallar (entry): the group list + the channel list
 *   oynatici:        the channel playing, its state, the zap list
 *   favoriler:       the favourites, saved in data/favs.json
 *   ayarlar:         the panel (data/panel.json) + BAGLAN + the status
 *
 * The architecture of SY Car Data (sy_cardash, GPL): the renderer is the builder's
 * export (renderer/screens.json + screenapp.js) drawn through mgu-renderd, the
 * lifecycle is the shared OnlineApp host (online-host.js, the Store's pattern),
 * and the app's values reach the screens with ScreenApp.set.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');
const { createHost } = require('./online-host.js');

/* The app's source package root (the linked bundle is at javascript/, one level down).
 * After the head unit's build the renderer sits in <source>/renderer/. */
const SOURCE = typeof __dirname === 'string'
    ? path.join(__dirname, '..')
    : '/var/opt/public/oap/oap_' + (typeof process.getuid === 'function' ? process.getuid() : 0) + '/source';
const RENDERER = path.join(SOURCE, 'renderer');
const runtime = (f) => require(path.join(RENDERER, f));

const LOG = 'SY IPTV:';
const log = (m) => console.error(LOG, m);
const errText = (e) => String((e && e.message) || e);
const CTL = '/run/sy-iptv-d/ctl.sock';
const PAGES = ['kanallar', 'oynatici', 'favoriler', 'ayarlar'];      // the tabs, in order = their RHMI host states
const RENDER_MS = 500;

/* the panel: the subscription defaults live here (the OAP build only ships what
 * the tree package.json's files list names - data/ is not in it on every
 * build); data/panel.json, when present, overrides them */
const PANEL_DEFAULTS = { host: 'http://xtest.rxlive.cfd:8080', user: '9dc92ec7', pass: '6ed95cd8' };
let panel = Object.assign({}, PANEL_DEFAULTS);
try { panel = Object.assign({}, panel, JSON.parse(fs.readFileSync(path.join(SOURCE, 'data', 'panel.json'), 'utf8'))); } catch (e) { /* defaults */ }

/* ---- the service link: JSON lines on /run/sy-iptv-d/ctl.sock ------------------------------------ */
const svc = { sock: null, connected: false, reconnect: null };
function svcConnect() {
    if (svc.sock) return;
    try { svc.sock = net.createConnection(CTL, onSvcUp); }
    catch (e) { svc.sock = null; return; }
    svc.sock.on('error', () => svcDrop());
    svc.sock.on('close', () => svcDrop());
    readline.createInterface({ input: svc.sock }).on('line', (l) => {
        let m;
        try { m = JSON.parse(l); } catch (e) { return; }
        if (m && m.ev) onSvcEvent(m);
    });
}
function onSvcUp() {
    svc.connected = true;
    log('service link up');
    svcSend({ cmd: 'status' });
}
function svcDrop() {
    if (svc.sock) { try { svc.sock.destroy(); } catch (e) { /* gone */ } svc.sock = null; }
    if (svc.connected) log('service link down');
    svc.connected = false;
    clearTimeout(svc.reconnect);
    svc.reconnect = setTimeout(svcConnect, 3000);
}
function svcSend(m) {
    if (!svc.connected || !svc.sock) return false;
    try { svc.sock.write(JSON.stringify(m) + '\n'); return true; } catch (e) { return false; }
}

/* ---- the app state ------------------------------------------------------------------------------ */
let app = null, screens = null;
let chanCount = 0, groups = [], selGroup = -1, chanRows = [];
let playing = null, playState = 'idle', lastErr = '', loggingIn = false;
let darkTheme = false;                     // data/theme.json: { "dark": true } -> the dark kit theme
let diag = null, diagAsked = 0;            // the service's read-only diagnostic report (Ayarlar page)
const MODE_NAMES = { fit: 'Sığdır', fill: 'Doldur' };            // Ekran: the whole picture, or the screen filled (centre crop)
const RES_NAMES = { high: 'Yüksek', mid: 'Orta', low: 'Düşük' };  // Kalite: the decoder's output size
const RES_ORDER = ['high', 'mid', 'low'];
let picMode = 'fit', picRes = 'high';      // the service's picture (status mode/res, cmd picture)
let ytStats = null;                        // ytdec's stats line (fps / decoded / shown / dropped / late / cpu / pos)
let fetchRate = 0;                         // media seconds the fetcher delivers per wall second (1.00 = real time)
let fullscreen = false;                    // Oynatici's clean mode: only the video, all chrome hidden
let audioNote = '';                        // "SES YOK" tapped: a line in stateTxt for a few seconds
let audioNoteUntil = 0;
const CHROME = ['sideBg', 'logoBadge', 'logoIcon', 'appTitle', 'appSub', 'sideRule', 'oynaticiMenu',
    'nowCard', 'nowHero', 'stateTxt', 'statsTxt', 'stopBtn', 'favBtn', 'fsBtn', 'nosndBtn', 'modeBtn', 'qualBtn', 'zapCard', 'zapList'];
/* ytdec's frame file (fixed in the binary) -> the renderer's video 1, drawn by the `video` element (stream 1) */
const VIDEO_PATH = '/dev/shm/mgu-video-ridetube';
let gpuClient = null, videoIno = null;
let favs = [];
const listSel = { chanList: -2, zapList: -2, favList: -2, groupsList: -2 };   // a list's last sel: a scroll must not play

const dataFile = (n) => path.join(SOURCE, 'data', n);
function loadFavs() {
    try { favs = JSON.parse(fs.readFileSync(dataFile('favs.json'), 'utf8')); } catch (e) { favs = []; }
    if (!Array.isArray(favs)) favs = [];
}
function saveFavs() { try { fs.writeFileSync(dataFile('favs.json'), JSON.stringify(favs)); } catch (e) { /* read-only */ } }

/* the service's replies and pushes */
function onSvcEvent(m) {
    if (m.ev === 'channels') {
        loggingIn = false;
        chanCount = m.n | 0;
        groups = Object.keys(m.groups || {}).map((name) => ({ name: name, n: (m.groups[name] | 0) }))
            .sort((a, b) => b.n - a.n);
        selGroup = 0;
        lastErr = '';
        listSel.groupsList = -2;
        listSel.chanList = -2;
        log('channels: ' + chanCount + ' in ' + groups.length + ' groups');
        svcSend({ cmd: 'list', group: groups.length ? groups[0].name : '', from: 0, to: 300 });
    } else if (m.ev === 'list') {
        chanRows = Array.isArray(m.rows) ? m.rows : [];
    } else if (m.ev === 'ok' && m.chan) {
        playing = m.chan;
        playState = 'starting';
    } else if (m.ev === 'status') {
        playState = m.state || 'idle';
        if (m.chan) playing = m.chan;
        else if (m.state === 'idle') playing = null;
        if (m.mode === 'fit' || m.mode === 'fill') picMode = m.mode;
        if (RES_NAMES[m.res]) picRes = m.res;
        if ('st' in m) ytStats = m.st || null;
        if (typeof m.fr === 'number') fetchRate = m.fr;
        if (playState !== 'playing' && playState !== 'starting') fullscreen = false;   // stream over: back to the controls
    } else if (m.ev === 'picture') {
        if (m.mode === 'fit' || m.mode === 'fill') picMode = m.mode;
        if (RES_NAMES[m.res]) picRes = m.res;
    } else if (m.ev === 'error') {
        loggingIn = false;
        lastErr = String(m.err || '');
        log('service: ' + lastErr);
    } else if (m.ev === 'diag') {
        diag = { info: m.info || {}, probe: m.probe || {} };
    }
}

/* the read-only diagnostic report (Ayarlar page): fetch uid, uplink drop-in, lease, probe results */
function diagText() {
    if (!diag) return '';
    const i = diag.info || {}, p = diag.probe || {}, L = [];
    const l = i.lease;
    L.push('uid=' + (i.uid == null ? '-' : i.uid) + ' dropin=' + (i.dropin || '-') + ' uplink=' + (i.uplink || '-') +
        (l && typeof l === 'object' ? ' lease=' + (l.ip || '-') + ' dns=' + (l.dns || []).join(',') : ' lease=' + l));
    L.push('gai=' + (p.gai || '-') + ' udpDNS=' + (p.udp_dns_nobind || '-') + ' bind=' + (p.udp_dns_bind || '-') + ' tcp1111=' + (p.tcp_1111 || '-'));
    if (i.hw) L.push('hw: ' + i.hw);
    const a = i.aud;
    L.push('ses: ' + (a ? [a.phase, a.device, a.route, a.flow].filter(Boolean).join(' ') : 'yok'));
    if (i.audiolog && i.audiolog.length) L.push('ses log:\n' + i.audiolog.slice(-8).join('\n'));
    if (i.log && i.log.length) L.push('log:\n' + i.log.slice(-2).join('\n'));
    return L.join('\n');
}

/* ---- the app's values on the screens (ScreenApp.set draws only what changed) ---------------------- */
const fit = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '.' : s; };
function chipNow() {                       // the header's status pill: { text, color } - theme tokens
    if (!svc.connected) return { text: 'Servis yok', color: 'crit' };
    if (loggingIn) return { text: 'Giris yapiliyor', color: 'warn' };
    if (!chanCount) return { text: 'Bagli degil', color: 'warn' };
    if (playState === 'playing') return { text: 'CANLI', color: 'ok' };
    if (playState === 'starting') return { text: 'Baglaniyor', color: 'warn' };
    return { text: '', color: 'dim' };
}
function stateText() {
    if (audioNote) return audioNote;
    if (!svc.connected) return 'Servis bulunamadi';
    if (!playing) return 'Kanal secilmedi';
    if (playState === 'playing') return 'Oynuyor';
    if (playState === 'starting') return 'Baglaniyor...';
    if (playState === 'ended') return 'Yayin kesildi - tekrar deneyin';
    return 'Durduruldu';
}
/* RideTube's video sync: while the player page shows and the stream plays, the renderer gets the frame file
 * (inode-tracked: a new file after a ytdec restart is named to it again); stopped or off the page: dropped. */
function syncVideo() {
    if (!gpuClient) return;
    const want = playState === 'playing' && screens && screens.st && screens.st.name === 'oynatici';
    let cur = null;
    if (want) { try { const st = fs.statSync(VIDEO_PATH); if (st.isFile()) cur = st.ino; } catch (e) { cur = null; } }
    if (!cur || cur !== videoIno) gpuClient.video(1, null);
    if (cur) gpuClient.video(1, VIDEO_PATH);
    videoIno = cur;
}
function render() {
    if (!screens || !screens.st) return;
    syncVideo();
    if (audioNote && audioNoteUntil < Date.now()) audioNote = '';
    const pg = screens.st.name, chip = chipNow();
    if (pg !== 'oynatici') fullscreen = false;      // the clean mode belongs to the player page only
    screens.set('statusChip', { text: chip.text, color: chip.color, hidden: !chip.text });
    if (pg === 'kanallar') {
        screens.set('subTxt', {
            text: chanCount ? chanCount + ' kanal - ' + fit(selGroup >= 0 && groups[selGroup] ? groups[selGroup].name : '', 32) : 'baglanti yok'
        });
        screens.set('groupsList', { items: groups.map((g) => ({ badge: String(g.n), title: g.name })) });
        screens.set('chanList', { items: chanRows.map((c, i) => ({ badge: String(i + 1), title: c.name })) });
        // the preview card: the playing channel, else the highlighted (or first) channel of the group
        const fi = playing ? chanRows.findIndex((c) => String(c.id) === String(playing.id)) : -1;
        const idx = fi >= 0 ? fi : (listSel.chanList >= 0 && chanRows[listSel.chanList] ? listSel.chanList : 0);
        const fc = chanRows[idx] || null;
        screens.set('prevName', { text: fc ? fit(fc.name, 22) : '--' });
        screens.set('prevMeta', { text: fc ? fit(fc.group || '', 26) + ' - Kanal ' + (idx + 1) : 'kanal secilmedi' });
        screens.set('prevBadge', { hidden: !(fc && playing && String(fc.id) === String(playing.id)) });
    } else if (pg === 'oynatici') {
        // clean fullscreen: the chrome goes, the video stays on the whole app area (0..2880 x 76..840)
        for (const n of CHROME) screens.set(n, { hidden: fullscreen });
        screens.set('fsExitBtn', { hidden: !fullscreen });
        screens.set('fsModeBtn', { hidden: !fullscreen });
        screens.set('statusChip', { text: chip.text, color: chip.color, hidden: fullscreen || !chip.text });
        screens.set('nowHero', { text: playing ? fit(playing.name, 24) : '--' });
        screens.set('stateTxt', { text: stateText() });
        screens.set('modeBtn', { text: 'Ekran: ' + (MODE_NAMES[picMode] || '-') });
        screens.set('fsModeBtn', { text: 'Ekran: ' + (MODE_NAMES[picMode] || '-') });
        screens.set('qualBtn', { text: 'Kalite: ' + (RES_NAMES[picRes] || '-') });
        const liveV = playState === 'playing' && !!videoIno;      // the video 1 file is registered and playing
        screens.set('videoEl', { show: liveV, text: '' });
        screens.set('videoIcon', { hidden: liveV });
        screens.set('statsTxt', { text: ytStats
            ? ('kaynak ' + fetchRate.toFixed(2) + 'x   fps ' + (ytStats.fps || 0).toFixed(1) + '   cpu ' + (ytStats.cpu || 0) + '%\n' +
               'dec ' + ytStats.dec + '  shown ' + ytStats.shown + '  drop ' + ytStats.drop + '  late ' + ytStats.late + 'ms')
            : '' });
        const zi = playing ? chanRows.findIndex((c) => String(c.id) === String(playing.id)) : -1;
        screens.set('zapList', { items: chanRows.map((c, i) => ({ badge: String(i + 1), title: c.name })), sel: zi });
    } else if (pg === 'favoriler') {
        screens.set('subTxt', { text: favs.length + ' favori' });
        screens.set('favCard', { link: favs.length + ' kanal' });
        screens.set('favList', { items: favs.map((f) => ({ badge: '', title: f.name })) });
    } else if (pg === 'ayarlar') {
        screens.set('subTxt', { text: chanCount ? chanCount + ' kanal bagli' : 'bagli degil' });
        screens.set('sunucuRow', { text: panel.host || '-' });
        screens.set('kullaniciRow', { text: panel.user || '-' });
        screens.set('durumRow', { text: chanCount ? chanCount + ' kanal, ' + groups.length + ' grup' : 'bagli degil' });
        screens.set('infoTxt', { text: loggingIn ? 'Giris yapiliyor... kanal listesi indiriliyor (bir dakika surebilir)'
            : lastErr ? 'Hata: ' + lastErr
            : chanCount ? 'Hazir - Kanallar sayfasindan izlemeye baslayin'
            : 'Baglanmak icin BAGLAN butonuna basin' });
        screens.set('themeRow', { on: darkTheme });
        screens.set('modeRow', { text: MODE_NAMES[picMode] || '-' });
        screens.set('kaliteRow', { text: RES_NAMES[picRes] || '-' });
        screens.set('diagTxt', { text: diagText() });
        if (svc.connected && Date.now() - diagAsked > 15000) { diagAsked = Date.now(); svcSend({ cmd: 'diag' }); }
    }
}

/* play a channel row (c: { id, name }) */
function play(c) {
    playing = c;
    playState = 'starting';
    if (!svcSend({ cmd: 'play', id: c.id })) lastErr = 'servis yok';
    render();
}

/* ---- the touches: the shell's tabs, the lists, the buttons --------------------------------------- */
function onChange(name, o) {
    const from = name.replace(/Menu$/, '');
    if (from !== name) {                                          // a tab tap: this screen's shell
        const to = PAGES[o.sel];
        if (to && to !== from) {
            screens.set(name, { sel: PAGES.indexOf(from) });       // back later: this rail shows this page
            showScreen(to);
        }
        return;
    }
    if (name === 'themeRow') {                                    // Koyu tema switch: the dark kit theme
        darkTheme = !!o.on;
        screens.setTheme(darkTheme ? 'dark' : 'light');
        try { fs.writeFileSync(path.join(SOURCE, 'data', 'theme.json'), JSON.stringify({ dark: darkTheme })); } catch (e) { /* read-only */ }
        return;
    }
    if (name === 'groupsList') {                                  // a group tap: its channels
        if (o.sel === listSel.groupsList) return;
        listSel.groupsList = o.sel;
        selGroup = o.sel;
        listSel.chanList = -2;
        chanRows = [];
        svcSend({ cmd: 'list', group: groups[o.sel] ? groups[o.sel].name : '', from: 0, to: 300 });
        render();
        return;
    }
    if (name === 'chanList' || name === 'zapList') {              // a channel tap: play it
        if (o.sel === listSel[name]) return;                      // a scroll's change, not a selection
        listSel[name] = o.sel;
        const c = chanRows[o.sel];
        if (c) play(c);
        return;
    }
    if (name === 'favList') {
        if (o.sel === listSel.favList) return;
        listSel.favList = o.sel;
        const f = favs[o.sel];
        if (f) play({ id: f.id, name: f.name });
        return;
    }
}
function onEvent(e) {
    if (e === 'mode') {                                           // Ekran: Sigdir <-> Doldur (player button, fullscreen button, Ayarlar row)
        picMode = picMode === 'fit' ? 'fill' : 'fit';
        svcSend({ cmd: 'picture', mode: picMode, res: picRes });
        render();
        return;
    }
    if (e === 'quality') {                                        // Kalite: Yuksek -> Orta -> Dusuk (player button, Ayarlar row)
        picRes = RES_ORDER[(RES_ORDER.indexOf(picRes) + 1) % RES_ORDER.length];
        svcSend({ cmd: 'picture', mode: picMode, res: picRes });
        render();
        return;
    }
    if (e === 'nosound') {                                        // SES YOK: this way is silent, the service tries the others
        const ok = svcSend({ cmd: 'nosound' });
        audioNote = ok ? 'Ses yok: diger ses yolu deneniyor...' : 'Servis yok';
        audioNoteUntil = Date.now() + 20000;
        render();
        return;
    }
    if (e === 'fullscreen') {                                     // TAM EKRAN button / CIK in fullscreen
        fullscreen = !fullscreen;
        render();
        return;
    }
    if (e === 'videoEl:0') {                                      // a tap on the picture leaves fullscreen
        if (fullscreen) { fullscreen = false; render(); }
        return;
    }
    if (e === 'login') {
        lastErr = '';
        loggingIn = false;
        if (!panel.host) { lastErr = 'panel adresi yok'; render(); return; }
        log('login: ' + panel.host);
        if (svcSend({ cmd: 'login', host: panel.host, user: panel.user, pass: panel.pass })) loggingIn = true;
        else lastErr = 'servis yok - SY IPTV service kurulu mu?';
        render();
    } else if (e === 'stop') {
        svcSend({ cmd: 'stop' });
        playing = null;
        playState = 'idle';
        fullscreen = false;
        render();
    } else if (e === 'fav') {
        if (playing && !favs.some((f) => String(f.id) === String(playing.id))) {
            favs.push({ id: playing.id, name: playing.name });
            saveFavs();
            render();
        }
    }
}

/* ---- RHMI: the host states ---------------------------------------------------------------------- */
const comp = (n) => app.getByName(n);
function showScreen(name) {
    return comp(name).updateResources().then(() => app.openState(name))
        .catch((e) => log('open ' + name + ' failed: ' + errText(e)));
}
const closeScreen = (name) => app.closeState(name).catch((e) => log('close ' + name + ' failed: ' + errText(e)));

function startScreens(rhmiApp, hosts) {
    app = rhmiApp;
    const design = JSON.parse(fs.readFileSync(path.join(RENDERER, 'screens.json'), 'utf8'));
    const { RenderClient } = runtime('kit/renderd.js');
    const { ScreenApp } = runtime('screenapp.js');
    const rlog = { info: log, warn: log, error: log };
    const gpu = new RenderClient('sy_iptv', rlog);
    gpuClient = gpu;
    screens = new ScreenApp(gpu, design, { view: 'id8', log: rlog });
    // the saved theme (data/theme.json: { "dark": true })
    try { darkTheme = JSON.parse(fs.readFileSync(path.join(SOURCE, 'data', 'theme.json'), 'utf8')).dark === true; } catch (e) { darkTheme = false; }
    screens.setTheme(darkTheme ? 'dark' : 'light');
    // a host state per screen: the HMI shows it -> the screen shows; BACK / HOME / popups through them
    screens.bindHosts(hosts, { open: (name) => showScreen(name), close: closeScreen });
    screens.on('show', () => render());                       // its values in its first frame
    screens.on('change', onChange);
    screens.on('event', onEvent);
    // the user left for the HMI (touched it): leave the host states too, or the HMI would show their empty pages
    screens.on('closed', () => PAGES.slice().reverse().forEach(closeScreen));
    gpu.connect();
}

/* ---- lifecycle: the shared OnlineApp host (start, tile -> kanallar, shutdown) --------------------- */
createHost({
    states: PAGES,                                            // the entry state (kanallar) first
    log,
    onReady: (rhmiApp, hosts) => {
        startScreens(rhmiApp, hosts);
        loadFavs();
        svcConnect();
        setInterval(render, RENDER_MS);                       // while a screen is shown (set draws only what changed)
        setInterval(() => { if (svc.connected) svcSend({ cmd: 'status' }); }, 2000);
    },
    onShutdown: () => {
        try { svcSend({ cmd: 'stop' }); } catch (e) { /* the service keeps running anyway */ }
    },
});
