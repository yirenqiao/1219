"""HTTP 服务：基于标准库 http.server 的小型路由层。

负责：Host 校验、会话与 CSRF、角色检查、请求体大小限制、统一的错误响应（本地化文案 + 稳定错误码）、
安全响应头、静态文件、访问日志（不含查询串、Cookie 与请求体）和优雅停机。
"""
from __future__ import annotations

import hmac
import json
import os
import re
import signal
import sqlite3
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlsplit

from . import __version__, auth
from .app import App
from .errors import AppError
from .i18n import negotiate

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
MAX_JSON_BODY = 2 * 1024 * 1024
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; "
       "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml", ".ico": "image/x-icon"}
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}
_SAFE_METHODS = ("GET", "HEAD")


class Response:
    def __init__(self, status=200, body=b"", content_type="application/json; charset=utf-8", headers=None,
                 file_path=None, delete_file=False):
        self.status, self.body, self.content_type = status, body, content_type
        self.headers = headers or {}
        self.file_path, self.delete_file = file_path, delete_file


def download(path: str, content_type: str, filename: str, delete: bool = True) -> Response:
    """以附件形式返回一个文件。文件名做 ASCII 回退 + RFC 5987 编码，避免响应头注入。"""
    ascii_name = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("._") or "download"
    disp = "attachment; filename=\"%s\"; filename*=UTF-8''%s" % (ascii_name, quote(filename, safe=""))
    return Response(200, content_type=content_type, headers={"Content-Disposition": disp}, file_path=path,
                    delete_file=delete)


class Route:
    def __init__(self, method, pattern, fn, role="viewer", exclusive=False, raw=False, share=False):
        self.method, self.fn, self.role = method, fn, role
        self.regex = re.compile("^" + pattern + "$")
        self.exclusive, self.raw, self.share = exclusive, raw, share


class Request:
    def __init__(self, handler, app, method, path, query):
        self.handler, self.app, self.method, self.path, self.query = handler, app, method, path, query
        self.principal: auth.Principal | None = None
        self.lang = "zh"
        self.ip = ""
        self.json = None
        self.args: dict = {}
        self.set_cookie: str | None = None
        self.token = ""

    def q(self, name, default=None):
        v = self.query.get(name)
        return v[0] if v else default

    def q_int(self, name, default, lo, hi):
        try:
            return max(lo, min(hi, int(self.q(name, default))))
        except (TypeError, ValueError):
            return default

    def q_json(self, name):
        raw = self.q(name)
        if not raw:
            return None
        if len(raw) > 20000:
            raise AppError("invalid_input", field=name)
        try:
            return json.loads(raw)
        except ValueError:
            raise AppError("invalid_input", field=name) from None

    def body(self) -> dict:
        if not isinstance(self.json, dict):
            raise AppError("invalid_input", field="body")
        return self.json


def json_default(o):
    if isinstance(o, sqlite3.Row):
        return dict(o)
    if isinstance(o, (bytes, bytearray)):
        return "0x" + bytes(o[:32]).hex()
    if isinstance(o, set):
        return sorted(o)
    return str(o)


def _js_safe(obj):
    """JSON 数字在浏览器里是双精度浮点：超过 2^53 的整数改用字符串传输，避免悄悄丢精度。"""
    if isinstance(obj, bool) or obj is None or isinstance(obj, str):
        return obj
    if isinstance(obj, int):
        return obj if -9007199254740992 <= obj <= 9007199254740992 else str(obj)
    if isinstance(obj, float):
        return obj if obj == obj and obj not in (float("inf"), float("-inf")) else None
    if isinstance(obj, dict):
        return {k: _js_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_js_safe(v) for v in obj]
    return obj


