'use strict';
/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * audio.js - SY IPTV's sound on iDrive 8 (Node 8, root; runs inside sy-iptv-d).
 *
 * The car's audio router (Intel SmartXbar; ALSA devices "smartx:<name>" from AVB-AudioModules)
 * reads a device only while the audio manager has a source connected to a sink. iDrive 8 has no
 * OapGenericMedia player of iDrive 7, so two ways are tried here (the mechanics and the interface
 * handling are taken from RideTube's sound.js / ytd.js, GPL-3.0, trnaslan/metube-idrive8):
 *
 *   direct  the audio manager's CommandControl (SOME/IP through /usr/lib/someip.node):
 *           connect {sourceID, sinkID}. Which source and sink is read from the audio manager's own
 *           lists where it gives them (1046 > 1024 are iDrive 7's ids, tried first where listed).
 *   focus   a DynamicMediaPlayer instance's getAudioFocus (kept alive by heartBeat) makes the car
 *           connect that player's source to the speakers; its smartx device then takes samples.
 *
 * Which device is ours is measured, not guessed: ytalsa.py scan writes silence to every free
 * candidate device and says which ones take samples as time passes (Flow: "flows"); the one that
 * does only once our route is up is the device ytalsa.py play writes the samples of audio.es to.
 * The first working route + device is kept in state/audio.json; the next plays try it first.
 *
 * The caller (iptvd.js) gets the audio position from ytalsa's {"ev":"time","elapsed":ms} events
 * (onTime) and follows it with the video clock, so the picture is in sync with the sound whatever
 * the route search took.
 */
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const PY = process.env.IPTV_PY3 || '/var/opt/mgu-python/current/bin/python3';
const YTALSA = process.env.IPTV_YTALSA || path.join(__dirname, 'ytalsa.py');
const IPTAUD = process.env.IPTV_IPTAUD || path.join(__dirname, 'iptaud');
const SOMEIP = process.env.IPTV_SOMEIP || '/usr/lib/someip.node';
const SRC_GENS = (process.env.IPTV_SRCGEN || '/usr/lib/oap-mainapp/src-gen:/usr/lib/oap-mainapp/src-gen/someip:/usr/lib/oap-mainapp21/src-gen/someip:/usr/lib/oap-mainapp21/src-gen').split(':').filter(Boolean);
const APP_ROOT = process.env.IPTV_OAPROOT || '/var/opt/public/oap';
const CATALOGS = (process.env.IPTV_CATALOGS || '/etc/oap/someip/someip-interfaces.json').split(':').filter(Boolean);
const GENERATORS = (process.env.IPTV_GENERATORS || '/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js:/usr/lib/oap-mainapp/src/AppManagement/AppManagement.bundle.js:/usr/lib/oap-mainapp21/src/AppManagement/AppManagement.js:/usr/lib/oap-mainapp21/src/AppManagement/AppManagement.bundle.js').split(':').filter(Boolean);

const CC_ID = 'org.genivi.am.commandinterface.CommandControl';
const CC_FILE = CC_ID.replace(/\./g, '_') + '.json';
const CC_LIKE = /(^|_)commandinterface\d*_CommandControl\d*\.json$/i;
const CC_NEEDS = ['connect', 'disconnect', 'listOfMainConnections', 'listOfMainSources', 'listOfMainSinks'];
const DYN_LIKE = /dynamicmediaplayer\w*\.json$/i;
const SOURCE_DEFAULT = 1046, SINK_DEFAULT = 1024;
const MAX_JSON = 4 << 20, MAX_CAT = 64 << 20;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(p, ms, what) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(what + ' zaman asimi')), ms);
        Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}
function errText(e) {
    if (e && typeof e === 'object' && !e.message) { try { return JSON.stringify(e); } catch (x) { /* as text */ } }
    return String((e && e.message) || e);
}
function show(v, max) {
    let t;
    try { t = typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { t = String(v); }
    t = String(t);
    return t.length > (max || 120) ? t.slice(0, max || 120) + '..' : t;
}
const short = (dev) => String(dev).replace(/^plug:smartx:/, '');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
function readJsonCapped(f, max) {
    try {
        const st = fs.statSync(f);
        if (!st.isFile() || st.size > max) return undefined;
        return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) { return undefined; }
}
const listDir = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };

