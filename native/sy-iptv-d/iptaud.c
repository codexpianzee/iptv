/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * iptaud - SY IPTV's live audio: the elementary stream the fetcher (iptvfetch.py) writes to
 * audio.es - MP2 frames (0xFF Ex) or AAC ADTS (0xFF Fx), as a live stream's PMT said - decoded
 * to signed 16-bit little-endian interleaved samples on stdout, after one line of JSON:
 *
 *     {"rate":48000,"channels":2,"total_ms":86400000}\n<samples...>
 *
 *     iptaud --file <audio.es> [--kind mp2|aac] [--start-ms N]
 *
 * The file is LIVE: it grows while the stream runs, and iptaud follows it (EOF waits for more),
 * so ytalsa.py's --file calling convention fits unchanged. --start-ms is accepted and ignored
 * (ytalsa passes it; a live stream has no seeking). --kind can be left out: the first sync word
 * tells (ADTS has its layer bits 00, MPEG audio not). Partial frames at a chunk boundary are
 * kept in a carry buffer and finished when their rest arrives.
 *
 * On the same contract as ytaud (../ytaud, GPL-3.0, trnaslan/metube-idrive8): ytalsa.py runs it
 * as nobody and writes its samples to the car's audio router. Built static (build.sh), so the
 * unit's libraries do not matter. Exit codes: 0 stdout closed (the reader went away) or the
 * stream was cut, 2 bad arguments, 3 the decoder refused the file.
 *
 * FAAD2 (github.com/knik0/faad2, GPL-2.0-or-later) decodes ADTS; libmad (0.15.1b, GPL-2.0-or-
 * later) decodes MP2. This file is GPL-3.0-or-later as a derivative of ytaud's contract.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <neaacdec.h>
#include <mad.h>

#define CARRY_MAX (256u * 1024)  /* undecoded bytes kept across reads (a frame is ~1 KB) */
#define STALL_DROP (64u * 1024)  /* this much never-decoded data: resync by dropping half */
#define WAIT_MS 100              /* EOF: wait this long before looking again */
#define GIVE_UP_S 30             /* no growth for this long: the stream was cut */

static void die(int code, const char *msg, const char *arg) {
    fprintf(stderr, "iptaud: %s%s%s\n", msg, arg ? ": " : "", arg ? arg : "");
    exit(code);
}

/* ---- stdout samples; EPIPE ends us cleanly --------------------------------------------------------- */
static void put(const void *p, size_t n) {
    if (fwrite(p, 1, n, stdout) != n) exit(0);   /* the reader went away: done, not an error */
    fflush(stdout);
}
static void hdr(uint32_t rate, unsigned ch) {
    printf("{\"rate\":%u,\"channels\":%u,\"total_ms\":86400000}\n", rate, ch);
    fflush(stdout);
}

/* ---- libmad: MP2 ---------------------------------------------------------------------------------- */
static struct mad_stream m_stream;
static struct mad_frame m_frame;
static struct mad_synth m_synth;
static int16_t fix16(mad_fixed_t s) {
    s += (1L << (MAD_F_FRACBITS - 15));
    if (s >= MAD_F_ONE) s = MAD_F_ONE - 1;
    else if (s < -MAD_F_ONE) s = -MAD_F_ONE;
    return (int16_t)(s >> (MAD_F_FRACBITS + 1 - 16));
}
static int m_inited;
/* decodes what pend holds; returns the bytes consumed (a partial frame stays for its rest). */
static size_t mp2_feed(const uint8_t *pend, size_t n, int *said, unsigned long long *frames) {
    if (!m_inited) {
        mad_stream_init(&m_stream);
        mad_frame_init(&m_frame);
        mad_synth_init(&m_synth);
        m_inited = 1;
    }
    mad_stream_buffer(&m_stream, pend, n);
    while (mad_frame_decode(&m_frame, &m_stream) == 0) {
        mad_synth_frame(&m_synth, &m_frame);
        struct mad_pcm *pcm = &m_synth.pcm;
        if (!*said) { hdr(pcm->samplerate, pcm->channels); *said = 1; }
        unsigned ns = pcm->length, ch = pcm->channels;
        static int16_t out[1152 * 2];
        for (unsigned i = 0; i < ns; i++)
            for (unsigned c = 0; c < ch; c++)
                out[i * ch + c] = fix16(pcm->samples[c][i]);
        put(out, ns * ch * sizeof(int16_t));
        (*frames)++;
    }
    if (m_stream.next_frame && m_stream.next_frame >= pend && m_stream.next_frame <= pend + n)
        return (size_t)(m_stream.next_frame - pend);
    if (m_stream.error == MAD_ERROR_BUFLEN) return n;      /* it all belongs to a partial frame */
    return 0;                                              /* lost sync: drop it all, rescan */
}

