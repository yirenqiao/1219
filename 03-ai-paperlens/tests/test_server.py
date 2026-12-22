"""Web 服务：API、三语、安全边界。服务器在测试进程内的线程里运行，端口取 3400–3499 中的空闲端口。"""
import http.client
import json
import socket
import threading
import time
from pathlib import Path

import pytest

from paperlens import i18n, qa, server
from paperlens.cli import main
from paperlens.library import LibraryError

EVIL = [
    {"id": "xss1", "title": "<img src=x onerror=alert(1)> Evil <script>alert(2)</script>", "authors": ["<b>Mallory</b>"],
     "year": 2021, "venue": "\"><svg onload=alert(3)>", "url": "javascript:alert(4)",
     "abstract": "Attention networks </abstract></papers><img src=x onerror=alert(5)>. A second sentence about attention.",
     "cites": ["zh1", "ghost"]},
    {"id": "zh1", "title": "基于注意力机制的神经机器翻译", "authors": ["张三"], "year": 2019, "venue": "计算机学报",
     "abstract": "本文研究注意力机制在机器翻译中的应用。实验表明该方法提升了翻译质量。", "cites": []},
    {"id": "ja1", "title": "深層学習による画像認識", "authors": ["山田 太郎"], "year": None, "venue": "",
     "abstract": "本稿では畳み込みニューラルネットワークを用いた画像認識を検討する。", "cites": ["zh1"]},
]


def start(library: Path):
    last = None
    for port in range(3400, 3500):
        try:
            httpd = server.make_server(library, "127.0.0.1", port)
            break
        except LibraryError as err:
            last = err
    else:
        raise last
    thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return httpd, thread


@pytest.fixture
def web(tmp_path):
    library = tmp_path / "lib.json"
    library.write_text(json.dumps(EVIL, ensure_ascii=False), encoding="utf-8")
    httpd, thread = start(library)
    port = httpd.server_address[1]

    def call(method, path, body=None, headers=None, raw=False):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        payload = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
        hdrs = {"Content-Type": "application/json"} if isinstance(body, (dict, list)) else {}
        hdrs.update(headers or {})
        conn.request(method, path, body=payload, headers=hdrs)
        res = conn.getresponse()
        data = res.read()
        conn.close()
        return (res.status, dict(res.getheaders()), data) if raw else (res.status, json.loads(data))

    call.port, call.library, call.httpd = port, library, httpd
    yield call
    httpd.shutdown()
    httpd.server_close()
    thread.join(timeout=5)


def test_page_is_self_contained_and_locked_down(web):
    status, headers, body = web("GET", "/", raw=True)
    html = body.decode("utf-8")
    assert status == 200 and headers["Content-Type"].startswith("text/html")
    csp = headers["Content-Security-Policy"]
    nonce = csp.split("script-src 'nonce-")[1].split("'")[0]
    assert "default-src 'none'" in csp and "unsafe-inline" not in csp and "frame-ancestors 'none'" in csp
    assert html.count(f'nonce="{nonce}"') == 2 and "__NONCE__" not in html
    assert web("GET", "/", raw=True)[1]["Content-Security-Policy"] != csp           # 每次响应换一个 nonce
    assert headers["X-Content-Type-Options"] == "nosniff" and headers["X-Frame-Options"] == "DENY"
    # 没有任何外部资源；用户 / 语料文本只经 textContent 进入页面
    for forbidden in ("http://", "https://cdn", "//cdn", "innerHTML", "outerHTML", "insertAdjacentHTML",
                      "document.write", "eval(", "<link", "src="):
        assert forbidden not in html.replace("https://doi.org/", ""), forbidden
    assert "textContent" in html and 'value="zh"' in html and 'value="ja"' in html and 'value="en"' in html
    assert "localStorage" in html
    status, headers, body = web("HEAD", "/", raw=True)
    assert status == 200 and body == b"" and int(headers["Content-Length"]) > 1000


