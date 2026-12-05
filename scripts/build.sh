#!/bin/sh
# Builds dist/: the app package (.ipk), the bridge, the TV scripts and go2rtc for both ARM flavours.
set -e
cd "$(dirname "$0")/.."
GO2RTC_VERSION="${GO2RTC_VERSION:-v1.10.0}"
OUT=dist
rm -rf "$OUT/pkg" "$OUT/init.d" && mkdir -p "$OUT/pkg" cache

ares-package --no-minify -o "$OUT/pkg" app >/dev/null
mv "$OUT"/pkg/*.ipk "$OUT/app.ipk" && rmdir "$OUT/pkg"

cp bridge/bridge.js tv/run.sh tv/install.sh "$OUT/"
# Flat names only, so dist/ can also be served as the files of a GitHub release.
cp tv/init.d/reolink2webos "$OUT/reolink2webos.init"

for a in arm64 arm; do
    f="cache/go2rtc_${GO2RTC_VERSION}_linux_$a"
    [ -s "$f" ] || curl -fsSL -o "$f" "https://github.com/AlexxIT/go2rtc/releases/download/$GO2RTC_VERSION/go2rtc_linux_$a"
    cp "$f" "$OUT/go2rtc_linux_$a"
done
(cd "$OUT" && sha256sum app.ipk bridge.js go2rtc_linux_* > SHA256SUMS)
ls -la "$OUT"
