#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
iptvfetch.py - SY IPTV's fetcher: a live MPEG-TS stream (HTTP, or a local file for tests)
to the files ytdec plays.

    python3 iptvfetch.py play <url-or-file> --dir <cache-dir> [--max-s N] [--reconnect]

Writes into --dir, all growing while the stream runs (ytdec waits for growing input):
  video.h264   Annex-B H.264 access units, in decoding order
  index.bin    MGYI (ytdec/src/index.h): 32-byte header, then 17-byte LE records
               (u32 pts_ms, u64 pos, u32 size, u8 key) per access unit
  audio.es     the audio elementary stream (MP2 frames or AAC ADTS)
Stdout, one JSON a line:
  {"ev":"pids","video":pid,"audio":pid,"audio_kind":"mp2|aac"}
  {"ev":"stream","w":1920,"h":1080,"fps":25,...} once the SPS is parsed
  {"ev":"frame","pts":ms} every 5th access unit (the daemon's clock pacing)
  {"ev":"reconnect","err":..} {"ev":"end",..} {"ev":"error","err":..}

TS: 188-byte packets; PAT (pid 0) -> PMT -> the first H.264 (stream_type 0x1b) video PID
and the first MP2 (0x03/0x04) or AAC (0x0f) audio PID. PES headers stripped (H.264 in TS
is Annex-B already). An access unit ends where the next VCL NAL (type 1-5) starts with
first_mb_in_slice == 0, or where a non-VCL NAL follows VCL ones; the AU is a keyframe when
it holds an IDR (type 5). HTTP redirects are followed (panels send streams to edge servers).

Part of SY IPTV (GPL-3.0-or-later), on RideTube ytfetch.py's architecture (GPL,
trnaslan/metube-idrive8): the fetcher writes files and events, the Node 8 daemon orchestrates,
ytdec decodes on the GPU.
"""
import argparse
import http.client
import json
import os
import socket
import struct
import sys
import time
import urllib.parse

SYNC = 0x47
PKT = 188
VIDEO_TYPES = (0x1B,)          # H.264
MP2_TYPES, AAC_TYPES = (0x03, 0x04), (0x0F,)


def emit(o):
    sys.stdout.write(json.dumps(o) + '\n')
    sys.stdout.flush()


# ---------------------------------------------------------------- DNS through the uplink's lease
# Ported from RideTube's ytfetch.py (GPL-3.0, trnaslan/metube-idrive8): the system resolver
# answers no internet names on the car - ask the uplink's DNS servers from /run/mgu-uplink/lease.json.

LEASE = '/run/mgu-uplink/lease.json'


def _skip_name(b, i):
    while True:
        n = b[i]
        if n & 0xc0 == 0xc0:
            return i + 2
        if n == 0:
            return i + 1
        i += n + 1


def resolve_a(host, servers, timeout=3, source=None):
    qid = os.urandom(2)
    q = (qid + b'\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00'
         + b''.join(bytes([len(p)]) + p for p in host.rstrip('.').encode('idna').split(b'.'))
         + b'\x00\x00\x01\x00\x01')
    err = 'no server'
    for srv in servers:
        s = socket.socket(socket.AF_INET6 if ':' in srv else socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.settimeout(timeout)
            # kernels without port-selector rules: an unbound query follows the
            # car route when the networks overlap - bind to the lease's dnsSource
            if source:
                try:
                    s.bind((source, 0))
                except OSError:
                    pass
            s.sendto(q, (srv, 53))
            r = s.recv(4096)
            while r[:2] != qid:
                r = s.recv(4096)
            if r[3] & 15:
                err = f'{srv}: rcode {r[3] & 15}'
                continue
            i = _skip_name(r, 12) + 4
            ips = []
            for _ in range(struct.unpack_from('>H', r, 6)[0]):
                i = _skip_name(r, i)
                typ, cls, _ttl, ln = struct.unpack_from('>HHIH', r, i)
                i += 10
                if typ == 1 and cls == 1 and ln == 4:
                    ips.append(socket.inet_ntoa(r[i:i + 4]))
                i += ln
            if ips:
                return ips
            err = f'{srv}: no A record'
        except (OSError, IndexError, struct.error) as e:
            err = f'{srv}: {e}'
        finally:
            s.close()
    raise socket.gaierror(socket.EAI_NONAME, f'{host}: lease DNS: {err}')


def lease_servers(lease):
    try:
        with open(lease) as f:
            return [s for s in json.load(f).get('dns', []) if isinstance(s, str)]
    except (OSError, ValueError, AttributeError):
        return []


def lease_source(lease):
    """The lease's dnsSource (its IPv4 address) on kernels without port-selector DNS rules, else None."""
    try:
        with open(lease) as f:
            v = json.load(f).get('dnsSource')
        return v if isinstance(v, str) and _is_ip(v) else None
    except (OSError, ValueError, AttributeError):
        return None


