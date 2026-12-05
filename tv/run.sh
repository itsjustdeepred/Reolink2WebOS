#!/bin/sh
# Reolink2WebOS: keeps the bridge running (the bridge itself keeps go2rtc running).
#   run.sh start | stop | restart | status
D=$(cd "$(dirname "$0")" && pwd)
LOG=/tmp/reolink2webos.log
PIDFILE=/tmp/reolink2webos.pid

find_node() {
    for n in "$(command -v node 2>/dev/null)" /usr/bin/node /usr/local/bin/node /usr/lib/nodejs/bin/node; do
        [ -n "$n" ] && [ -x "$n" ] && { echo "$n"; return 0; }
    done
    find /usr -maxdepth 4 -name node -type f 2>/dev/null | head -n 1
}

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "$1" in
    start)
        running && { echo "already running"; exit 0; }
        nohup "$0" loop >/dev/null 2>&1 &
        echo $! > "$PIDFILE"
        echo "started"
        ;;
    stop)
        if running; then kill "$(cat "$PIDFILE")" 2>/dev/null; fi
        rm -f "$PIDFILE"
        pkill -TERM -f "$D/bridge.js" 2>/dev/null
        sleep 2
        pkill -KILL -f "$D/go2rtc" 2>/dev/null
        echo "stopped"
        ;;
    restart)
        "$0" stop; "$0" start
        ;;
    status)
        running && echo "running (pid $(cat "$PIDFILE"))" || echo "not running"
        ;;
    loop)
        NODE=$(find_node)
        if [ -z "$NODE" ]; then echo "$(date) node not found" >> "$LOG"; exit 1; fi
        while true; do
            # A go2rtc left over from a crashed bridge would hold the port.
            pkill -KILL -f "$D/go2rtc" 2>/dev/null
            if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 1000000 ]; then
                tail -c 300000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
            fi
            R2W_DIR="$D" "$NODE" "$D/bridge.js" >> "$LOG" 2>&1
            echo "$(date) bridge exited ($?), restarting in 5 s" >> "$LOG"
            sleep 5
        done
        ;;
    *)
        echo "usage: $0 start|stop|restart|status"; exit 2
        ;;
esac
