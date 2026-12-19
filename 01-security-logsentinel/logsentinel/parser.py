"""解析访问日志：combined / common / vhost_combined 文本格式，以及 JSON Lines（nginx / caddy 风格）。"""
from __future__ import annotations

import ipaddress
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Iterable, Iterator
from urllib.parse import unquote_plus

# 请求行 / Referer / UA 中允许出现转义引号（Apache 写作 \"，nginx 写作 \x22）
_QUOTED = r'[^"\\]*(?:\\.[^"\\]*)*'
_LINE = re.compile(
    r'(?P<prefix>[^\[\]]*?) \[(?P<ts>[^\]]+)\] '
    rf'"(?P<request>{_QUOTED})" (?P<status>\d{{3}}) (?P<size>\d+|-)'
    rf'(?: "(?P<referer>{_QUOTED})" "(?P<ua>{_QUOTED})")?'
)
# 兜底：服务器未对反斜杠做转义时（请求以 \ 结尾等），按最朴素的引号规则再试一次
_LINE_LOOSE = re.compile(
    r'(?P<prefix>[^\[\]]*?) \[(?P<ts>[^\]]+)\] '
    r'"(?P<request>[^"]*)" (?P<status>\d{3}) (?P<size>\d+|-)'
    r'(?: "(?P<referer>[^"]*)" "(?P<ua>[^"]*)")?'
)
_TS = re.compile(
    r'(\d{1,2})/([A-Za-z]{3})/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?(?: ?([+-])(\d{2}):?(\d{2}))?$')
_MONTHS = {m: i for i, m in enumerate(
    ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), 1)}
_METHOD = re.compile(r"[A-Za-z]{1,24}")
_HOSTNAME = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9._-]{0,252})")
_VHOST = re.compile(r"\S+:\d{1,5}")
_ABSOLUTE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*")
_LOG_ESCAPE = re.compile(r'((?:\\x[0-9a-fA-F]{2})+)|\\(["\\tnr])')
_PCT_U = re.compile(r"%u([0-9a-fA-F]{4})")
_JSON_HEX = re.compile(r"\\x([0-9a-fA-F]{2})")
_SIMPLE_ESC = {'"': '"', "\\": "\\", "t": "\t", "n": "\n", "r": "\r"}

MAX_LINE_BYTES = 1 << 20   # 超过 1 MiB 的行视为异常，直接跳过并计数

_IP_KEYS = ("remote_addr", "client_ip", "remote_ip", "clientip", "client", "ip", "remote_host", "src_ip")
_TIME_KEYS = ("time_iso8601", "time_local", "ts", "time", "timestamp", "@timestamp", "msec", "date")
_METHOD_KEYS = ("method", "request_method", "verb", "http_method")
_TARGET_KEYS = ("request_uri", "uri", "url", "path", "request_path")
_QUERY_KEYS = ("args", "query_string", "query")
_STATUS_KEYS = ("status", "status_code", "response_status", "code")
_SIZE_KEYS = ("body_bytes_sent", "bytes_sent", "size", "bytes", "response_size")
_UA_KEYS = ("http_user_agent", "user_agent", "useragent", "agent", "ua")
_REFERER_KEYS = ("http_referer", "referer", "referrer", "http_referrer")


@dataclass(slots=True)
class LogEntry:
    line_no: int
    ip: str
    time: datetime     # 始终带时区；日志里没写时区的按 UTC 处理
    method: str
    target: str        # 原始请求目标（路径 + 查询串）
    status: int
    size: int
    referer: str
    user_agent: str
    source: str = ""   # 来源文件名（多文件分析时用于定位）

    @property
    def path(self) -> str:
        target = self.target
        if not target.startswith("/"):      # 绝对 URI 形式（代理请求）去掉 scheme://host
            m = _ABSOLUTE.match(target)
            if m:
                target = target[m.end():] or "/"
        return target.partition("?")[0].partition("#")[0]

    @property
    def decoded(self) -> str:
        """递归 URL 解码后的请求目标，用于对抗多重编码绕过。"""
        return deep_decode(unescape_log(self.target))


@dataclass
class ParseStats:
    """读取与解析过程的统计，用于向用户说明有多少行没有被分析。"""
    lines: int = 0
    parsed: int = 0
    unparsed: int = 0
    oversized: int = 0
    blank: int = 0
    samples: list = field(default_factory=list)   # 前几条无法解析的位置 (来源, 行号)

    def note_unparsed(self, source: str, line_no: int) -> None:
        self.unparsed += 1
        if len(self.samples) < 3:
            self.samples.append((source, line_no))


def _unescape_match(m: re.Match) -> str:
    if m.group(1):
        return bytes.fromhex(m.group(1).replace("\\x", "")).decode("utf-8", "replace")
    return _SIMPLE_ESC[m.group(2)]


def unescape_log(value: str) -> str:
    """还原日志写入时的转义（\\xHH、\\"、\\\\），否则攻击者用一个引号就能让特征失配。"""
    if "\\" not in value:
        return value
    return _LOG_ESCAPE.sub(_unescape_match, value)


