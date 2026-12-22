#!/bin/sh
# 浏览器端到端测试入口：没有 node 或 Playwright 时干净地跳过
cd "$(dirname "$0")/.." || exit 1
if ! command -v node > /dev/null 2>&1; then
    echo "[e2e] SKIPPED: node is not installed"
    exit 0
fi
exec node tests/e2e.test.js ./lumen
