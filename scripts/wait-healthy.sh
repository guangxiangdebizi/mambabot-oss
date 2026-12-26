#!/bin/bash
# Waits until the site that was just started answers. Used by deploy.sh and rollback.sh.
#
#   bash scripts/wait-healthy.sh <port> <public url or ''> <server log> [seconds, default 120]
#
# The server reads its conversations before it listens. That took 28 s with other jobs on the
# machine (2026-12-26); 20 s were allowed, and a good release was rolled back. A server that cannot
# run does not need the whole time: serve.sh writes a line to the log whenever it ends.
set -uo pipefail
PORT=$1
URL=$2
LOG=$3
LIMIT=${4:-120}
ends() { grep -c 'server exited with code' "$LOG" 2>/dev/null; }
before=$(ends)
while [ "$SECONDS" -lt "$LIMIT" ]; do
  sleep 1
  curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 \
    && { [ -z "$URL" ] || curl -fsS -m 5 -o /dev/null "$URL/app.js"; } && exit 0
  [ "$(ends)" = "$before" ] || { echo "服务启动后又退出了，见 $LOG" >&2; exit 1; }
done
echo "等了 $LIMIT 秒，服务仍没有应答" >&2
exit 1
