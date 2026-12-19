"""HTTP 层：初始化、登录、会话、CSRF、限流、安全响应头，以及“每个接口 × 每种身份”的权限矩阵。"""
import http.client
import json
import re
import threading
import time

import pytest

from insightdesk import auth
from insightdesk.server import Server

from conftest import PASSWORD, Client, add_user, import_text, make_app


def start(app):
    srv = Server(app, ("127.0.0.1", 0))
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    srv.port = srv.server_address[1]
    return srv


# ---------- 首次运行 ----------
def test_first_run_setup_creates_admin_once(app, server):
    c = Client(server.port)
    assert c.get("/api/status").json["setup_required"] is True
    assert c.get("/api/me").status == 401
    for body, code in [({"username": "a", "password": PASSWORD}, "invalid_username"), ({"username": "root", "password": "short"}, "weak_password"),
                       ({"username": "root"}, "weak_password"), ({"username": ["x"], "password": PASSWORD}, "invalid_username"),
                       ({"username": "ro ot", "password": PASSWORD}, "invalid_username"), ({"username": "root", "password": "x" * 300}, "invalid_input")]:
        r = c.post("/api/setup", body)
        assert r.status == 400 and r.json["code"] == code, body
    r = c.post("/api/setup", {"username": "root", "password": PASSWORD, "display_name": "Root", "lang": "ja"})
    assert r.status == 201 and r.json["user"]["role"] == "admin" and r.json["user"]["lang"] == "ja"
    c.csrf = r.json["csrf"]
    assert c.get("/api/me").json["user"]["username"] == "root"
    assert c.get("/api/status").json == dict(c.get("/api/status").json, setup_required=False, authenticated=True)
    again = Client(server.port).post("/api/setup", {"username": "evil", "password": PASSWORD})
    assert again.status == 403 and again.json["code"] == "setup_done"
    with app.meta() as m:
        row = m.execute("SELECT * FROM users").fetchall()
        assert len(row) == 1 and row[0]["password_hash"].startswith("scrypt$") and PASSWORD not in row[0]["password_hash"]


