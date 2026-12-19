"""命令行：logsentinel {analyze,demo,watch,rules} ..."""
from __future__ import annotations

import argparse
import signal
import sys
import unicodedata
from datetime import timedelta

from . import __version__, i18n
from .detectors import Config, Engine, parse_networks
from .i18n import label, t
from .inputs import InputError, check_sources, display_name, iter_entries, write_text
from .parser import ParseStats, parse_iso, parse_line
from .report import filter_alerts, input_line, render_blocklist, render_csv, render_html, render_json
from .rules import SEVERITIES, RuleError, default_ruleset, load_rules_file
from .samples import generate
from .watch import run_watch

EXIT_OK = 0
EXIT_THREAT = 2       # 存在 high/critical 来源
EXIT_INPUT = 3        # 输入/输出错误：文件不存在、不可读、压缩包损坏、没有任何可解析的行、写不了输出
EXIT_RULES = 4        # 规则文件有问题
EXIT_USAGE = 64       # 命令行用法错误（与 2 区分开，避免被当成“发现威胁”）
EXIT_INTERRUPT = 130


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(EXIT_USAGE, t("cli.error", prog=self.prog, message=message) + "\n")


def _width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


def _pad(text, width: int) -> str:
    text = str(text)
    return text + " " * max(1, width - _width(text))


def _table(headers: list[str], rows: list[list]) -> str:
    widths = [max(_width(str(c)) for c in col) + 2 for col in zip(headers, *rows)]
    return "\n".join("".join(_pad(c, w) for c, w in zip(row, widths)).rstrip() for row in [headers, *rows])


def _positive_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        value = 0
    if value < 1:
        raise argparse.ArgumentTypeError(t("err.positive_int", value=text))
    return value


def _positive_float(text: str) -> float:
    try:
        value = float(text)
    except ValueError:
        value = 0.0
    if not 0 < value < 1e9:
        raise argparse.ArgumentTypeError(t("err.positive_number", value=text))
    return value


def _timestamp(text: str):
    try:
        return parse_iso(text)
    except (ValueError, IndexError, OverflowError):
        raise argparse.ArgumentTypeError(t("err.timestamp", value=text)) from None


def _network(text: str):
    try:
        return parse_networks([text])[0]
    except ValueError:
        raise argparse.ArgumentTypeError(t("err.network", value=text)) from None


def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="logsentinel", description=t("cli.desc"), epilog=t("cli.epilog"))
    p.add_argument("--lang", choices=i18n.LANGS, help=t("cli.lang"))
    p.add_argument("-V", "--version", action="version", version=f"logsentinel {__version__}",
                   help=t("cli.version"))
    sub = p.add_subparsers(dest="cmd", required=True, parser_class=_Parser, title=t("cli.commands"))
    a = sub.add_parser("analyze", help=t("cli.analyze"), description=t("cli.analyze"))
    a.add_argument("logfiles", nargs="+", metavar="LOGFILE", help=t("cli.logfiles"))
    d = sub.add_parser("demo", help=t("cli.demo"), description=t("cli.demo"))
    d.add_argument("--save-log", metavar="FILE", help=t("cli.save_log"))
    w = sub.add_parser("watch", help=t("cli.watch"), description=t("cli.watch"))
    w.add_argument("logfile", metavar="LOGFILE", help=t("cli.watch_file"))
    w.add_argument("--interval", type=_positive_float, default=1.0, metavar="SEC", help=t("cli.interval"))
    w.add_argument("--from-start", action="store_true", help=t("cli.from_start"))
    w.add_argument("--output-format", choices=("text", "json"), default="text", help=t("cli.output_format"))
    r = sub.add_parser("rules", help=t("cli.rules"), description=t("cli.rules"))

    for sp in (a, d, w, r):
        sp.add_argument("--lang", choices=i18n.LANGS, default=argparse.SUPPRESS, help=t("cli.lang"))
        sp.add_argument("--rules-file", metavar="FILE", help=t("cli.rules_file"))
    for sp in (a, d, w):
        sp.add_argument("--min-severity", choices=SEVERITIES, default="low", help=t("cli.min_severity"))
        sp.add_argument("--allow-ip", action="append", type=_network, default=[], metavar="IP/CIDR",
                        help=t("cli.allow_ip"))
        g = sp.add_argument_group(t("cli.group_thresholds"))
        g.add_argument("--brute-threshold", type=_positive_int, default=8, metavar="N", help=t("cli.brute_threshold"))
        g.add_argument("--brute-window", type=_positive_float, default=300, metavar="SEC", help=t("cli.brute_window"))
        g.add_argument("--scan-threshold", type=_positive_int, default=15, metavar="N", help=t("cli.scan_threshold"))
        g.add_argument("--scan-window", type=_positive_float, default=120, metavar="SEC", help=t("cli.scan_window"))
        g.add_argument("--flood-threshold", type=_positive_int, default=100, metavar="N", help=t("cli.flood_threshold"))
        g.add_argument("--flood-window", type=_positive_float, default=10, metavar="SEC", help=t("cli.flood_window"))
    for sp in (a, d):
        sp.add_argument("--since", type=_timestamp, metavar="TIME", help=t("cli.since"))
        sp.add_argument("--until", type=_timestamp, metavar="TIME", help=t("cli.until"))
        sp.add_argument("-q", "--quiet", action="store_true", help=t("cli.quiet"))
        g = sp.add_argument_group(t("cli.group_output"))
        g.add_argument("--html", metavar="FILE", help=t("cli.html"))
        g.add_argument("--json", metavar="FILE", help=t("cli.json"))
        g.add_argument("--csv", metavar="FILE", help=t("cli.csv"))
        g.add_argument("--blocklist", metavar="FILE", help=t("cli.blocklist"))
        g.add_argument("--blocklist-format", choices=("nginx", "plain"), default="nginx",
                       help=t("cli.blocklist_format"))
        g.add_argument("--blocklist-level", choices=("medium", "high", "critical"), default="high",
                       help=t("cli.blocklist_level"))
    return p