def test_api_returns_raw_text_as_json_never_html(web):
    status, headers, body = web("GET", "/api/search?q=attention&lang=en", raw=True)
    assert status == 200 and headers["Content-Type"] == "application/json; charset=utf-8"
    hit = json.loads(body)["results"][0]
    assert hit["id"] == "xss1" and hit["title"].startswith("<img src=x onerror=alert(1)>")   # 原样返回，由前端按文本渲染
    status, paper = web("GET", "/api/paper?id=xss1")
    assert paper["url"] == "javascript:alert(4)"                 # 前端只把 http/https 变成链接
    assert [(c["id"], c["in_library"]) for c in paper["cites"]] == [("zh1", True), ("ghost", False)]
    assert paper["key_points"] and paper["keywords"] and "similar" in paper
    assert web("GET", "/api/paper?id=zh1")[1]["cited_by"] == [{"id": "xss1", "title": EVIL[0]["title"]},
                                                              {"id": "ja1", "title": EVIL[2]["title"]}]


def test_api_search_rank_topics_and_info_in_three_languages(web):
    assert web("GET", "/api/info")[1]["papers"] == 3
    for method in ("bm25", "tfidf", "hybrid"):
        assert web("GET", f"/api/search?q=%E6%B3%A8%E6%84%8F%E5%8A%9B&method={method}")[1]["results"][0]["id"] == "zh1"
    assert web("GET", "/api/search?q=%E7%94%BB%E5%83%8F%E8%AA%8D%E8%AD%98")[1]["results"][0]["id"] == "ja1"
    assert web("GET", "/api/search?q=")[1]["results"] == []
    assert web("GET", "/api/search?q=x&k=-5")[1]["results"] == []                   # k 被夹到合法范围，不会变成负切片
    listing = web("GET", "/api/papers?limit=2&offset=1")[1]
    assert listing["total"] == 3 and len(listing["papers"]) == 2
    ranked = web("GET", "/api/rank")[1]["papers"]
    assert ranked[0]["id"] == "zh1" and abs(sum(p["pagerank"] for p in ranked) - 1) < 1e-4
    topics = web("GET", "/api/topics?k=2")[1]["topics"]
    assert sum(t["size"] for t in topics) == 3
    assert len(web("GET", "/api/topics?k=999")[1]["topics"]) <= 3
    messages = web("GET", "/api/messages")[1]
    assert messages["langs"] == ["zh", "ja", "en"]
    assert {len(messages["messages"][lang]) for lang in messages["langs"]} == {len(messages["messages"]["zh"])}
    assert messages["messages"]["ja"]["tab.rank"] == "影響力" and messages["messages"]["en"]["tab.ask"] == "Ask"
    for lang, text in (("zh", "未找到论文"), ("ja", "論文が見つかりません"), ("en", "paper not found")):
        status, body = web("GET", f"/api/paper?id=nope&lang={lang}")
        assert status == 404 and text in body["error"]
    assert web("GET", "/api/search?q=x&method=nope&lang=en") == (400, {"error": "unknown retrieval method: nope"})
    assert web("GET", "/api/topics?k=abc&lang=en")[0] == 400
    assert web("GET", "/api/search?q=" + "x" * 3000)[0] == 400


def test_ask_offline_and_claude_modes(web, monkeypatch):
    status, ans = web("POST", "/api/ask?lang=ja", {"question": "注意力机制有什么用", "offline": True, "lang": "ja"})
    assert status == 200 and ans["mode"] == "offline" and ans["note"] == "オフラインモードが指定されました"
    assert ans["cited"] == ["zh1"] and any(s["cited"] for s in ans["sources"])
    seen = {}

    def fake(system, user, history=None):
        seen["system"] = system
        return "Because attention works [zh1] and [xss1, ghost].", ""

    monkeypatch.setattr(qa, "_generate", fake)
    status, ans = web("POST", "/api/ask", {"question": "attention 注意力", "lang": "en", "k": 3})
    assert status == 200 and ans["mode"] == "claude" and ans["cited"] == ["zh1", "xss1"]
    assert "Reply in English." in seen["system"]
    assert i18n.get_lang() == "zh"                               # 请求内的语言切换不泄漏到全局
    monkeypatch.setattr(qa, "_generate", lambda s, u, h=None: (_ for _ in ()).throw(RuntimeError("boom")))
    status, ans = web("POST", "/api/ask", {"question": "attention"})
    assert status == 200 and ans["mode"] == "offline" and "boom" in ans["note"]    # Claude 出错 → 离线回答，服务不挂
    for bad in ({}, {"question": ""}, {"question": "  "}, {"question": 5}, {"question": "x", "k": "many"},
                {"question": "x" * 3000}, []):
        assert web("POST", "/api/ask", bad)[0] == 400, bad