def deep_decode(value: str, max_rounds: int = 5) -> str:
    """多轮 URL 解码（含 IIS 风格的 %uXXXX），直到结果不再变化。"""
    for _ in range(max_rounds):
        decoded = unquote_plus(value)
        if "%u" in decoded or "%U" in decoded:
            decoded = _PCT_U.sub(lambda m: chr(int(m.group(1), 16)), decoded)
        if decoded == value:
            break
        value = decoded
    return value


@lru_cache(maxsize=65536)
def normalize_ip(raw: str) -> str | None:
    """规范化客户端地址；既不是 IP 也不是合法主机名时返回 None（该行视为无法解析）。

    IP 字段会被原样写进封禁列表，所以这里必须把任何带特殊字符的值挡在外面。
    """
    value = raw.strip()
    if value.startswith("["):                       # [2001:db8::1] 或 [2001:db8::1]:443
        value = value[1:].partition("]")[0]
    value = value.partition("%")[0]                 # 去掉 IPv6 zone id
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        host, sep, port = value.rpartition(":")     # 1.2.3.4:5678
        if sep and port.isdigit() and host.count(".") == 3:
            try:
                addr = ipaddress.ip_address(host)
            except ValueError:
                return None
        elif _HOSTNAME.fullmatch(value) and not value.replace(".", "").isdigit():
            return value.lower()                    # Apache HostnameLookups On 时是主机名
        else:
            return None
    if addr.version == 6 and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped                     # ::ffff:1.2.3.4 与 1.2.3.4 是同一来源
    return str(addr)


@lru_cache(maxsize=64)
def _tz(sign: str, hours: int, minutes: int) -> timezone:
    if hours > 23 or minutes > 59:
        raise ValueError("bad utc offset")
    delta = timedelta(hours=hours, minutes=minutes)
    return timezone(-delta if sign == "-" else delta)


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo is not None and value.utcoffset() is not None else value.replace(tzinfo=timezone.utc)


def _sane(value: datetime) -> datetime:
    """拒绝公元 1000 年以前、9000 年以后的时间：换算时区时会溢出，而且不可能是真实日志。"""
    if not 1000 <= value.year <= 9000:
        raise ValueError("year out of range")
    return value


def parse_iso(text: str) -> datetime:
    """解析 ISO 8601 时间；不带时区的按 UTC。失败抛 ValueError。"""
    text = text.strip()
    if text[-1:] in ("Z", "z"):
        text = text[:-1] + "+00:00"
    text = text.replace(",", ".")
    if len(text) > 10 and text[10] == " ":
        text = text[:10] + "T" + text[11:]
    m = re.search(r"([+-]\d{2})(\d{2})$", text)     # +0900 → +09:00（3.10 的 fromisoformat 不认）
    if m and "T" in text:
        text = text[:m.start()] + m.group(1) + ":" + m.group(2)
    m = re.search(r"\.(\d+)", text)                 # 小数秒统一成 6 位
    if m:
        text = text[:m.start()] + "." + (m.group(1) + "000000")[:6] + text[m.end():]
    return _sane(_aware(datetime.fromisoformat(text)))


@lru_cache(maxsize=4096)
def parse_timestamp(text: str) -> datetime | None:
    """访问日志时间戳：先按 CLF（01/Dec/2026:09:00:00 +0000），再按 ISO 8601。"""
    m = _TS.match(text)
    try:
        if m:
            day, mon, year, hh, mm, ss, sign, oh, om = m.groups()
            tz = _tz(sign, int(oh), int(om)) if sign else timezone.utc
            return _sane(datetime(int(year), _MONTHS[mon.lower()], int(day), int(hh), int(mm), int(ss), tzinfo=tz))
        return parse_iso(text)
    except (ValueError, KeyError, OverflowError):
        return None


def _epoch(value: float) -> datetime | None:
    try:
        if value != value or value <= 0:            # NaN / 非正数
            return None
        if value > 1e17:
            value /= 1e9                            # 纳秒
        elif value > 1e14:
            value /= 1e6                            # 微秒
        elif value > 1e11:
            value /= 1e3                            # 毫秒
        return _sane(datetime.fromtimestamp(value, timezone.utc))
    except (ValueError, OverflowError, OSError):
        return None


def _any_time(value) -> datetime | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return _epoch(float(value))
    if isinstance(value, str) and value:
        parsed = parse_timestamp(value.strip())
        if parsed is None:
            try:
                return _epoch(float(value))
            except ValueError:
                return None
        return parsed
    return None


def split_request(request: str) -> tuple[str, str]:
    """把请求行拆成 (方法, 目标)。目标里含空格时保留全部内容，避免载荷被截断。"""
    parts = request.split(" ")
    if len(parts) >= 2 and _METHOD.fullmatch(parts[0]):
        if len(parts) >= 3 and parts[-1][:5].upper() == "HTTP/":
            return parts[0], " ".join(parts[1:-1])
        return parts[0], " ".join(parts[1:])
    return "-", request   # 畸形请求行（常见于协议探测），保留原文供规则匹配