def _is_ip(h):
    for fam in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(fam, h)
            return True
        except OSError:
            pass
    return False


def install_dns(lease):
    """The system resolver answers no internet names on the car: ask the uplink's DNS servers."""
    if getattr(socket.getaddrinfo, '_lease', None) == lease:
        return lease_servers(lease)
    servers = lease_servers(lease)
    if not servers:
        return []
    source = lease_source(lease)
    orig, cache = socket.getaddrinfo, {}

    def getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        h = host.decode() if isinstance(host, bytes) else host
        if not h or h == 'localhost' or _is_ip(h) or family == socket.AF_INET6:
            return orig(host, port, family, type, proto, flags)
        if h not in cache:
            cache[h] = resolve_a(h, servers, source=source)
        p = int(port or 0)
        return [(socket.AF_INET, type or socket.SOCK_STREAM, proto, '', (ip, p)) for ip in cache[h]]

    getaddrinfo._lease = lease
    socket.getaddrinfo = getaddrinfo
    return servers


# ---- the byte source: HTTP (redirects, reconnect) or a local file for tests ----------------
class Source(object):
    def __init__(self, url, reconnect):
        self.url, self.reconnect = url, reconnect
        self.f = None
        self.conn = None

    def read(self, n):
        while True:
            if not self.conn and not self.f:
                self._open()
                continue                     # the file branch takes it from here
            if self.f:
                d = self.f.read(n)
                if d:
                    return d
                raise IOError('file ended')
            if not self.conn:
                self._open()
            try:
                d = self.resp.read(n)
                if d == b'':
                    raise IOError('stream ended')
                return d
            except Exception:
                self._close()
                if not self.reconnect:
                    raise

    def _open(self):
        if os.path.exists(self.url):
            self.f = open(self.url, 'rb')
            return
        self.conn, self.resp = self._get(self.url, 0)

    def _get(self, url, depth):
        p = urllib.parse.urlsplit(url)
        conn = (http.client.HTTPSConnection(p.hostname, p.port or 443, timeout=15) if p.scheme == 'https'
                else http.client.HTTPConnection(p.hostname, p.port or 80, timeout=15))
        try:
            conn.request('GET', (p.path or '/') + (('?' + p.query) if p.query else ''),
                         headers={'User-Agent': 'VLC/3.0'})
            r = conn.getresponse()
            if r.status in (301, 302, 303, 307, 308) and r.getheader('Location') and depth < 5:
                conn.close()
                return self._get(urllib.parse.urljoin(url, r.getheader('Location')), depth + 1)
            if r.status != 200:
                conn.close()
                raise IOError('HTTP %d' % r.status)
            return (conn, r)
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            raise

    def _close(self):
        try:
            if self.conn:
                self.conn.close()
        except Exception:
            pass
        self.conn = None
        if not self.reconnect:
            return
        emit({'ev': 'reconnect'})
        time.sleep(2.0)