def test_concurrent_setup_only_creates_one_admin(app, server):
    results = []

    def go(i):
        results.append(Client(server.port).post("/api/setup", {"username": "admin%d" % i, "password": PASSWORD}).status)
    ts = [threading.Thread(target=go, args=(i,)) for i in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sorted(results) == [201, 403, 403, 403, 403, 403]
    with app.meta() as m:
        assert m.execute("SELECT count(*) FROM users").fetchone()[0] == 1


# ---------- 登录与会话 ----------
def test_login_cookie_flags_and_generic_failure(server, users):
    c = Client(server.port)
    r = c.post("/api/login", {"username": "viewer", "password": PASSWORD})
    cookie = r.getheader("Set-Cookie")
    assert r.status == 200 and "HttpOnly" in cookie and "SameSite=Strict" in cookie and "Path=/" in cookie and "Secure" not in cookie
    assert "password" not in json.dumps(r.json).lower() and "hash" not in json.dumps(r.json).lower()
    a = Client(server.port).post("/api/login", {"username": "viewer", "password": "wrong-password"})
    b = Client(server.port).post("/api/login", {"username": "no-such-user", "password": "wrong-password"})
    assert a.status == b.status == 401 and a.json == b.json            # 不区分“用户不存在”与“密码错误”
    for body in ({}, {"username": 5, "password": 5}, {"username": "viewer"}, {"username": "viewer", "password": None},
                 {"username": "viewer", "password": "x" * 100000}, [1, 2], "str"):
        assert Client(server.port).post("/api/login", body).status in (400, 401)


def test_secure_cookie_flag_when_configured(tmp_path):
    app = make_app(tmp_path, secure_cookie=True)
    add_user(app, "u1", "viewer")
    srv = start(app)
    try:
        assert "Secure" in Client(srv.port).post("/api/login", {"username": "u1", "password": PASSWORD}).getheader("Set-Cookie")
    finally:
        srv.shutdown(), srv.server_close()


def test_session_fixation_login_always_issues_a_new_token(app, server, users):
    c = Client(server.port)
    c.cookie = "insightdesk_session=attacker-chosen-value"
    assert c.get("/api/me").status == 401
    c.login("viewer")
    first = c.cookie
    assert "attacker-chosen-value" not in first
    old = Client(server.port)
    old.cookie = first
    assert old.get("/api/me").status == 200
    c.login("viewer")                                # 同一个浏览器再次登录
    assert c.cookie != first
    assert old.get("/api/me").status == 401          # 旧会话随之作废
    with app.meta() as m:
        stored = [r[0] for r in m.execute("SELECT token_hash FROM sessions")]
    assert all(c.cookie.split("=")[1] != h for h in stored)       # 数据库里存的是哈希，不是令牌本身


def test_logout_invalidates_session_server_side(server, clients):
    c = clients["viewer"]
    cookie = c.cookie
    r = c.post("/api/logout")
    assert r.status == 200 and "Max-Age=0" in r.getheader("Set-Cookie")
    stale = Client(server.port)
    stale.cookie = cookie
    assert stale.get("/api/me").status == 401


def test_session_expiry_absolute_and_idle(tmp_path):
    app = make_app(tmp_path, session_hours=1, session_idle_minutes=30)
    add_user(app, "u1", "viewer")
    srv = start(app)
    try:
        c = Client(srv.port)
        c.login("u1")
        assert c.get("/api/me").status == 200
        with app.meta() as m:
            m.execute("UPDATE sessions SET last_seen_at = ?", (time.time() - 31 * 60,))
        assert c.get("/api/me").status == 401                           # 空闲超时
        c.login("u1")
        with app.meta() as m:
            m.execute("UPDATE sessions SET expires_at = ?", (time.time() - 1,))
        assert c.get("/api/me").status == 401                           # 绝对过期
        with app.meta() as m:
            assert m.execute("SELECT count(*) FROM sessions").fetchone()[0] == 0
    finally:
        srv.shutdown(), srv.server_close()


def test_role_change_deactivation_and_password_reset_take_effect_immediately(server, clients):
    admin, editor = clients["admin"], clients["editor"]
    uid = editor.get("/api/me").json["user"]["id"]
    assert editor.post("/api/queries", {"name": "q", "sql": "SELECT 1"}).status == 201
    assert admin.patch("/api/admin/users/%d" % uid, {"role": "viewer"}).status == 200
    assert editor.post("/api/queries", {"name": "q2", "sql": "SELECT 1"}).status == 403      # 降权立即生效
    assert admin.patch("/api/admin/users/%d" % uid, {"active": False}).status == 200
    assert editor.get("/api/me").status == 401                                                  # 停用后立即掉线
    r = Client(server.port).post("/api/login", {"username": "editor", "password": PASSWORD})
    assert r.status == 403 and r.json["code"] == "account_disabled"
    assert Client(server.port).post("/api/login", {"username": "editor", "password": "wrong-wrong-wrong"}).status == 401
    admin.patch("/api/admin/users/%d" % uid, {"active": True})
    c2 = Client(server.port)
    c2.login("editor")
    temp = admin.post("/api/admin/users/%d/reset-password" % uid).json["temp_password"]
    assert c2.get("/api/me").status == 401                                                      # 重置密码后旧会话失效
    assert Client(server.port).login("editor").status == 401
    assert Client(server.port).login("editor", temp).status == 200


def test_change_own_password(server, clients):
    c = clients["viewer"]
    other = Client(server.port)
    other.login("viewer")
    assert c.post("/api/me/password", {"current_password": "nope-nope-nope", "new_password": "another-long-pass"}).json["code"] == "bad_current_password"
    assert c.post("/api/me/password", {"current_password": PASSWORD, "new_password": "short"}).json["code"] == "weak_password"
    assert c.post("/api/me/password", {"current_password": PASSWORD, "new_password": "another-long-pass"}).status == 200
    assert c.get("/api/me").status == 200 and other.get("/api/me").status == 401            # 当前会话保留，其他会话失效
    assert Client(server.port).login("viewer").status == 401
    assert Client(server.port).login("viewer", "another-long-pass").status == 200


def test_login_rate_limit(server, users):
    c = Client(server.port)
    for _ in range(5):
        assert c.post("/api/login", {"username": "viewer", "password": "wrong-password-x"}).status == 401
    r = c.post("/api/login", {"username": "viewer", "password": PASSWORD})
    assert r.status == 429 and r.json["code"] == "rate_limited" and int(r.getheader("Retry-After")) > 0     # 正确的密码也要等
    assert c.post("/api/login", {"username": "VIEWER", "password": PASSWORD}).status == 429              # 大小写不能绕过
    assert Client(server.port).login("editor").status == 200                                               # 不影响别的账号
    server.limiter._hits.clear()
    assert Client(server.port).login("viewer").status == 200


def test_rate_limiter_unit():
    rl = auth.RateLimiter(per_key=3, per_ip=5, window=0.3, max_keys=50)
    for i in range(3):
        rl.check("1.1.1.1", "bob")
        rl.fail("1.1.1.1", "bob")
    with pytest.raises(Exception):
        rl.check("1.1.1.1", "bob")
    rl.check("1.1.1.1", "alice")
    rl.fail("1.1.1.1", "alice"), rl.fail("1.1.1.1", "carol")
    with pytest.raises(Exception):
        rl.check("1.1.1.1", "dave")                 # 同一 IP 的总量上限
    rl.check("2.2.2.2", "bob")
    time.sleep(0.35)
    rl.check("1.1.1.1", "bob")                      # 窗口过后恢复
    for i in range(200):
        rl.fail("9.9.9.%d" % i, "u%d" % i)
    assert len(rl._hits) <= 60                      # 计数器有容量上限
    rl.reset("1.1.1.1", "bob")


def test_password_hashing():
    h1, h2 = auth.hash_password("pässwörd-密码-パスワード"), auth.hash_password("pässwörd-密码-パスワード")
    assert h1 != h2 and h1.startswith("scrypt$16384$8$1$")
    assert auth.verify_password("pässwörd-密码-パスワード", h1) and not auth.verify_password("pässwörd-密码-パスワード ", h1)
    for bad in ("", "plain", "scrypt$1$2$3$!!$??", "md5$x", "scrypt$16384$8$1$AAAA", None):
        assert auth.verify_password("x", bad) is False if bad is not None else True


# ---------- CSRF 与请求校验 ----------
def test_csrf_token_required_for_state_changes(server, clients):
    c = clients["editor"]
    token = c.csrf
    for bad in ("", "wrong", token + "x", token[:-1], "é" * 10):
        c.csrf = bad
        r = c.post("/api/queries", {"name": "q", "sql": "SELECT 1"})
        assert r.status == 403 and r.json["code"] == "csrf_failed", bad
    c.csrf = clients["admin"].csrf                       # 别人的令牌也不行
    assert c.post("/api/queries", {"name": "q", "sql": "SELECT 1"}).status == 403
    c.csrf = token
    for method in ("PUT", "PATCH", "DELETE"):
        c.csrf = ""
        assert c.request(method, "/api/me" if method == "PATCH" else "/api/queries/1", {}).status == 403
    c.csrf = token
    assert c.post("/api/queries", {"name": "q", "sql": "SELECT 1"}).status == 201
    assert c.get("/api/queries").status == 200           # 读请求不需要


def test_cross_origin_requests_are_rejected(server, clients):
    c = clients["editor"]
    host = "127.0.0.1:%d" % server.port
    ok = c.post("/api/queries", {"name": "q", "sql": "SELECT 1"}, headers={"Origin": "http://" + host})
    assert ok.status == 201
    for h in ({"Origin": "http://evil.example"}, {"Origin": "null"}, {"Origin": "http://127.0.0.1:1"}, {"Sec-Fetch-Site": "cross-site"},
              {"Origin": "http://" + host + ".evil.example"}):
        r = c.post("/api/queries", {"name": "q", "sql": "SELECT 1"}, headers=h)
        assert r.status == 403 and r.json["code"] == "bad_origin", h
    anon = Client(server.port)
    assert anon.post("/api/login", {"username": "viewer", "password": PASSWORD}, headers={"Origin": "http://evil.example"}).status == 403
    r = anon.post("/api/login", {"username": "viewer", "password": PASSWORD}, headers={"X-Requested-With": None})
    assert r.status == 403 and r.json["code"] == "csrf_failed"      # 登录前的接口要求自定义请求头，跨站表单带不上


def test_host_header_allowlist_blocks_dns_rebinding(server, clients, tmp_path):
    c = clients["anon"]
    assert c.get("/api/status", headers={"Host": "evil.example"}).status == 403
    assert c.get("/health", headers={"Host": "attacker.test:%d" % server.port}).json["code"] == "bad_host"
    assert c.get("/api/status", headers={"Host": "localhost:%d" % server.port}).status == 200
    app = make_app(tmp_path, allowed_hosts=("bi.example.com",))
    srv = start(app)
    try:
        c2 = Client(srv.port)
        assert c2.get("/api/status", headers={"Host": "bi.example.com"}).status == 200
        assert c2.get("/api/status", headers={"Host": "127.0.0.1:%d" % srv.port}).status == 403
    finally:
        srv.shutdown(), srv.server_close()


def test_body_validation(server, clients):
    c = clients["editor"]

    def raw(method, path, body, headers):
        conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=10)
        h = {"Cookie": c.cookie, "X-CSRF-Token": c.csrf, "Accept-Language": "en"}
        h.update(headers)
        conn.request(method, path, body=body, headers=h)
        r = conn.getresponse()
        data = r.read()
        conn.close()
        return r.status, (json.loads(data) if data.startswith(b"{") else data)
    assert raw("POST", "/api/queries", b"{not json", {"Content-Type": "application/json"})[1]["code"] == "invalid_json"
    assert raw("POST", "/api/queries", b"\xff\xfe", {"Content-Type": "application/json"})[1]["code"] == "invalid_json"
    assert raw("POST", "/api/queries", b"[1,2]", {"Content-Type": "application/json"})[1]["code"] == "invalid_input"
    assert raw("POST", "/api/queries", b'"str"', {"Content-Type": "application/json"})[1]["code"] == "invalid_input"
    assert raw("POST", "/api/queries", b"a=1", {"Content-Type": "application/x-www-form-urlencoded"})[0] == 415
    assert raw("POST", "/api/queries", b"{}", {"Content-Type": "text/plain"})[0] == 415
    assert raw("POST", "/api/queries", b"[" * 100000 + b"]" * 100000, {"Content-Type": "application/json"})[0] == 400
    big = b'{"name": "' + b"x" * (3 * 1024 * 1024) + b'"}'
    assert raw("POST", "/api/queries", big, {"Content-Type": "application/json"})[0] == 413
    conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=10)
    conn.putrequest("POST", "/api/queries")
    for k, v in (("Cookie", c.cookie), ("X-CSRF-Token", c.csrf), ("Transfer-Encoding", "chunked"), ("Content-Type", "application/json")):
        conn.putheader(k, v)
    conn.endheaders()
    conn.send(b"2\r\n{}\r\n0\r\n\r\n")
    assert conn.getresponse().status == 411
    conn.close()
    assert raw("POST", "/api/queries", b"{}", {"Content-Type": "application/json", "Content-Length": "-5"})[0] in (400, 411)
    assert c.get("/api/me").status == 200                # 服务仍然正常


