#!/bin/sh
# 在临时目录里依次用三种落盘策略启动服务端并压测。用法：sh scripts/bench.sh [请求数] [连接数]
# 端口取自 STRATADB_BENCH_PORT（默认 3650）。结束时只停止自己启动的进程并删除临时目录。
set -eu
BIN="$(dirname "$0")/../target/release/stratadb"
REQUESTS="${1:-200000}"
CLIENTS="${2:-50}"
PORT="${STRATADB_BENCH_PORT:-3650}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/stratadb-bench.XXXXXX")"
PID=""
cleanup() {
    if [ -n "$PID" ]; then kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; fi
    rm -rf "$TMP"
}
trap cleanup EXIT INT TERM
for SYNC in always everysec never; do
    echo "== sync = $SYNC =="
    "$BIN" server --port "$PORT" --admin-port off --dir "$TMP/$SYNC" --sync "$SYNC" 2>"$TMP/$SYNC.log" &
    PID=$!
    i=0
    until "$BIN" cli -p "$PORT" PING >/dev/null 2>&1; do
        i=$((i + 1))
        if [ "$i" -gt 100 ]; then echo "服务端没有启动：" >&2; cat "$TMP/$SYNC.log" >&2; exit 1; fi
        sleep 0.1
    done
    "$BIN" bench -p "$PORT" -n "$REQUESTS" -c "$CLIENTS" -t set,get,incr,mixed
    "$BIN" bench -p "$PORT" -n "$REQUESTS" -c "$CLIENTS" -t set,get -P 16
    kill "$PID"
    wait "$PID" 2>/dev/null || true
    PID=""
done