def packets(src):
    """(pid, payload, pusi) per 188-byte packet, re-syncing when sync is lost.
    Index-based: buf[PKT:] per packet copied the whole buffer every time (O(n^2))."""
    buf = b''
    while True:
        n = len(buf)
        i = 0
        while i + PKT <= n and buf[i] == SYNC:
            b1 = buf[i + 1]
            pusi = (b1 & 0x40) != 0
            pid = ((b1 & 0x1F) << 8) | buf[i + 2]
            off = i + 4 + (1 + buf[i + 4] if (buf[i + 3] & 0x20) else 0)
            payload = buf[off:i + PKT]
            if payload:
                yield (pid, payload, pusi)
            i += PKT
        buf = buf[i:]
        try:
            buf += src.read(PKT * 512)
        except Exception as e:
            return e


# ---- PES / PSI ------------------------------------------------------------------------------
def pes(payload, pusi):
    """(pts_or_None, es) of a PES packet; continuations are all ES. PTS at 9 (DTS may follow)."""
    if not pusi:
        return (None, payload)
    if len(payload) < 9 or payload[:3] != b'\x00\x00\x01':
        return (None, b'')
    if payload[3] < 0xE0:
        return (None, b'')
    hd = payload[8]
    off = 9 + hd
    if len(payload) < off:
        return (None, b'')
    pts = None
    if (payload[7] & 0xC0) & 0x80 and len(payload) >= 14:      # '10' PTS only or '11' PTS+DTS
        p = payload[9:14]
        if p[0] & 0x10:
            pts = ((((p[0] >> 1) & 7) << 30) | (p[1] << 22) | (((p[2] >> 1) & 0x7F) << 15)
                   | (p[3] << 7) | ((p[4] >> 1) & 0x7F))       # 90 kHz
    return (pts, payload[off:])


def section(payload):
    """the PSI table bytes of a pusi packet: a pointer field first, then the table."""
    if not payload:
        return None
    ptr = payload[0]
    if len(payload) < 1 + ptr + 12:
        return None
    return payload[1 + ptr:]


def pat_pmt(table):
    """PAT: the first program's PMT pid (entries at 8, 4 bytes each, CRC at the end)."""
    out = None
    sec = 8
    tail = len(table) - 4
    while sec + 4 <= tail:
        prog = (table[sec] << 8) | table[sec + 1]
        if prog:
            out = ((table[sec + 2] & 0x1F) << 8) | table[sec + 3]
            break
        sec += 4
    return out


def pmt_streams(table):
    """PMT: [(stream_type, pid), ...]. PCR pid at 8, program-info length at 10, then entries."""
    out = []
    if len(table) < 12:
        return out
    pil = ((table[10] & 0x0F) << 8) | table[11]
    sec = 12 + pil
    tail = len(table) - 4
    while sec + 5 <= tail:
        st = table[sec]
        ep = ((table[sec + 1] & 0x1F) << 8) | table[sec + 2]
        es_len = ((table[sec + 3] & 0x0F) << 8) | table[sec + 4]
        out.append((st, ep))
        sec += 5 + es_len
    return out


# ---- H.264 ----------------------------------------------------------------------------------
def au_bounds(buf):
    """access-unit starts in a complete Annex-B buffer: [(start, has_idr)]."""
    return _AuScan().feed(buf)


class _AuScan(object):
    """Incremental access-unit scanner: feed() the ES as it arrives, get the AU boundaries
    without rescanning what was scanned (live streams need this to keep up)."""
    def __init__(self):
        self.i = 0            # scan position in the buffer (kept when feed returns)
        self.vcl = False       # inside VCL NALs of the current picture

    def feed(self, buf):
        out = []
        n = len(buf)
        i = self.i
        # do not look at the last 3 bytes: a start code may still be arriving
        end = n - 3
        # bytes.find: C speed - a byte-by-byte Python loop over 1 MB/s of ES was the bottleneck
        while i < end:
            j = buf.find(b'\x00\x00\x01', i, end + 3)
            if j < 0:
                i = end
                break
            if j + 3 >= n:
                break
            t = buf[j + 3] & 0x1F
            if 1 <= t <= 5:
                fmb = (buf[j + 4] & 0x80) != 0 if j + 5 < n else True
                if not self.vcl or fmb:
                    out.append((j, t == 5))
                self.vcl = True
            else:
                if self.vcl:
                    out.append((j, False))
                    self.vcl = False
            i = j + 4
        self.i = i if i < end else max(0, n - 3)
        return out