/* ---- interface descriptions (oap-mainapp src-gen, installed apps, the unit's catalog) ---------- */
function instancesOf(cfg) {
    const v = cfg && cfg.instances;
    if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? String(x.name || x.instance || x.id || '') : String(x))).filter(Boolean);
    return v && typeof v === 'object' ? Object.keys(v) : null;
}
function offered(cfg) {
    let out = null;
    ['methods', 'fields', 'attributes', 'broadcasts', 'events'].forEach((k) => {
        const v = cfg && cfg[k];
        if (!v || typeof v !== 'object') return;
        out = (out || []).concat(Array.isArray(v) ? v.map((x) => String(x && typeof x === 'object' ? x.name : x)) : Object.keys(v));
    });
    return out;
}
function appDirs() {
    return listDir(APP_ROOT).filter((n) => /^oap_\d+$/.test(n)).sort().map((n) => path.join(APP_ROOT, n, 'someipInterfaces'));
}
function candidates(file, like) {
    const out = [];
    const add = (p, exact, app) => {
        const cfg = readJsonCapped(p, MAX_JSON);
        if (cfg && typeof cfg === 'object') out.push({ file: p, cfg: cfg, insts: instancesOf(cfg) || [], exact: exact, app: app });
    };
    const scan = (dirs, app) => {
        dirs.forEach((d) => add(path.join(d, file), true, app));
        dirs.forEach((d) => listDir(d).filter((n) => n !== file && like.test(n)).sort().forEach((n) => add(path.join(d, n), false, app)));
    };
    scan(SRC_GENS, false);
    scan(appDirs(), true);
    return out;
}
function generateIf(id) {
    const cat = CATALOGS.filter((p) => fs.existsSync(p))[0];
    if (!cat) return { error: 'arayuz katalogu yok' };
    const db = readJsonCapped(cat, MAX_CAT);
    const ifs = db && db.interfaces && typeof db.interfaces === 'object' ? db.interfaces : null;
    if (!ifs || !Object.prototype.hasOwnProperty.call(ifs, id)) return { error: 'katalogda yok' };
    const tail = /,\{\},\[[\d,]*\]\)\s*;?\s*$/;
    for (const g of GENERATORS) {
        let text = null;
        try { if (fs.statSync(g).size <= MAX_CAT) text = fs.readFileSync(g, 'utf8'); } catch (e) { continue; }
        try {
            const m = text && /"someip-interfaces-generator\/IFConfigGenerator(?:\.js)?":(\d+)/.exec(text);
            if (!m || !tail.test(text)) continue;
            // eslint-disable-next-line no-new-func
            const req = new Function('require', 'return ' + text.replace(tail, ',{},[])'))(require);
            const out = req(m[1]).generate(db, { proxies: {} });
            const cfg = out && out[id];
            if (cfg && typeof cfg === 'object') return { cfg: cfg, from: cat };
        } catch (e) { /* next generator */ }
    }
    return { error: 'generator yok' };
}
function pickInst(cfg, prefer) {
    const insts = instancesOf(cfg);
    if (!insts || !insts.length) return '1';
    if (insts.indexOf('1') >= 0) return '1';
    if (insts.length === 1) return insts[0];
    for (const p of prefer || []) { if (insts.indexOf(p) >= 0) return p; }
    return insts[0];
}
/* CommandControl: the description with the most of what we call (the lists where the car has them; a trimmed one
 * from MainApp is completed by the unit's generator or an app's own full copy) */