def test_malformed_urls_and_methods(server, clients):
    c = clients["viewer"]
    for path in ("/api/datasets/abc", "/api/datasets/99999999999999999999", "/api/datasets/1/../../admin/users", "/api/nope", "/api//datasets",
                 "/api/datasets/%00", "/api/datasets/1%2F..%2Fx", "/api/jobs/!!!", "/static/../server.py", "/static/..%2f..%2fapp.py",
                 "/static/%2e%2e/%2e%2e/etc/passwd", "/static/", "/static/nope.js", "/..", "/s/short", "/etc/passwd", "/static/core.js/../../x"):
        assert c.get(path).status == 404, path
    assert c.request("DELETE", "/api/me").status == 405
    assert c.request("POST", "/").status == 405
    assert c.request("OPTIONS", "/api/me").status == 204
    r = c.request("HEAD", "/api/me")
    assert r.status == 200 and r.body == b""
    assert c.get("/api/datasets?" + "a=1&" * 500).status in (200, 404)
    assert c.get("/" + "x" * 9000).status == 404


def test_security_headers_and_static_files(server, clients):
    c = clients["anon"]
    for path in ("/", "/static/app.js", "/static/style.css", "/api/status", "/health", "/api/nope", "/s/" + "a" * 24):
        r = c.get(path)
        csp = r.getheader("Content-Security-Policy")
        assert "default-src 'self'" in csp and "unsafe-inline" not in csp and "unsafe-eval" not in csp, path
        assert r.getheader("X-Content-Type-Options") == "nosniff" and r.getheader("X-Frame-Options") == "DENY"
        assert r.getheader("Referrer-Policy") == "no-referrer"
    assert c.get("/").getheader("Content-Type").startswith("text/html")
    assert c.get("/static/app.js").getheader("Content-Type").startswith("text/javascript")
    assert c.get("/api/status").getheader("Cache-Control") == "no-store"
    html = c.get("/").body.decode()
    assert "<script>" not in html and " style=" not in html and "onclick=" not in html and "http://" not in html.replace("http://www.w3.org", "")
    for name in ("index.html", "share.html"):
        page = open("insightdesk/static/" + name, encoding="utf-8").read()
        assert not re.search(r"<script(?![^>]*\bsrc=)", page) and "javascript:" not in page and not re.search(r"\son\w+=", page)
        assert not re.search(r'(src|href)="(https?:)?//', page)          # 不引用任何外部资源
    for js in ("core.js", "charts.js", "app.js", "datasets.js", "import.js", "explore.js", "sql.js", "dashboards.js", "dashview.js",
               "automation.js", "admin.js", "share.js"):
        src = open("insightdesk/static/" + js, encoding="utf-8").read()
        for banned in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", ".setAttribute('style'",
                       "srcdoc", "DOMParser"):
            assert banned not in src, (js, banned)