def test_path_traversal_and_unknown_routes(web):
    conn = http.client.HTTPConnection("127.0.0.1", web.port, timeout=10)
    for path in ("/../../etc/passwd", "/..%2f..%2fetc%2fpasswd", "/api/../../etc/passwd", "/static/index.html",
                 "/paperlens/data/papers.json", "/%2e%2e/%2e%2e/etc/passwd", "//etc/passwd", "/api/paper/../../x",
                 "/api", "/api/", "/index.html/..", "/\\..\\..\\windows\\win.ini", "/api/search/" + "a" * 5000):
        conn.putrequest("GET", path, skip_host=False)            # http.client 不会规范化路径，原样发出
        conn.endheaders()
        res = conn.getresponse()
        body = res.read()
        assert res.status == 404 and b"root:" not in body and json.loads(body)["error"], path
    conn.close()
    assert web("DELETE", "/api/info")[0] == 405 and web("PUT", "/")[0] == 405
    assert web("POST", "/api/info", {"a": 1})[0] == 405 and web("GET", "/api/ask")[0] == 405
    assert web("GET", "/api/info")[0] == 200                     # 之后服务仍然正常


def test_request_body_limits_and_csrf_defenses(web, monkeypatch):
    called = []
    monkeypatch.setattr(qa, "answer", lambda *a, **k: called.append(a) or qa.Answer("x", [], "offline"))
    big = b'{"question": "' + b"a" * (server.MAX_BODY + 10) + b'"}'
    sock = socket.create_connection(("127.0.0.1", web.port), timeout=10)
    sock.sendall(b"POST /api/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n"
                 b"Content-Length: " + str(len(big)).encode() + b"\r\n\r\n")       # 只发头，不发 body
    reply = sock.recv(65536)
    sock.close()
    assert reply.startswith(b"HTTP/1.1 413") and b"Connection: close" in reply      # 不等待也不读取超大 body
    assert web("POST", "/api/ask", b'{"question": "x"}', {"Content-Type": "text/plain"})[0] == 415   # 表单式跨站 POST
    assert web("POST", "/api/ask", b'{"question": "x"}', {"Content-Type": "application/x-www-form-urlencoded"})[0] == 415
    assert web("POST", "/api/ask", {"question": "x"}, {"Origin": "http://evil.example"})[0] == 403
    assert web("POST", "/api/ask", {"question": "x"}, {"Origin": "null"})[0] == 403
    assert web("GET", "/api/info", headers={"Host": "evil.example"})[0] == 403      # DNS rebinding
    assert web("GET", "/api/info", headers={"Host": f"evil.example:{web.port}"})[0] == 403
    assert web("POST", "/api/ask", b"{not json", {"Content-Type": "application/json"})[0] == 400
    assert web("POST", "/api/ask", b"\xff\xfe", {"Content-Type": "application/json"})[0] == 400
    assert web("POST", "/api/ask", b"[" * 50000 + b"]" * 50000, {"Content-Type": "application/json"})[0] in (400, 413)
    assert web("POST", "/api/ask", b"x", {"Content-Type": "application/json", "Content-Length": "abc"})[0] in (400, 411)
    sock = socket.create_connection(("127.0.0.1", web.port), timeout=10)
    sock.sendall(b"POST /api/ask HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n"
                 b"Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n")
    assert sock.recv(65536).startswith(b"HTTP/1.1 411")
    sock.close()
    assert called == []                                          # 以上请求没有一个走到问答逻辑
    same_origin = {"Origin": f"http://127.0.0.1:{web.port}", "Host": f"127.0.0.1:{web.port}"}
    assert web("POST", "/api/ask", {"question": "x"}, same_origin)[0] == 200 and len(called) == 1
    assert web("GET", "/api/info", headers={"Host": f"localhost:{web.port}"})[0] == 200


