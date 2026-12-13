# SY IPTV

**iDrive 8 ekranında canlı TV.** M3U aboneliğini gir → kanallarını gruplar ve arama ile bul → oynat → zap yap.

MGU Store üzerinden kurulur: **Settings → Add source → `smhcnyldz26-prog/iptv` → Branch** → SY IPTV → Kur → yeniden başlat.

## Özellikler

- **Xtream Codes panel** desteği (Host + Kullanıcı + Şifre)
- **2.368+ kanal** (gerçek abonelikte ölçüldü) — gruplar, arama, favoriler
- **Canlı oynatma**: H.264 1080p GPU'da (ytdec), MP2/AAC ses arabaya (iptaud + ytalsa)
- **Zap**: oynatıcıda sonraki/önceki, kanal listesinden tek dokunuş
- **DoH yedek çözümleme**: panel taşındığında veya DNS engellendiğinde otomatik
- **Sürüşte video**: parked-only varsayılan kapalı (deneysel — SY AirPlay desenin)
- HEVC (4K) kanallar: "çözülemez" işaretlenir (MGU'nun Apollo Lake GPU'su çözemiyor)

## Mimari

| Parça | Ne yapar |
|---|---|
| `apps/sy_iptv/` | Uygulama: canvas UI (M Track), servis soketi istemcisi, kanal listesi, oynatıcı, ayarlar |
| `native/sy-iptv-d/` | Servis: TS ayıklayıcı (`iptvfetch.py`), orkestratör (`iptvd.js`), ses çözücü (`iptaud.c`) |
| `native/sy-iptv-d/build/ytdec` | GPU H.264 çözücü (RideTube'dan, değiştirilmeden) |
| `native/sy-iptv-d/build/ytalsa.py` | ALSA ses yönlendirici (RideTube'dan, değiştirilmeden) |

## Kurulum (kullanıcı için — SSH yok)

1. MGU Store → Settings → **Add source** → `smhcnyldz26-prog/iptv` → **Branch**
2. **SY IPTV**'yi kur (servis `sy-iptv-d` yanında otomatik gelir)
3. **Ana üniteyi yeniden başlat**
4. SY IPTV'yi aç → Ayarlar → Host/Kullanıcı/Şifre → **BAĞLAN**

## Doğrulanmış bileşenler

- TS ayıklayıcı: gerçek TRT 1 (1080i25, MP2) akışında ffmpeg onaylı — orijinal 1295 kare, bizim çıktı 1294 (EOF'da açık kalan son AU), 7.8 MB/s (canlının 4 katı)
- SPS ayrıştırma: 1920×1088 (interlaced ×2 dahil)
- Kodekler: H.264 High ✓, HEVC ✗ (işaretle), MP2 ✓, AAC ✓, EAC3 ✗ (HEVC ile atla)
- Ses: MP2/ADTS çözücü (`iptaud`, statik) FAAD2 + libmad

## Kullanılmayan (v2 için)

- EPG (XMLTV), VOD (.mkv film/dizi dosyaları), HLS segment akışları
