#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds build/iptaud (or $1): iptaud.c with FAAD2 (AAC ADTS) and libmad (MP2), linked static
# so it runs on the head unit whatever its libraries are (x86-64, any Linux since 3.2).
# FAAD2 from github.com/knik0/faad2 at the commit pinned below; libmad 0.15.1b from Ubuntu's
# source pool, checked against the sha256 pinned below.
# Needs curl, git, a C compiler with a static libc (Ubuntu: gcc, libc6-dev), file.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/build/iptaud}
FAAD_COMMIT=a335040022e14ff9b6c54bbd459590d4c7edffe8      # as ytaud/build.sh (2.11.4+)
MAD_URL=https://archive.ubuntu.com/ubuntu/pool/main/libm/libmad/libmad_0.15.1b.orig.tar.gz
MAD_SHA256=bbfac3ed6bfbc2823d3775ebb931087371e142bb0e9bb1bee51a76a6e0078690
objs=$here/build/obj
mkdir -p "$objs" "$here/build"

# ---- FAAD2 (as ytaud: its own CMake definitions, -ffloat-store, the float decoder) ----
faad=$here/build/faad2
if [ ! -f "$faad/.at-$FAAD_COMMIT" ]; then
    rm -rf "$faad"
    mkdir -p "$faad"
    git -C "$faad" init -q
    git -C "$faad" remote add origin https://github.com/knik0/faad2
    git -C "$faad" -c advice.detachedHead=false fetch -q --depth 1 origin "$FAAD_COMMIT"
    git -C "$faad" -c advice.detachedHead=false checkout -q FETCH_HEAD
    [ "$(git -C "$faad" rev-parse HEAD)" = "$FAAD_COMMIT" ] || { echo "iptaud/build.sh: faad2 is not at the pinned commit" >&2; exit 1; }
    touch "$faad/.at-$FAAD_COMMIT"
fi
ver=$(sed -n 's/.*"PACKAGE_VERSION"[^"]*"\([^"]*\)".*/\1/p' "$faad/properties.json" 2>/dev/null || echo "2.11.4")
rm -rf "$objs/faad"
mkdir -p "$objs/faad"
for c in "$faad"/libfaad/*.c; do
    ${CC:-gcc} -O2 -ffloat-store -w \
        -DHAVE_INTTYPES_H=1 -DHAVE_MEMCPY=1 -DHAVE_STRING_H=1 -DHAVE_STRINGS_H=1 -DHAVE_SYS_STAT_H=1 -DHAVE_SYS_TYPES_H=1 \
        -DHAVE_LRINTF=1 -DAPPLY_DRC "-DPACKAGE_VERSION=\"$ver\"" \
        -I"$faad/include" -I"$faad/libfaad" -c "$c" -o "$objs/faad/$(basename "$c" .c).o"
done

# ---- libmad 0.15.1b (config.h by hand, all source files, x86-64 sizes) ----
mad=$here/build/libmad-0.15.1b
if [ ! -f "$here/build/.mad-ok" ]; then
    rm -rf "$mad" "$here/build/libmad.tar.gz"
    curl -fsSL --retry 3 -o "$here/build/libmad.tar.gz" "$MAD_URL"
    [ "$(sha256sum "$here/build/libmad.tar.gz" | cut -d' ' -f1)" = "$MAD_SHA256" ] || { echo "iptaud/build.sh: libmad sha256 mismatch" >&2; exit 1; }
    tar -xzf "$here/build/libmad.tar.gz" -C "$here/build"
    touch "$here/build/.mad-ok"
fi
rm -rf "$objs/mad"
mkdir -p "$objs/mad"
cat > "$objs/mad/config.h" <<'EOF'
#define FPM_INTEL 1
#define SIZEOF_INT 4
#define SIZEOF_LONG 8
#define SIZEOF_LONG_LONG 8
#define HAVE_ASSERT_H 1
#define HAVE_UNISTD_H 1
EOF
# all of libmad's source files (frame.c references layer3, huffman even for MP2-only)
for c in version timer fixed bit stream frame synth layer12 layer3 huffman; do
    ${CC:-gcc} -O2 -w -DHAVE_CONFIG_H -I"$objs/mad" -I"$mad" -c "$mad/$c.c" -o "$objs/mad/$c.o"
done

# ---- iptaud ----
${CC:-gcc} -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 \
    -I"$faad/include" -I"$objs/mad" -I"$mad" \
    -c "$here/iptaud.c" -o "$objs/iptaud.o"
${CC:-gcc} -static -s -o "$out" "$objs/iptaud.o" "$objs"/faad/*.o "$objs"/mad/*.o -lm
file "$out" | grep -q 'ELF 64-bit.*x86-64.*statically linked' || { echo "iptaud/build.sh: $out is not a static x86-64 program" >&2; exit 1; }
echo "iptaud/build.sh: $out (FAAD2 $ver at $FAAD_COMMIT, libmad 0.15.1b)"
