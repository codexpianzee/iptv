'use strict';
/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * iptvd.js - SY IPTV's daemon (Node 8, root, sy-iptv-d.service): the app's other half.
 *
 *  - login: the Xtream panel (host + user + pass) or a plain m3u_plus URL, fetched with redirects
 *    followed and a DoH fallback when the car's DNS cannot resolve a moving panel's name; the
 *    channel list parsed once into state/channels.json (id, name, group, logo, url).
 *  - play: iptvfetch.py (native/sy-iptv-d) into cache/live (video.h264 + index.bin growing +
 *    audio.es), ytdec on the same folder (GPU H.264 -> mgu-render's video file), the fetcher's
 *    frame events paced into ytdec's stdin clock lines, iptaud (MP2/AAC -> s16) through
 *    ytalsa.py play onto the car's audio router. One play at a time; a play kills the last.
 *  - the control socket /run/sy-iptv-d/ctl.sock (0660 root:tm_oap_app), JSON a line:
 *      {"cmd":"status"}                                  -> {"ev":"status",...}
 *      {"cmd":"login","host":H,"user":U,"pass":P}        -> {"ev":"channels","n":N,...}
 *      {"cmd":"list","group":G,"q":Q,"from":N,"to":M}    -> {"ev":"list","rows":[...]}
 *      {"cmd":"play","id":I}  {"cmd":"stop"}  {"cmd":"zap","dir":1|-1}
 *
 * On the architecture of RideTube's ytd.js (GPL-3.0, trnaslan/metube-idrive8): the daemon
 * orchestrates, the fetcher writes files and events, the decoders decode. Everything of the
 * internet runs as the fetch uid when there is one (never root).
 */
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');
const audio = require('./audio.js');

const BASE = process.env.IPTV_BASE || '/var/opt/sy-iptv-d';
const RUN = process.env.IPTV_RUN || '/run/sy-iptv-d';
const PY3 = process.env.IPTV_PY3 || '/var/opt/mgu-python/current/bin/python3';
const FETCH = path.join(__dirname, 'iptvfetch.py');
const IPTAUD = path.join(__dirname, 'iptaud');
const YTDEC = process.env.IPTV_YTDEC || path.join(__dirname, 'ytdec');
const YTALSA = [PY3, '-I', path.join(__dirname, 'ytalsa.py')];
const CACHE = path.join(BASE, 'cache', 'live');
const STATE = path.join(BASE, 'state');
const CH_FILE = path.join(STATE, 'channels.json');
const CTL = path.join(RUN, 'ctl.sock');
const VIDEO_OUT = process.env.IPTV_VIDEO || '/dev/shm/mgu-video-ridetube';   // fixed in the ytdec binary
/* the picture (Oynatici "Ekran" + "Kalite", Ayarlar rows): the aspect mode x the decoder's output size.
 *   fit  (Sigdir): the whole 16:9 picture, as tall as the area (1358x764) - pillarboxed on the 2880 wide screen
 *   fill (Doldur): the picture centre-cropped to the area's 3.77:1 and the whole width (2048x544) - fills the screen
 *   mid/low are the same shapes at 960x540 / 640x360 (fit) and 1280x340 / 1024x272 (fill) */
const PICTURE = {
    fit: { high: '1358x764', mid: '960x540', low: '640x360' },
    fill: { high: '2048x544', mid: '1280x340', low: '1024x272' }
};
const RES_KEYS = ['high', 'mid', 'low'];
let picture = { mode: 'fit', res: 'high' };
try {
    const q = JSON.parse(fs.readFileSync(path.join(STATE, 'quality.json'), 'utf8')) || {};
    if (q.mode === 'fit' || q.mode === 'fill') picture.mode = q.mode;
    if (RES_KEYS.indexOf(q.res) >= 0) picture.res = q.res;
    if (typeof q.index === 'number' && q.mode === undefined) {      // the old single index (0 Tam ekran = fill, 1 Yuksek, 2 Orta, 3 Dusuk)
        picture.mode = q.index === 0 ? 'fill' : 'fit';
        picture.res = q.index === 2 ? 'mid' : q.index === 3 ? 'low' : 'high';
    }
} catch (e) { /* defaults: Sigdir, Yuksek */ }
function setPicture(a, reply) {
    const next = { mode: picture.mode, res: picture.res };
    if (a.mode === 'fit' || a.mode === 'fill') next.mode = a.mode;
    if (RES_KEYS.indexOf(a.res) >= 0) next.res = a.res;
    const changed = next.mode !== picture.mode || next.res !== picture.res;
    picture = next;
    try { fs.writeFileSync(path.join(STATE, 'quality.json'), JSON.stringify(picture)); } catch (e) { /* not kept */ }
    if (changed) {
        log('picture: ' + picture.mode + ' ' + picture.res + ' (' + PICTURE[picture.mode][picture.res] + (picture.mode === 'fill' ? ' fill' : '') + ')');
        if (live.ytdec) restartVideo();       // the new shape at once, mid-play
    }
    if (reply) reply({ ev: 'picture', mode: picture.mode, res: picture.res });
}
/* ytdec only re-reads index.bin every 250 ms once it has caught up with the fetcher (player.cpp). With the clock
 * tracking the live edge frame by frame it caught up constantly: 250 ms of frames arrive at once, all but the
 * newest are late and dropped (2-4 fps slideshow). The clock therefore plays BUFFER_MS behind the newest fetched
 * frame: the records are always there before the frame is due and ytdec paces at the stream's 25 fps. */
const BUFFER_MS = 800;
const LOG = path.join(BASE, 'log');

/* Node 8 has no mkdirSync(..., {recursive:true}): the option is ignored and an
 * existing directory throws EEXIST - right here at load, before the handler
 * below is installed, so the daemon crashed in a Restart loop. mkdirp: create
 * the missing levels, an existing directory is fine. */
function mkdirp(p) {
    try { fs.mkdirSync(p, 0o755); return; } catch (e) { if (e.code === 'EEXIST') return; if (e.code !== 'ENOENT') throw e; }
    mkdirp(path.dirname(p));
    try { fs.mkdirSync(p, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
mkdirp(CACHE);
mkdirp(STATE);
mkdirp(LOG);
mkdirp(RUN);

const log = (m) => { try { fs.appendFileSync(path.join(LOG, 'iptvd.log'), new Date().toISOString() + ' ' + m + '\n'); } catch (e) {} };
const replyAll = (o) => { for (const c of clients.values()) { try { c.write(JSON.stringify(o) + '\n'); } catch (e) {} } };

/* ---------- the internet uid: mgu-uplink lets out only the uids it lists, never root ----------
 * RideTube's ytd.js mechanism (GPL-3.0, trnaslan/metube-idrive8): pick a free uid outside
 * MainApp's app uid ranges, keep it in state/internet-uids (component.json "internet": true,
 * "uids": "state/internet-uids" - the deploy tool publishes it to mgu-uplink's uids.d/sy-iptv-d),
 * write the drop-in right away too, and run every network request in a child with that uid/gid. */
const SELF = 'sy-iptv-d';
const MAX_UID = 60000;
const MAINAPPS = [{ root: '/usr/lib/oap-mainapp', hmi: 'HmiMain3D' }, { root: '/usr/lib/oap-mainapp21', hmi: 'Hmi8' }];
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const linesOf = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n'); } catch (e) { return []; } };
const listDir = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const isId = (n) => n > 0 && n === Math.floor(n);
function mainappRanges() {
    const have = MAINAPPS.filter((m) => fs.existsSync(path.join(m.root, 'config', 'base.json')));
    let m = have.length === 1 ? have[0] : null;
    if (have.length > 1) {
        const running = listDir('/proc').filter((n) => /^\d+$/.test(n)).map((n) => (linesOf(path.join('/proc', n, 'comm'))[0] || '').trim());
        const which = have.filter((x) => running.indexOf(x.hmi) >= 0);
        m = which.length === 1 ? which[0] : null;
    }
    const c = m && readJson(path.join(m.root, 'config', 'base.json'));
    if (!c) return null;
    const rse = c.usableUidsAndGidsRse || {};
    const ranges = [c.usableUidsAndGids].concat(Object.keys(rse).map((k) => rse[k]))
        .filter((r) => r && isId(Number(r.min)) && Number(r.max) >= Number(r.min)).map((r) => ({ min: Number(r.min), max: Number(r.max) }));
    return ranges.length ? { ranges: ranges, own: (Array.isArray(c.mainAppUids) ? c.mainAppUids : []).map(Number).filter(isId) } : null;
}
function takenIds(cfg, procs) {
    const ids = {};
    const add = (v) => { const n = Number(v); if (String(v).trim() !== '' && isId(n)) ids[n] = true; };
    linesOf('/etc/passwd').forEach((l) => { const f = l.split(':'); add(f[2] || ''); add(f[3] || ''); });
    linesOf('/etc/group').forEach((l) => add(l.split(':')[2] || ''));
    listDir('/var/opt/public/oap').forEach((n) => { const m = /^oap_(\d+)$/.exec(n); if (m) add(m[1]); });
    const mgr = '/var/opt/public/oap/oap_12201';
    listDir(path.join(mgr, 'data', 'apps')).forEach((n) => { const e = readJson(path.join(mgr, 'data', 'apps', n)); add(e && e.userId !== undefined ? e.userId : ''); });
    linesOf(path.join(mgr, 'security', 'uids.txt')).forEach((l) => add(l.split('=')[0]));
    const dropins = '/var/opt/mgu-uplink/uids.d';
    listDir(dropins).filter((n) => n !== SELF && !/^\./.test(n))
        .forEach((n) => linesOf(path.join(dropins, n)).forEach((l) => l.split('#')[0].split(/[\s,]+/).forEach(add)));
    const upd = readJson('/var/opt/mgu-updater/state/uids.json') || {};
    Object.keys(upd).forEach((k) => add(upd[k]));
    (cfg ? cfg.own : []).forEach(add);
    if (procs) {
        listDir('/proc').filter((n) => /^\d+$/.test(n)).forEach((pid) => linesOf(path.join('/proc', pid, 'status')).forEach((l) => {
            const m = /^[UG]id:\s+(.*)$/.exec(l);
            if (m) m[1].split(/\s+/).forEach(add);
        }));
    }
    return ids;
}
function writeIfChanged(file, text) {
    try { if (fs.readFileSync(file, 'utf8') === text) return; } catch (e) { /* not there yet */ }
    fs.writeFileSync(file + '.tmp', text, { mode: 0o644 });   // Node 8: options object (a bare numeric mode throws TypeError)
    fs.renameSync(file + '.tmp', file);
}
function pickFetchUid() {
    const kept = Number((readJson(path.join(STATE, 'uids.json')) || {}).fetch);
    const cfg = mainappRanges();
    const inRange = (u) => !!cfg && cfg.ranges.some((r) => u >= r.min && u <= r.max);
    let uid = null;
    if (isId(kept) && !takenIds(cfg, false)[kept] && !inRange(kept)) uid = kept;
    else if (cfg) {
        const all = takenIds(cfg, true);
        let u = Math.max.apply(null, cfg.ranges.map((r) => r.max)) + 1;
        while (u <= MAX_UID && (all[u] || inRange(u))) u++;
        if (u <= MAX_UID) { uid = u; log('internet uid: ' + u + (isId(kept) ? ' (' + kept + ' is taken)' : '')); }
    }
    if (uid === null) {
        log('internet uid: none: ' + (cfg ? 'no free uid below ' + MAX_UID : "MainApp's config/base.json cannot be read"));
        return null;
    }
    try { writeIfChanged(path.join(STATE, 'uids.json'), JSON.stringify({ fetch: uid }) + '\n'); } catch (e) { log('internet uid: uids.json: ' + e.message); }
    try { writeIfChanged(path.join(STATE, 'internet-uids'), uid + '\n'); } catch (e) { log('internet uid: internet-uids: ' + e.message); }
    const uplink = '/var/opt/mgu-uplink';
    if (fs.existsSync(path.join(uplink, 'current')) || fs.existsSync(path.join(uplink, 'uids.d'))) {
        try { mkdirp(path.join(uplink, 'uids.d')); writeIfChanged(path.join(uplink, 'uids.d', SELF), uid + '\n'); } catch (e) { log('internet uid: uplink drop-in: ' + e.message); }
    }
    return uid;
}
let fetchUid = null;
try { fetchUid = pickFetchUid(); } catch (e) { log('internet uid: ' + e.message); }
const netIds = () => (fetchUid ? { uid: fetchUid, gid: fetchUid } : null);
if (fetchUid) { try { fs.chownSync(CACHE, fetchUid, fetchUid); } catch (e) { log('cache chown: ' + e.message); } }

/* ---------- HTTP with redirects + a DoH fallback for names the car's DNS cannot resolve ---- */
function urlJoin(base, loc) {              /* Node 8 has no URL global: what these two need of it */
    if (/^http:\/\//.test(loc)) return loc;
    const m = /^(http:\/\/[^\/]+)(\/.*)?$/.exec(base);
    if (!m) return loc;
    if (loc[0] === '/') return m[1] + loc;
    const dir = (m[2] || '/').replace(/[^\/]*$/, '');
    return m[1] + dir + loc;
}
function httpGet(url, depth, cb) {
    if (depth > 5) return cb(new Error('too many redirects'));
    const m = /^http:\/\/([^/:]+)(?::(\d+))?(\/.*)?$/.exec(url);
    if (!m) return cb(new Error('not http: ' + url.slice(0, 40)));
    const req = http.request({ host: m[1], port: m[2] || 80, path: m[3] || '/', headers: { 'User-Agent': 'VLC/3.0' } }, (r) => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
            r.resume();
            return httpGet(urlJoin(url, r.headers.location), depth + 1, cb);
        }
        if (r.statusCode !== 200) { r.resume(); return cb(new Error('HTTP ' + r.statusCode)); }
        const chunks = [];
        r.on('data', (d) => chunks.push(d));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    req.on('error', (e) => cb(e));
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
    req.end();
}
function dohResolve(host, cb) {           /* A record over Cloudflare's DoH; plain-HTTP panels then
                                             connect by IP with a Host header - no TLS/SNI worry */
    const q = Buffer.from(JSON.stringify({ type: 'A', name: host }));
    const req = https.request({ host: '1.1.1.1', path: '/dns-query?name=' + encodeURIComponent(host) + '&type=A',
        headers: { accept: 'application/dns-json' }, method: 'GET' }, (r) => {
        const chunks = [];
        r.on('data', (d) => chunks.push(d));
        r.on('end', () => {
            try {
                const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const a = (j.Answer || []).filter((x) => x.type === 1).map((x) => x.data)[0];
                cb(a ? null : new Error('NXDOMAIN'), a);
            } catch (e) { cb(e); }
        });
    });
    req.on('error', cb);
    req.setTimeout(8000, () => req.destroy(new Error('doh timeout')));
    req.end();
}
function getUrl(url, cb) {                /* try as it is, then DoH-resolved by IP + Host header */
    httpGet(url, 0, (e, body) => {
        if (!e) return cb(null, body);
        const m = /^http:\/\/([^/:]+)/.exec(url);
        if (!m) return cb(e);
        dohResolve(m[1], (e2, ip) => {
            if (e2) return cb(e);
            httpGet(url.replace(m[1], ip), 0, (e3, body3) => {
                if (e3) return cb(e);
                cb(null, body3);
            });
        });
    });
}

/* ---------- the channel list ------------------------------------------------------------------ */
function loadChannels() {
    try {
        const s = JSON.parse(fs.readFileSync(CH_FILE, 'utf8'));
        return s && Array.isArray(s.channels) ? s : null;
    } catch (e) { return null; }
}
let chans = loadChannels();
function parseM3U(text) {
    const out = [];
    const lines = String(text).split(/\r?\n/);
    let meta = null;
    for (const l of lines) {
        if (l.indexOf('#EXTINF') === 0) {
            const g = /group-title="([^"]*)"/.exec(l), logo = /tvg-logo="([^"]*)"/.exec(l);
            const name = l.slice(l.lastIndexOf(',') + 1).trim();
            meta = { name, group: g ? g[1] : '', logo: logo ? logo[1] : '' };
        } else if (meta && l && l[0] !== '#') {
            const id = /\/(\d+)$/.exec(l);
            if (id) out.push({ id: id[1], name: meta.name, group: meta.group, logo: meta.logo, url: l.trim() });
            meta = null;
        } else if (l && l[0] !== '#') meta = null;
    }
    return out;
}
function xtreamUrl(host, user, pass) {
    const h = host.indexOf('http') === 0 ? host : 'http://' + host;
    return h.replace(/\/$/, '') + '/get.php?username=' + encodeURIComponent(user) +
        '&password=' + encodeURIComponent(pass) + '&type=m3u_plus&output=ts';
}
/* the playlist download runs as the fetch uid (iptvfetch.py login): the uplink lets out only
 * listed uids, root never - the daemon's own getaddrinfo fails with EAI_AGAIN otherwise. */
function loginViaFetchUid(url, cb) {
    let done = false;
    const finish = (e, text) => { if (done) return; done = true; cb(e, text); };
    let p;
    try {
        p = cp.spawn(PY3, ['-I', FETCH, 'login', url, '--dir', CACHE, '--out', 'm3u.txt'],
            Object.assign({ cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] }, netIds()));
    } catch (e) { return finish(e); }
    readline.createInterface({ input: p.stdout }).on('line', (l) => {
        let m;
        try { m = JSON.parse(l); } catch (e) { log('login out: ' + l.slice(0, 160)); return; }
        if (m.ev === 'ok' && m.file) {
            try { const body = fs.readFileSync(m.file); try { fs.unlinkSync(m.file); } catch (e) {} finish(null, body.toString('utf8')); }
            catch (e) { finish(e); }
        } else if (m.ev === 'error') finish(new Error(m.err || 'fetch error'));
    });
    readline.createInterface({ input: p.stderr }).on('line', (l) => log('login fetch: ' + l.slice(0, 200)));
    p.on('exit', (code) => { if (!done) finish(new Error('login fetch exit ' + code)); });
}
function cmdLogin(a, reply) {
    const url = a.url || xtreamUrl(String(a.host || ''), String(a.user || ''), String(a.pass || ''));
    log('login: ' + (a.url ? 'm3u url' : a.host));
    const done = (e, body) => {
        if (e) { log('login failed: ' + e.message); return reply({ ev: 'error', err: 'listeye erisilemedi: ' + e.message }); }
        const list = parseM3U(body);
        const groups = {};
        for (const c of list) groups[c.group] = (groups[c.group] || 0) + 1;
        chans = { at: Date.now(), src: a.host || a.url, channels: list };
        try { fs.writeFileSync(CH_FILE + '.tmp', JSON.stringify(chans)); fs.renameSync(CH_FILE + '.tmp', CH_FILE); } catch (x) { log('channels not saved: ' + x.message); }
        log('login ok: ' + list.length + ' channels, ' + Object.keys(groups).length + ' groups');
        reply({ ev: 'channels', n: list.length, groups: groups });
    };
    if (fetchUid) loginViaFetchUid(url, done);
    else getUrl(url, (e, body) => done(e, e ? null : body.toString('utf8')));
}
function cmdList(a, reply) {
    if (!chans) return reply({ ev: 'error', err: 'giris yok' });
    const q = (a.q || '').toLocaleLowerCase('tr');
    let rows = chans.channels.filter((c) => !a.group || c.group === a.group);
    if (q) rows = rows.filter((c) => c.name.toLocaleLowerCase('tr').indexOf(q) >= 0);
    const from = Math.max(0, a.from | 0), to = Math.min(rows.length, (a.to | 0) || from + 300);
    reply({ ev: 'list', total: rows.length, rows: rows.slice(from, to) });
}

/* ---------- the play: fetcher + ytdec + audio.js -------------------------------------------------- */
const live = { fetch: null, ytdec: null, chan: null, list: [], at: 0, frames: 0, state: 'idle', base: 0 };
let clockTimer = null, lastStatsAt = 0, lastFetchLog = 0, fetchT0 = 0;
let audioJob = null, audioStartMs = 0;       // audio.js's job for this play; its audio.es starts at audioStartMs on the video's time line

function killLive() {
    for (const k of ['fetch', 'ytdec']) {
        if (live[k]) { try { live[k].kill('SIGTERM'); } catch (e) {} live[k] = null; }
    }
    if (audioJob) { try { audioJob.stop(); } catch (e) {} audioJob = null; }
    live.state = 'idle';
    live.st = null; live.clockBase = null; live.lastPts = null; live.rateBase = null; live.rate = 0;
    live.audioClock = false; live.audioAnchor = null; live.audioStarted = false; audioStartMs = 0;
    try { fs.unlinkSync(VIDEO_OUT); } catch (e) {}
    try { for (const f of ['video.h264', 'index.bin', 'audio.es']) fs.unlinkSync(path.join(CACHE, f)); } catch (e) {}
}
function spawnLine(name, cmd, args, onLine, onExit, ids) {
    const o = { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] };
    if (ids) { o.uid = ids.uid; o.gid = ids.gid; }
    const p = cp.spawn(cmd, args, o);
    p.stdin.on('error', () => {});
    readline.createInterface({ input: p.stdout }).on('line', (l) => { try { onLine(JSON.parse(l)); } catch (e) { log(name + ' out: ' + l.slice(0, 120)); } });
    readline.createInterface({ input: p.stderr }).on('line', (l) => log(name + ': ' + l.slice(0, 300)));
    if (onExit) p.on('exit', (c, s) => onExit(s || c));
    return p;
}
function monoMs() { const t = process.hrtime(); return Math.floor(t[0] * 1000 + t[1] / 1e6); }
/* where the picture should be now (ms on the fetch's time line): the audio clock once the sound plays (lip sync),
 * else the buffered fetch clock: the anchor is the fetcher's pts minus BUFFER_MS, never past live.frames + 40 */
function clockValue(mono) {
    if (live.audioClock && live.audioAnchor) return live.audioAnchor.ms + (mono - live.audioAnchor.mono);
    const cb = live.clockBase;
    if (!cb) return 0;
    return Math.min(cb.pts + (mono - cb.mono), live.frames + 40);
}
function clock(ms) { if (live.ytdec) { try { live.ytdec.stdin.write('clock ' + Math.floor(ms) + ' ' + monoMs() + '\n'); } catch (e) {} } }
function clockTick() {
    if (live.state !== 'playing' || !live.ytdec || !live.clockBase) return;
    clock(clockValue(monoMs()));
}
/* ytalsa's time event: the audio is at audioStartMs + elapsed ms on the video's time line. The first one makes the
 * picture follow the sound: a seek back (the route search took seconds) or nowhere if it is already there. */
function onAudioTime(elapsed) {
    if (!audioJob || live.state !== 'playing') return;
    const ms = audioStartMs + elapsed, mono = monoMs();
    live.audioAnchor = { ms: ms, mono: mono };
    if (!live.audioClock) {
        live.audioClock = true;
        const cur = clockValue(mono), d = ms - cur;
        log('audio clock: video ' + Math.round(cur) + 'ms -> ses ' + Math.round(ms) + 'ms (fark ' + Math.round(d) + 'ms)');
        if (live.ytdec && Math.abs(d) > 250) { try { live.ytdec.stdin.write('seek ' + Math.max(0, Math.floor(ms)) + '\n'); } catch (e) {} }
    }
    clock(ms);
}
function onAudioLost() {      // the player went away while playing: the picture goes on with the fetch clock
    if (!live.audioClock) return;
    live.audioClock = false; live.audioAnchor = null;
    log('audio clock lost: video back to the fetch clock (' + Math.round(clockValue(monoMs())) + 'ms)');
}
function startAudio(kind) {
    if (audioJob) return;
    live.audio = kind;
    audioStartMs = 0; live.audioClock = false; live.audioAnchor = null;
    audioJob = audio.start({
        kind: kind,
        file: path.join(CACHE, 'audio.es'),
        stateFile: path.join(STATE, 'audio.json'),
        log: (m) => {
            log(m);
            const now = Date.now();
            if (m === audioLastMsg && now - audioLastAt < 2500) return;     // a repeated line must not push the story out of the diag
            audioLastMsg = m; audioLastAt = now;
            const line = String(m).slice(0, 120);
            const at = audioLog.indexOf(line);
            if (at >= 0) audioLog.splice(at, 1);
            audioLog.push(line);
            if (audioLog.length > 16) audioLog.shift();
        },
        onTime: onAudioTime,
        onLost: onAudioLost
    });
}
const audioLog = [];          // the last distinct audio lines (Ayarlar > diag: "ses log")
let audioLastMsg = '', audioLastAt = 0;
function statusObj() {
    return { ev: 'status', state: live.state, chan: live.chan, frames: live.frames,
        w: live.w, h: live.h, audio: live.audio, mode: picture.mode, res: picture.res, st: live.st || null, fr: live.rate || 0,
        groups: chans ? Object.keys(chans.channels).length : 0 };
}
function cmdPlay(a, reply) {
    if (!chans) return reply({ ev: 'error', err: 'giris yok' });
    const c = chans.channels.filter((x) => x.id === String(a.id))[0];
    if (!c) return reply({ ev: 'error', err: 'kanal yok: ' + a.id });
    killLive();
    live.chan = c; live.frames = 0; live.w = live.h = live.audio = 0; live.state = 'starting';
    live.clockBase = null; live.lastPts = null; live.rateBase = null; live.rate = 0; live.st = null;
    live.audioStarted = false; live.audioClock = false; live.audioAnchor = null; audioStartMs = 0;
    fetchT0 = Date.now(); lastFetchLog = 0;
    live.list = chans.channels.filter((x) => x.group === c.group);
    log('play: ' + c.name + ' (' + c.url.slice(-24) + ')');
    live.fetch = spawnLine('fetch', PY3, ['-I', FETCH, 'play', c.url, '--dir', CACHE, '--reconnect'],
        (m) => {
            if (m.ev === 'pids' && !live.audioStarted && m.audio) { live.audioStarted = true; startAudio(m.audio_kind); }
            if (m.ev === 'audio') audioStartMs = m.start_ms || 0;
            if (m.ev === 'stream') { live.w = m.w; live.h = m.h; startVideo(); }
            if (m.ev === 'frame') {
                live.frames = m.pts;
                const now = Date.now();
                if (live.lastPts != null && m.pts < live.lastPts - 3000) {   // PTS reset: anchor the clock again
                    live.clockBase = null; live.rateBase = null;
                }
                live.lastPts = m.pts;
                if (!live.clockBase) live.clockBase = { pts: m.pts - BUFFER_MS, mono: monoMs() };
                if (!live.rateBase) live.rateBase = { pts: m.pts, t: now };
                const rdt = now - live.rateBase.t;
                if (rdt >= 2000) {
                    live.rate = Math.round(((m.pts - live.rateBase.pts) / rdt) * 100) / 100;   // media s per wall s
                    live.rateBase = { pts: m.pts, t: now };
                }
                if (now - lastFetchLog > 4000) {
                    lastFetchLog = now;
                    log('fetch: pts=' + m.pts + 'ms in ' + ((now - fetchT0) / 1000).toFixed(1) + 's (' + (live.rate || 0).toFixed(2) + 'x)');
                }
                replyAll(statusObj());
            }
            if (m.ev === 'reconnect') log('fetch reconnect');
            if (m.ev === 'end') { live.state = 'ended'; replyAll(statusObj()); }
        },
        (code) => { log('fetch exit ' + code); if (live.state !== 'zap') { live.state = 'ended'; killLive(); replyAll(statusObj()); } },
        netIds());
    reply({ ev: 'ok', chan: c });
}
function startVideo() {
    if (live.ytdec) return;
    live.state = 'playing';
    const rect = PICTURE[picture.mode][picture.res], fill = picture.mode === 'fill';
    const vargs = ['--dir', CACHE, '--rect', rect];
    if (fill) vargs.push('--fill');
    let yp;
    try { yp = cp.spawn(YTDEC, vargs, { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return log('ytdec spawn: ' + e.message); }
    live.ytdec = yp;
    yp.stdin.on('error', () => {});
    // its JSON events on stdout (ready / stats / eof / error) MUST be read: an unread pipe fills and ytdec blocks
    readline.createInterface({ input: yp.stdout }).on('line', (l) => {
        if (live.ytdec !== yp) return;             // a stopped / replaced decoder
        try {
            const m = JSON.parse(l);
            if (m.ev === 'error') log('ytdec error: ' + m.msg);
            else if (m.ev === 'ready') log('ytdec ready: out ' + (m.w || '?') + 'x' + (m.h || '?') + ' src ' + (m.src_w || '?') + 'x' + (m.src_h || '?') + ' fps=' + (m.fps || '?'));
            else if (m.ev === 'eof') log('ytdec eof');
            else if (m.ev === 'stats') {
                live.st = { fps: m.fps || 0, dec: m.decoded || 0, shown: m.shown || 0, drop: m.dropped || 0, late: m.late_ms || 0, cpu: m.cpu_pct || 0, pos: m.pos_ms || 0 };
                const now = Date.now();
                if (now - lastStatsAt > 1500) {
                    lastStatsAt = now;
                    log('ytdec stats: fps=' + (m.fps || 0) + ' dec=' + (m.decoded || 0) + ' shown=' + (m.shown || 0) + ' drop=' + (m.dropped || 0) + ' late=' + (m.late_ms || 0) + ' cpu=' + (m.cpu_pct || 0) + ' pos=' + (m.pos_ms || 0));
                }
            }
        } catch (e) { /* not json */ }
    });
    readline.createInterface({ input: yp.stderr }).on('line', (l) => { if (live.ytdec === yp) log('ytdec: ' + l.slice(0, 300)); });
    yp.on('exit', (c) => { log('ytdec exit ' + c); if (live.ytdec === yp) live.ytdec = null; });
    if (!clockTimer) clockTimer = setInterval(clockTick, 100);   // RideTube's silentTick: 100 ms
    log('ytdec on ' + rect + (fill ? ' fill' : '') + ' (' + picture.mode + ' ' + picture.res + ')');
    // a restart mid-play (picture mode changed): start at the position playing now, not at the channel's first frame
    const p0 = Math.floor(clockValue(monoMs()));
    if (p0 > 100) { try { yp.stdin.write('seek ' + p0 + '\n'); } catch (e) {} }
}
function restartVideo() {      // the picture mode / quality changed while playing: same stream, new shape
    const yp = live.ytdec;
    if (!yp) return;
    live.ytdec = null;
    try { yp.kill('SIGTERM'); } catch (e) {}
    live.st = null;
    startVideo();
}
function cmdZap(a, reply) {
    if (!live.chan || !live.list.length) return reply({ ev: 'error', err: 'kanal yok' });
    const i = live.list.findIndex((c) => c.id === live.chan.id);
    const n = live.list[(i + (a.dir | 0) + live.list.length) % live.list.length];
    if (n) cmdPlay({ id: n.id }, reply);
}

/* ---------- diag: read-only report for the app's Ayarlar page (no settings changed) -------------- */
function cmdDiag(a, reply) {
    const info = { uid: fetchUid };
    try { info.dropin = String(fs.readFileSync('/var/opt/mgu-uplink/uids.d/' + SELF, 'utf8')).trim(); } catch (e) { info.dropin = 'yok (' + e.code + ')'; }
    try { info.dropins = fs.readdirSync('/var/opt/mgu-uplink/uids.d').join(' '); } catch (e) { info.dropins = 'ERR ' + e.code; }
    try { info.internetUids = String(fs.readFileSync(path.join(STATE, 'internet-uids'), 'utf8')).trim(); } catch (e) { info.internetUids = 'yok'; }
    info.uplink = fs.existsSync('/var/opt/mgu-uplink/current') ? 'var' : 'yok';
    try { info.lease = JSON.parse(fs.readFileSync('/run/mgu-uplink/lease.json', 'utf8')); } catch (e) { info.lease = 'yok (' + e.code + ')'; }
    try {
        const cpu = String(fs.readFileSync('/proc/cpuinfo', 'utf8')).split('\n').filter((l) => /^model name/.test(l))[0] || '';
        info.hw = 'dri=' + fs.existsSync('/dev/dri/renderD128') + ' mfx=' + fs.existsSync('/usr/lib/libmfxhw64.so') +
            ' va=' + fs.existsSync('/usr/lib/libva.so.1') + ' ' + cpu.replace(/^[^:]*:\s*/, '').slice(0, 40);
    } catch (e) { info.hw = 'ERR ' + e.message; }
    try { info.aud = audioJob && audioJob.info ? audioJob.info() : null; } catch (e) { info.aud = null; }
    info.audiolog = audioLog.slice(-11);
    let done = false;
    const finish = (probe) => { if (done) return; done = true; reply({ ev: 'diag', info: info, probe: probe }); };
    let p;
    try { p = cp.spawn(PY3, ['-I', FETCH, 'diag', '--dir', CACHE], Object.assign({ cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] }, netIds())); }
    catch (e) { return finish({ err: e.message }); }
    readline.createInterface({ input: p.stdout }).on('line', (l) => {
        let m;
        try { m = JSON.parse(l); } catch (e) { return; }
        if (m.ev === 'diag') finish(m.data);
    });
    readline.createInterface({ input: p.stderr }).on('line', (l) => log('diag: ' + l.slice(0, 200)));
    p.on('exit', (code) => finish({ err: 'diag exit ' + code }));
    setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} finish({ err: 'zaman asimi' }); }, 20000);
}

/* ---------- the control socket ------------------------------------------------------------------ */
const clients = new Map();
let cid = 0;
const server = net.createServer((s) => {
    const id = ++cid;
    clients.set(id, s);
    s.on('close', () => clients.delete(id));
    s.on('error', () => {});
    const rl = readline.createInterface({ input: s });
    const reply = (o) => { try { s.write(JSON.stringify(o) + '\n'); } catch (e) {} };
    rl.on('line', (l) => {
        let m;
        try { m = JSON.parse(l); } catch (e) { return reply({ ev: 'error', err: 'bad json' }); }
        if (m.cmd === 'status') reply(statusObj());
        else if (m.cmd === 'login') cmdLogin(m, reply);
        else if (m.cmd === 'list') cmdList(m, reply);
        else if (m.cmd === 'play') cmdPlay(m, reply);
        else if (m.cmd === 'zap') cmdZap(m, reply);
        else if (m.cmd === 'diag') cmdDiag(m, reply);
        else if (m.cmd === 'picture') setPicture(m, reply);
        else if (m.cmd === 'nosound') { if (audioJob) { audioJob.nosound(); reply({ ev: 'ok' }); } else reply({ ev: 'error', err: 'ses calmiyor' }); }
        else if (m.cmd === 'stop') { killLive(); reply({ ev: 'ok' }); }
        else reply({ ev: 'error', err: 'cmd?' });
    });
});
try { fs.unlinkSync(CTL); } catch (e) {}
server.listen(CTL, () => {
    try { fs.chmod(CTL, 0o660); } catch (e) {}
    try { fs.chown(CTL, 0, gidOf('tm_oap_app')); } catch (e) { try { fs.chown(CTL, 0, 10000); } catch (x) {} }
    log('iptvd up: ' + CTL + (chans ? ' (' + chans.channels.length + ' channels)' : ''));
});
function gidOf(name) {
    try { const g = fs.readFileSync('/etc/group', 'utf8').split('\n').filter((l) => l.indexOf(name + ':') === 0)[0]; if (g) return parseInt(g.split(':')[2], 10) || 0; } catch (e) {}
    return 0;
}
process.on('uncaughtException', (e) => { log('uncaught: ' + (e && e.stack || e)); });
