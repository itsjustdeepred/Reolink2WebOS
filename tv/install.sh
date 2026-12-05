#!/bin/sh
# Reolink2WebOS installer, run on the TV as root (telnet or SSH):
#   curl -fsSL http://<pc>:8765/install.sh | sh -s http://<pc>:8765
# or straight from the latest GitHub release:
#   curl -fsSL https://github.com/itsjustdeepred/Reolink2WebOS/releases/latest/download/install.sh \
#     | sh -s https://github.com/itsjustdeepred/Reolink2WebOS/releases/latest/download
# Downloads the bridge, go2rtc and the app from that address, installs them and starts the service.
# Running it again updates everything and keeps the saved NVR connection (config.json).
set -e
BASE="${1:?usage: install.sh <base url>}"
D=/home/root/reolink2webos
APP_ID=io.github.itsjustdeepred.reolink2webos

get() {
    if command -v curl >/dev/null 2>&1; then curl -fsSL "$BASE/$1" -o "$2"
    else wget -q -O "$2" "$BASE/$1"; fi
}

case "$(uname -m)" in
    aarch64|arm64) ARCH=arm64 ;;
    armv7*|armv8l|arm*) ARCH=arm ;;
    *) echo "unsupported CPU: $(uname -m)"; exit 1 ;;
esac
echo "CPU: $(uname -m) -> go2rtc_linux_$ARCH"

mkdir -p "$D"
[ -x "$D/run.sh" ] && "$D/run.sh" stop || true

for f in bridge.js run.sh; do get "$f" "$D/$f.new"; mv "$D/$f.new" "$D/$f"; done
get "go2rtc_linux_$ARCH" "$D/go2rtc.new"; chmod 755 "$D/go2rtc.new"; mv "$D/go2rtc.new" "$D/go2rtc"
chmod 755 "$D/run.sh"
chmod 700 "$D"
"$D/go2rtc" -version || { echo "go2rtc does not run on this TV"; exit 1; }

mkdir -p /var/lib/webosbrew/init.d
get reolink2webos.init /var/lib/webosbrew/init.d/reolink2webos
chmod 755 /var/lib/webosbrew/init.d/reolink2webos

get app.ipk /tmp/reolink2webos.ipk
echo "Installing the app…"
# The install is asynchronous and sends ~30 status messages: read them all until "installed" or an error.
luna-send -n 60 -w 90000 -f 'luna://com.webos.appInstallService/dev/install' \
    "{\"id\":\"com.ares.defaultName\",\"ipkUrl\":\"/tmp/reolink2webos.ipk\",\"subscribe\":true}" \
    | grep -E '"(state|errorText|errorCode)"' | grep -m1 -E '"installed"|error|fail' || true
rm -f /tmp/reolink2webos.ipk
if ls -d /media/developer/apps/usr/palm/applications/$APP_ID >/dev/null 2>&1; then echo "App installed."; else echo "WARNING: app folder not found, check the output above."; fi

"$D/run.sh" start
sleep 3
if command -v curl >/dev/null 2>&1; then curl -s http://127.0.0.1:8130/api/health; echo; fi
echo "Done. Log: /tmp/reolink2webos.log"