def _first(obj: dict, keys: tuple):
    for key in keys:
        value = obj.get(key)
        if value is not None and value != "":
            return value
    return None


def _text(value) -> str:
    if value is None or value == "":
        return "-"
    if isinstance(value, list):
        value = value[0] if value else "-"
    return value if isinstance(value, str) else str(value)


def _header(headers, name: str) -> str:
    if not isinstance(headers, dict):
        return "-"
    for key, value in headers.items():
        if isinstance(key, str) and key.lower() == name:
            return _text(value)
    return "-"


def _parse_json(line: str, line_no: int, source: str) -> LogEntry | None:
    try:
        try:
            obj = json.loads(line)
        except ValueError:
            if "\\x" not in line:
                return None
            # nginx 默认转义（非 escape=json）会写出 \xHH，这在 JSON 里不合法
            obj = json.loads(_JSON_HEX.sub(r"\\u00\1", line))
    except (ValueError, RecursionError):
        return None
    if not isinstance(obj, dict):
        return None
    try:
        request = obj.get("request")
        if isinstance(request, dict):               # caddy：请求信息在 request 对象里
            ip = _first(request, ("client_ip", "remote_ip", "remote_addr"))
            method, target = request.get("method"), request.get("uri")
            headers = request.get("headers")
            ua, referer = _header(headers, "user-agent"), _header(headers, "referer")
        else:
            ip = _first(obj, _IP_KEYS)
            ua, referer = _text(_first(obj, _UA_KEYS)), _text(_first(obj, _REFERER_KEYS))
            if isinstance(request, str) and request:
                method, target = split_request(request)
            else:
                method, target = _first(obj, _METHOD_KEYS), _first(obj, _TARGET_KEYS)
                query = _first(obj, _QUERY_KEYS)
                if isinstance(target, str) and isinstance(query, str) and query != "-" and "?" not in target:
                    target = f"{target}?{query}"
        when = None
        for key in _TIME_KEYS:
            if key in obj:
                when = _any_time(obj[key])
                if when is not None:
                    break
        status = _first(obj, _STATUS_KEYS)
        if not isinstance(ip, str) or when is None or not isinstance(target, str) or status is None:
            return None
        if isinstance(status, bool):
            return None
        ip = normalize_ip(ip)
        status = int(status)
        if ip is None or not 0 <= status <= 999:
            return None
        size = _first(obj, _SIZE_KEYS)
        try:
            size = max(0, int(float(size))) if size is not None else 0
        except (ValueError, TypeError, OverflowError):
            size = 0
        return LogEntry(line_no, ip, when, _text(method).upper() if isinstance(method, str) else "-",
                        target, status, size, referer, ua, source)
    except (ValueError, TypeError, OverflowError):
        return None


def _split_prefix(prefix: str) -> str | None:
    """`%h %l %u` 或 vhost_combined 的 `%v:%p %h %l %u`，返回客户端地址字段。"""
    tokens = prefix.split(" ")
    if len(tokens) < 3:
        return None
    if len(tokens) >= 4 and _VHOST.fullmatch(tokens[0]) and normalize_ip(tokens[0]) is None \
            and normalize_ip(tokens[1]) is not None:
        return tokens[1]
    return tokens[0]


def parse_line(line: str, line_no: int = 0, source: str = "") -> LogEntry | None:
    if line[:1] == "{" or line.lstrip()[:1] == "{":
        return _parse_json(line, line_no, source)
    for pattern in (_LINE, _LINE_LOOSE):
        m = pattern.match(line)
        if m:
            break
    else:
        return None
    raw_ip = _split_prefix(m["prefix"])
    ip = normalize_ip(raw_ip) if raw_ip else None
    ts = parse_timestamp(m["ts"])
    if ip is None or ts is None:
        return None
    method, target = split_request(m["request"])
    return LogEntry(
        line_no=line_no,
        ip=ip,
        time=ts,
        method=method,
        target=target,
        status=int(m["status"]),
        size=0 if m["size"] == "-" else int(m["size"]),
        referer=m["referer"] or "-",
        user_agent=m["ua"] or "-",
        source=source,
    )


def parse_lines(lines: Iterable[str], stats: ParseStats | None = None, source: str = "") -> Iterator[LogEntry]:
    for i, line in enumerate(lines, 1):
        line = line.rstrip("\r\n")
        if i == 1:
            line = line.lstrip("\ufeff")            # UTF-8 BOM
        if stats is not None:
            stats.lines += 1
        if not line.strip("\x00 \t"):
            if stats is not None:
                stats.blank += 1
            continue
        entry = parse_line(line, i, source)
        if entry:
            if stats is not None:
                stats.parsed += 1
            yield entry
        elif stats is not None:
            stats.note_unparsed(source, i)
