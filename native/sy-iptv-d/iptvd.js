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
const VIDEO_OUT = process.env.IPTV_VIDEO || '/dev/shm/mgu-video-iptv';
const RECT = process.env.IPTV_RECT || '1280x720';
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
function cmdLogin(a, reply) {
    const url = a.url || xtreamUrl(String(a.host || ''), String(a.user || ''), String(a.pass || ''));
    log('login: ' + (a.url ? 'm3u url' : a.host));
    getUrl(url, (e, body) => {
        if (e) { log('login failed: ' + e.message); return reply({ ev: 'error', err: 'listeye erisilemedi: ' + e.message }); }
        const list = parseM3U(body.toString('utf8'));
        const groups = {};
        for (const c of list) groups[c.group] = (groups[c.group] || 0) + 1;
        chans = { at: Date.now(), src: a.host || a.url, channels: list };
        try { fs.writeFileSync(CH_FILE + '.tmp', JSON.stringify(chans)); fs.renameSync(CH_FILE + '.tmp', CH_FILE); } catch (x) { log('channels not saved: ' + x.message); }
        log('login ok: ' + list.length + ' channels, ' + Object.keys(groups).length + ' groups');
        reply({ ev: 'channels', n: list.length, groups: groups });
    });
}
function cmdList(a, reply) {
    if (!chans) return reply({ ev: 'error', err: 'giris yok' });
    const q = (a.q || '').toLocaleLowerCase('tr');
    let rows = chans.channels.filter((c) => !a.group || c.group === a.group);
    if (q) rows = rows.filter((c) => c.name.toLocaleLowerCase('tr').indexOf(q) >= 0);
    const from = Math.max(0, a.from | 0), to = Math.min(rows.length, (a.to | 0) || from + 300);
    reply({ ev: 'list', total: rows.length, rows: rows.slice(from, to) });
}

/* ---------- the play: fetcher + ytdec + iptaud via ytalsa ---------------------------------------- */
const live = { fetch: null, ytdec: null, alsa: null, chan: null, list: [], at: 0, frames: 0, state: 'idle', base: 0 };
function killLive() {
    for (const k of ['fetch', 'ytdec', 'alsa']) {
        if (live[k]) { try { live[k].kill('SIGTERM'); } catch (e) {} live[k] = null; }
    }
    live.state = 'idle';
    try { fs.unlinkSync(VIDEO_OUT); } catch (e) {}
    try { for (const f of ['video.h264', 'index.bin', 'audio.es']) fs.unlinkSync(path.join(CACHE, f)); } catch (e) {}
}
function spawnLine(name, cmd, args, onLine, onExit) {
    const p = cp.spawn(cmd, args, { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    p.stdin.on('error', () => {});
    readline.createInterface({ input: p.stdout }).on('line', (l) => { try { onLine(JSON.parse(l)); } catch (e) { log(name + ' out: ' + l.slice(0, 120)); } });
    readline.createInterface({ input: p.stderr }).on('line', (l) => log(name + ': ' + l.slice(0, 300)));
    if (onExit) p.on('exit', (c, s) => onExit(s || c));
    return p;
}
function clock(ms) { if (live.ytdec) { try { live.ytdec.stdin.write('clock ' + ms + ' ' + process.hrtime()[0] * 1000 + '\n'); } catch (e) {} } }
function statusObj() {
    return { ev: 'status', state: live.state, chan: live.chan, frames: live.frames,
        w: live.w, h: live.h, audio: live.audio, groups: chans ? Object.keys(chans.channels).length : 0 };
}
function cmdPlay(a, reply) {
    if (!chans) return reply({ ev: 'error', err: 'giris yok' });
    const c = chans.channels.filter((x) => x.id === String(a.id))[0];
    if (!c) return reply({ ev: 'error', err: 'kanal yok: ' + a.id });
    killLive();
    live.chan = c; live.frames = 0; live.w = live.h = live.audio = 0; live.state = 'starting';
    live.list = chans.channels.filter((x) => x.group === c.group);
    log('play: ' + c.name + ' (' + c.url.slice(-24) + ')');
    live.fetch = spawnLine('fetch', PY3, ['-I', FETCH, 'play', c.url, '--dir', CACHE, '--reconnect'],
        (m) => {
            if (m.ev === 'pids' && !live.alsa && m.audio) startAudio(m.audio_kind);
            if (m.ev === 'stream') { live.w = m.w; live.h = m.h; startVideo(); }
            if (m.ev === 'frame') { live.frames = m.pts; clock(m.pts); replyAll(statusObj()); }
            if (m.ev === 'reconnect') log('fetch reconnect');
            if (m.ev === 'end') { live.state = 'ended'; replyAll(statusObj()); }
        },
        (code) => { log('fetch exit ' + code); if (live.state !== 'zap') { live.state = 'ended'; killLive(); replyAll(statusObj()); } });
    reply({ ev: 'ok', chan: c });
}
function startVideo() {
    if (live.ytdec) return;
    live.state = 'playing';
    try { live.ytdec = cp.spawn(YTDEC, ['--dir', CACHE, '--rect', RECT], { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return log('ytdec spawn: ' + e.message); }
    live.ytdec.stdin.on('error', () => {});
    readline.createInterface({ input: live.ytdec.stderr }).on('line', (l) => log('ytdec: ' + l.slice(0, 300)));
    live.ytdec.on('exit', (c) => { log('ytdec exit ' + c); live.ytdec = null; });
    log('ytdec on ' + RECT);
}
function startAudio(kind) {
    if (live.alsa) return;
    live.audio = kind;
    const args = YTALSA.slice(1).concat(['probe']);
    cp.execFile(YTALSA[0], args, { timeout: 20000 }, (e, out) => {
        let dev = null;
        try { const j = JSON.parse(String(out)); dev = (Array.isArray(j.devices) ? j.devices : []).filter((d) => /smartx/i.test(d))[0] || (Array.isArray(j.devices) ? j.devices : [])[0]; } catch (x) {}
        if (!dev) { log('audio: no smartx device (' + (e ? e.message : 'probe said none') + ')'); return replyAll({ ev: 'error', err: 'ses aygiti bulunamadi - goruntu devam' }); }
        log('audio: ' + kind + ' -> ' + dev);
        const play = YTALSA.slice(1).concat(['play', '--device', dev, '--decoder', IPTAUD,
            '--file', path.join(CACHE, 'audio.es'), '--no-setuid']);
        live.alsa = cp.spawn(YTALSA[0], play, { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
        live.alsa.stdin.on('error', () => {});
        readline.createInterface({ input: live.alsa.stderr }).on('line', (l) => log('ytalsa: ' + l.slice(0, 200)));
    });
}
function cmdZap(a, reply) {
    if (!live.chan || !live.list.length) return reply({ ev: 'error', err: 'kanal yok' });
    const i = live.list.findIndex((c) => c.id === live.chan.id);
    const n = live.list[(i + (a.dir | 0) + live.list.length) % live.list.length];
    if (n) cmdPlay({ id: n.id }, reply);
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
