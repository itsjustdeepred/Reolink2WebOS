#!/bin/sh
# Serves dist/ over HTTP so the TV can fetch it, and prints the line to paste in the TV's telnet/SSH shell.
#   scripts/serve.sh [port]            serve from this machine
#   scripts/serve.sh [port] user@host  copy dist/ to that host and serve from there
#                                      (for a TV on a network this machine cannot be reached from)
set -e
cd "$(dirname "$0")/.."
PORT="${1:-8765}"
REMOTE="$2"
[ -f dist/app.ipk ] || { echo "run scripts/build.sh first"; exit 1; }
if [ -n "$REMOTE" ]; then
    rsync -a --delete dist/ "$REMOTE:reolink2webos-dist/"
    IP=$(ssh "$REMOTE" "hostname -I | cut -d' ' -f1")
    echo "On the TV (root shell):"
    echo "  curl -fsSL http://$IP:$PORT/install.sh | sh -s http://$IP:$PORT"
    echo "Serving for 1 hour from $REMOTE (Ctrl+C to stop)…"
    ssh -t "$REMOTE" "cd reolink2webos-dist && timeout 3600 python3 -m http.server $PORT"
else
    IP=$(hostname -I | cut -d' ' -f1)
    echo "On the TV (root shell):"
    echo "  curl -fsSL http://$IP:$PORT/install.sh | sh -s http://$IP:$PORT"
    cd dist && exec python3 -m http.server "$PORT"
fi
