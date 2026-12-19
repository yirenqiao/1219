"""watch：像 tail -f 一样跟随增长中的日志文件，实时输出新告警。"""
from __future__ import annotations

import json
import os
import sys
import threading
from typing import Iterator

from .detectors import Alert, Engine
from .i18n import label, t
from .inputs import InputError, _os_error
from .parser import MAX_LINE_BYTES, parse_line
from .rules import SEVERITIES

_ANSI = {"critical": "\x1b[1;31m", "high": "\x1b[31m", "medium": "\x1b[33m", "low": "\x1b[36m"}


def follow(path: str, interval: float = 1.0, from_start: bool = False,
           stop: threading.Event | None = None) -> Iterator[bytes]:
    """持续产出文件里新写入的完整行。

    处理三种轮转方式：文件被截断（copytruncate）时回到开头；文件被改名后重建（inode 变化）时
    切到新文件；文件暂时不存在时等待它重新出现。没有换行符的半行会等写完再产出。
    """
    stop = stop or threading.Event()
    try:
        fh = open(path, "rb")
        if not from_start:
            fh.seek(0, os.SEEK_END)
    except OSError as exc:
        raise _os_error(path, exc) from None
    # 文件在这里就已打开并定位；之后写入的内容一行都不会漏（生成器本身是惰性的）
    return _follow(fh, path, interval, stop)


def _follow(fh, path: str, interval: float, stop: threading.Event) -> Iterator[bytes]:
    try:
        ident = _ident(fh)
        pending = b""
        dropping = False       # 正在丢弃一条超长行的剩余部分
        while not stop.is_set():
            chunk = fh.readline(MAX_LINE_BYTES)
            if chunk:
                complete = chunk[-1:] == b"\n"
                if dropping:
                    dropping = not complete
                    continue
                pending += chunk
                if complete:
                    line, pending = pending, b""
                    yield line
                elif len(pending) >= MAX_LINE_BYTES:
                    pending, dropping = b"", True
                continue
            # 读到末尾：检查是否发生了轮转或截断
            try:
                st = os.stat(path)
            except OSError:
                st = None
            if st is not None and (st.st_dev, st.st_ino) != ident:
                try:
                    fresh = open(path, "rb")
                except OSError:
                    fresh = None
                if fresh is not None:
                    if pending and not dropping:
                        yield pending          # 旧文件最后一行没有换行符，也别丢
                    fh.close()
                    fh, ident, pending, dropping = fresh, _ident(fresh), b"", False
                    continue
            elif st is not None and st.st_size < fh.tell():
                fh.seek(0)
                pending, dropping = b"", False
                continue
            if stop.wait(interval):
                break
    finally:
        fh.close()


def _ident(fh) -> tuple:
    st = os.fstat(fh.fileno())
    return st.st_dev, st.st_ino


def follow_stdin() -> Iterator[bytes]:
    readline = sys.stdin.buffer.readline
    while True:
        line = readline(MAX_LINE_BYTES)
        if not line:
            return
        if line[-1:] != b"\n" and len(line) >= MAX_LINE_BYTES:
            while True:
                rest = readline(MAX_LINE_BYTES)
                if not rest or rest[-1:] == b"\n":
                    break
            continue
        yield line


def format_alert(alert: Alert, color: bool = False) -> str:
    level = label("sev", alert.severity)
    tag = f"{_ANSI.get(alert.severity, '')}[{level}]\x1b[0m" if color else f"[{level}]"
    return (f"{alert.time.strftime('%Y-%m-%d %H:%M:%S%z')} {tag} {alert.rule_id} {alert.name} | "
            f"{alert.ip} | {alert.evidence}")


def run_watch(path: str, engine: Engine, *, interval: float = 1.0, from_start: bool = False,
              min_severity: str = "low", output_format: str = "text", out=None, err=None,
              stop: threading.Event | None = None) -> dict:
    """跟随日志并输出告警，直到 stop 被置位、收到 Ctrl-C，或标准输入结束。返回处理统计。"""
    out = out or sys.stdout
    err = err or sys.stderr
    keep = set(SEVERITIES[SEVERITIES.index(min_severity):])
    color = output_format == "text" and getattr(out, "isatty", lambda: False)() and not os.environ.get("NO_COLOR")
    stats = {"lines": 0, "unparsed": 0, "alerts": 0}
    lines = follow_stdin() if path == "-" else follow(path, interval, from_start, stop)
    print(t("watch.start", path=t("input.stdin") if path == "-" else path), file=err, flush=True)
    try:
        for raw in lines:
            text = raw.decode("utf-8", "replace").rstrip("\r\n").lstrip("\x00\ufeff")
            if not text.strip():
                continue
            stats["lines"] += 1
            entry = parse_line(text, stats["lines"], "" if path == "-" else path)
            if entry is None:
                stats["unparsed"] += 1
                continue
            for alert in engine.feed(entry):
                if alert.severity not in keep:
                    continue
                stats["alerts"] += 1
                if output_format == "json":
                    print(json.dumps(alert.to_dict(), ensure_ascii=False), file=out, flush=True)
                else:
                    print(format_alert(alert, color), file=out, flush=True)
            if stats["lines"] % 50_000 == 0:
                engine.compact()
    except KeyboardInterrupt:
        pass
    except BrokenPipeError:
        raise
    except OSError as exc:
        raise InputError(t("err.read", path=path, reason=exc.strerror or str(exc))) from None
    finally:
        lines.close()
    print(t("watch.stopped", lines=stats["lines"], unparsed=stats["unparsed"], alerts=stats["alerts"]),
          file=err, flush=True)
    return stats