class _Br(object):
    """Exp-Golomb reader over a bytes object."""
    def __init__(self, b):
        self.b, self.i = b, 0

    def u(self, n):
        v = 0
        for _ in range(n):
            v = (v << 1) | ((self.b[self.i >> 3] >> (7 - (self.i & 7))) & 1)
            self.i += 1
        return v

    def ue(self):
        z = 0
        while self.u(1) == 0 and z < 40:
            z += 1
        return (1 << z) - 1 + (self.u(z) if z else 0)

    def se(self):
        v = self.ue()
        return (v + 1) // 2 if v & 1 else -(v // 2)


def sps_wh(buf):
    """(w, h) of the first SPS in an Annex-B buffer, or None. (Crop offsets ignored for
    4:2:0-with-no-crop, the norm; a cropped SPS would be off by its crop units.)"""
    n, i = len(buf), 0
    while i + 4 < n:
        if buf[i] == 0 and buf[i + 1] == 0 and buf[i + 2] == 1:
            sc = 3
        elif buf[i] == 0 and buf[i + 1] == 0 and buf[i + 2] == 0 and i + 4 < n and buf[i + 3] == 1:
            sc = 4
        else:
            i += 1
            continue
        if (buf[i + sc] & 0x1F) == 7:
            b = buf[i + sc:]
            try:
                r = _Br(b)
                r.u(8)                                    # NAL header
                profile = r.u(8)
                r.u(16)                                   # constraints + level
                r.ue()                                    # sps_id
                cf = 1
                if profile in (100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 144, 235):
                    cf = r.ue()                           # chroma_format_idc
                    if cf == 3:
                        r.u(1)                            # separate_colour_plane
                    r.ue()                                # bit_depth_luma_minus8
                    r.ue()                                # bit_depth_chroma_minus8
                    r.u(1)                                # qpprime bypass
                    if r.u(1):                            # seq_scaling_matrix_present
                        for li in range(8 if cf != 3 else 12):
                            if r.u(1):                    # scaling list present
                                last = nexts = 8
                                for _ in range(16 if li < 6 else 64):
                                    if nexts != 0:
                                        nexts = (nexts + r.se() + 256) % 256
                                    if nexts != 0:
                                        last = nexts
                r.ue()                                    # log2_max_frame_num_minus4
                ptype = r.ue()                             # pic_order_cnt_type
                if ptype == 0:
                    r.ue()                                # log2_max_pic_order_cnt_lsb_minus4
                elif ptype == 1:
                    r.u(1)                                # delta_pic_order_always_zero
                    r.se()
                    r.se()
                    for _ in range(min(r.ue(), 256)):
                        r.se()
                r.ue()                                    # max_num_ref_frames
                r.u(1)                                    # gaps_in_frame_num allowed
                w_mbs, h_map = r.ue(), r.ue()
                fmb_only = r.u(1)                         # frame_mbs_only_flag: 1 progressive, 0 interlaced
                if not fmb_only:
                    r.u(1)                                # mb_adaptive_frame_field
                r.u(1)                                    # direct_8x8_inference
                crop = [r.ue() for _ in range(4)]         # left right top bottom
                cux = 1 if cf in (0, 3) else 2
                cuy = (1 if cf in (0, 3) else 2) * (1 if fmb_only else 2)
                w = (w_mbs + 1) * 16 - (crop[0] + crop[1]) * cux
                h = (h_map + 1) * 16 * (1 if fmb_only else 2) - (crop[2] + crop[3]) * cuy
                return (w, h)
            except Exception:
                return None
        i += sc
        while i + 3 < n and not (buf[i] == 0 and buf[i + 1] == 0 and (buf[i + 2] == 1 or (buf[i + 2] == 0 and buf[i + 3] == 1))):
            i += 1
    return None


