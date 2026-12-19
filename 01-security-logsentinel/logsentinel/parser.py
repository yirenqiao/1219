"""解析 Nginx/Apache combined 格式访问日志。"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import Iterable, Iterator
from urllib.parse import unquote_plus, urlsplit

_LINE = re.compile(
    r'(?P<ip>\S+) \S+ (?P<user>\S+) \[(?P<ts>[^\]]+)\] '
    r'"(?P<request>[^"]*)" (?P<status>\d{3}) (?P<size>\d+|-)'
    r'(?: "(?P<referer>[^"]*)" "(?P<ua>[^"]*)")?'
)
_TS_FORMAT = "%d/%b/%Y:%H:%M:%S %z"


@dataclass(frozen=True)
class LogEntry:
    line_no: int
    ip: str
    time: datetime
    method: str
    target: str        # 原始请求目标（路径 + 查询串）
    status: int
    size: int
    referer: str
    user_agent: str

    @property
    def path(self) -> str:
        return urlsplit(self.target).path

    @property
    def decoded(self) -> str:
        """递归 URL 解码后的请求目标，用于对抗多重编码绕过。"""
        return deep_decode(self.target)


def deep_decode(value: str, max_rounds: int = 3) -> str:
    for _ in range(max_rounds):
        decoded = unquote_plus(value)
        if decoded == value:
            break
        value = decoded
    return value


def parse_line(line: str, line_no: int = 0) -> LogEntry | None:
    m = _LINE.match(line)
    if not m:
        return None
    try:
        ts = datetime.strptime(m["ts"], _TS_FORMAT)
    except ValueError:
        return None
    parts = m["request"].split(" ")
    if len(parts) >= 2:
        method, target = parts[0], parts[1]
    else:  # 畸形请求行（常见于协议探测），保留原文供规则匹配
        method, target = "-", m["request"]
    return LogEntry(
        line_no=line_no,
        ip=m["ip"],
        time=ts,
        method=method,
        target=target,
        status=int(m["status"]),
        size=0 if m["size"] == "-" else int(m["size"]),
        referer=m["referer"] or "-",
        user_agent=m["ua"] or "-",
    )


def parse_lines(lines: Iterable[str]) -> Iterator[LogEntry]:
    for i, line in enumerate(lines, 1):
        entry = parse_line(line.rstrip("\n"), i)
        if entry:
            yield entry