def dumps(obj) -> bytes:
    return json.dumps(_js_safe(obj), ensure_ascii=False, default=json_default, allow_nan=False).encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "InsightDesk"
    sys_version = ""
    timeout = 60   # 空闲连接与慢速请求的超时

    # ---- 基础 ----
    def log_message(self, fmt, *args):   # 默认日志会带上完整请求行（含查询串），这里关掉，改用自己的访问日志
        pass

    def _client_ip(self) -> str:
        ip = self.client_address[0] if self.client_address else ""
        if self.server.app.config.trust_proxy:
            xff = self.headers.get("X-Forwarded-For", "")
            if xff:
                ip = xff.split(",")[-1].strip()[:64] or ip
        return ip

    def _send(self, resp: Response, head_only=False):
        body = resp.body
        length = None
        f = None
        if resp.file_path:
            try:
                f = open(resp.file_path, "rb")
                length = os.fstat(f.fileno()).st_size
            except OSError:
                resp = Response(500, dumps({"error": "file unavailable", "code": "internal"}))
                body, f = resp.body, None
        if f is None:
            length = len(body)
        try:
            self.send_response(resp.status)
            self.send_header("Content-Type", resp.content_type)
            self.send_header("Content-Length", str(length))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", CSP)
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
            if "Cache-Control" not in resp.headers:
                self.send_header("Cache-Control", "no-store")
            for k, v in resp.headers.items():
                self.send_header(k, v)
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            if not head_only:
                if f is not None:
                    while True:
                        chunk = f.read(1 << 16)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                else:
                    self.wfile.write(body)
        finally:
            if f is not None:
                f.close()
            if resp.file_path and resp.delete_file:
                try:
                    os.remove(resp.file_path)
                except OSError:
                    pass
        self._status = resp.status

    def _error(self, err: AppError, lang: str, extra_headers=None) -> Response:
        payload = {"error": err.message(lang), "code": err.code}
        for k in ("retry_after", "field", "name", "line", "max"):
            if k in err.params:
                payload[k] = err.params[k]
        headers = dict(extra_headers or {})
        if err.code == "rate_limited":
            headers["Retry-After"] = str(err.params.get("retry_after", 60))
        return Response(err.status, dumps(payload), headers=headers)

    # ---- 入口 ----
    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_PATCH(self):
        self._handle("PATCH")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_OPTIONS(self):
        self._handle("OPTIONS")

    def _handle(self, method):
        srv = self.server
        app: App = srv.app
        t0 = time.monotonic()
        self._status = 0
        self._body_unread = False
        with srv.inflight_lock:
            srv.inflight += 1
        lang = negotiate(self.headers.get("Accept-Language"), "zh")
        log_path = "-"
        try:
            path, query = "", {}     # 解析不了的 URL 一律当作不存在的路径（404），不能让处理线程抛异常
            try:
                if "\x00" not in self.path and len(self.path) <= 8192:
                    u = urlsplit(self.path)
                    path = u.path
                    query = parse_qs(u.query, keep_blank_values=True, max_num_fields=100)
            except (ValueError, UnicodeError):
                path, query = "", {}
            log_path = _mask(path)
            try:
                resp = self._dispatch(app, method, path, query, lang)
            except AppError as e:
                resp = self._error(e, lang)
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                self.close_connection = True
                return
            except Exception:
                traceback.print_exc()
                resp = self._error(AppError("internal", detail=""), lang)
            # 没读完的请求体会让 keep-alive 连接错位：出错时直接关闭连接
            if getattr(self, "_body_unread", False):
                self._drain_body()
            self._send(resp, head_only=method == "HEAD")
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            self.close_connection = True
        finally:
            with srv.inflight_lock:
                srv.inflight -= 1
            if app.config.access_log:
                sys.stdout.write("%s %s %s %d %dms\n" % (time.strftime("%Y-%m-%dT%H:%M:%S"), method, log_path,
                                                        self._status, (time.monotonic() - t0) * 1000))
                sys.stdout.flush()

    def _drain_body(self):
        """请求被拒绝时请求体还没读：体积不大就读完丢弃，让客户端能收到错误响应；太大则直接断开。"""
        try:
            left = int(self.headers.get("Content-Length") or "x")
        except ValueError:
            left = -1
        if not 0 <= left <= 16 * 1024 * 1024:
            self.close_connection = True
            return
        try:
            while left > 0:
                chunk = self.rfile.read(min(65536, left))
                if not chunk:
                    break
                left -= len(chunk)
        except OSError:
            pass
        if left > 0:
            self.close_connection = True

    def _check_host(self, app):
        """只接受预期的 Host 头，防 DNS 重绑定：监听回环地址时默认只认 localhost / 127.0.0.1。"""
        host = (self.headers.get("Host") or "").strip().lower()
        name = host.rsplit(":", 1)[0] if not host.endswith("]") else host
        allowed = app.config.allowed_hosts
        if allowed:
            if host not in allowed and name not in allowed:
                raise AppError("bad_host")
        elif app.config.host in ("127.0.0.1", "localhost", "::1"):
            if name not in _LOOPBACK_HOSTS:
                raise AppError("bad_host")
        return host

    def _check_origin(self, host):
        """状态变更请求必须来自本站：校验 Origin（存在时）与 Sec-Fetch-Site。"""
        origin = self.headers.get("Origin")
        if origin is not None:
            try:
                o = urlsplit(origin)
                if (o.netloc or "").lower() != host:
                    raise AppError("bad_origin")
            except ValueError:
                raise AppError("bad_origin") from None
        if (self.headers.get("Sec-Fetch-Site") or "").lower() == "cross-site":
            raise AppError("bad_origin")

    def _read_length(self, limit: int) -> int:
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            self._body_unread = True
            raise AppError("length_required")
        raw = self.headers.get("Content-Length")
        if raw is None:
            return 0
        try:
            n = int(raw)
            if n < 0:
                raise ValueError
        except ValueError:
            self._body_unread = True
            raise AppError("length_required") from None
        if n > limit:
            self._body_unread = True
            raise AppError("payload_too_large", max_mb=max(1, limit >> 20))
        return n

    def _dispatch(self, app: App, method, path, query, lang) -> Response:
        host = self._check_host(app)
        if method == "OPTIONS":
            return Response(204, headers={"Allow": "GET, HEAD, POST, PUT, PATCH, DELETE"})
        if path in ("/health", "/api/health"):
            if method not in _SAFE_METHODS:
                raise AppError("method_not_allowed")
            return self.server.routes_health(app)
        if not path.startswith("/api/"):
            if method not in _SAFE_METHODS:
                raise AppError("method_not_allowed")
            return self._static(path)
        # ---- 路由匹配 ----
        match, allowed_methods = None, set()
        for r in self.server.routes:
            m = r.regex.match(path)
            if m:
                allowed_methods.add(r.method)
                if r.method == method or (method == "HEAD" and r.method == "GET"):
                    match = (r, m)
                    break
        if not match:
            if allowed_methods:
                raise AppError("method_not_allowed")
            raise AppError("not_found")
        route, m = match
        req = Request(self, app, method, path, query)
        req.lang, req.ip, req.args = lang, self._client_ip(), m.groupdict()
        unsafe = method not in _SAFE_METHODS
        if unsafe:
            cl = self.headers.get("Content-Length")
            self._body_unread = not (cl is None or cl.strip() == "0")
            self._check_origin(host)
        lock = app.lock.write() if route.exclusive else app.lock.read()
        with lock:
            # ---- 身份 ----
            cookie = _cookie(self.headers.get("Cookie"), auth.COOKIE)
            req.token = cookie
            if route.role != "public" and not route.share:
                with app.meta() as mdb:
                    req.principal = auth.load_session(mdb, cookie, app.config.session_idle_minutes)
                if req.principal is None:
                    raise AppError("unauthorized")
                auth.require_role(req.principal, route.role)
                if unsafe:
                    sent = self.headers.get("X-CSRF-Token") or ""
                    if not hmac.compare_digest(sent.encode("utf-8", "replace"),
                                               req.principal.csrf.encode("utf-8")):
                        raise AppError("csrf_failed")
            elif unsafe and route.role == "public":
                # 登录 / 初始化之前还没有会话，用自定义请求头兜底：跨站表单发不出这个头
                if self.headers.get("X-Requested-With") != "InsightDesk":
                    raise AppError("csrf_failed")
            # ---- 请求体 ----
            if route.raw:
                req.length = self._read_length(app.config.max_upload_mb * 1024 * 1024)
                req.stream = _CountingReader(self, req.length)
            elif unsafe:
                n = self._read_length(MAX_JSON_BODY)
                if n:
                    ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                    if ctype != "application/json":
                        raise AppError("unsupported_media_type")
                    raw = self.rfile.read(n)
                    self._body_unread = False
                    if len(raw) != n:
                        raise AppError("invalid_input", field="body")
                    try:
                        req.json = json.loads(raw.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError, RecursionError):
                        raise AppError("invalid_json") from None
                else:
                    self._body_unread = False
                    req.json = {}
            try:
                out = route.fn(req)
            except sqlite3.OperationalError as e:
                if "locked" in str(e) or "busy" in str(e):
                    raise AppError("busy", status=409) from None
                raise
        if isinstance(out, Response):
            resp = out
        elif isinstance(out, tuple):
            resp = Response(out[0], dumps(out[1]))
        else:
            resp = Response(200, dumps(out if out is not None else {"ok": True}))
        if req.set_cookie is not None:
            resp.headers["Set-Cookie"] = req.set_cookie
        return resp

    def _static(self, path) -> Response:
        if path == "/" or path == "/index.html":
            name = "index.html"
        elif re.match(r"^/s/[A-Za-z0-9_-]{20,64}$", path):
            name = "share.html"
        elif path.startswith("/static/"):
            name = path[len("/static/"):]
        elif path == "/favicon.ico":
            name = "favicon.svg"
        else:
            raise AppError("not_found")
        # 只按“文件名白名单”取静态文件：名字必须出现在启动时扫描到的列表里，不存在路径穿越的可能
        if name not in self.server.static_files:
            raise AppError("not_found")
        with open(os.path.join(STATIC_DIR, name), "rb") as f:
            body = f.read()
        ext = os.path.splitext(name)[1]
        return Response(200, body, MIME.get(ext, "application/octet-stream"), {"Cache-Control": "no-cache"})


