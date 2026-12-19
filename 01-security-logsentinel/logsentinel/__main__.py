"""命令行入口：python -m logsentinel {analyze,demo} ..."""
from __future__ import annotations

import argparse
import sys
from datetime import timedelta
from pathlib import Path

from . import i18n
from .detectors import Config, analyze
from .i18n import t
from .parser import parse_lines
from .report import render_blocklist, render_html, render_json
from .samples import generate


def _print_summary(res) -> None:
    s = res.summary()
    print(t("cli.summary", requests=s["total_requests"], ips=s["unique_ips"], alerts=s["alerts_total"]))
    print(t("cli.categories") + ":",
          ", ".join(f"{k}={v}" for k, v in s["alerts_by_category"].items()) or t("cli.none"))
    print(f"\n{'IP':<18}{t('col.level'):<10}{t('col.risk'):<8}{t('col.requests'):<9}{t('col.alerts'):<8}"
          f"{t('col.category')}")
    for o in s["top_offenders"][:10]:
        print(f"{o['ip']:<18}{o['level']:<12}{o['risk']:<11}{o['requests']:<9}{o['alerts']:<8}"
              f"{','.join(o['categories'])}")


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    # 先确定语言，再构建解析器，这样 --help 也使用所选语言
    i18n.set_lang(i18n.detect(argv, "LOGSENTINEL_LANG"))
    p = argparse.ArgumentParser(prog="logsentinel", description=t("cli.desc"))
    p.add_argument("--lang", choices=i18n.LANGS, help=t("cli.lang"))
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze", help=t("cli.analyze"))
    a.add_argument("logfile")
    d = sub.add_parser("demo", help=t("cli.demo"))
    d.add_argument("--save-log", help=t("cli.save_log"))
    for sp in (a, d):
        sp.add_argument("--lang", choices=i18n.LANGS, default=argparse.SUPPRESS, help=t("cli.lang"))
        sp.add_argument("--html", help=t("cli.html"))
        sp.add_argument("--json", help=t("cli.json"))
        sp.add_argument("--blocklist", help=t("cli.blocklist"))
        sp.add_argument("--brute-threshold", type=int, default=8)
        sp.add_argument("--scan-threshold", type=int, default=15)
        sp.add_argument("--flood-threshold", type=int, default=100)
        sp.add_argument("--flood-window", type=float, default=10, help=t("cli.seconds"))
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