function describeCC() {
    const all = candidates(CC_FILE, CC_LIKE);
    const needs = (cfg) => { const has = offered(cfg) || []; return CC_NEEDS.filter((n) => has.indexOf(n) >= 0).length; };
    all.sort((a, b) => needs(b.cfg) - needs(a.cfg) || (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || (b.app ? 1 : 0) - (a.app ? 1 : 0));
    const best = all[0] || null;
    if (best && needs(best.cfg) === CC_NEEDS.length) return { cfg: best.cfg, file: best.file, inst: pickInst(best.cfg, ['1']) };
    const made = generateIf(CC_ID);
    if (made.cfg && needs(made.cfg) > (best ? needs(best.cfg) : 0)) return { cfg: made.cfg, file: made.from + ' (generator)', inst: pickInst(made.cfg, ['1']) };
    if (best) return { cfg: best.cfg, file: best.file, inst: pickInst(best.cfg, ['1']) };
    if (made.cfg) return { cfg: made.cfg, file: made.from + ' (generator)', inst: pickInst(made.cfg, ['1']) };
    throw new Error('CommandControl tarifi yok (' + (made.error || '-') + ')');
}
function describeDyn() {
    const dirs = SRC_GENS.concat(appDirs());
    for (const dir of dirs) {
        const n = listDir(dir).filter((x) => DYN_LIKE.test(x)).sort()[0];
        const cfg = n ? readJsonCapped(path.join(dir, n), MAX_JSON) : null;
        if (cfg && typeof cfg === 'object') return { cfg: cfg, file: path.join(dir, n), insts: instancesOf(cfg) || [] };
    }
    throw new Error('DynamicMediaPlayer tarifi yok');
}
let someipMod = null;
function binding() {
    if (!someipMod) someipMod = require(SOMEIP);
    return someipMod;
}
function openProxy(cfg, inst, ms) {
    const p = new Promise((resolve, reject) => setImmediate(() => {
        Promise.resolve().then(() => binding().buildProxy(cfg, inst))
            .then((px) => Promise.resolve(px.init()).then(() => px)).then(resolve, reject);
    }));
    return withTimeout(p, ms || 8000, 'proxy ' + inst);
}

/* ---- the routes on the audio manager's lists ---------------------------------------------------- */
function pickRoutes(l) {
    const srcs = (l && l.sources) || [], sinks = (l && l.sinks) || [], conns = (l && l.conns) || [];
    const nm = (x) => String(x && (x.name || x.sourceName || x.sinkName) || '');
    const srcIds = srcs.map((x) => x.sourceID).filter((v) => typeof v === 'number');
    const sinkIds = sinks.map((x) => x.sinkID).filter((v) => typeof v === 'number');
    const srcC = [], sinkC = [];
    const push = (arr, v) => { if (typeof v === 'number' && arr.indexOf(v) < 0) arr.push(v); };
    if (!srcIds.length || srcIds.indexOf(SOURCE_DEFAULT) >= 0) push(srcC, SOURCE_DEFAULT);
    const byRe = (re) => srcs.filter((x) => re.test(nm(x)) && typeof x.sourceID === 'number').map((x) => x.sourceID);
    byRe(/oap.?generic.?media/i).forEach((v) => push(srcC, v));
    byRe(/oap|generic/i).forEach((v) => push(srcC, v));
    byRe(/media|entertain|dynamic|online/i).forEach((v) => push(srcC, v));
    srcIds.forEach((v) => push(srcC, v));
    if (!sinkIds.length || sinkIds.indexOf(SINK_DEFAULT) >= 0) push(sinkC, SINK_DEFAULT);
    if (sinkIds.length === 1) push(sinkC, sinkIds[0]);
    const used = conns.map((c) => c.sinkID).filter((v) => sinkIds.indexOf(v) >= 0);
    const uniqUsed = used.filter((v, i) => used.indexOf(v) === i);
    if (uniqUsed.length === 1) push(sinkC, uniqUsed[0]); else uniqUsed.forEach((v) => push(sinkC, v));
    sinkIds.forEach((v) => push(sinkC, v));
    const out = [];
    for (const s of srcC.slice(0, 5)) {
        for (const k of sinkC.slice(0, 2)) {
            if (!out.some((p) => p.src === s && p.sink === k)) out.push({ src: s, sink: k });
        }
    }
    return out.slice(0, 8);
}
function focusCombos() {
    const ids = ['sy_iptv', 'SY IPTV', 'SYIPTV'];
    const names = ['SY IPTV', 'SYIPTV', ''];
    const timers = [0, 10000, 15000];
    const out = [];
    for (const t of timers) for (const i of ids) for (const n of names) {
        if (!out.some((c) => c.id === i && c.name === n && c.hb === t)) out.push({ id: i, name: n, hb: t });
    }
    return out;
}
function dynRank(name) {
    if (/^DynamicMediaPlayerMedia$/.test(name)) return 3;
    if (/^DynamicMediaPlayerTempMedia$/.test(name)) return 2;
    if (/^DynamicMediaPlayerTempLumMedia$/.test(name)) return 1;
    return 0;
}

/* ---- the job: one channel's sound ---------------------------------------------------------------- */
function AudioJob(opts) {
    opts = opts || {};
    this.log = opts.log || (() => {});
    this.file = opts.file || '/var/opt/sy-iptv-d/cache/live/audio.es';
    this.stateFile = opts.stateFile || '/var/opt/sy-iptv-d/state/audio.json';
    this.onTime = opts.onTime || (() => {});
    this.onLost = opts.onLost || (() => {});
    this.proc = null;            // ytalsa play child
    this.cc = null; this.ccInst = null;
    this.connId = null; this.src = null; this.sink = null;
    this.dyn = null;             // { px, inst, token, beat, focus }
    this.device = null;
    this.stopped = false;
    this.phase = 'start';
    this.flow = null; this.playerErr = null; this.exited = false;
    this.playingSince = 0;
    this.playingKey = null;      // 'direct:<dev>' / 'focus:<inst>|<dev>' of what plays now
    this.searching = false;
    this.routeName = null;       // the route tried last: '1046>1024' / 'focus DynamicMediaPlayerMedia'
    this.lastNote = '';          // the last audio line (the diag summary shows it)
    this.state = { v: 2, best: null, silent: {} };
    this.said = {};
}
AudioJob.prototype.say = function (m, key, every) {
    const s = 'audio: ' + m;
    const k = key || s;
    const now = Date.now();
    if (this.said[k] && now - this.said[k] < (every || 0)) return;
    this.said[k] = now;
    this.lastNote = String(m);
    this.log(s.slice(0, 300));
};
AudioJob.prototype.info = function () {
    return {
        phase: this.phase, device: this.device ? short(this.device).slice(0, 34) : null, route: this.routeName,
        flow: this.flow ? this.flow.verdict : null, note: this.lastNote ? this.lastNote.slice(0, 54) : null
    };
};

/* one-shot: ytalsa.py probe / scan, its one JSON answer */
AudioJob.prototype.run = function (args, ms) {
    return new Promise((resolve) => {
        let out = '', err = '', done = false, t = null, child = null;
        const end = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
        t = setTimeout(() => { try { if (child) child.kill('SIGKILL'); } catch (e) { /* gone */ } end({ error: 'cevap yok (' + Math.round(ms / 1000) + 's)' }); }, ms);
        try { child = cp.spawn(PY, ['-I', YTALSA].concat(args), { cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (e) { return end({ error: e.message }); }
        child.stdout.on('data', (d) => { if (out.length < (1 << 20)) out += d; });
        child.stderr.on('data', (d) => { err = (err + d).slice(-1200); });
        child.on('error', (e) => end({ error: e.message }));
        child.on('close', (code) => {
            let v = null;
            try { v = JSON.parse(out); } catch (e) { v = null; }
            const last = err.trim().split('\n').pop();
            end(v && typeof v === 'object' ? v : { error: 'cikti ' + code + (last ? ': ' + last.trim().slice(0, 140) : '') });
        });
    });
};
AudioJob.prototype.probe = async function () {
    const r = await this.run(['probe'], 20000);
    if (r.error) { this.say('probe: ' + r.error); return { devs: [], others: [] }; }
    const all = (r.devices || []).filter((d) => d && typeof d.name === 'string');
    const free = all.filter((d) => !d.held);
    const held = all.filter((d) => d.held);
    const dn = (n) => short(n).slice(0, 26);
    this.say('probe: ' + (free.slice(0, 5).map((d) => dn(d.name)).join(', ') || 'uygun cihaz yok') +
        (free.length > 5 ? ' +' + (free.length - 5) : '') +
        (held.length ? ' | dolu: ' + held.slice(0, 3).map((d) => dn(d.name)).join(', ') : '') +
        ((r.others || []).length ? ' | diger ' + (r.others || []).length : ''));
    return { devs: free.map((d) => d.name), others: (r.others || []).filter((n) => typeof n === 'string') };
};
/* which of these devices take samples as time passes: { name: { open, verdict, ratio, late, error } } */
AudioJob.prototype.scan = async function (devs, ms) {
    const map = {};
    if (!devs.length) return map;
    const r = await this.run(['scan', '--devices', JSON.stringify(devs.slice(0, 48)), '--ms', String(ms)], ms + 15000);
    (r.devices || []).forEach((d) => { if (d && typeof d.name === 'string') map[d.name] = d; });
    const g = { flows: [], stalls: [], fast: [], no: [] };
    devs.slice(0, 16).forEach((n) => {
        const d = map[n];
        if (!d) g.no.push(short(n));
        else if (!d.open) g.no.push(short(n));
        else (g[d.verdict] || g.stalls).push(short(n));
    });
    const part = [];
    if (g.flows.length) part.push('akan ' + g.flows.slice(0, 3).map((n) => n.slice(0, 24)).join(','));
    if (g.stalls.length) part.push('durgun ' + g.stalls.length);
    if (g.fast.length) part.push('yutan ' + g.fast.length);
    if (g.no.length) part.push('acilmayan ' + g.no.length);
    this.say('scan ' + ms + 'ms: ' + (r.error ? r.error : (part.join(' | ') || 'bos')));
    return map;
};
AudioJob.prototype.flowing = function (map, base) {
    const was = (n) => !!(base && base[n] && base[n].open && base[n].verdict === 'flows');
    return Object.keys(map).filter((n) => map[n].open && map[n].verdict === 'flows' && !was(n));
};

/* ---- audio manager: CommandControl ----------------------------------------------------------------- */
AudioJob.prototype.openCC = async function () {
    if (this.cc) return this.cc;
    const d = describeCC();
    this.ccInst = d.inst;
    this.say('CC: ' + String(d.file).replace(/^.*[\\/]/, '') + ' (' + d.inst + ')');
    const px = await openProxy(d.cfg, d.inst, 8000);
    let up = false; const end = Date.now() + 3000;
    while (!up && Date.now() < end && !this.stopped) {
        try { up = !!(await withTimeout(Promise.resolve().then(() => px.isAvailable()), 1500, 'avail')); } catch (e) { up = false; }
        if (!up) await sleep(200);
    }
    if (!up) throw new Error('CommandControl cevap vermiyor');
    this.cc = px;
    return px;
};
AudioJob.prototype.lists = async function () {
    const cc = this.cc, out = {};
    const get = async (n) => {
        try {
            const v = await withTimeout(Promise.resolve().then(() => cc.getValue(n, 4000)), 4500, n);
            return Array.isArray(v) ? v : null;
        } catch (e) { return null; }
    };
    out.sources = await get('listOfMainSources');
    out.sinks = await get('listOfMainSinks');
    out.conns = await get('listOfMainConnections');
    const nm = (x) => String(x && (x.name || x.sourceName || x.sinkName) || '');
    const fmt = (l, k, n) => (l ? l.map((x) => x[k] + (nm(x) ? ':' + nm(x) : '')).join(' ').slice(0, n) : 'yok');
    this.say('kaynaklar ' + fmt(out.sources, 'sourceID', 50) + ' | sinkler ' + fmt(out.sinks, 'sinkID', 50) +
        (out.conns && out.conns.length ? ' | baglanti ' + out.conns.length : ''));
    return out;
};
AudioJob.prototype.connect = async function (src, sink) {
    let r;
    try {
        r = await withTimeout(Promise.resolve().then(() => this.cc.callMethod('connect', { sourceID: src, sinkID: sink }, 5000)), 6500, 'connect');
    } catch (e) { this.say('connect ' + src + '>' + sink + ' hata: ' + errText(e).slice(0, 100)); return null; }
    const ok = r && (r.amError === 'E_OK' || r.amError === 'E_ALREADY_EXISTS');
    this.say('connect ' + src + '>' + sink + ' -> ' + (r ? (r.amError || '?') + ' #' + r.mainConnectionID : 'cevap yok'));
    if (!ok) return null;
    this.connId = (r.mainConnectionID === undefined || r.mainConnectionID === null) ? -1 : r.mainConnectionID;
    this.src = src; this.sink = sink;
    this.routeName = src + '>' + sink;
    return this.connId;
};
AudioJob.prototype.disconnect = async function () {
    const id = this.connId; this.connId = null;
    if (id === null || id === undefined || !this.cc) return;
    try {
        if (id === -1) throw new Error('id yok');
        await withTimeout(Promise.resolve().then(() => this.cc.callMethod('disconnect', { mainConnectionID: id }, 4000)), 5000, 'disconnect');
    } catch (e) {
        try {
            const list = await withTimeout(Promise.resolve().then(() => this.cc.getValue('listOfMainConnections', 3000)), 3500, 'conns');
            for (const c of (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === this.src)) {
                await this.cc.callMethod('disconnect', { mainConnectionID: c.mainConnectionID }, 3000).catch(() => {});
            }
        } catch (e2) { /* best effort */ }
    }
};

/* ---- DynamicMediaPlayer focus ------------------------------------------------------------------------ */
AudioJob.prototype.releaseFocus = async function () {
    const d = this.dyn; this.dyn = null;
    if (!d) return;
    if (d.beat) clearInterval(d.beat);
    if (!d.px || !d.token) return;
    const call = (m, a) => withTimeout(Promise.resolve().then(() => d.px.callMethod(m, a, 2500)), 3000, m).catch(() => {});
    await call('createPlaylist', { token: d.token, newPlaylist: [] });
    await call('releaseAudioFocus', { token: d.token });
};
/* getAudioFocus on an instance: the token and the instance's proxy, or null */
AudioJob.prototype.takeFocus = async function (inst, hint) {
    if (this.dyn && this.dyn.inst === inst && this.dyn.token) return this.dyn;
    const desc = describeDyn();
    let px;
    try { px = await openProxy(desc.cfg, inst, 4000); } catch (e) { this.say(inst + ': proxy yok'); return null; }
    let up = false; const end = Date.now() + 3000;
    while (!up && Date.now() < end && !this.stopped) {
        up = !!(await withTimeout(Promise.resolve().then(() => px.isAvailable()), 1500, 'avail').catch(() => false));
        if (!up) await sleep(200);
    }
    if (!up) { this.say(inst + ': cevap yok'); return null; }
    const combos = [];
    const push = (c) => { if (!combos.some((x) => x.id === c.id && x.name === c.name && x.hb === c.hb)) combos.push(c); };
    if (hint && hint.id) push(hint);
    focusCombos().forEach(push);
    let n = 0;
    for (const c of combos.slice(0, 12)) {
        if (this.stopped) return null;
        n++;
        let r;
        try {
            r = await withTimeout(Promise.resolve().then(() => px.callMethod('getAudioFocus', { clientId: c.id, clientName: c.name, timeOutHeartBeatTimer: c.hb }, 4000)), 5000, 'getAudioFocus');
        } catch (e) {
            this.say('getAudioFocus(' + c.id + ') hata: ' + errText(e).slice(0, 90));
            if (/zaman asimi|timeout|unavailable/i.test(errText(e))) break;
            continue;
        }
        if (r && r.dynMediaPlayerError === 'OK' && r.token) {
            this.say(inst + ': odak alindi (' + c.id + ', ' + c.hb + ')');
            const dyn = { px: px, inst: inst, token: r.token, focus: c, beat: null };
            dyn.beat = setInterval(() => {
                Promise.resolve().then(() => px.callMethod('heartBeat', { token: r.token }, 2000)).catch(() => {});
            }, 1000);
            if (dyn.beat.unref) dyn.beat.unref();
            this.dyn = dyn;
            this.routeName = 'focus ' + inst;
            return dyn;
        }
        const why = r ? String(r.dynMediaPlayerError) : 'cevap yok';
        this.say('getAudioFocus(' + c.id + ',' + c.name + ',' + c.hb + ') -> ' + why, 'focusfail-' + why, 0);
        if (why !== 'BAD_ARGUMENT') break;
        if (n >= 4 && why === 'BAD_ARGUMENT') { /* keep trying the other combos */ }
    }
    return null;
};
AudioJob.prototype.focusConnected = async function (ms) {
    const d = this.dyn; if (!d) return null;
    let conn = null; const end = Date.now() + (ms || 4000);
    while (Date.now() < end && !this.stopped) {
        try { conn = await withTimeout(Promise.resolve().then(() => d.px.getValue('connectionState', 1500)), 2000, 'connectionState'); } catch (e) { conn = null; }
        if (conn === 'CS_CONNECTED') return conn;
        await sleep(250);
    }
    return conn;
};

/* ---- ytalsa.py play: the samples on the device, its JSON lines -------------------------------------- */
AudioJob.prototype.spawnPlayer = function (device) {
    this.killPlayer();
    const args = ['-I', YTALSA, 'play', '--device', device, '--decoder', IPTAUD, '--file', this.file, '--no-setuid'];
    let child;
    try { child = cp.spawn(PY, args, { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { this.playerErr = e.message; return; }
    this.proc = child; this.device = device; this.flow = null; this.playerErr = null; this.exited = false;
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
        if (this.proc !== child) return;
        let m; try { m = JSON.parse(l); } catch (e) { return; }
        if (m.ev === 'flow') { this.flow = m; this.say('akis: ' + m.verdict + (m.ratio !== undefined ? ' ' + m.ratio : '') + ' (' + short(device) + ')'); }
        else if (m.ev === 'open') this.say('acildi: ' + short(m.device || device) + ' ' + m.rate + 'Hz ' + m.channels + 'ch');
        else if (m.ev === 'time') {
            if (this.flow && this.flow.verdict === 'flows' && typeof m.elapsed === 'number') {
                if (!this.playingSince) this.playingSince = Date.now();
                this.onTime(m.elapsed);
            }
        } else if (m.ev === 'error') { this.playerErr = String(m.msg || 'hata'); this.say('ytalsa: ' + this.playerErr.slice(0, 140)); }
    });
    readline.createInterface({ input: child.stderr }).on('line', (l) => {
        if (this.proc === child) this.say('ytalsa: ' + String(l).trim().slice(0, 140), 'err-' + String(l).slice(0, 40), 5000);
    });
    child.on('error', (e) => { if (this.proc === child) this.playerErr = e.message; });
    child.on('exit', (code, sig) => {
        if (this.proc !== child) return;
        const wasPlaying = !!this.playingSince;
        this.proc = null; this.exited = true; this.exitCode = sig || code;
        if (!this.stopped) this.say('ytalsa kapandi (' + (sig || code) + ')' + (wasPlaying ? ' - ses kesildi' : ''));
        if (wasPlaying && !this.stopped && this.onLost) this.onLost();
    });
};
AudioJob.prototype.killPlayer = function () {
    const c = this.proc; this.proc = null; this.playingSince = 0;
    if (!c) return;
    try { c.stdin.write('quit\n'); c.stdin.end(); } catch (e) { /* gone */ }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }, 1000);
    if (t.unref) t.unref();
    c.on('exit', () => clearTimeout(t));
};
/* waits for ytalsa's first flow verdict: 'flows' | 'stalls' | 'fast' | 'error: ...' | 'kapandi' | 'sure doldu' */
AudioJob.prototype.verdict = async function (ms) {
    const end = Date.now() + ms;
    while (!this.stopped && Date.now() < end) {
        if (this.flow) return this.flow.verdict;
        if (this.playerErr) return 'error: ' + this.playerErr;
        if (!this.proc) return 'kapandi';
        await sleep(100);
    }
    if (this.flow) return this.flow.verdict;
    return this.stopped ? 'durduruldu' : 'sure doldu';
};
/* the player on this device under this route key ('direct:<dev>' / 'focus:<inst>|<dev>'): resolves once ytalsa
 * writes samples the device takes at the pace of time ('flows') */
AudioJob.prototype.tryDevice = async function (dev, ms, key) {
    this.spawnPlayer(dev);
    if (!this.proc) return false;
    const v = await this.verdict(ms);
    if (v === 'flows') { this.phase = 'playing'; this.playingKey = key || null; return true; }
    this.say(short(dev) + ': ' + v);
    this.killPlayer();
    return false;
};

/* ---- the state kept between plays: the way that worked (best) and the ones the driver said are silent ---- */
const STATE_V = 2;
const keyOf = (r) => (r.mode === 'direct' ? 'direct:' + r.device : 'focus:' + r.dynInst + '|' + r.device);
AudioJob.prototype.silent = function (key) {
    return !!(key && this.state.silent[key] && Date.now() - this.state.silent[key] < 30 * 24 * 3600 * 1000);
};
AudioJob.prototype.saveState = function () {
    try {
        fs.writeFileSync(this.stateFile + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
        fs.renameSync(this.stateFile + '.tmp', this.stateFile);
    } catch (e) { /* not kept */ }
};
AudioJob.prototype.setBest = function (route) {
    route.at = Date.now();
    this.state.best = route;
    this.saveState();
};

/* the kept way first: one connect (or focus) and the player on the kept device */
AudioJob.prototype.tryCached = async function (st) {
    if (!st || !st.device || !st.mode || this.silent(keyOf(st))) return false;
    this.say('kayitli yol: ' + st.mode + ' ' + short(st.device));
    try {
        if (st.mode === 'direct') {
            if (!st.src || !st.sink) return false;
            await this.openCC();
            const id = await this.connect(st.src, st.sink);
            if (id === null) return false;
            await sleep(600);
        } else if (st.mode === 'focus') {
            if (!st.dynInst) return false;
            const d = await this.takeFocus(st.dynInst, st.clientId ? { id: st.clientId, name: st.clientName || 'SY IPTV', hb: st.hb || 0 } : null);
            if (!d) return false;
            const conn = await this.focusConnected(3500);
            if (conn !== 'CS_CONNECTED') { this.say(st.dynInst + ': baglanti yok (' + conn + ')'); await this.releaseFocus(); return false; }
            await sleep(500);
        } else return false;
    } catch (e) { this.say('kayitli yol hata: ' + errText(e).slice(0, 100)); return false; }
    const ok = await this.tryDevice(st.device, 4500, keyOf(st));
    if (ok) return true;
    if (st.mode === 'direct') await this.disconnect(); else await this.releaseFocus();
    return false;
};

AudioJob.prototype.discover = async function () {
    if (this.searching) return false;
    this.searching = true;
    try { return await this.discoverNow(); } catch (e) { this.say('arama hata: ' + errText(e).slice(0, 110)); return false; } finally { this.searching = false; }
};
AudioJob.prototype.discoverNow = async function () {
    this.phase = 'probe';
    const pr = await this.probe();
    if (this.stopped) return false;
    const devs = pr.devs, others = pr.others;
    if (!devs.length && !others.length) { this.say('smartx cihazi yok'); return false; }
    const base = await this.scan(devs.slice(0, 12), 1000);
    if (this.stopped) return false;

    /* 1. direct: our source connected by the audio manager */
    this.phase = 'direct';
    let ccOk = false;
    try { await this.openCC(); ccOk = true; } catch (e) { this.say('CommandControl yok: ' + errText(e).slice(0, 110)); }
    if (ccOk && !this.stopped) {
        const l = await this.lists();
        const pairs = pickRoutes(l);
        for (const p of pairs) {
            if (this.stopped) return false;
            const id = await this.connect(p.src, p.sink);
            if (id === null) continue;
            await sleep(700);
            let m = await this.scan(devs, 2000);
            let fl = this.flowing(m, base);
            if (!fl.length && others.length && !this.stopped) {
                const mo = await this.scan(others.slice(0, 12), 2000);
                fl = this.flowing(mo, null);
            }
            for (const dev of fl.slice(0, 3)) {
                if (this.stopped) return false;
                const key = 'direct:' + dev;
                if (this.silent(key)) { this.say(short(dev) + ' sessiz isaretli, atlandi'); continue; }
                if (await this.tryDevice(dev, 5000, key)) {
                    this.setBest({ mode: 'direct', device: dev, src: p.src, sink: p.sink });
                    return true;
                }
            }
            await this.disconnect();
        }
        await this.disconnect();
    }
    if (this.stopped) return false;

    /* 2. focus: a DynamicMediaPlayer instance's audio focus, our player on the device it opens */
    this.phase = 'focus';
    let desc;
    try { desc = describeDyn(); } catch (e) { this.say(errText(e).slice(0, 110)); return false; }
    const order = desc.insts.slice().sort((a, b) => dynRank(b) - dynRank(a)).slice(0, 3);
    if (!order.length) { this.say('DynamicMediaPlayer instance yok'); return false; }
    for (const inst of order) {
        if (this.stopped) return false;
        this.say(inst + ' deneniyor');
        const d = await this.takeFocus(inst, null);
        if (!d) continue;
        const conn = await this.focusConnected(4000);
        if (conn !== 'CS_CONNECTED') {
            this.say(inst + ': connectionState ' + conn);
            if (this.dyn) await this.releaseFocus();
            continue;
        }
        await sleep(600);
        let m = await this.scan(devs, 2000);
        let fl = this.flowing(m, base);
        if (!fl.length && others.length && !this.stopped) {
            const mo = await this.scan(others.slice(0, 12), 2000);
            fl = this.flowing(mo, null);
        }
        for (const dev of fl.slice(0, 3)) {
            if (this.stopped) return false;
            const key = 'focus:' + inst + '|' + dev;
            if (this.silent(key)) { this.say(short(dev) + ' sessiz isaretli, atlandi'); continue; }
            if (await this.tryDevice(dev, 5000, key)) {
                const f = this.dyn ? this.dyn.focus : {};
                this.setBest({ mode: 'focus', device: dev, dynInst: inst, clientId: f.id, clientName: f.name, hb: f.hb });
                return true;
            }
        }
        await this.releaseFocus();
    }
    return false;
};

AudioJob.prototype.start = async function () {
    this.state = { v: STATE_V, best: null, silent: {} };
    try {
        const raw = readJson(this.stateFile);
        if (raw && raw.v === STATE_V) {
            this.state.best = raw.best || null;
            this.state.silent = raw.silent && typeof raw.silent === 'object' ? raw.silent : {};
        }
        if (this.state.best && await this.tryCached(this.state.best)) return;
        if (this.stopped) return;
        if (await this.discover()) return;
    } catch (e) {
        this.say('bulunamadi: ' + errText(e).slice(0, 130));
    }
    if (!this.stopped) this.say('ses aygiti bulunamadi - goruntu devam');
};

/* the driver hears nothing on what plays now ('Ses yok'): mark that way + device silent and search the others */
AudioJob.prototype.nosound = async function () {
    const key = this.playingKey;
    if (!key) {
        // nothing plays: the button is a retry (a way that is not marked silent is searched again)
        this.say(this.searching ? 'ses yok: arama suruyor' : 'ses yok: calan yol yok - yeniden araniyor', 'nokey', 0);
        if (this.searching || this.stopped) return;
        if (await this.discover()) return;
        if (!this.stopped) this.say('ses aygiti bulunamadi - goruntu devam');
        return;
    }
    this.say('ses yok: ' + key.replace('plug:smartx:', '') + ' sessiz isaretlendi');
    this.state.silent[key] = Date.now();
    if (this.state.best && keyOf(this.state.best) === key) this.state.best = null;
    if (this.playingSince) { this.saveState(); this.trySilentRetry = true; }
    const was = !!this.playingSince;
    this.playingKey = null;
    this.killPlayer();
    if (was && this.onLost) this.onLost();
    try { await this.disconnect(); } catch (e) { /* gone */ }
    try { await this.releaseFocus(); } catch (e) { /* gone */ }
    this.say('diger ses yollari deneniyor');
    if (!this.stopped && await this.discover()) return;
    if (!this.stopped) this.say('ses aygiti bulunamadi - goruntu devam');
};

/* stop: the player quits, the audio manager connection / focus is given back */
AudioJob.prototype.stop = function () {
    if (this.stopped) return;
    this.stopped = true;
    this.killPlayer();
    const done = async () => {
        try { await this.disconnect(); } catch (e) { /* gone */ }
        try { await this.releaseFocus(); } catch (e) { /* gone */ }
    };
    done();
};

function start(opts) {
    const job = new AudioJob(opts);
    job.done = job.start();
    return job;
}

module.exports = { start: start, AudioJob: AudioJob, describeCC: describeCC, describeDyn: describeDyn, pickRoutes: pickRoutes, focusCombos: focusCombos };
