'use strict';
/*
 * Design emulator for SY IPTV: renders the 4 screens with sample data through the
 * renderer's own software recorder (gpu.js renderPng - the same drawing code the
 * car's mgu-renderd runs) and writes emulator/index.html with the PNGs embedded.
 * Tabs switch screens (like the app's page rail); arrow keys too.
 *
 * Usage: node tools/emulator.js
 */
const fs = require('fs');
const path = require('path');

const R = path.join(__dirname, '..', 'apps', 'sy_iptv', 'sy_iptv@0.1.0', 'renderer');
const { renderPng } = require(path.join(R, 'gpu.js'));
const OUT = path.join(__dirname, '..', 'emulator');

const design = JSON.parse(fs.readFileSync(path.join(R, 'screens.json'), 'utf8'));
const screens = design.screens.map((s) => JSON.parse(JSON.stringify(s)));

function set(screenName, name, opts) {
    const st = screens.find((s) => s.name === screenName);
    const c = st && st.components.find((x) => x.name === name);
    if (!c) throw new Error('no component ' + name + ' on ' + screenName);
    Object.assign(c.opts, opts);
}

/* sample data, like the app's render() sets from the service */
const groups = [
    { badge: '411', title: 'TR Dizi' }, { badge: '312', title: 'TR Ulusal' }, { badge: '289', title: 'TR Cocuk' },
    { badge: '244', title: 'TR Spor' }, { badge: '198', title: 'TR Belgesel' }, { badge: '186', title: 'TR Haber' },
    { badge: '163', title: 'TR Muzik' }, { badge: '147', title: 'TR Sinema' }, { badge: '112', title: 'Ingilizce' },
    { badge: '96', title: 'Alman' }, { badge: '74', title: 'Arapca' }, { badge: '51', title: 'Kurtce' }
];
const chans = [
    { badge: '1', title: 'TRT 1' }, { badge: '2', title: 'TRT 2' }, { badge: '3', title: 'TRT Haber' },
    { badge: '4', title: 'TRT Spor' }, { badge: '5', title: 'TRT Belgesel' }, { badge: '6', title: 'TRT Cocuk' },
    { badge: '7', title: 'TRT Muzik' }, { badge: '8', title: 'ATV' }, { badge: '9', title: 'Show TV' },
    { badge: '10', title: 'Star TV' }, { badge: '11', title: 'NOW' }, { badge: '12', title: 'Kanal D' }
];

/* 1. Kanallar: 36 groups, a group's channel list, the preview card, the CANLI chip while playing */
set('kanallar', 'statusChip', { text: 'CANLI', color: '#188038' });
set('kanallar', 'subTxt', { text: '2368 kanal - TR Ulusal' });
set('kanallar', 'groupsList', { items: groups, sel: 1 });
set('kanallar', 'chanList', { items: chans, sel: 0 });
set('kanallar', 'prevName', { text: 'TRT 1' });
set('kanallar', 'prevMeta', { text: 'TR Ulusal - Kanal 1' });

/* 2. Oynatici: TRT 1 playing, the zap list of its group */
set('oynatici', 'statusChip', { text: 'CANLI', color: '#188038' });
set('oynatici', 'subTxt', { text: 'TRT 1' });
set('oynatici', 'nowHero', { text: 'TRT 1' });
set('oynatici', 'stateTxt', { text: 'Oynuyor - ses ve goruntu ilk saniyede acilir' });
set('oynatici', 'zapList', { items: chans, sel: 0 });

/* 3. Favoriler (no chip while idle: hidden like the app does) */
set('favoriler', 'statusChip', { hidden: true });
set('favoriler', 'subTxt', { text: '3 favori' });
set('favoriler', 'favCard', { link: '3 kanal' });
set('favoriler', 'favList', { items: [{ badge: '', title: 'TRT 1' }, { badge: '', title: 'S Sport' }, { badge: '', title: 'TRT Belgesel' }] });

