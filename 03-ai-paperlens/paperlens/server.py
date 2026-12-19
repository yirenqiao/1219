"""本地 Web 界面：http.server + 内嵌的单页应用。

安全方面的取舍：
- 默认只监听 127.0.0.1；监听其他地址必须显式传 allow_remote（界面没有登录机制）。
- 不提供任何文件系统访问：路由是固定表，不存在路径穿越的余地。
- 绑定回环地址时校验 Host 头（防 DNS rebinding）；POST 必须是 application/json 且同源（防 CSRF，
  否则任意网页都能借用户的 API 凭据向 Claude 发请求）。
- 请求体、查询长度都有上限；页面带严格的 CSP，脚本与样式只允许带一次性 nonce 的内联块。
"""
from __future__ import annotations

import ipaddress
import json
import secrets
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import __version__, i18n, qa, views
from .i18n import t
from .index import METHODS, Index
from .library import BUILTIN_CORPUS, LibraryError, load_corpus

MAX_BODY = 64 * 1024
MAX_QUERY_CHARS = 2000
MAX_K = 50
PAGE_LIMIT = 200
_PAGE = Path(__file__).resolve().parent / "static" / "index.html"
_UI_PREFIX = "web."


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status, self.message = status, message


class State:
    """论文库 + 索引。库文件变化（mtime / 大小）时自动重建；聚类结果按 k 缓存。"""

    def __init__(self, path: Path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._stamp = None
        self.index = Index([])
        self._topics: dict = {}
        self._rank = None
        self.refresh()

    def _signature(self):
        try:
            st = self.path.stat()
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def refresh(self) -> Index:
        with self._lock:
            stamp = self._signature()
            if stamp != self._stamp or stamp is None:
                self.index = Index(load_corpus(self.path))
                self._topics, self._rank, self._stamp = {}, None, stamp
            return self.index

    def topics(self, index: Index, k: int) -> list[dict]:
        with self._lock:
            cached = self._topics.get(k) if index is self.index else None
        if cached is None:
            cached = views.topics(index, k)
            with self._lock:
                if index is self.index:
                    self._topics[k] = cached
        return cached

    def rank(self, index: Index) -> list[dict]:
        with self._lock:
            cached = self._rank if index is self.index else None
        if cached is None:
            cached = views.rank(index.papers)
            with self._lock:
                if index is self.index:
                    self._rank = cached
        return cached


def is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def ui_messages() -> dict:
    """界面文案：{语言: {键: 文本}}，一次性下发，切换语言不需要再请求。"""
    return {lang: {key[len(_UI_PREFIX):]: values[n] for key, values in i18n.MESSAGES.items()
                   if key.startswith(_UI_PREFIX)} for n, lang in enumerate(i18n.LANGS)}


class Handler(BaseHTTPRequestHandler):
    server_version = f"PaperLens/{__version__}"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 30            # 连接读超时：慢速连接不能长期占住线程

    # ------------------------------------------------------------ 基础设施
    def log_message(self, fmt, *args):
        if self.server.verbose:
            super().log_message(fmt, *args)

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, payload) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _fail(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _host_ok(self) -> bool:
        """绑定回环地址时，Host 头也必须是回环名：挡掉 DNS rebinding。"""
        if self.server.allow_remote:
            return True
        host = self.headers.get("Host", "")
        name = host.rsplit(":", 1)[0] if not host.endswith("]") else host
        return is_loopback(name)

    def _lang(self, params: dict) -> str:
        lang = (params.get("lang") or [""])[0]
        return lang if lang in i18n.LANGS else self.server.default_lang

    @staticmethod
    def _int(params: dict, name: str, default: int, low: int, high: int) -> int:
        raw = (params.get(name) or [""])[0]
        if raw == "":
            return default
        try:
            value = int(raw)
        except ValueError:
            raise ApiError(400, t("web.err.bad_param", name=name)) from None
        return max(low, min(high, value))

    @staticmethod
    def _text(params: dict, name: str) -> str:
        value = (params.get(name) or [""])[0].strip()
        if len(value) > MAX_QUERY_CHARS:
            raise ApiError(400, t("web.err.too_long", n=MAX_QUERY_CHARS))
        return value

    def _dispatch(self, method: str) -> None:
        url = urlsplit(self.path)
        try:
            params = parse_qs(url.query, keep_blank_values=True, max_num_fields=20)
        except ValueError:
            params = {}
        with i18n.use(self._lang(params)):
            try:
                if not self._host_ok():
                    raise ApiError(403, t("web.err.host"))
                route = ROUTES.get((method, url.path))
                if route is None:
                    if any(path == url.path for _, path in ROUTES):
                        self.close_connection = True
                        raise ApiError(405, t("web.err.method"))
                    if method == "POST":
                        self.close_connection = True     # 未读取请求体，不能复用连接
                    raise ApiError(404, t("web.err.not_found"))
                route(self, params)
            except ApiError as err:
                self._fail(err.status, err.message)
            except KeyError as err:
                self._fail(404, str(err.args[0]) if err.args else t("web.err.not_found"))
            except (LibraryError, ValueError) as err:
                self._fail(400, str(err))
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except Exception as err:  # noqa: BLE001  服务不能因单个请求崩溃
                if self.server.verbose:
                    import traceback
                    traceback.print_exc()
                self._fail(500, t("web.err.internal", detail=type(err).__name__))

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def _other(self):
        self.close_connection = True
        with i18n.use(self.server.default_lang):
            self._fail(405, t("web.err.method"))

    do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _other

    def _body(self) -> dict:
        """读取并校验 JSON 请求体。出错时先决定是否还能复用连接，再抛出。"""
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len) if raw_len is not None else -1
        except ValueError:
            length = -1
        if length < 0 or self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            raise ApiError(411, t("web.err.length"))
        if length > MAX_BODY:
            self.close_connection = True                 # 不读取超大请求体，直接断开
            raise ApiError(413, t("web.err.too_large", n=MAX_BODY // 1024))
        data = self.rfile.read(length)
        if len(data) != length:
            self.close_connection = True
            raise ApiError(400, t("web.err.bad_json"))
        ctype = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise ApiError(415, t("web.err.ctype"))
        origin = self.headers.get("Origin")
        if origin and urlsplit(origin).netloc != self.headers.get("Host", ""):
            raise ApiError(403, t("web.err.origin"))
        try:
            payload = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError, RecursionError):
            raise ApiError(400, t("web.err.bad_json")) from None
        if not isinstance(payload, dict):
            raise ApiError(400, t("web.err.bad_json"))
        return payload

    # ------------------------------------------------------------ 路由
    def page(self, params):
        nonce = secrets.token_urlsafe(16)
        html = _PAGE.read_text(encoding="utf-8").replace("__NONCE__", nonce)
        csp = (f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
               "connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        self._send(200, html.encode("utf-8"), "text/html; charset=utf-8", {"Content-Security-Policy": csp})

    def api_messages(self, params):
        self._json(200, {"langs": list(i18n.LANGS), "default": self.server.default_lang, "messages": ui_messages()})

    def api_info(self, params):
        index = self.server.state.refresh()
        path = self.server.state.path
        self._json(200, {"version": __version__, "papers": len(index.papers), "library": str(path),
                         "builtin": path.resolve() == BUILTIN_CORPUS.resolve(), "methods": list(METHODS)})

    def api_papers(self, params):
        index = self.server.state.refresh()
        offset = self._int(params, "offset", 0, 0, 10 ** 9)
        limit = self._int(params, "limit", 50, 1, PAGE_LIMIT)
        ordered = sorted(index.papers, key=lambda p: (-(p.year or 0), p.id))
        self._json(200, {"total": len(ordered),
                         "papers": [views.brief(p) for p in ordered[offset:offset + limit]]})

    def api_search(self, params):
        index = self.server.state.refresh()
        query = self._text(params, "q")
        method = (params.get("method") or ["hybrid"])[0]
        k = self._int(params, "k", 10, 1, MAX_K)
        self._json(200, {"query": query, "method": method, "results": views.search(index, query, k, method)})

    def api_paper(self, params):
        index = self.server.state.refresh()
        self._json(200, views.detail(index, self._text(params, "id"), 5))

    def api_rank(self, params):
        index = self.server.state.refresh()
        limit = self._int(params, "limit", 50, 1, PAGE_LIMIT)
        rows = self.server.state.rank(index)
        self._json(200, {"total": len(rows), "papers": rows[:limit]})

    def api_topics(self, params):
        index = self.server.state.refresh()
        k = self._int(params, "k", 5, 1, 20)
        topics = self.server.state.topics(index, k)
        self._json(200, {"k": k, "topics": [{**topic, "papers": topic["papers"][:PAGE_LIMIT]} for topic in topics]})

    def api_ask(self, params):
        payload = self._body()
        question = payload.get("question")
        if not isinstance(question, str) or not question.strip():
            raise ApiError(400, t("web.err.no_question"))
        if len(question) > MAX_QUERY_CHARS:
            raise ApiError(400, t("web.err.too_long", n=MAX_QUERY_CHARS))
        k = payload.get("k", 4)
        if isinstance(k, bool) or not isinstance(k, int):
            raise ApiError(400, t("web.err.bad_param", name="k"))
        lang = payload.get("lang")
        index = self.server.state.refresh()
        with i18n.use(lang if lang in i18n.LANGS else i18n.get_lang()):
            ans = qa.answer(index, question.strip(), max(1, min(MAX_K, k)), offline=bool(payload.get("offline")))
            self._json(200, ans.to_dict())


ROUTES = {
    ("GET", "/"): Handler.page,
    ("GET", "/index.html"): Handler.page,
    ("GET", "/api/messages"): Handler.api_messages,
    ("GET", "/api/info"): Handler.api_info,
    ("GET", "/api/papers"): Handler.api_papers,
    ("GET", "/api/search"): Handler.api_search,
    ("GET", "/api/paper"): Handler.api_paper,
    ("GET", "/api/rank"): Handler.api_rank,
    ("GET", "/api/topics"): Handler.api_topics,
    ("POST", "/api/ask"): Handler.api_ask,
}


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):   # 客户端断开等噪声不打印堆栈
        if self.verbose:
            super().handle_error(request, client_address)


def make_server(library: Path, host: str = "127.0.0.1", port: int = 8000, allow_remote: bool = False,
                verbose: bool = False) -> Server:
    """创建（但不启动）服务器。监听非回环地址而没有 allow_remote 时拒绝。"""
    if not is_loopback(host) and not allow_remote:
        raise LibraryError(t("serve.remote_refused", host=host))
    state = State(library)
    if ":" in host:
        import socket
        Server.address_family = socket.AF_INET6
    try:
        server = Server((host, port), Handler)
    except OSError as err:
        raise LibraryError(t("serve.bind_failed", host=host, port=port, detail=err.strerror or err)) from err
    finally:
        if ":" in host:
            import socket
            Server.address_family = socket.AF_INET
    server.state = state
    server.allow_remote = allow_remote and not is_loopback(host)
    server.verbose = verbose
    server.default_lang = i18n.get_lang()
    return server
