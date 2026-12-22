#!/bin/sh
# 基准测试：每个程序跑 3 次取最快的一次，并与同一台机器上的 python3 对比
cd "$(dirname "$0")/.." || exit 1
BIN=${1:-./lumen}

best_ms() { # best_ms <命令...>：输出 3 次运行中最短的毫秒数
    best=""
    for _ in 1 2 3; do
        t0=$(date +%s%N)
        "$@" > /dev/null 2>&1 || { echo "ERR"; return; }
        t1=$(date +%s%N)
        ms=$(( (t1 - t0) / 1000000 ))
        if [ -z "$best" ] || [ "$ms" -lt "$best" ]; then best=$ms; fi
    done
    echo "$best"
}

have_py=0
command -v python3 > /dev/null 2>&1 && have_py=1
printf '%-10s %12s %12s %10s\n' "benchmark" "lumen (ms)" "python3 (ms)" "ratio"
for name in fib loops strings maps; do
    # 先确认两边输出一致，保证比较的是同一件事
    lo=$("$BIN" run "bench/$name.lm" 2>&1)
    l=$(best_ms "$BIN" run "bench/$name.lm")
    if [ $have_py = 1 ]; then
        po=$(python3 "bench/$name.py" 2>&1)
        [ "$lo" = "$po" ] || echo "warning: outputs differ for $name: [$lo] vs [$po]"
        p=$(best_ms python3 "bench/$name.py")
        ratio=$(awk -v l="$l" -v p="$p" 'BEGIN { if (l > 0 && p != "ERR") printf "%.2fx", p / l; else print "-" }')
        printf '%-10s %12s %12s %10s\n' "$name" "$l" "$p" "$ratio"
    else
        printf '%-10s %12s %12s %10s\n' "$name" "$l" "n/a" "-"
    fi
done
[ $have_py = 1 ] && python3 --version
echo "ratio = python 用时 / lumen 用时（大于 1 表示 lumen 更快）"