def test_health_endpoint_is_public_and_minimal(server, clients):
    r = clients["anon"].get("/health")
    assert r.status == 200 and set(r.json) == {"status", "version", "uptime_seconds"} and r.json["status"] == "ok"
    assert clients["anon"].post("/health").status == 405


def test_api_errors_are_localized_with_stable_codes(server, clients):
    expect = {"zh": "请先登录", "ja": "ログインしてください", "en": "Please sign in first"}
    for lang, text in expect.items():
        c = Client(server.port, lang)
        r = c.get("/api/datasets")
        assert r.status == 401 and r.json == {"error": text, "code": "unauthorized"}
    c = Client(server.port, "ja-JP,ja;q=0.9,en;q=0.5")
    assert c.get("/api/datasets").json["error"] == expect["ja"]
    c = Client(server.port, "fr-FR")
    assert c.get("/api/datasets").json["error"] == expect["zh"]          # 不支持的语言回落到中文
    v = clients["viewer"]
    v.lang = "ja"
    r = v.post("/api/sql/run", {"sql": "SELECT 1"})
    assert r.status == 403 and r.json["code"] == "forbidden" and "権限" in r.json["error"]


def test_internal_errors_do_not_leak_details(app, server, clients, monkeypatch, capsys):
    from insightdesk import api

    def boom(req):
        raise RuntimeError("secret internal detail /home/user/path")
    monkeypatch.setattr(server.routes[[r.fn for r in server.routes].index(api.datasets_list)], "fn", boom)
    r = clients["viewer"].get("/api/datasets")
    assert r.status == 500 and r.json == {"error": "Internal server error", "code": "internal"}
    assert "secret internal detail" in capsys.readouterr().err         # 细节只进服务端日志