# ---- the demux ------------------------------------------------------------------------------
def play(url, out_dir, max_s, reconnect):
    os.makedirs(out_dir, exist_ok=True)
    vf = open(os.path.join(out_dir, 'video.h264'), 'wb')
    af = open(os.path.join(out_dir, 'audio.es'), 'wb')
    idxf = open(os.path.join(out_dir, 'index.bin'), 'wb')
    vpos = frames = bytes_v = bytes_a = 0
    pmt_pid = vid = aud = None
    audio_k = None
    base_pts = None
    pend = bytearray()  # video ES bytes of the AU being assembled (extended in place: a bytes += per TS packet copied the whole AU)
    pend_pts = None
    scan = _AuScan()
    hdr_done = False
    t0 = time.time()
    err = None
    src = Source(url, reconnect)
    gen = packets(src)
    while True:
        try:
            pid, payload, pusi = next(gen)
        except StopIteration:
            break
        except Exception as e:
            err = e
            break
        if time.time() - t0 > max_s:
            break
        if pid == 0 and pusi and pmt_pid is None:
            t = section(payload)
            if t:
                p = pat_pmt(t)
                if p:
                    pmt_pid = p
            continue
        if pmt_pid is not None and pid == pmt_pid and pusi and vid is None:
            t = section(payload)
            if not t:
                continue
            for (st, ep) in pmt_streams(t):
                if st in VIDEO_TYPES and vid is None:
                    vid = ep
                if st in MP2_TYPES and aud is None:
                    aud, audio_k = ep, 'mp2'
                if st in AAC_TYPES and aud is None:
                    aud, audio_k = ep, 'aac'
            emit({'ev': 'pids', 'video': vid, 'audio': aud, 'audio_kind': audio_k})
            continue
        if pid == aud:
            _, es = pes(payload, pusi)
            if es:
                af.write(es)
                af.flush()               # iptaud/ytalsa read this file while it grows
                bytes_a += len(es)
            continue
        if pid != vid:
            continue
        pts, es = pes(payload, pusi)
        if not es:
            continue
        if pend_pts is None and pts is not None:
            pend_pts = pts
            if base_pts is None:
                base_pts = pts
        pend += es
        bytes_v += len(es)
        bounds = scan.feed(pend)
        base_off = 0               # boundaries were computed against the pre-truncation buffer
        for (b0, idr) in bounds:
            pos = b0 - base_off
            base_off = b0
            if pos <= 0:
                continue
            if not hdr_done:
                wh = sps_wh(pend[:pos])
                if not wh:
                    continue                 # no SPS yet: wait for more ES
                # ytdec/src/index.h: 32-byte header - MGYI, version 1, w, h, fps num/den,
                # 2 pad, the record count at offset 16 (updated below), 12 pad
                idxf.write(struct.pack('<4sHHHHHxxI12x', b'MGYI', 1, wh[0], wh[1], 25, 1, 0))
                idxf.flush()
                hdr_done = True
                emit({'ev': 'stream', 'w': wh[0], 'h': wh[1], 'fps': 25,
                      'audio': audio_k, 'rate': 48000})
            au = bytes(pend[:pos])
            del pend[:pos]
            scan.i = max(0, scan.i - pos)
            ms = int(round((pend_pts - base_pts) / 90.0)) if pend_pts is not None else frames * 40
            vf.write(au)
            vf.flush()                   # ytdec reads video.h264 while it grows
            idxf.write(struct.pack('<IQIB', ms & 0xFFFFFFFF, vpos, len(au), 1 if idr else 0))
            idxf.flush()
            vpos += len(au)
            frames += 1
            # the reader takes the bytes, then their records, then the count (offset 16)
            os.pwrite(idxf.fileno(), struct.pack('<I', frames), 16)
            if frames % 5 == 0:
                emit({'ev': 'frame', 'pts': ms})
            pend_pts = None
    if not hdr_done:
        emit({'ev': 'error', 'err': 'no SPS/frames in the stream (HEVC? wrong pid?)'})
    else:
        emit({'ev': 'end', 'frames': frames, 'video_bytes': bytes_v, 'audio_bytes': bytes_a})
    vf.close()
    af.close()
    idxf.close()