class _CountingReader:
    """按 Content-Length 读取请求体，读完后标记连接可以复用。"""

    def __init__(self, handler, length):
        self.h, self.left = handler, length
        if length == 0:
            handler._body_unread = False

    def read(self, n):
        if self.left <= 0:
            return b""
        data = self.h.rfile.read(min(n, self.left))
        self.left -= len(data)
        if self.left <= 0:
            self.h._body_unread = False
        return data


def _cookie(header, name) -> str:
    if not header:
        return ""
    for part in header.split(";"):
        k, _, v = part.strip().partition("=")
        if k == name:
            return v.strip()
    return ""


def _mask(path: str) -> str:
    """访问日志里不能出现分享令牌。"""
    path = re.sub(r"^/s/[^/]+", "/s/***", path)
    path = re.sub(r"^/api/share/[^/]+", "/api/share/***", path)
    return re.sub(r"[\x00-\x20\x7f]", "?", path)[:200]


def session_cookie(app, token: str | None) -> str:
    secure = "; Secure" if app.config.secure_cookie else ""
    if token is None:
        return "%s=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0%s" % (auth.COOKIE, secure)
    return "%s=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d%s" % (
        auth.COOKIE, token, int(app.config.session_hours * 3600), secure)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128

    def __init__(self, app: App, address=None):
        from . import api
        self.app = app
        self.routes = api.build_routes()
        self.routes_health = api.health
        self.static_files = {f for f in os.listdir(STATIC_DIR) if os.path.isfile(os.path.join(STATIC_DIR, f))}
        self.inflight = 0
        self.inflight_lock = threading.Lock()
        self.limiter = auth.RateLimiter()
        self.scheduler = None
        super().__init__(address or (app.config.host, app.config.port), Handler)

    def handle_error(self, request, client_address):   # 客户端中途断开不算错误，别打一屏堆栈
        exc = sys.exc_info()[1]
        if not isinstance(exc, (ConnectionError, TimeoutError, OSError)):
            traceback.print_exc()

    def start_background(self):
        if self.app.config.scheduler:
            from .scheduler import SchedulerThread
            self.scheduler = SchedulerThread(self.app)
            self.scheduler.start()

    def graceful_stop(self, timeout: float = 10.0):
        """停止接收新连接，等待处理中的请求与后台任务结束（最多 timeout 秒）。"""
        if self.scheduler:
            self.scheduler.stop()
        self.shutdown()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self.inflight_lock:
                if self.inflight == 0:
                    break
            time.sleep(0.05)
        self.app.jobs.wait_all(max(0.0, deadline - time.monotonic()))
        self.server_close()


def serve(app: App, ready=None) -> int:
    """启动服务并阻塞，直到收到 SIGTERM / SIGINT。"""
    srv = Server(app)
    srv.start_background()
    stop = threading.Event()

    def on_signal(signum, _frame):
        stop.set()

    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, on_signal)
        signal.signal(signal.SIGINT, on_signal)
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2}, name="http", daemon=True)
    t.start()
    if ready:
        ready(srv)
    try:
        while not stop.wait(0.5):
            pass
    except KeyboardInterrupt:
        pass
    srv.graceful_stop()
    return 0


__all__ = ["Server", "serve", "Response", "download", "Route", "session_cookie", "__version__"]