# ---------- 权限矩阵 ----------
PLACEHOLDERS = {"id": "999999", "uid": "0" * 32, "jid": "abcdefgh1234", "tid": "tile1", "fid": "f1", "token": "x" * 24,
                "file": "report-1-20240101-000000-deadbeef.html"}


def concrete(route):
    path = route.regex.pattern.strip("^$")
    path = re.sub(r"\(\?P<(\w+)>[^)]*(?:\([^)]*\)[^)]*)*\)", lambda m: PLACEHOLDERS[m.group(1)], path)
    return path.replace("\\.", ".")


def test_authorization_matrix_every_endpoint_and_role(app, server, clients, tmp_path):
    import_text(app, auth.principal_for_user(_row(app, "admin")), tmp_path, "m.csv", "a\n1\n")
    token = _share_token(clients["admin"])
    share = Client(server.port)                       # “只持有分享令牌”的匿名访问者
    seen = 0
    # 退出登录会让后面的请求全部变成 401，所以放到最后测
    for route in sorted(server.routes, key=lambda r: r.regex.pattern == "^/api/logout$"):
        path = concrete(route)
        assert "(" not in path and "?" not in path, path
        results = {}
        for who in ("anon", "viewer", "editor", "admin"):
            c = clients[who]
            results[who] = c.request(route.method, path, {} if route.method != "GET" else None,
                                     raw=b"" if route.raw else None).status
        results["share"] = share.request(route.method, path.replace("x" * 24, token), {} if route.method != "GET" else None,
                                         raw=b"" if route.raw else None).status
        seen += 1
        tag = "%s %s -> %r" % (route.method, path, results)
        if route.share:
            assert results["share"] in (200, 404), tag                 # 令牌有效：能访问分享接口（磁贴 / 筛选器编号不存在则 404）
            assert results["anon"] == 404, tag                          # 令牌无效：404，且不透露别的信息
            continue
        if route.role == "public":
            # 公开接口不要求登录：setup 在已有用户后固定返回 403，login 对空请求体返回“凭据错误”的 401
            expect = {"/api/setup": (403,), "/api/login": (401,)}.get(path, (200,))
            assert results["anon"] in expect and results["share"] in expect, tag
            continue
        assert results["anon"] == 401 and results["share"] == 401, tag  # 未登录一律 401；分享令牌不授予任何其他接口的权限
        assert results["admin"] not in (401, 403), tag
        if route.role == "admin":
            assert results["viewer"] == 403 and results["editor"] == 403, tag
        elif route.role == "editor":
            assert results["viewer"] == 403 and results["editor"] not in (401, 403), tag
        else:
            assert results["viewer"] not in (401, 403) and results["editor"] not in (401, 403), tag
    assert seen == len(server.routes) > 70
    # 路由表里不存在“忘了声明角色”的接口
    assert {r.role for r in server.routes} == {"public", "viewer", "editor", "admin"}
    assert [r.regex.pattern for r in server.routes if r.role == "public" and not r.share] == ["^/api/status$", "^/api/setup$", "^/api/login$"]