def _config(args) -> Config:
    return Config(
        brute_threshold=args.brute_threshold, brute_window=timedelta(seconds=args.brute_window),
        scan_threshold=args.scan_threshold, scan_window=timedelta(seconds=args.scan_window),
        flood_threshold=args.flood_threshold, flood_window=timedelta(seconds=args.flood_window),
        allow=tuple(args.allow_ip), since=getattr(args, "since", None), until=getattr(args, "until", None))


def _print_summary(res, stats: ParseStats, min_severity: str) -> None:
    s = res.summary()
    print(input_line(res))
    if stats.samples:
        print(t("cli.unparsed_examples",
                where=", ".join(f"{src}:{no}" if src else str(no) for src, no in stats.samples)))
    print(t("cli.summary", requests=s["total_requests"], ips=s["unique_ips"], alerts=s["alerts_total"]))
    if s["time_range"][0]:
        print(f'{t("report.range")}: {s["time_range"][0]} — {s["time_range"][1]}')
    print(t("cli.categories") + ":",
          ", ".join(f'{label("cat", k)}={v}' for k, v in s["alerts_by_category"].items()) or t("cli.none"))
    print(t("cli.severities") + ":",
          ", ".join(f'{label("sev", k)}={v}' for k, v in s["alerts_by_severity"].items()) or t("cli.none"))
    if min_severity != "low":
        hidden = len(res.alerts) - len(filter_alerts(res, min_severity))
        print(t("cli.hidden", n=hidden, level=label("sev", min_severity)))
    if s["alerts_total"] > s["alerts_stored"]:
        print(t("report.alerts_capped", stored=s["alerts_stored"], total=s["alerts_total"]))
    if s["top_offenders"]:
        print()
        print(_table(
            [t("col.ip"), t("col.level"), t("col.risk"), t("col.requests"), t("col.alerts"), t("col.categories")],
            [[o["ip"], label("sev", o["level"]), o["risk"], o["requests"], o["alerts"],
              ", ".join(label("cat", c) for c in o["categories"])] for o in s["top_offenders"][:10]]))
        print()
        print(t("cli.high_risk", n=s["high_risk_ips"]))


def _demo_entries(lines: list[str], stats: ParseStats):
    for i, line in enumerate(lines, 1):
        stats.lines += 1
        entry = parse_line(line, i, "demo")
        if entry is None:
            stats.note_unparsed("demo", i)
        else:
            stats.parsed += 1
            yield entry


def _cmd_rules(ruleset) -> int:
    rows = ruleset.catalog()
    print(_table(
        [t("col.rule"), t("col.kind"), t("col.category"), t("col.severity"), t("col.field"), t("col.name")],
        [[r["id"], t("kind." + r["kind"]), label("cat", r["category"]), label("sev", r["severity"]), r["field"],
          r["name"] + (f' ({t("rules.custom")})' if r["custom"] else "")] for r in rows]))
    print()
    print(t("rules.count", total=len(rows), signature=sum(r["kind"] == "signature" for r in rows),
            behavior=sum(r["kind"] == "behavior" for r in rows), custom=sum(r["custom"] for r in rows)))
    if ruleset.disabled:
        print(t("rules.disabled", ids=", ".join(sorted(ruleset.disabled))))
    return EXIT_OK


