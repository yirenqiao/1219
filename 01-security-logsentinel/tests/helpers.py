"""测试辅助：构造日志行、调用命令行并捕获输出。"""
import contextlib
import io

from logsentinel.cli import main
from logsentinel.parser import parse_line
from logsentinel.rules import match_rules


def line(target="/", ip="1.2.3.4", ts="01/Dec/2026:09:00:00 +0000", method="GET", status=200,
         ua="Mozilla/5.0", referer="-", size=10):
    return f'{ip} - - [{ts}] "{method} {target} HTTP/1.1" {status} {size} "{referer}" "{ua}"'


def entry(target="/", **kw):
    return parse_line(line(target, **kw), 1)


def rule_ids(target, **kw):
    e = entry(target, **kw)
    assert e is not None, f"unparsed: {target!r}"
    return {r.id for r, _ in match_rules(e)}


def run_cli(*args, stdin=None):
    """运行 main()，返回 (退出码, stdout, stderr)。argparse 的 SystemExit 也折算成退出码。"""
    out, err = io.StringIO(), io.StringIO()
    old_stdin = None
    if stdin is not None:
        import sys
        old_stdin = sys.stdin
        sys.stdin = io.TextIOWrapper(io.BufferedReader(io.BytesIO(stdin)), encoding="utf-8")
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = main([str(a) for a in args])
            except SystemExit as exc:
                code = exc.code
    finally:
        if old_stdin is not None:
            import sys
            sys.stdin = old_stdin
    return code, out.getvalue(), err.getvalue()