def _row(app, username):
    with app.meta() as m:
        return m.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()


def _share_token(admin):
    d = admin.post("/api/dashboards", {"name": "shared"}).json["dashboard"]
    return admin.post("/api/dashboards/%d/share" % d["id"]).json["token"]


def test_object_level_permissions_between_users(app, server, clients, tmp_path):
    admin, editor, viewer = clients["admin"], clients["editor"], clients["viewer"]
    ed2 = add_user(app, "editor2", "editor")
    other = Client(server.port)
    other.login("editor2")
    assert ed2
    # editor 建一套私有对象
    up = editor.post("/api/uploads?filename=priv.csv", raw=b"a,b\n1,x\n2,y\n").json
    job = editor.post("/api/uploads/%s/commit" % up["upload_id"], {"name": "priv"}).json["job"]
    ds = _wait(editor, job)["dataset_id"]
    q = editor.post("/api/queries", {"name": "q", "sql": "SELECT sum(a) AS s FROM priv"}).json["query"]["id"]
    ch = editor.post("/api/charts", {"name": "c", "spec": {"source": {"type": "dataset", "id": ds}, "query": {"measures": [{"agg": "count"}]},
                                                           "chart": {"type": "kpi"}}}).json["chart"]["id"]
    dash = editor.post("/api/dashboards", {"name": "d", "tiles": [{"id": "t1", "type": "chart", "chart_id": ch, "w": 6, "h": 2}]}).json["dashboard"]["id"]
    sched = editor.post("/api/schedules", {"name": "s", "dashboard_id": dash, "frequency": "daily", "time_of_day": "08:00"}).json["schedule"]["id"]
    alert = editor.post("/api/alerts", {"name": "al", "query_id": q, "op": ">", "threshold": 1}).json["alert"]["id"]
    private_gets = ["/api/datasets/%d" % ds, "/api/datasets/%d/rows" % ds, "/api/datasets/%d/profile" % ds, "/api/datasets/%d/export" % ds,
                    "/api/queries/%d" % q, "/api/charts/%d" % ch, "/api/charts/%d/render" % ch, "/api/dashboards/%d" % dash,
                    "/api/dashboards/%d/tiles/t1" % dash, "/api/dashboards/%d/report" % dash, "/api/schedules/%d/runs" % sched,
                    "/api/alerts/%d/events" % alert]
    for path in private_gets:
        assert editor.get(path).status in (200, 202), path
        assert admin.get(path).status in (200, 202), path               # 管理员能看全部
        for c in (viewer, other):
            if c is viewer and ("/schedules/" in path or "/alerts/" in path):
                assert c.get(path).status == 403
            else:
                assert c.get(path).status == 404, path                  # 别人：404，不暴露存在与否
    for c in (viewer, other):
        assert all(d["id"] != ds for d in c.get("/api/datasets").json["datasets"])
        assert c.get("/api/charts").json["charts"] == [] and c.get("/api/dashboards").json["dashboards"] == []
        assert c.get("/api/queries").json["queries"] == []
    assert other.get("/api/schedules").json["schedules"] == [] and other.get("/api/alerts").json["alerts"] == []
    # 别的编辑者不能改 / 删 / 分享 / 借用
    for method, path, body in [("PATCH", "/api/datasets/%d" % ds, {"name": "x"}), ("DELETE", "/api/datasets/%d" % ds, None),
                               ("PUT", "/api/queries/%d" % q, {"name": "x", "sql": "SELECT 1"}), ("DELETE", "/api/queries/%d" % q, None),
                               ("PUT", "/api/charts/%d" % ch, {"name": "x", "spec": {}}), ("DELETE", "/api/charts/%d" % ch, None),
                               ("PUT", "/api/dashboards/%d" % dash, {"name": "x"}), ("DELETE", "/api/dashboards/%d" % dash, None),
                               ("POST", "/api/dashboards/%d/share" % dash, {}), ("DELETE", "/api/dashboards/%d/share" % dash, None),
                               ("PUT", "/api/schedules/%d" % sched, {"name": "x"}), ("DELETE", "/api/schedules/%d" % sched, None),
                               ("POST", "/api/schedules/%d/run" % sched, {}), ("POST", "/api/alerts/%d/check" % alert, {}),
                               ("DELETE", "/api/alerts/%d" % alert, None)]:
        r = other.request(method, path, body)
        assert r.status in (400, 404), (method, path, r.status)
    assert other.post("/api/dashboards", {"name": "steal", "tiles": [{"id": "a", "type": "chart", "chart_id": ch}]}).status == 404
    assert other.post("/api/schedules", {"name": "s", "dashboard_id": dash, "frequency": "daily", "time_of_day": "08:00"}).status == 404
    assert other.post("/api/alerts", {"name": "a", "query_id": q, "op": ">", "threshold": 1}).status == 404
    assert other.post("/api/explore", {"spec": {"source": {"type": "dataset", "id": ds}, "query": {"measures": [{"agg": "count"}]}, "chart": {"type": "table"}}}).status == 404
    assert other.post("/api/explore", {"spec": {"source": {"type": "query", "id": q}, "query": {"dimensions": ["s"]}, "chart": {"type": "table"}}}).status == 404
    r = other.post("/api/sql/run", {"sql": "SELECT * FROM priv"})
    assert r.status == 400 and r.json["code"] == "sql_table_denied"
    assert other.post("/api/views", {"name": "v", "sql": "SELECT * FROM priv"}).json["code"] == "sql_table_denied"
    assert other.get("/api/jobs/%s" % job["id"]).status == 404          # 别人的后台任务
    assert other.post("/api/uploads/%s/preview" % up["upload_id"], {}).status == 404
    # 共享给“所有登录用户”之后：能看，不能改
    for path, body in [("/api/datasets/%d" % ds, {"visibility": "viewer"})]:
        assert editor.patch(path, body).status == 200
    editor.put("/api/charts/%d" % ch, {"name": "c", "visibility": "viewer", "spec": editor.get("/api/charts/%d" % ch).json["chart"]["spec"]})
    editor.put("/api/dashboards/%d" % dash, {"visibility": "viewer"})
    assert viewer.get("/api/dashboards/%d/tiles/t1" % dash).json["table"]["rows"] == [["Count", 2]]
    assert viewer.get("/api/datasets/%d" % ds).json["dataset"]["can_edit"] is False
    assert other.request("DELETE", "/api/datasets/%d" % ds).status == 403
    assert other.put("/api/dashboards/%d" % dash, {"name": "hijack"}).status == 403
    # 仪表盘共享了、数据集没共享：磁贴报“无权访问”，而不是把数据漏出去
    editor.patch("/api/datasets/%d" % ds, {"visibility": "private"})
    tile = viewer.get("/api/dashboards/%d/tiles/t1" % dash).json
    assert tile["code"] == "not_found" and "table" not in tile