def _cmd_watch(args, ruleset) -> int:
    if args.logfile != "-":
        check_sources([args.logfile])
        with open(args.logfile, "rb") as probe:
            if probe.read(6).startswith((b"\x1f\x8b", b"BZh", b"\xfd7zXZ\x00")):
                raise InputError(t("err.watch_compressed", path=args.logfile))
    engine = Engine(_config(args), ruleset, store_alerts=False)
    run_watch(args.logfile, engine, interval=args.interval, from_start=args.from_start,
              min_severity=args.min_severity, output_format=args.output_format)
    return EXIT_OK


def _cmd_analyze(args, ruleset) -> int:
    stats = ParseStats()
    if args.since and args.until and args.since > args.until:
        raise InputError(t("err.range"))
    if args.cmd == "demo":
        lines = generate()
        if args.save_log:
            write_text(args.save_log, "\n".join(lines) + "\n")
        entries = _demo_entries(lines, stats)
    else:
        if args.logfiles.count("-") > 1:
            raise InputError(t("err.stdin_twice"))
        check_sources(args.logfiles)
        entries = iter_entries(args.logfiles, stats)
    engine = Engine(_config(args), ruleset)
    feed = engine.feed
    for entry in entries:
        feed(entry)
    res = engine.finish()
    res.parse = {"sources": 1 if args.cmd == "demo" else len(args.logfiles), "lines": stats.lines,
                 "parsed": stats.parsed, "unparsed": stats.unparsed, "oversized": stats.oversized,
                 "blank": stats.blank}
    if not args.quiet:
        _print_summary(res, stats, args.min_severity)
    if args.html:
        write_text(args.html, render_html(res, args.min_severity))
    if args.json:
        write_text(args.json, render_json(res, args.min_severity))
    if args.csv:
        write_text(args.csv, render_csv(res, args.min_severity), "utf-8-sig")   # BOM：Excel 才能正确识别中日文
    if args.blocklist:
        write_text(args.blocklist, render_blocklist(res, args.blocklist_level, args.blocklist_format))
    if stats.parsed == 0 and stats.unparsed + stats.oversized > 0:
        # 一行都没解析出来多半是格式不对；此时返回 0 会被误读成“没有威胁”
        print(t("err.nothing_parsed"), file=sys.stderr)
        return EXIT_INPUT
    if stats.unparsed and stats.unparsed * 2 > stats.lines - stats.blank:
        print(t("warn.mostly_unparsed", unparsed=stats.unparsed, lines=stats.lines - stats.blank), file=sys.stderr)
    # 存在高危来源时返回非零，便于接入 CI / 定时任务告警
    return EXIT_THREAT if res.high_risk_ips() else EXIT_OK


def _sigterm(signum, frame):
    raise KeyboardInterrupt


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    # 先确定语言，再构建解析器，这样 --help 与参数错误也使用所选语言
    i18n.set_lang(i18n.detect(argv, "LOGSENTINEL_LANG"))
    i18n.install_argparse()
    for stream in (sys.stdout, sys.stderr):      # 终端编码不支持中日文时用替代字符，而不是崩溃
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError, OSError):
            pass
    args = build_parser().parse_args(argv)
    try:
        signal.signal(signal.SIGTERM, _sigterm)
    except (ValueError, OSError, AttributeError):
        pass                                     # 非主线程（被当作库调用）时无法注册信号
    try:
        ruleset = load_rules_file(args.rules_file) if args.rules_file else default_ruleset()
        if args.cmd == "rules":
            return _cmd_rules(ruleset)
        if args.cmd == "watch":
            return _cmd_watch(args, ruleset)
        return _cmd_analyze(args, ruleset)
    except RuleError as exc:
        print(t("cli.error", prog="logsentinel", message=str(exc)), file=sys.stderr)
        return EXIT_RULES
    except InputError as exc:
        print(t("cli.error", prog="logsentinel", message=str(exc)), file=sys.stderr)
        return EXIT_INPUT
    except BrokenPipeError:
        try:                                     # 下游（如 | head）提前关闭管道：安静退出
            sys.stdout = open(__import__("os").devnull, "w")
        except OSError:
            pass
        return EXIT_OK
    except KeyboardInterrupt:
        print(t("cli.interrupted"), file=sys.stderr)
        return EXIT_INTERRUPT
