package pulsewatch.test;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;
import pulsewatch.util.TimeSource;

/** 对抗性测试：CSRF、会话、限速、路径穿越、畸形请求、超大请求体、慢速连接、XSS 载荷、SSRF 开关。 */
public final class SecurityTest {
    private SecurityTest() {}

    /** 用原始套接字发送请求，返回完整响应文本（HttpClient 会规范化路径，测不了穿越）。 */
    static String raw(int port, String request) throws Exception {
        try (Socket s = new Socket("127.0.0.1", port)) {
            s.setSoTimeout(8000);
            OutputStream os = s.getOutputStream();
            os.write(request.getBytes(StandardCharsets.ISO_8859_1));
            os.flush();
            s.shutdownOutput();
            InputStream in = s.getInputStream();
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        } catch (java.net.SocketException | java.net.SocketTimeoutException e) {
            return "";
        }
    }

    static String rawGet(int port, String path) throws Exception {
        return raw(port, "GET " + path + " HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n");
    }

    public static void testSecurityHeadersAndCsp() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client c = h.anon();
            for (String path : new String[] {"/", "/status", "/js/app.js", "/style.css", "/api/session", "/health", "/nope", "/api/nope"}) {
                Client.Resp r = c.get(path);
                String csp = r.header("content-security-policy");
                T.check(csp != null, "CSP on " + path);
                T.contains(csp, "default-src 'self'", "default-src");
                T.contains(csp, "script-src 'self'", "script-src");
                T.notContains(csp, "unsafe-inline", "no unsafe-inline");
                T.notContains(csp, "unsafe-eval", "no unsafe-eval");
                T.contains(csp, "frame-ancestors 'none'", "no framing");
                T.eq("nosniff", r.header("x-content-type-options"), "nosniff on " + path);
                T.eq("DENY", r.header("x-frame-options"), "frame options on " + path);
                T.eq("no-referrer", r.header("referrer-policy"), "referrer policy on " + path);
            }
            T.contains(c.get("/").header("content-type"), "text/html", "html type");
            T.contains(c.get("/js/app.js").header("content-type"), "javascript", "js type");
            T.eq("no-store", c.get("/api/session").header("cache-control"), "API responses are not cached");
            // 页面本身没有内联脚本 / 事件属性 / 内联样式
            for (String page : new String[] {"/", "/status"}) {
                String html = c.get(page).body;
                T.check(!html.matches("(?s).*<script(?![^>]*\\bsrc=)[^>]*>.*"), "no inline script in " + page);
                T.check(!html.matches("(?s).*\\son[a-z]+\\s*=.*"), "no inline event handlers in " + page);
                T.notContains(html, "style=", "no inline styles in " + page);
            }
        }
    }

    public static void testStaticPathTraversal() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            int p = h.port();
            T.contains(rawGet(p, "/js/app.js"), "200 OK", "sanity: static file served");
            String[] attacks = {
                "/../../../../etc/passwd", "/..%2f..%2f..%2fetc%2fpasswd", "/%2e%2e/%2e%2e/etc/passwd", "/js/../../../etc/passwd",
                "/js/..%2f..%2f..%2f..%2fetc/passwd", "/....//....//etc/passwd", "/js/%2e%2e%2f%2e%2e%2fMain.class", "/..\\..\\windows\\win.ini",
                "/i18n/..%5c..%5c..%5cMain.class", "/index.html%00.js", "/js/app.js%00", "//etc/passwd", "/js//app.js", "/.env", "/.git/config",
                "/js/", "/js", "/i18n/en.json/..", "/pulsewatch/Main.class", "/../i18n/messages_en.properties", "/%c0%ae%c0%ae/etc/passwd",
                "/js/app.js/../../../core/App.class", "/META-INF/MANIFEST.MF", "/index.html/", "/STYLE.CSS.bak",
            };
            for (String a : attacks) {
                String res = rawGet(p, a);
                T.notContains(res, "root:", "passwd leaked via " + a);
                T.notContains(res, "Main-Class", "manifest leaked via " + a);
                T.notContains(res, "error.required", "server-side resources leaked via " + a);
                T.check(res.isEmpty() || res.contains(" 404 ") || res.contains(" 400 "), "traversal attempt must be 404/400: " + a + " -> " + res.split("\r\n")[0]);
            }
            T.contains(rawGet(p, "/health"), "\"status\":\"ok\"", "server alive afterwards");
        }
    }

    public static void testCsrfProtection() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            String body = Json.write(ApiTest.httpMonitor("csrf", "http://127.0.0.1:1/"));
            String token = a.csrf;
            a.csrf = null;
            T.eq("csrf", a.send("POST", "/api/monitors", body, "application/json").code(), "cookie without CSRF token rejected");
            T.eq("csrf", a.send("POST", "/api/monitors", body, "application/json", "X-CSRF-Token", "guess").code(), "wrong CSRF token rejected");
            T.eq("csrf", a.send("DELETE", "/api/monitors/1", null, null).code(), "DELETE needs it too");
            T.eq("csrf", a.send("POST", "/api/logout", null, null).code(), "forced logout blocked");
            a.csrf = token;
            T.eq("csrf", a.send("POST", "/api/monitors", body, "application/json", "Origin", "https://evil.example").code(), "foreign Origin rejected even with a valid token");
            T.eq("csrf", a.send("POST", "/api/monitors", body, "application/json", "Origin", "null").code(), "opaque Origin rejected");
            T.eq("csrf", a.send("POST", "/api/monitors", body, "application/json", "Sec-Fetch-Site", "cross-site").code(), "cross-site fetch metadata rejected");
            T.eq(415, a.send("POST", "/api/monitors", body, "text/plain").status, "form-compatible content types refused");
            T.eq(415, a.send("POST", "/api/monitors", "name=x", "application/x-www-form-urlencoded").status, "urlencoded refused");
            T.eq(0, h.app.meta.count("monitors"), "none of the forged requests had any effect");
            T.eq(201, a.send("POST", "/api/monitors", body, "application/json", "Origin", a.base).status, "same-origin request with token works");
            // 登录接口本身也不能被跨站表单调用
            Client x = h.anon();
            T.eq(415, x.send("POST", "/api/login", "{\"username\":\"admin\",\"password\":\"" + Harness.ADMIN_PW + "\"}", "text/plain").status, "login CSRF via text/plain form blocked");
            T.eq("csrf", x.send("POST", "/api/login", "{}", "application/json", "Origin", "https://evil.example").code(), "login from foreign origin blocked");
            // GET 永远没有副作用
            T.eq(405, a.get("/api/logout").status, "no state change via GET");
            T.eq(405, a.get("/api/monitors/1/pause").status, "no pause via GET");
        }
    }

    public static void testLoginRateLimitAndTiming() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            h.admin();
            Client c = h.anon();
            for (int i = 0; i < 5; i++) {
                Client.Resp r = c.login("admin", "wrong-password-" + i);
                T.eq(401, r.status, "attempt " + i);
                T.eq("bad_credentials", r.code(), "same code for wrong password");
            }
            Client.Resp r = c.login("admin", Harness.ADMIN_PW);
            T.eq(429, r.status, "locked out after 5 failures, even with the right password");
            T.check(r.header("retry-after") != null, "Retry-After present");
            T.eq("bad_credentials", c.login("nobody", "whatever-password").code(), "unknown user gives the same answer as a wrong password");
            // 默认不信任 X-Forwarded-For：伪造这个头换"来源 IP"绕不过限速
            Client.Resp spoof = c.send("POST", "/api/login", Json.write(Json.obj("username", "admin", "password", Harness.ADMIN_PW)), "application/json", "X-Forwarded-For", "203.0.113.77");
            T.eq(429, spoof.status, "spoofed X-Forwarded-For does not reset the limiter");
            T.notContains(h.app.audit.tail(50).toString(), "203.0.113.77", "and is not recorded as the client address");
            T.contains(h.app.audit.tail(50).toString(), "login.failed", "failed logins are audited");
            T.notContains(h.app.audit.tail(50).toString(), "wrong-password", "attempted passwords are never logged");
        }
        // 假时钟：锁定窗口过去后恢复
        TimeSource.Fake clock = new TimeSource.Fake(EngineTest.T0);
        try (Harness h = new Harness(clock, false, false)) {
            h.admin();
            Client c = h.anon();
            for (int i = 0; i < 5; i++) c.login("admin", "nope-nope-nope");
            T.eq(429, c.login("admin", Harness.ADMIN_PW).status, "locked");
            clock.advance(11 * 60_000);
            T.eq(200, c.login("admin", Harness.ADMIN_PW).status, "unlocked after the window");
            // 每个 IP 的总量限制：换用户名也绕不过去
            for (int i = 0; i < 40; i++) c.login("user" + i, "nope-nope-nope");
            T.eq(429, c.login("admin", Harness.ADMIN_PW).status, "per-IP limit stops username spraying");
        }
    }

    public static void testSessionFixationLogoutAndExpiry() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(EngineTest.T0);
        try (Harness h = new Harness(clock, false, false)) {
            h.admin();
            Client c = h.anon();
            c.cookie = "pw_sid=attacker-chosen-session-id";
            T.eq(200, c.login("admin", Harness.ADMIN_PW).status, "login");
            T.check(!c.cookie.contains("attacker-chosen"), "server issued its own fresh session id");
            Client attacker = h.anon();
            attacker.cookie = "pw_sid=attacker-chosen-session-id";
            T.eq(401, attacker.get("/api/monitors").status, "the pre-set id is worthless");
            // 再次登录会换新 id，旧的立即作废
            String first = c.cookie;
            T.eq(200, c.login("admin", Harness.ADMIN_PW).status, "re-login");
            T.check(!first.equals(c.cookie), "session id rotated on login");
            Client old = h.anon();
            old.cookie = first;
            T.eq(401, old.get("/api/monitors").status, "previous session id invalidated");
            // 登出
            String sid = c.cookie;
            Client.Resp out = c.post("/api/logout", null);
            T.eq(200, out.status, "logout");
            T.contains(out.raw.headers().firstValue("set-cookie").orElse(""), "Max-Age=0", "cookie cleared");
            Client replay = h.anon();
            replay.cookie = sid;
            T.eq(401, replay.get("/api/monitors").status, "session unusable after logout");
            // 过期
            Client d = h.anon();
            d.login("admin", Harness.ADMIN_PW);
            clock.advance(11 * 3_600_000L);
            T.eq(200, d.get("/api/monitors").status, "valid within lifetime");
            clock.advance(2 * 3_600_000L);
            T.eq(401, d.get("/api/monitors").status, "expired after 12 hours");
            T.eq(false, d.get("/api/session").json().get("authenticated"), "session endpoint agrees");
        }
    }

    public static void testMalformedAndOversizedBodies() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            for (String bad : new String[] {"{", "[]", "\"str\"", "nul", "{\"name\":}", "{\"a\":1}trailing", "[".repeat(100_000), "{\"name\":\"\u0000\"}"}) {
                Client.Resp r = a.send("POST", "/api/monitors", bad, "application/json");
                T.eq(400, r.status, "malformed JSON -> 400: " + (bad.length() > 20 ? bad.substring(0, 20) : bad));
            }
            T.eq("invalid_json", a.send("POST", "/api/monitors", "{\"name\":\"\\ud800\"", "application/json").code(), "truncated");
            // 非法 UTF-8
            String res = raw(h.port(), "POST /api/monitors HTTP/1.1\r\nHost: x\r\nCookie: " + a.cookie + "\r\nX-CSRF-Token: " + a.csrf
                    + "\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"name\":\"\u00ff\u00fe\"}");
            T.contains(res, " 400 ", "invalid UTF-8 rejected");
            // 类型错乱不应变成 500
            Object[] weird = {Json.obj("name", List.of(1), "type", "http", "url", "http://x"), Json.obj("name", "x", "type", 5, "url", "http://x"),
                Json.obj("name", "x", "type", "http", "url", Json.obj("a", 1)), Json.obj("name", "x", "type", "http", "url", "http://x", "tags", "notalist"),
                Json.obj("name", "x", "type", "http", "url", "http://x", "headers", List.of("a")), Json.obj("name", "x", "type", "http", "url", "http://x", "intervalSec", 1e308),
                Json.obj("name", "x", "type", "http", "url", "http://x", "headers", Json.obj("X", 5)), Json.obj("name", "x", "type", "http", "url", "http://x", "followRedirects", "yes"),
                Json.obj("name", "x", "type", "http", "url", "http://[::1", "tags", List.of(Json.obj()))};
            for (Object w : weird) {
                Client.Resp r = a.post("/api/monitors", w);
                T.eq(400, r.status, "type confusion -> 400, got " + r.status + " for " + Json.write(w));
            }
            for (String path : new String[] {"/api/rules", "/api/maintenance", "/api/channels", "/api/users", "/api/tokens"}) {
                T.eq(400, a.post(path, Json.obj("name", Json.obj("x", 1), "events", "nope", "channelIds", "x", "days", "x", "scope", 4)).status, "garbage to " + path);
            }
            T.eq(400, a.put("/api/settings", Json.obj("statusPage", "on")).status, "garbage settings");
            T.eq(400, a.put("/api/settings", Json.obj("statusPage", Json.obj("title", "t", "sections", List.of(1, 2)))).status, "garbage sections");
            // 超大请求体
            String big = "{\"name\":\"" + "x".repeat(2 * 1024 * 1024) + "\"}";
            Client.Resp r = a.send("POST", "/api/monitors", big, "application/json");
            T.eq(413, r.status, "2 MB body rejected");
            T.eq("body_too_large", r.code(), "code");
            // 分块传输绕过 Content-Length 检查也不行
            StringBuilder chunked = new StringBuilder("POST /api/monitors HTTP/1.1\r\nHost: x\r\nCookie: " + a.cookie + "\r\nX-CSRF-Token: " + a.csrf
                    + "\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
            String piece = "y".repeat(65536);
            for (int i = 0; i < 40; i++) chunked.append("10000\r\n").append(piece).append("\r\n");
            chunked.append("0\r\n\r\n");
            res = raw(h.port(), chunked.toString());
            T.check(res.isEmpty() || res.contains(" 413 "), "chunked oversize rejected: " + res.split("\r\n")[0]);
            T.eq(0, h.app.meta.count("monitors"), "nothing created");
            T.eq(200, a.get("/health").status, "server healthy afterwards");
        }
    }

    public static void testMalformedHttpAndSlowClients() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            int p = h.port();
            String[] junk = {"\r\n\r\n", "GET\r\n\r\n", "GET / HTTP/9.9\r\n\r\n", "BLAH /api/session HTTP/1.1\r\nHost: x\r\n\r\n", "GET /%zz HTTP/1.1\r\nHost: x\r\n\r\n",
                "GET /api/session?a=%zz&b=%&c HTTP/1.1\r\nHost: x\r\n\r\n", "GET /api/session HTTP/1.1\r\nHost: x\r\nContent-Length: -5\r\n\r\n",
                "POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: abc\r\n\r\n{}",
                "GET / HTTP/1.1\r\n" + "X-Junk: y\r\n".repeat(500) + "\r\n", "GET /" + "a".repeat(100_000) + " HTTP/1.1\r\nHost: x\r\n\r\n",
                "\u0000\u0001\u0002\u0003\u0004 binary garbage \u00ff\u00fe", "GET /api/monitors/1/series?range=" + "9".repeat(5000) + " HTTP/1.1\r\nHost: x\r\n\r\n"};
            for (String j : junk) {
                String res = raw(p, j);
                T.notContains(res, " 500 ", "malformed HTTP must not cause a 500: " + j.substring(0, Math.min(30, j.length())).trim());
                // JDK 自带的 400 页面可能带一个异常类名，但不能有堆栈或我们自己的类名
                T.notContains(res, "\tat ", "no stack traces leak");
                T.notContains(res, "pulsewatch.", "no internal class names leak");
            }
            T.contains(rawGet(p, "/health"), "\"status\":\"ok\"", "alive after garbage");
            // 慢速连接：开 150 个只发半个请求头的连接，服务仍然能响应正常请求
            List<Socket> slow = new ArrayList<>();
            try {
                for (int i = 0; i < 150; i++) {
                    Socket s = new Socket("127.0.0.1", p);
                    s.getOutputStream().write("GET /api/session HTTP/1.1\r\nHost: x\r\nX-Slow: ".getBytes(StandardCharsets.US_ASCII));
                    s.getOutputStream().flush();
                    slow.add(s);
                }
                long t0 = System.currentTimeMillis();
                T.eq(200, h.anon().get("/health").status, "healthy while slow clients are connected");
                long took = System.currentTimeMillis() - t0;
                T.check(took < 1500, "and responds promptly, took " + took + "ms");
                // 服务端应在请求读取超时后主动断开它们（测试里把超时设成了 3 秒）
                Socket probe = slow.get(0);
                probe.setSoTimeout(12_000);
                int b;
                try {
                    b = probe.getInputStream().read();
                } catch (java.net.SocketTimeoutException e) {
                    b = 0;
                } catch (java.io.IOException e) {
                    b = -1;
                }
                T.check(b == -1, "server closes connections that never finish their request headers");
            } finally {
                for (Socket s : slow) s.close();
            }
            // 慢读：请求一个大响应但不读，服务不能被拖住
            Socket lazy = new Socket("127.0.0.1", p);
            lazy.getOutputStream().write(("GET /js/app.js HTTP/1.1\r\nHost: x\r\n\r\n").repeat(50).getBytes(StandardCharsets.US_ASCII));
            T.eq(200, h.anon().get("/health").status, "healthy while a client refuses to read");
            lazy.close();
        }
    }

    /** 标签最长 32 个字符且不能含逗号：把载荷裁成合法的标签。 */
    private static String tag(String payload) {
        String t = payload.replace(",", ";").strip();
        return t.length() > 32 ? t.substring(0, 32).strip() : t;
    }

    public static void testXssPayloadsAreStoredAsDataAndEscapedInJson() throws Exception {
        String[] payloads = {"<script>alert(1)</script>", "\"><img src=x onerror=alert(1)>", "';alert(1)//", "</script><svg onload=alert(1)>",
            "javascript:alert(1)", "{{constructor.constructor('alert(1)')()}}", "<a href=\"javascript:alert(1)\">x</a>", "--><!--"};
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            // 行分隔符、双向覆盖符这类"看不见"的字符不允许出现在名称里
            for (String sneaky : new String[] {"a\u2028b", "a\u2029b", "safe\u202Etxt.exe", "a\u0085b", "a\u2066b"}) {
                T.eq("invalid", a.post("/api/monitors", Json.obj("name", sneaky, "type", "push")).code(), "invisible control characters rejected in names");
                T.eq("invalid", a.post("/api/monitors", Json.obj("name", "ok", "type", "push", "tags", List.of(sneaky))).code(), "and in tags");
            }
            for (String pl : payloads) {
                Client.Resp r = a.post("/api/monitors", Json.obj("name", pl, "type", "http", "url", "http://127.0.0.1:1/?q=%3Cscript%3E", "tags", List.of(tag(pl)),
                        "keyword", pl, "body", pl));
                T.eq(201, r.status, "payload accepted as plain data: " + r.body);
                T.eq(pl, r.json().get("name"), "round-trips exactly");
                T.eq(List.of(tag(pl)), r.json().get("tags"), "tag round-trips exactly");
                T.eq(pl, r.json().get("keyword"), "keyword round-trips exactly");
                T.eq(201, a.post("/api/channels", Json.obj("name", pl, "type", "file", "file", "x.log")).status, "channel name");
                T.eq(201, a.post("/api/maintenance", Json.obj("name", pl, "type", "once", "timezone", "UTC", "start", "2030-01-01T00:00", "end", "2030-01-02T00:00", "scope", "tag", "tags", List.of(tag(pl)))).status, "window name");
                T.eq(201, a.post("/api/tokens", Json.obj("name", pl, "role", "viewer")).status, "token name");
            }
            a.put("/api/settings", Json.obj("instanceName", payloads[0], "statusPage", Json.obj("enabled", true, "title", payloads[1], "description", payloads[3],
                    "sections", List.of(Json.obj("name", payloads[0], "monitorIds", List.of(2L, 3L))))));
            for (String path : new String[] {"/api/monitors", "/api/channels", "/api/maintenance", "/api/tokens", "/api/audit", "/api/session", "/api/public/status", "/api/export", "/api/dashboard"}) {
                Client.Resp r = a.get(path);
                T.eq(200, r.status, path);
                T.contains(r.header("content-type"), "application/json", path + " is JSON, never HTML");
                T.notContains(r.body, "<", "no raw < in " + path);
                T.notContains(r.body, ">", "no raw > in " + path);
                T.notContains(r.body, "\u2028", "no raw line separator in " + path);
            }
            // 错误消息里回显的内容同样被转义
            Client.Resp e = a.post("/api/monitors", Json.obj("name", "x", "type", "http", "url", "http://x", "headers", Json.obj("<script>", "v")));
            T.eq("invalid_header", e.code(), "bad header");
            T.notContains(e.body, "<script>", "reflected value escaped");
            T.contains(h.anon().get("/api/login").body, "error", "405 body is JSON");
            // 指标输出是 text/plain，名称里的换行不能伪造新的指标行
            a.post("/api/monitors", Json.obj("name", "evil\" } 1 # x", "type", "push"));
            Client.Resp m = a.get("/metrics");
            for (String line : m.body.split("\n")) {
                T.check(line.startsWith("#") || line.matches("^pulsewatch_[a-z0-9_]+(\\{.*\\})? [-0-9.eE]+$"), "well-formed metric line: " + line);
            }
        }
    }

    public static void testSsrfDenySwitch() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, true, false); Servers.Web internal = new Servers.Web()) {
            Client a = h.admin();
            T.eq(true, a.get("/api/session").json().get("denyPrivateTargets"), "UI is told about the policy");
            long id = a.post("/api/monitors", Json.obj("name", "internal", "type", "http", "url", internal.url("/admin"), "intervalSec", 60)).id();
            Client.Resp r = a.post("/api/monitors/" + id + "/check", null);
            T.eq("down", r.json().get("status"), "blocked target reports down");
            T.eq("blocked_target", r.json().get("message"), "with an explicit reason");
            long tcp = a.post("/api/monitors", Json.obj("name", "meta", "type", "tcp", "host", "169.254.169.254", "port", 80)).id();
            T.eq("blocked_target", a.post("/api/monitors/" + tcp + "/check", null).json().get("message"), "cloud metadata address blocked");
            long ch = a.post("/api/channels", Json.obj("name", "hook", "type", "webhook", "url", internal.url("/hook"))).id();
            Client.Resp t = a.post("/api/channels/" + ch + "/test", null);
            T.eq(false, t.json().get("ok"), "webhook to a private address refused");
            T.contains((String) t.json().get("error"), "network policy", "reason");
            T.eq(0, internal.requests.size(), "the internal server never received anything");
        }
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false); Servers.Web internal = new Servers.Web()) {
            Client a = h.admin();
            long id = a.post("/api/monitors", Json.obj("name", "internal", "type", "http", "url", internal.url("/"), "intervalSec", 60)).id();
            T.eq("up", a.post("/api/monitors/" + id + "/check", null).json().get("status"), "default policy allows private targets (documented)");
        }
    }

    public static void testLimitsAndAbuse() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            h.app.cfg.maxMonitors = 3;
            Client a = h.admin();
            long mid = 0;
            for (int i = 0; i < 3; i++) {
                Client.Resp cr = a.post("/api/monitors", Json.obj("name", "m" + i, "type", "push"));
                T.eq(201, cr.status, "create " + i);
                mid = cr.id();
            }
            T.eq("limit_reached", a.post("/api/monitors", Json.obj("name", "m4", "type", "push")).code(), "monitor limit enforced");
            long inc = Json.lng(h.app.ops.put("incidents", Json.obj("monitorId", 1L, "monitorName", "m", "startedAt", 1L, "status", "open", "notes", new ArrayList<>())), "id", 0);
            List<Object> notes = new ArrayList<>();
            for (int i = 0; i < 200; i++) notes.add(Json.obj("text", "n", "user", "u", "at", 1L));
            h.app.ops.update("incidents", inc, x -> x.put("notes", notes), false);
            T.eq("too_many", a.post("/api/incidents/" + inc + "/notes", Json.obj("text", "one more")).code(), "note count bounded");
            // 查询参数滥用
            T.eq(200, a.get("/api/incidents?limit=999999999&status=open&monitorId=abc").status, "abusive query params tolerated");
            T.eq(200, a.get("/api/monitors/" + mid + "/checks?limit=-5").status, "negative limit clamped");
            T.eq(200, a.get("/api/monitors/" + mid + "/uptime?days=100000").status, "days clamped");
            T.eq(90, Json.list(a.get("/api/monitors/" + mid + "/uptime?days=100000").json(), "days").size(), "to 90");
            T.eq(200, a.get("/api/audit?limit=1e9").status, "bad number ignored");
            Map<String, Object> s = a.get("/api/session").json();
            T.check(!s.containsKey("pwHash") && !s.toString().contains("pbkdf2"), "session info has no secrets");
        }
    }

    /** 回归：调优参数必须在第一个 HttpServer 创建前生效（曾因演示目标先创建而被忽略）。 */
    public static void testServerTuningAppliedBeforeAnyServer() throws Exception {
        T.eq("true", System.getProperty("sun.net.httpserver.nodelay"), "nodelay set");
        T.check(System.getProperty("sun.net.httpserver.maxReqTime") != null, "request read timeout set");
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client c = h.anon();
            c.get("/health");
            long t0 = System.nanoTime();
            for (int i = 0; i < 50; i++) T.eq(200, c.get("/api/session").status, "ok");
            long avgMs = (System.nanoTime() - t0) / 50 / 1_000_000;
            T.check(avgMs < 20, "keep-alive requests are not delayed by Nagle/delayed-ACK interaction: avg " + avgMs + "ms");
        }
    }
}
