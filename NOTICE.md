# SY IPTV — notices

SY IPTV (this repository): live television (Xtream Codes panel / m3u_plus
subscriptions) on the BMW iDrive 8 screen. GPL-3.0-or-later, see LICENSE.

It stands on these projects, whose files or designs it carries:

## SY Car Data (sy_cardash)
GPL-3.0-or-later, https://github.com/ — the author's own car app.
- `apps/sy_iptv/src/online-host.js`: the shared OnlineApp host (the MGU
  Store's app lifecycle), taken as is.
- The app skeleton in `apps/sy_iptv/src/main.js` (createHost → startScreens →
  ScreenApp → bindHosts) and the renderer runtime:
  `renderer/screenapp.js`, `renderer/gpu.js`, `renderer/widgets.js`,
  `renderer/store-widgets.js`, `renderer/tele-widgets.js`,
  `renderer/tele-clipgrid.js`, `renderer/kit/` (canvas, gauges, fonts, png,
  renderd, themes, vicons) — the kit itself from cauliflowermossgrape's
  idrive7-apps (MIT, see `renderer/kit/NOTICE`).

## RideTube (JustAnotherPU)
GPL-3.0, https://github.com/JustAnotherPU/RideTube — video playback on the
MGU head unit.
- `native/sy-iptv-d/build/ytdec`: the GPU H.264 decoder binary, from
  RideTube's release (sha256 verified).
- `native/sy-iptv-d/build/ytalsa.py`: the ALSA audio router script.
- The proven playback architecture: fetcher → demux → ytdec (GPU video) →
  audio decoder → the head unit's audio router.

## MGU Store (robertnisipeanu)
The Store, its catalog format and its deploy tool:
https://github.com/robertnisipeanu/mgu-store — `tools/release_iptv.sh` packs
the service kit with its `deploy/hu artifact`.

## iptaud (this repository, GPL-3.0-or-later)
The MP2 / AAC ADTS audio decoder, built statically against:
- FAAD2 (GPL-2.0, https://github.com/knik0/faad2)
- libmad (GPL-2.0, https://www.underbit.com/products/mad/)

Both licenses are GPL-2.0, compatible with this project's GPL-3.0-or-later.
