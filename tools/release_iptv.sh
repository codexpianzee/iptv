#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the SY IPTV MGU Store catalog in dist/release/: catalog.json, the app's source
# package (sy_iptv8@<ver>.tgz), and the service's tool kit (sy-iptv-d@<ver>.tgz).
# The Store reads catalog.json from the GitHub release tagged "catalog".
# Usage: MGU_STORE=<clone of mgu-store> sh tools/release_iptv.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
SVC=$here/native/sy-iptv-d
APP=$here/apps/sy_iptv
APP_VER=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$APP/app.json")
SVC_VER=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$SVC/component.json")
OUT=$here/dist/release
rm -rf "$OUT"
mkdir -p "$OUT"

echo "== sy_iptv8@$APP_VER (the app's source package) =="
# the app is a source package: the tree (prebuilt renderer + rhmiData) + the app's src
# the head unit builds it against the oap-sdk from a donor app already on the unit
TGZ="$OUT/sy_iptv8@$APP_VER.tgz"
tar -czf "$TGZ" -C "$APP" \
    --transform "s,^,sy_iptv8@$APP_VER/," \
    mgu-app.json \
    app.json \
    icon.png \
    src \
    "sy_iptv@0.1.0/icon.png" \
    "sy_iptv@0.1.0/package.json" \
    "sy_iptv@0.1.0/manifest.json" \
    "sy_iptv@0.1.0/permissions.json" \
    "sy_iptv@0.1.0/data" \
    "sy_iptv@0.1.0/rhmiData" \
    "sy_iptv@0.1.0/renderer"
echo "  -> $TGZ ($(wc -c < "$TGZ") bytes)"

echo "== sy-iptv-d@$SVC_VER (the service's tool kit) =="
# the service is a pre-built tool: the deploy tool copies the files and enables the systemd unit
node "$MGU_STORE/deploy/hu" artifact "$SVC" --out "$SVC/dist"
cp "$SVC/dist/sy-iptv-d@$SVC_VER.tgz" "$OUT/"
echo "  -> $OUT/sy-iptv-d@$SVC_VER.tgz ($(wc -c < "$OUT/sy-iptv-d@$SVC_VER.tgz") bytes)"

echo "== catalog.json =="
cat > "$OUT/catalog.json" <<EOF
{
  "schema": 2,
  "components": [
    {
      "id": "sy_iptv8",
      "kind": "app",
      "title": "SY IPTV",
      "description": "SY IPTV - iDrive 8 ekraninizda canli televizyon",
      "version": "$APP_VER",
      "artifact": {
        "name": "sy_iptv8@$APP_VER.tgz",
        "size": $(wc -c < "$TGZ"),
        "sha256": "$(sha "$TGZ")",
        "url": "https://github.com/smhcnyldz26-prog/iptv/releases/download/catalog/sy_iptv8@$APP_VER.tgz"
      },
      "requires": {
        "sy-iptv-d": "$SVC_VER",
        "mgu-render": "0.6.11",
        "mgu-deploy": "0.7.16"
      },
      "uninstallable": true,
      "mguHmi": ["ID8"],
      "build": "unit",
      "icon": "sy_iptv.png",
      "iconSha256": "$(sha "$OUT/sy_iptv.png" 2>/dev/null || echo '0')"
    },
    {
      "id": "sy-iptv-d",
      "kind": "tool",
      "title": "SY IPTV service (iDrive 8)",
      "description": "SY IPTV's service: fetches the live stream, demuxes to H.264 and MP2/AAC",
      "version": "$SVC_VER",
      "artifact": {
        "name": "sy-iptv-d@$SVC_VER.tgz",
        "size": $(wc -c < "$OUT/sy-iptv-d@$SVC_VER.tgz"),
        "sha256": "$(sha "$OUT/sy-iptv-d@$SVC_VER.tgz")",
        "url": "https://github.com/smhcnyldz26-prog/iptv/releases/download/catalog/sy-iptv-d@$SVC_VER.tgz"
      },
      "requires": { "mgu-deploy": "0.7.0" },
      "uninstallable": true,
      "mguHmi": ["ID8"]
    }
  ]
}
EOF

# the icon
cp "$APP/icon.png" "$OUT/sy_iptv.png"

sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$1" | cut -d' ' -f1; }

echo ""
echo "== dist/release/ =="
ls -la "$OUT"
echo ""
echo "release_iptv.sh: upload every file of dist/release/ to the GitHub release tagged 'catalog'"
