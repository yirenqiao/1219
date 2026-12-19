"""命令行入口：python -m logsentinel {analyze,demo} ..."""
from __future__ import annotations

import argparse
import sys
from datetime import timedelta
from pathlib import Path

from .detectors import Config, analyze
from .parser import parse_lines
from .report import render_blocklist, render_html, render_json
from .samples import generate


def _print_summary(res) -> None:
    s = res.summary()
    print(f"请求 {s['total_requests']} 条 | 独立 IP {s['unique_ips']} | 告警 {s['alerts_total']} 条")
    print("告警类别:", ", ".join(f"{k}={v}" for k, v in s["alerts_by_category"].items()) or "无")
    print(f"\n{'IP':<18}{'等级':<10}{'风险分':<8}{'请求':<7}{'告警':<6}类别")
    for o in s["top_offenders"][:10]:
        print(f"{o['ip']:<18}{o['level']:<12}{o['risk']:<11}{o['requests']:<9}{o['alerts']:<8}"
              f"{','.join(o['categories'])}")


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="logsentinel", description="Web 访问日志入侵检测")
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze", help="分析 combined 格式访问日志（- 表示标准输入）")
    a.add_argument("logfile")
    d = sub.add_parser("demo", help="生成模拟攻击日志并分析")
    d.add_argument("--save-log", help="把模拟日志写入该文件")
    for sp in (a, d):
        sp.add_argument("--html", help="输出 HTML 报告路径")
        sp.add_argument("--json", help="输出 JSON 结果路径")
        sp.add_argument("--blocklist", help="输出 nginx deny 封禁建议路径")
        sp.add_argument("--brute-threshold", type=int, default=8)
        sp.add_argument("--scan-threshold", type=int, default=15)
        sp.add_argument("--flood-threshold", type=int, default=100)
        sp.add_argument("--flood-window", type=float, default=10, help="秒")
    args = p.parse_args(argv)

    if args.cmd == "demo":
        lines = generate()
        if args.save_log:
            Path(args.save_log).write_text("\n".join(lines) + "\n", encoding="utf-8")
    elif args.logfile == "-":
        lines = sys.stdin
    else:
        lines = Path(args.logfile).open(encoding="utf-8", errors="replace")

    cfg = Config(brute_threshold=args.brute_threshold, scan_threshold=args.scan_threshold,
                 flood_threshold=args.flood_threshold, flood_window=timedelta(seconds=args.flood_window))
    res = analyze(parse_lines(lines), cfg)
    _print_summary(res)
    if args.html:
        Path(args.html).write_text(render_html(res), encoding="utf-8")
    if args.json:
        Path(args.json).write_text(render_json(res), encoding="utf-8")
    if args.blocklist:
        Path(args.blocklist).write_text(render_blocklist(res), encoding="utf-8")
    # 存在高危来源时返回非零，便于接入 CI / 定时任务告警
    return 2 if any(i["level"] in ("high", "critical") for i in res.per_ip.values()) else 0


if __name__ == "__main__":
    sys.exit(main())
