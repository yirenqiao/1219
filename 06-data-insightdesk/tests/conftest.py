"""测试公共设施：临时数据目录里的应用实例、账号、真实的 HTTP 服务与一个极简客户端。"""
import http.client
import json
import os
import sys
import threading

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from insightdesk import auth  # noqa: E402
from insightdesk.app import App  # noqa: E402
from insightdesk.config import Config  # noqa: E402

PASSWORD = "correct-horse-battery"


def make_app(tmp_path, **overrides):
    cfg = Config(data_dir=str(tmp_path / "data"), access_log=False, scheduler=False, **overrides)
    return App(cfg)


def add_user(app, username, role):
    with app.meta() as m:
        auth.create_user(m, username, PASSWORD, role)
        return auth.principal_for_user(m.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone())


@pytest.fixture
def app(tmp_path):
    return make_app(tmp_path)


@pytest.fixture
def users(app):
    """admin / editor / viewer 三个账号的 Principal。"""
    return {r: add_user(app, r, r) for r in ("admin", "editor", "viewer")}


@pytest.fixture
def admin(users):
    return users["admin"]


def write(tmp_path, name, data, mode="w", encoding="utf-8"):
    p = tmp_path / name
    if "b" in mode:
        p.write_bytes(data)
    else:
        p.write_text(data, encoding=encoding, newline="")
    return str(p)


def import_text(app, principal, tmp_path, name, text, spec=None, options=None, encoding="utf-8"):
    from insightdesk import importer
    return importer.import_file(app, principal, write(tmp_path, name, text, encoding=encoding), spec, options)


class Client:
    """带 Cookie 与 CSRF 的 HTTP 客户端。"""

    def __init__(self, port, lang="en"):
        self.port, self.lang = port, lang
        self.cookie, self.csrf = "", ""

    def request(self, method, path, body=None, headers=None, raw=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        h = {"Accept-Language": self.lang, "X-Requested-With": "InsightDesk"}
        if self.cookie:
            h["Cookie"] = self.cookie
        if self.csrf:
            h["X-CSRF-Token"] = self.csrf
        data = None
        if raw is not None:
            data = raw
            h["Content-Type"] = "application/octet-stream"
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            h["Content-Type"] = "application/json"
        elif method not in ("GET", "HEAD"):
            data = b""
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        try:
            conn.request(method, path, body=data, headers=h)
            resp = conn.getresponse()
            payload = resp.read()
        finally:
            conn.close()
        sc = resp.getheader("Set-Cookie")
        if sc and sc.startswith("insightdesk_session="):
            value = sc.split(";")[0]
            self.cookie = value if value.split("=", 1)[1] else ""
        resp.body = payload
        ctype = resp.getheader("Content-Type") or ""
        resp.json = None
        if "json" in ctype and payload:
            resp.json = json.loads(payload.decode("utf-8"))
        return resp

    def get(self, path, **kw):
        return self.request("GET", path, **kw)

    def post(self, path, body=None, **kw):
        return self.request("POST", path, body if body is not None or "raw" in kw else {}, **kw)

    def put(self, path, body=None, **kw):
        return self.request("PUT", path, body or {}, **kw)

    def patch(self, path, body=None, **kw):
        return self.request("PATCH", path, body or {}, **kw)

    def delete(self, path, **kw):
        return self.request("DELETE", path, **kw)

    def login(self, username, password=PASSWORD):
        r = self.post("/api/login", {"username": username, "password": password})
        if r.status == 200:
            self.csrf = r.json["csrf"]
        return r


@pytest.fixture
def server(app):
    """在临时端口上启动真实的 HTTP 服务。"""
    from insightdesk.server import Server
    srv = Server(app, ("127.0.0.1", 0))
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    srv.port = srv.server_address[1]
    yield srv
    srv.shutdown()
    srv.server_close()
    app.jobs.wait_all(5)


@pytest.fixture
def clients(server, users):
    """已登录的三个角色的客户端 + 一个匿名客户端。"""
    out = {"anon": Client(server.port)}
    for role in ("admin", "editor", "viewer"):
        c = Client(server.port)
        assert c.login(role).status == 200
        out[role] = c
    return out