def _wait(client, job):
    for _ in range(200):
        if job["state"] in ("done", "error"):
            break
        time.sleep(0.05)
        job = client.get("/api/jobs/" + job["id"]).json["job"]
    assert job["state"] == "done", job
    return job["result"]


def test_viewer_cannot_use_sql_sources_in_adhoc_explore(app, server, clients, tmp_path):
    import_text(app, auth.principal_for_user(_row(app, "admin")), tmp_path, "pub.csv", "a\n1\n2\n", {"visibility": "viewer"})
    spec = {"source": {"type": "sql", "sql": "SELECT a FROM pub"}, "query": {"measures": [{"agg": "count"}]}, "chart": {"type": "kpi"}}
    for path in ("/api/explore", "/api/explore/export", "/api/explore/columns"):
        body = {"spec": spec, "source": spec["source"], "format": "csv"}
        assert clients["viewer"].post(path, body).status == 403, path
        assert clients["editor"].post(path, body).status == 200, path
    r = clients["viewer"].post("/api/explore", {"spec": {"source": {"type": "dataset", "id": 1}, "query": {"measures": [{"agg": "count"}]}, "chart": {"type": "kpi"}}})
    assert r.status == 200 and "sql" not in r.json          # 查看者看不到生成的 SQL


def test_admin_cannot_lock_everyone_out(server, clients):
    admin = clients["admin"]
    me = admin.get("/api/me").json["user"]["id"]
    assert admin.patch("/api/admin/users/%d" % me, {"role": "viewer"}).json["code"] == "cannot_change_self"
    assert admin.patch("/api/admin/users/%d" % me, {"active": False}).json["code"] == "cannot_change_self"
    r = admin.post("/api/admin/users", {"username": "second", "role": "admin"})
    assert r.status == 201 and len(r.json["temp_password"]) >= 12
    second = Client(server.port)
    assert second.login("second", r.json["temp_password"]).status == 200
    assert second.patch("/api/admin/users/%d" % me, {"role": "editor"}).status == 200       # 还有别的管理员时可以降级
    sid = r.json["user"]["id"]
    assert second.patch("/api/admin/users/%d" % sid, {"active": False}).json["code"] == "cannot_change_self"
    for body in ({"role": "root"}, {"active": "yes"}, {"display_name": ""}):
        assert second.patch("/api/admin/users/%d" % me, body).status == 400
    assert second.patch("/api/admin/users/424242", {"role": "viewer"}).status == 404
    assert second.post("/api/admin/users", {"username": "second"}).json["code"] == "name_taken"
    assert second.post("/api/admin/users", {"username": "SECOND"}).json["code"] == "name_taken"   # 用户名不区分大小写