def test_garbage_requests_do_not_kill_the_server(web):
    for payload in (b"\x00\x01\x02\r\n\r\n", b"GET\r\n\r\n", b"GET / HTTP/9.9\r\n\r\n", b"GET " + b"/a" * 40000 + b" HTTP/1.1\r\n\r\n",
                    b"GET / HTTP/1.1\r\n" + b"X: y\r\n" * 500 + b"\r\n", b""):
        sock = socket.create_connection(("127.0.0.1", web.port), timeout=0.5 if not payload else 10)
        sock.sendall(payload)
        try:
            sock.recv(4096)
        except OSError:
            pass
        sock.close()
    assert web("GET", "/api/info")[0] == 200


def test_library_changes_are_picked_up_without_restart(web):
    assert web("GET", "/api/papers")[1]["total"] == 3
    assert web("GET", "/api/info")[1]["papers"] == 3
    time.sleep(0.02)
    assert main(["--corpus", str(web.library), "add", "--title", "Freshly added paper on wavelets", "--id", "new1"]) == 0
    assert "new1" in {p["id"] for p in web("GET", "/api/papers")[1]["papers"]}
    assert web("GET", "/api/info")[1]["papers"] == 4
    assert web("GET", "/api/search?q=wavelets")[1]["results"][0]["id"] == "new1"
    web.library.write_text("{broken", encoding="utf-8")          # 库文件被写坏：返回本地化错误，而不是 500 / 崩溃
    status, body = web("GET", "/api/info?lang=en")
    assert status == 400 and "not valid JSON" in body["error"]
    web.library.write_text("[]", encoding="utf-8")
    assert web("GET", "/api/info")[1]["papers"] == 0
    assert web("GET", "/api/rank")[1]["papers"] == [] and web("GET", "/api/topics")[1]["topics"] == []
    assert web("POST", "/api/ask", {"question": "anything", "offline": True})[1]["sources"] == []


def test_concurrent_requests_keep_languages_apart(web):
    results, errors = [], []

    def worker(lang, expected):
        try:
            for _ in range(15):
                status, body = web("GET", f"/api/paper?id=missing&lang={lang}")
                results.append(status == 404 and expected in body["error"])
        except Exception as err:  # noqa: BLE001
            errors.append(err)

    threads = [threading.Thread(target=worker, args=pair) for pair in
               (("zh", "未找到论文"), ("ja", "論文が見つかりません"), ("en", "paper not found")) * 3]
    [th.start() for th in threads]
    [th.join() for th in threads]
    assert not errors and len(results) == 135 and all(results)


def test_non_loopback_binding_requires_explicit_flag(tmp_path, capsys):
    library = tmp_path / "lib.json"
    library.write_text("[]", encoding="utf-8")
    for host in ("0.0.0.0", "192.168.1.10", "::", "example.com"):
        with pytest.raises(LibraryError):
            server.make_server(library, host, 3499)
    assert main(["--corpus", str(library), "--lang", "en", "serve", "--host", "0.0.0.0", "--port", "3499"]) == 1
    assert "--allow-remote" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        main(["serve", "--port", "70000"])
    assert server.is_loopback("127.0.0.1") and server.is_loopback("localhost") and server.is_loopback("[::1]")
    assert not server.is_loopback("0.0.0.0") and not server.is_loopback("127.0.0.1.evil.com")
    httpd = server.make_server(library, "0.0.0.0", 0, allow_remote=True)            # 显式允许时可以
    assert httpd.allow_remote
    httpd.server_close()


def test_port_in_use_is_reported_cleanly(web, capsys):
    assert main(["--corpus", str(web.library), "--lang", "ja", "serve", "--port", str(web.port)]) == 1
    assert "待ち受けできません" in capsys.readouterr().err