def login(url, out_dir, out_name):
    """Download a playlist (m3u_plus can be tens of MB) to out_dir/out_name; runs as the fetch uid."""
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, out_name)
    src = Source(url, False)
    total = 0
    try:
        f = open(path + '.part', 'wb')
        try:
            while True:
                try:
                    d = src.read(65536)
                except IOError as e:
                    if str(e) == 'stream ended':
                        break
                    raise
                if not d:
                    break
                f.write(d)
                total += len(d)
        finally:
            f.close()
        os.replace(path + '.part', path)
        emit({'ev': 'ok', 'file': path, 'bytes': total})
    except Exception as e:
        try:
            os.remove(path + '.part')
        except Exception:
            pass
        emit({'ev': 'error', 'err': '%s: %s' % (type(e).__name__, e)})


def diag(out_dir):
    """Read-only diagnostics: what this process (the fetch uid) can reach. One diag JSON line."""
    out = {'uid': os.getuid(), 'gid': os.getgid()}
    try:
        out['gai'] = socket.getaddrinfo('xtest.rxlive.cfd', 80, 0, socket.SOCK_STREAM)[0][4][0]
    except Exception as e:
        out['gai'] = '%s: %s' % (type(e).__name__, e)
    lease = None
    try:
        with open(LEASE) as f:
            lease = json.load(f)
        out['lease'] = {k: lease.get(k) for k in ('ip', 'router', 'dns', 'dnsSource', 'interface', 'prefix')}
    except Exception as e:
        out['lease'] = '%s: %s' % (type(e).__name__, e)
    servers = [s for s in lease.get('dns', []) if isinstance(s, str)] if isinstance(lease, dict) else []
    src = lease.get('dnsSource') if isinstance(lease, dict) else None

    def udp(dst, port, bind=None):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(2)
        try:
            if bind:
                try:
                    s.bind((bind, 0))
                except OSError as e:
                    return 'bind(%s): %s' % (bind, e)
            q = b'\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x04test\x00'
            s.sendto(q, (dst, port))
            try:
                s.recv(64)
                return 'reply'
            except socket.error as e:
                return 'sent, no reply: %s' % (e,)
        except Exception as e:
            return '%s: %s' % (type(e).__name__, e)
        finally:
            s.close()

    def tcp(dst, port, bind=None):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(3)
        try:
            if bind:
                try:
                    s.bind((bind, 0))
                except OSError as e:
                    return 'bind(%s): %s' % (bind, e)
            s.connect((dst, port))
            return 'connected'
        except Exception as e:
            return '%s: %s' % (type(e).__name__, e)
        finally:
            s.close()

    if servers:
        out['udp_dns_nobind'] = udp(servers[0], 53)
        out['tcp_dns'] = tcp(servers[0], 53)
        if src:
            out['udp_dns_bind'] = udp(servers[0], 53, src)
            out['tcp_dns_bind'] = tcp(servers[0], 53, src)
    out['udp_1111'] = udp('1.1.1.1', 53)
    out['tcp_1111'] = tcp('1.1.1.1', 80)
    if src:
        out['udp_1111_bind'] = udp('1.1.1.1', 53, src)
    emit({'ev': 'diag', 'data': out})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd')
    ap.add_argument('url', nargs='?', default='')
    ap.add_argument('--dir', required=True)
    ap.add_argument('--max-s', type=float, default=1e9)
    ap.add_argument('--reconnect', action='store_true')
    ap.add_argument('--out', default='m3u.txt')
    ap.add_argument('--lease', default=LEASE)
    a = ap.parse_args()
    if a.cmd == 'diag':
        diag(a.dir)
        return
    install_dns(a.lease)
    if a.cmd == 'login':
        login(a.url, a.dir, a.out)
        return
    if a.cmd != 'play':
        sys.exit('iptvfetch: unknown command %r' % a.cmd)
    play(a.url, a.dir, a.max_s, a.reconnect)


if __name__ == '__main__':
    main()