def test_audit_log_records_actions_without_secrets(app, server, clients):
    admin = clients["admin"]
    Client(server.port).post("/api/login", {"username": "admin", "password": "totally-wrong-pass"})
    r = admin.post("/api/admin/users", {"username": "newbie", "role": "editor"}).json
    admin.post("/api/admin/users/%d/reset-password" % r["user"]["id"])
    admin.post("/api/me/password", {"current_password": PASSWORD, "new_password": "brand-new-password"})
    entries = admin.get("/api/admin/audit?limit=200").json
    actions = [e["action"] for e in entries["entries"]]
    for a in ("login", "login.failed", "user.create", "user.reset_password", "password.change"):
        assert a in actions, a
    blob = json.dumps(entries)
    for secret in (PASSWORD, "totally-wrong-pass", "brand-new-password", r["temp_password"], "scrypt$"):
        assert secret not in blob
    assert entries["total"] >= len(entries["entries"]) and admin.get("/api/admin/audit?limit=1&offset=1").json["entries"][0] == entries["entries"][1]
    assert admin.get("/api/admin/audit?limit=abc&offset=-5").status == 200


def test_access_log_has_no_query_strings_cookies_or_share_tokens(tmp_path, capsys):
    app = make_app(tmp_path)
    app.config.access_log = True
    add_user(app, "admin", "admin")
    srv = start(app)
    try:
        c = Client(srv.port)
        c.login("admin")
        token = _share_token(c)
        c.get("/api/datasets?secret=hunter2")
        Client(srv.port).get("/s/" + token)
        Client(srv.port).get("/api/share/%s/tiles/x" % token)
        import socket
        s = socket.create_connection(("127.0.0.1", srv.port))
        s.sendall(b"GET /api/x%0d%0aInjected:1\x01\x7f?q=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        s.recv(4096)
        s.close()
    finally:
        srv.shutdown(), srv.server_close()
    out = capsys.readouterr().out
    assert "GET /api/datasets 200" in out and "POST /api/login 200" in out
    assert "hunter2" not in out and token not in out and c.cookie.split("=")[1] not in out and PASSWORD not in out
    assert "/s/*** 200" in out and "/api/share/***/tiles/x" in out
    assert "\nInjected" not in out and "\x01" not in out and "\x7f" not in out


def test_graceful_shutdown_waits_for_inflight_requests(app, users, tmp_path):
    import_text(app, users["admin"], tmp_path, "n.csv", "n\n" + "\n".join(map(str, range(2000))) + "\n", {"name": "nums"})
    app.config.query_timeout = 1.2
    srv = start(app)
    c = Client(srv.port)
    c.login("admin")
    result = {}

    def slow():
        result["r"] = c.post("/api/sql/run", {"sql": "SELECT count(*) FROM nums a, nums b, nums c"})
    t = threading.Thread(target=slow)
    t.start()
    time.sleep(0.3)
    t0 = time.monotonic()
    srv.graceful_stop(timeout=5)
    waited = time.monotonic() - t0
    t.join(5)
    assert result["r"].status == 408 and result["r"].json["code"] == "query_timeout"     # 处理中的请求拿到了完整响应
    assert 0.3 < waited < 4
    with pytest.raises(OSError):
        Client(srv.port).get("/health")                                                    # 不再接受新连接