/* 4. Ayarlar: the panel rows + the login state */
set('ayarlar', 'statusChip', { hidden: true });
set('ayarlar', 'subTxt', { text: '2368 kanal bagli' });
set('ayarlar', 'sunucuRow', { text: 'http://xtest.rxlive.cfd:8080' });
set('ayarlar', 'kullaniciRow', { text: '9dc92ec7' });
set('ayarlar', 'durumRow', { text: '2368 kanal, 36 grup' });
set('ayarlar', 'infoTxt', { text: 'Hazir - Kanallar sayfasindan izlemeye baslayin' });

const TABS = ['Kanallar', 'Oynatici', 'Favoriler', 'Ayarlar'];
fs.mkdirSync(OUT, { recursive: true });
const pngs = [];
screens.forEach((st, i) => {
    const png = renderPng({ states: screens }, i, 'id8');
    const file = path.join(OUT, st.name + '.png');
    fs.writeFileSync(file, png);
    pngs.push(png.toString('base64'));
    console.log('rendered ' + st.name + ' -> ' + file + ' (' + png.length + ' bytes)');
});

const html = `<!doctype html>
<html lang="tr"><head><meta charset="utf-8">
<title>SY IPTV - tasarim emulatoru</title>
<style>
  html, body { margin: 0; background: #06080a; color: #cfd6dd; font: 14px/1.4 "Segoe UI", system-ui, sans-serif; }
  header { display: flex; align-items: center; gap: 18px; padding: 12px 18px; border-bottom: 1px solid #1b2a3a; }
  header b { color: #e7222e; letter-spacing: 2px; }
  nav { display: flex; gap: 6px; }
  nav button { background: #0d1218; color: #81c4ff; border: 1px solid #1b2a3a; padding: 7px 16px;
    font: 600 13px/1 "Segoe UI", system-ui, sans-serif; letter-spacing: 1.5px; text-transform: uppercase; cursor: pointer; }
  nav button.on { color: #fff; border-bottom: 3px solid #e7222e; }
  .hint { margin-left: auto; color: #5b6b7a; font-size: 12px; }
  main { padding: 14px 18px 22px; }
  img { width: 100%; max-width: 1440px; display: block; border: 1px solid #16222e; background: #0a0a0b; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; max-width: 1440px; }
  .grid figure { margin: 0; } .grid img { cursor: pointer; }
  .grid figcaption { padding: 4px 0; color: #81c4ff; font-size: 12px; letter-spacing: 1px; text-transform: uppercase; }
  body.gridv main { display: none; } body.gridv .gridwrap { display: block; }
  .gridwrap { display: none; padding: 14px 18px; }
</style></head><body>
<header>
  <b>SY IPTV</b>
  <nav>${TABS.map((t, i) => `<button data-i="${i}">${t}</button>`).join('')}</nav>
  <span class="hint">sol/sag ok: sayfa &middot; G: dort ekran &middot; 2880x960, gpu.js renderPng</span>
</header>
<main><img id="shot" alt=""></main>
<div class="gridwrap"><div class="grid">${TABS.map((t, i) => `<figure><img data-i="${i}" src="data:image/png;base64,${pngs[i]}" alt="${t}"><figcaption>${t}</figcaption></figure>`).join('')}</div></div>
<script>
  var PNG = ${JSON.stringify(pngs)};
  var NAMES = ${JSON.stringify(TABS)}, cur = 0;
  var shot = document.getElementById('shot');
  function show(i) {
    cur = (i + NAMES.length) % NAMES.length;
    shot.src = 'data:image/png;base64,' + PNG[cur];
    shot.alt = NAMES[cur];
    Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.className = (+b.dataset.i === cur) ? 'on' : ''; });
  }
  Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.onclick = function () { show(+b.dataset.i); }; });
  Array.prototype.forEach.call(document.querySelectorAll('.grid img'), function (b) { b.onclick = function () { document.body.classList.remove('gridv'); show(+b.dataset.i); }; });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft') show(cur - 1);
    else if (e.key === 'ArrowRight') show(cur + 1);
    else if (e.key === 'g' || e.key === 'G') document.body.classList.toggle('gridv');
  });
  show(0);
</script>
</body></html>
`;
fs.writeFileSync(path.join(OUT, 'index.html'), html);
console.log('emulator: ' + path.join(OUT, 'index.html'));
