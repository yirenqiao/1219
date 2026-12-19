"""Webhook 投递：目标校验（防 SSRF）、固定解析结果后连接、失败重试、逐次记录。"""
from __future__ import annotations

import http.client
import ipaddress
import json
import socket
import ssl
import time
from urllib.parse import urlsplit

from . import db as dbm
from .errors import AppError

TIMEOUT = 10
MAX_URL = 2000


def _blocked(ip: ipaddress._BaseAddress) -> bool:
    """非公网地址一律视为内部地址：回环、私网、链路本地、运营商级 NAT、组播、保留地址等。"""
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return (not ip.is_global) or ip.is_multicast or ip.is_loopback or ip.is_link_local or ip.is_private \
        or ip.is_reserved or ip.is_unspecified


def parse_url(url):
    """语法层面的校验：只允许 http / https，不允许内嵌账号口令。返回 (scheme, host, port, path)。"""
    if not isinstance(url, str) or not url.strip() or len(url) > MAX_URL or any(ord(c) < 33 for c in url.strip()):
        raise AppError("webhook_invalid_url")
    try:
        u = urlsplit(url.strip())
        port = u.port
    except ValueError:
        raise AppError("webhook_invalid_url") from None
    if u.scheme not in ("http", "https") or not u.hostname or u.username is not None or u.password is not None:
        raise AppError("webhook_invalid_url")
    path = (u.path or "/") + ("?" + u.query if u.query else "")
    return u.scheme, u.hostname, port or (443 if u.scheme == "https" else 80), path


def resolve_target(url: str, allow_private: bool, resolver=socket.getaddrinfo):
    """解析主机名并检查每一个解析结果；返回 (scheme, host, port, path, ip)。

    连接时使用这里返回的 IP，而不是再解析一次主机名——否则攻击者可以让第二次解析指向内网（DNS 重绑定）。
    """
    scheme, host, port, path = parse_url(url)
    try:
        infos = resolver(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, OSError):
        raise AppError("webhook_unresolvable", host=host[:100]) from None
    ips = []
    for info in infos:
        try:
            ips.append(ipaddress.ip_address(info[4][0].split("%")[0]))
        except ValueError:
            continue
    if not ips:
        raise AppError("webhook_unresolvable", host=host[:100])
    if not allow_private and any(_blocked(ip) for ip in ips):
        raise AppError("webhook_private_address", host=host[:100])
    return scheme, host, port, path, str(ips[0])


def validate_url(url: str, allow_private: bool, resolver=socket.getaddrinfo) -> str:
    """保存定时报告 / 告警时调用；空字符串表示不使用 Webhook。"""
    if url in (None, ""):
        return ""
    resolve_target(url, allow_private, resolver)
    return url.strip()


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, port, ip, timeout):
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)   # 证书仍按主机名校验


def post_once(url: str, body: bytes, allow_private: bool, timeout: float = TIMEOUT):
    """发一次 POST。返回 HTTP 状态码；不跟随重定向（3xx 视为失败，避免被重定向到内网）。"""
    scheme, host, port, path, ip = resolve_target(url, allow_private)
    cls = _PinnedHTTPS if scheme == "https" else _PinnedHTTP
    conn = cls(host, port, ip, timeout)
    try:
        conn.request("POST", path, body=body, headers={
            "Content-Type": "application/json; charset=utf-8", "User-Agent": "InsightDesk-Webhook/1",
            "Content-Length": str(len(body))})
        resp = conn.getresponse()
        resp.read(65536)
        return resp.status
    finally:
        conn.close()


def target_label(url: str) -> str:
    """记录日志时只保留协议和主机：Webhook 地址的路径里常常带着密钥。"""
    try:
        scheme, host, port, _ = parse_url(url)
        return "%s://%s:%d" % (scheme, host, port)
    except AppError:
        return "(invalid)"


def deliver(app, kind: str, ref_id, url: str, payload: dict, sleep=time.sleep) -> bool:
    """带重试的投递。每次尝试都写入 deliveries 表。返回是否最终成功。"""
    body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
    cfg = app.config
    label = target_label(url)
    for attempt in range(1, cfg.webhook_retries + 1):
        status, err = None, None
        try:
            status = post_once(url, body, cfg.webhook_allow_private)
            ok = 200 <= status < 300
            if not ok:
                err = "HTTP %d" % status
        except AppError as e:
            ok, err = False, e.code
        except (OSError, http.client.HTTPException, ssl.SSLError) as e:
            ok, err = False, "%s: %s" % (type(e).__name__, str(e)[:200])
        with app.meta() as m:
            m.execute("INSERT INTO deliveries(ts, kind, ref_id, target, attempt, status_code, ok, error) "
                      "VALUES (?,?,?,?,?,?,?,?)", (dbm.now_iso(), kind, ref_id, label, attempt, status, int(ok), err))
        if ok:
            return True
        if err in ("webhook_invalid_url", "webhook_private_address"):
            return False   # 地址本身不被允许，重试没有意义
        if attempt < cfg.webhook_retries:
            sleep(cfg.webhook_backoff * (2 ** (attempt - 1)))
    return False
