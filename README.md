# SY IPTV — iDrive 8 için İPTV izleme uygulaması

> **Tasarım dokümanı (v0)** — BMW MGU (iDrive 8) için M3U abonelikli İPTV kanallarını araç
> ekranında izleme uygulaması. SY ailesi tasarımı (M Track: koyu zemin, amber vurgu).
> Temel alınan kanıtlanmış altyapı: **RideTube/BeeMTube2** (trnaslan/metube-idrive8, GPL-3.0)
> — arabada çalıştığı teyitli: indirme-sırasında-oynatma, GPU çözme, arabaya ses.

## Hedef (v1)

- Arabada **M3U URL** ekle → kanal listesi (gruplar) → kanal seç → **canlı izle**
- **Canlı TV** odaklı: gerçek abonelik analizinde 2.368 canlı kanal (36 grup) vardı,
  kalan ~192k girdi VOD (dizi/film dosyaları — **v2 kapsamı**)
- Favoriler, hızlı kanal değiştirme (zap: Önceki/Sonraki), **arama** (binlerce kanal)
- **Sürüşte video**: parked-only varsayılan + deneysel açık seçeneği (SY AirPlay deseni)
- EPG (yayın rehberi): v1'de yok — sonra eklenebilir (XMLTV)
- Kodek sınırları (gerçek sağlayıcıdan ölçüldü): **H.264** ✅ (1080p25/50, High);
  **HEVC 10-bit** (4K kanallar) ❌ → "çözülemez" işaretlenir; ses **AAC + MP2** ✅
  (ikisi de çözülür), **EAC3** ❌ (HEVC kanallarla birlikte atlanır)

## Gerçek abonelik ölçümleri (analiz, 2026-12)

- Format: Xtream Codes paneli — canlı URL'ler `http://host:8080/kullanici/sifre/kanalID`,
  **düz TS-over-HTTP** (HLS/m3u8 hiç yok!) → plan basitleşti: segment takibi yok,
  **tek sürekli TS bayt akışı** okunur
- TRT 1 RAW: MPEG-TS → H.264 High 1920x1080 25fps + MP2 48kHz stereo (+ DVB altyazı, yok sayılır)
- S Sport 1: H.264 High 1920x1080 **50fps** + AAC-LC
- TRT 4K: HEVC Main10 3840x2160 50fps + EAC3 → oynatılmaz, listede işaretlenir
- Alan adı sağlayıcıda sık taşınır (bir örneği ölçüldü) → **DoH yedek çözümlemesi**
  serviste: normal DNS çözmezse DoH ile IP bulunur, düz HTTP olduğundan IP + Host
  başlığıyla bağlanılır (TLS/SNI derdi yok)

## Mimari

RideTube'ın parçalarını yeniden kullan, İPTV'ye özgü olanı ekle:

```
┌─ Uygulama (apps/sy_iptv) ───────────────────────────────────────────┐
│ M Track tema + kanal ızgarası (gruplar/favoriler), zap, klavye     │
│ (M3U URL girişi), servis kontrol soketi (JSON satırları, ctl.sock)  │
└──────────────────────────────────────────────────────────────────────┘
┌─ Servis (native/sy-iptv-d) ────────────────────────────────────────┐
│ iptvd.js (Node 8, root)                                             │
│  ├ M3U ayrıştırıcı + kanal önbelleği (state/channels.json)          │
│  ├ HLS takipçi: m3u8 yenileme → segmentler indirme (fetch uid'si     │
│  │  ile, asla root değil — RideTube'ın internet disiplini)          │
│  ├ TS ayıklayıcı: sürekli HTTP akışı → PAT/PMT → video PES →          │
│  │  Annex-B H.264 + MGYI index.bin (ytdec "ikisi de büyür, bekler")    │
│  │  ses: AAC → ytaud, MP2 → yeni küçük çözücü (libmad tarzı, statik)   │
│  ├ ytdec → /dev/shm/mgu-video-iptv (GPU H.264, MGVF) + clock pacing │
│  ├ Ses: sound.js route-learning (DirectRoute: ytaud → ALSA PCM —    │
│  │  canlı için ideal; DynRoute medya oynatıcı yolu)                  │
│  └ kanal logosu indirici (thumb.js deseni → RGBA önbellek)          │
└──────────────────────────────────────────────────────────────────────┘
```

**Neden bu mimari çalışır:** RideTube "playable gate" ile dosya **indirilirken** oynatır;
ytdec girdisi (`index.bin` + `video.h264`, Annex-B) büyüyebilir. Canlı HLS = bitmeyen
indirme. Tek yeni kod: **TS → H.264 ayıklayıcı + canlı clock yönetimi**.

## Kilometre taşları

| # | Ne | Çıktı |
|---|---|---|
| **M0** | Bu tasarım + repo iskeleti | ✅ bu doküman |
| **M1** | **Uçtan uca kanıt**: servis tek bir iyi bilinen HLS kanalını (ör. TRT 1) arabada çalsın — m3u8 → TS ayıkla → ytdec → ekran + ses | Arabada ilk görüntü; entegrasyon riski burada biter |
| **M2** | M3U ayrıştırma + kanal listesi UI (SY tema) + zap + favoriler | Kullanılabilir v1 |
| **M3** | Sağlamlık: segment zaman aşımı, zap hızı (ön-tampon), H.265/AC3 filtreleme, logo önbelleği | Günlük kullanım |
| **M4** | EPG (XMLTV "şimdi/sonraki"), kalite seçimi (kayıt varsa) | İsteğe bağlı |

## Riskler (dürüst tablo)

- **İPTV kaynak kalitesi**: aboneliklerde segment gecikmesi/ölü kanal normal — sağlamlık
  (M3) şart; kanal "şu an çalışmıyor" durumu düzgün gösterilmeli
- **Ses yolu araçta öğrenilir**: sound.js zaten yolları tek tek deneyip çalışan ilkini
  tutar (BeeMTube2'de kanıtlı) — yeni araçta "No sound?" akışıyla çözülür
- **H.265 kanallar**: MGU çözemiyor (Media SDK Apollo Lake) → listede işaretle, oynatma reddi
- **Zapping hızı**: canlıda segment aralığı kadar bekleme olabilir (2-6 sn tipik);
  kanal değiştirmede yeni segmenti beklemeden ilk keyframe'e atla (TS ayıklayıcı destekler)

## Kurulum hedefi

MGU Store → Add source → `smhcnyldz26-prog/iptv` → Branch. Bileşenler:
`sy_iptv` (uygulama) + `sy-iptv-d` (servis; yanında ytdec + ytaud + sound.js).

## Lisans

GPL-3.0-or-later (RideTube/meTube-idrive8 türevi — video hattı `ytdec` GPL-3.0).
Uygulama kiti MIT (MeTube kit). BMW SDK dosyaları depoda tutulmaz (ünite kendi SDK'sına
bağlar — MGU Store kuralı).