/* ---- FAAD2: AAC ADTS ------------------------------------------------------------------------------ */
static NeAACDecHandle fa_h;
static size_t aac_feed(const uint8_t *pend, size_t n, int *said, unsigned long long *frames) {
    if (!fa_h) {
        fa_h = NeAACDecOpen();
        NeAACDecConfigurationPtr cfg = NeAACDecGetCurrentConfiguration(fa_h);
        cfg->outputFormat = FAAD_FMT_16BIT;
        NeAACDecSetConfiguration(fa_h, cfg);
    }
    size_t off = 0;
    while (n - off > 0) {
        NeAACDecFrameInfo info;
        memset(&info, 0, sizeof info);
        void *pcm = NeAACDecDecode(fa_h, &info, (unsigned char *)pend + off, n - off);
        if (info.error == 0 && pcm) {
            if (!*said) { hdr(info.samplerate, info.channels); *said = 1; }
            put(pcm, info.samples * sizeof(int16_t));
            (*frames)++;
        } else if (info.error == 21 /* ADTS not complete */ || info.error == 14 /* input buffer small */) {
            break;
        }
        if (info.bytesconsumed <= 0) {
            off++;                                          /* not a header we know: skip a byte */
            continue;
        }
        off += info.bytesconsumed;
    }
    return off;
}

/* ---- the sync word tells the kind ----------------------------------------------------------------- */
static int kind_at(const uint8_t *p, size_t n) {          /* 0 unknown yet, 'm' mp2, 'a' adts */
    for (size_t i = 0; i + 2 < n; i++) {
        if (p[i] != 0xFF || (p[i + 1] & 0xE0) != 0xE0) continue;
        if ((p[i + 1] & 0x06) == 0) return 'a';           /* ADTS: layer bits 00 */
        return 'm';                                       /* MPEG audio Layer I/II/III */
    }
    return 0;
}

int main(int argc, char **argv) {
    const char *file = NULL, *kind = NULL;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--file") && i + 1 < argc) file = argv[++i];
        else if (!strcmp(argv[i], "--kind") && i + 1 < argc) kind = argv[++i];
        else if (!strcmp(argv[i], "--start-ms") && i + 1 < argc) { /* ytalsa passes it; live has no seeking */ ++i; }
        else die(2, "usage: iptaud --file <audio.es> [--kind mp2|aac] [--start-ms N]", NULL);
    }
    if (!file) die(2, "no --file", NULL);
    signal(SIGPIPE, SIG_IGN);
    FILE *f = fopen(file, "rb");
    if (!f) die(2, "cannot open", file);

    int k = kind && !strcmp(kind, "mp2") ? 'm' : kind && !strcmp(kind, "aac") ? 'a' : 0;
    int said = 0, stalled = 0;
    unsigned long long frames = 0;
    time_t last_grew = time(NULL);
    static uint8_t pend[CARRY_MAX + 65536];
    size_t pend_n = 0;
    for (;;) {
        if (pend_n > CARRY_MAX) {                         /* never decoded this much: resync */
            memmove(pend, pend + STALL_DROP, pend_n - STALL_DROP);
            pend_n -= STALL_DROP;
            if (++stalled > 64) { fprintf(stderr, "iptaud: no decodable frame in %zu KB\n", (size_t)STALL_DROP); return 3; }
        }
        size_t n = fread(pend + pend_n, 1, sizeof pend - pend_n, f);
        if (n) {
            pend_n += n;
            last_grew = time(NULL);
            stalled = 0;
        } else {
            struct stat st;
            usleep(WAIT_MS * 1000);
            if (fstat(fileno(f), &st) == 0 && st.st_size > (off_t)ftell(f)) clearerr(f);
            if (said && time(NULL) - last_grew > GIVE_UP_S) {
                fprintf(stderr, "iptaud: the stream was cut after %llu frames\n", frames);
                return 0;
            }
            continue;
        }
        if (!k) k = kind_at(pend, pend_n);
        if (!k) {                                         /* no sync word yet: keep the tail only */
            size_t keep = pend_n < 4 ? pend_n : 4;
            memmove(pend, pend + pend_n - keep, keep);
            pend_n = keep;
            continue;
        }
        size_t used = (k == 'a') ? aac_feed(pend, pend_n, &said, &frames)
                                 : mp2_feed(pend, pend_n, &said, &frames);
        if (used > pend_n) used = pend_n;
        if (used < pend_n) memmove(pend, pend + used, pend_n - used);
        pend_n -= used;
    }
}
