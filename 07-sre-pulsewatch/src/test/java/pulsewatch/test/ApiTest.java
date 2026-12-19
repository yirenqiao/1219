package pulsewatch.test;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import pulsewatch.core.App;
import pulsewatch.core.Portability;
import pulsewatch.util.Json;
import pulsewatch.util.TimeSource;

/** REST API 的功能测试：真实起服务，用 HTTP 调用。 */
public final class ApiTest {
    private ApiTest() {}

    static Map<String, Object> httpMonitor(String name, String url) {
        return Json.obj("name", name, "type", "http", "url", url, "intervalSec", 1, "timeoutSec", 1, "retries", 0);
    }

    public static void testFirstRunSetupAndSession() throws Exception {
        try (Harness h = new Harness()) {
            Client c = h.anon();
            Map<String, Object> s = c.get("/api/session").json();
            T.eq(true, s.get("setupRequired"), "fresh instance requires setup");
            T.eq(false, s.get("authenticated"), "not authenticated");
            T.eq(401, c.get("/api/monitors").status, "API closed before setup");
            T.eq("password_too_short", c.post("/api/setup", Json.obj("username", "admin", "password", "short")).code(), "weak password rejected");
            Client.Resp r = c.setup("admin", Harness.ADMIN_PW);
            T.eq(200, r.status, "setup ok");
            String sc = r.raw.headers().firstValue("set-cookie").orElse("");
            T.contains(sc, "HttpOnly", "cookie HttpOnly");
            T.contains(sc, "SameSite=Strict", "cookie SameSite");
            T.contains(sc, "Path=/", "cookie path");
            T.notContains(sc, "Secure", "no Secure flag unless configured (plain http on loopback)");
            s = c.get("/api/session").json();
            T.eq(true, s.get("authenticated"), "logged in right after setup");
            T.eq("admin", Json.map(s, "user").get("role"), "role");
            T.eq("setup_done", h.anon().post("/api/setup", Json.obj("username", "evil", "password", "evil-password-1")).code(), "setup only once");
            T.eq(200, c.get("/health").status, "health is public");
            T.eq("ok", h.anon().get("/health").json().get("status"), "health body");
        }
    }

    public static void testSetupRaceCreatesExactlyOneAdmin() throws Exception {
        try (Harness h = new Harness()) {
            AtomicInteger ok = new AtomicInteger();
            List<Thread> ts = new ArrayList<>();
            for (int i = 0; i < 12; i++) {
                final int n = i;
                Thread t = Thread.ofVirtual().start(() -> {
                    try {
                        if (h.anon().setup("admin" + n, "racing-password-1").status == 200) ok.incrementAndGet();
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                });
                ts.add(t);
            }
            for (Thread t : ts) t.join();
            T.eq(1, ok.get(), "exactly one concurrent setup wins");
            T.eq(1, h.app.meta.count("users"), "one user");
        }
    }

    public static void testMonitorCrudValidationAndLocalizedErrors() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Client.Resp r = a.post("/api/monitors", Json.obj("name", "Shop", "type", "http", "url", "http://127.0.0.1:1/", "intervalSec", 30, "tags", List.of("prod")));
            T.eq(201, r.status, "created: " + r.body);
            long id = r.id();
            Map<String, Object> m = a.get("/api/monitors/" + id).json();
            T.eq("Shop", m.get("name"), "name");
            T.eq("http://127.0.0.1:1/", m.get("target"), "target");
            T.eq("unknown", Json.map(m, "state").get("status"), "initial state");
            T.eq(1, Json.list(a.get("/api/monitors").json(), "monitors").size(), "listed");
            // 校验错误：稳定的 code + 字段 + 三语 message
            String body = Json.write(Json.obj("name", "", "type", "http", "url", "http://x"));
            for (String[] lc : new String[][] {{"en", "This field is required."}, {"zh-CN,zh;q=0.9", "此项必填。"}, {"ja", "この項目は必須です。"}}) {
                r = a.send("POST", "/api/monitors", body, "application/json", "Accept-Language", lc[0]);
                T.eq(400, r.status, "bad request");
                T.eq("required", r.code(), "stable code");
                T.eq("name", r.field(), "field");
                T.eq(lc[1], r.message(), "message in " + lc[0]);
            }
            r = a.send("POST", "/api/monitors", Json.write(Json.obj("name", "x", "type", "http", "url", "http://x", "intervalSec", 999999)), "application/json", "Accept-Language", "zh");
            T.eq("out_of_range", r.code(), "range code");
            T.contains(r.message(), "86400", "placeholder filled");
            // 更新与乐观并发
            m.put("name", "Shop v2");
            r = a.put("/api/monitors/" + id, m);
            T.eq(200, r.status, "update: " + r.body);
            T.eq("Shop v2", r.json().get("name"), "updated");
            r = a.put("/api/monitors/" + id, m); // 仍带旧 version
            T.eq(409, r.status, "stale version conflicts");
            T.eq("conflict", r.code(), "conflict code");
            T.eq("type_immutable", a.put("/api/monitors/" + id, Json.obj("name", "x", "type", "tcp", "host", "h", "port", 1)).code(), "type cannot change");
            T.eq(404, a.get("/api/monitors/9999").status, "missing");
            T.eq(404, a.get("/api/monitors/abc").status, "non-numeric id");
            T.eq(404, a.get("/api/monitors/-1").status, "negative id");
            T.eq(404, a.get("/api/monitors/99999999999999999999").status, "overflowing id");
            // 暂停 / 恢复 / 删除
            T.eq(true, a.post("/api/monitors/" + id + "/pause", null).json().get("paused"), "paused");
            T.eq("paused", Json.map(a.get("/api/monitors/" + id).json(), "state").get("status"), "state paused");
            T.eq("monitor_paused", a.post("/api/monitors/" + id + "/check", null).code(), "cannot check a paused monitor");
            T.eq(false, a.post("/api/monitors/" + id + "/resume", null).json().get("paused"), "resumed");
            T.eq(200, a.delete("/api/monitors/" + id).status, "deleted");
            T.eq(404, a.get("/api/monitors/" + id).status, "gone");
            T.eq(404, a.delete("/api/monitors/" + id).status, "delete twice");
            T.eq(405, a.send("PATCH", "/api/monitors", "{}", "application/json").status, "method not allowed");
            T.eq(404, a.get("/api/nope").status, "unknown api path");
        }
    }

    public static void testConcurrentEditsOneWins() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            long id = a.post("/api/monitors", httpMonitor("m", "http://127.0.0.1:1/")).id();
            Map<String, Object> m = a.get("/api/monitors/" + id).json();
            AtomicInteger ok = new AtomicInteger(), conflict = new AtomicInteger();
            List<Thread> ts = new ArrayList<>();
            for (int i = 0; i < 10; i++) {
                final int n = i;
                ts.add(Thread.ofVirtual().start(() -> {
                    try {
                        Map<String, Object> copy = Json.copyMap(m);
                        copy.put("name", "writer-" + n);
                        Client c = h.anon();
                        c.cookie = a.cookie;
                        c.csrf = a.csrf;
                        int st = c.put("/api/monitors/" + id, copy).status;
                        if (st == 200) ok.incrementAndGet(); else if (st == 409) conflict.incrementAndGet();
                    } catch (Exception e) {
                        throw new RuntimeException(e);
                    }
                }));
            }
            for (Thread t : ts) t.join();
            T.eq(1, ok.get(), "exactly one of the concurrent edits succeeds");
            T.eq(9, conflict.get(), "the rest get a conflict instead of silently overwriting");
            T.eq(2L, a.get("/api/monitors/" + id).json().get("version"), "version advanced once");
        }
    }

    public static void testEndToEndOutageIncidentAckNotesAndCharts() throws Exception {
        try (Harness h = new Harness(); Servers.Web target = new Servers.Web(); Servers.Web hook = new Servers.Web()) {
            Client a = h.admin();
            long ch = a.post("/api/channels", Json.obj("name", "hook", "type", "webhook", "url", hook.url("/in"))).id();
            T.eq(201, a.post("/api/rules", Json.obj("name", "all", "scope", "all", "events", Json.obj("down", true, "recovery", true), "channelIds", List.of(ch))).status, "rule");
            long id = a.post("/api/monitors", httpMonitor("target", target.url("/"))).id();
            T.await(() -> { try { return "up".equals(Json.map(a.get("/api/monitors/" + id).json(), "state").get("status")); } catch (Exception e) { return false; } }, 5000, "up");
            // 回归：新建的监控不用等分钟桶汇总，24 小时 / 7 天图上立刻就有数据点
            T.check(Json.list(a.get("/api/monitors/" + id + "/series?range=24h").json(), "points").size() >= 1, "24h chart has points right after the first check");
            T.check(Json.list(a.get("/api/monitors/" + id + "/series?range=7d").json(), "points").size() >= 1, "7d chart has points right after the first check");
            target.status = 500;
            T.await(() -> { try { return Json.list(a.get("/api/incidents?status=open").json(), "incidents").size() == 1; } catch (Exception e) { return false; } }, 6000, "incident opened");
            T.await(() -> hook.bodies.size() >= 1, 4000, "webhook delivered");
            T.eq("down", Json.parseObject(hook.bodies.get(0)).get("event"), "webhook event");
            Map<String, Object> inc = Json.asMap(Json.list(a.get("/api/incidents?monitorId=" + id).json(), "incidents").get(0));
            long incId = Json.lng(inc, "id", 0);
            T.eq("status_mismatch: 500", inc.get("cause"), "cause");
            Map<String, Object> d = a.get("/api/dashboard").json();
            T.eq(1, Json.map(d, "counts").get("down"), "dashboard counts down");
            T.eq(1, Json.list(d, "openIncidents").size(), "dashboard lists the incident");
            // 确认与备注
            Client.Resp r = a.post("/api/incidents/" + incId + "/ack", Json.obj("ack", true));
            T.eq("admin", r.json().get("ackBy"), "acknowledged by");
            String xss = "<img src=x onerror=alert(1)>\nsecond line";
            r = a.post("/api/incidents/" + incId + "/notes", Json.obj("text", xss));
            T.eq(200, r.status, "note added");
            T.notContains(r.body, "<img", "raw < never appears in JSON output");
            Map<String, Object> note = Json.asMap(Json.list(a.get("/api/incidents/" + incId).json(), "notes").get(0));
            T.eq(xss, note.get("text"), "note stored verbatim (rendering is the client's job, via textContent)");
            T.eq("admin", note.get("user"), "note author from the session, not the body");
            T.eq("required", a.post("/api/incidents/" + incId + "/notes", Json.obj("text", "   ")).code(), "empty note rejected");
            T.eq("too_long", a.post("/api/incidents/" + incId + "/notes", Json.obj("text", "x".repeat(2001))).code(), "long note rejected");
            T.eq(404, a.post("/api/incidents/99999/ack", Json.obj("ack", true)).status, "ack unknown incident");
            // 恢复
            target.status = 200;
            T.await(() -> { try { return "closed".equals(a.get("/api/incidents/" + incId).json().get("status")); } catch (Exception e) { return false; } }, 6000, "incident closed");
            T.check(Json.lng(a.get("/api/incidents/" + incId).json(), "durationMs", -1) > 0, "duration recorded");
            T.eq("admin", a.get("/api/incidents/" + incId).json().get("ackBy"), "ack survives closing");
            T.await(() -> hook.bodies.stream().anyMatch(b -> b.contains("\"recovery\"")), 4000, "recovery webhook");
            // 图表与历史接口
            Map<String, Object> series = a.get("/api/monitors/" + id + "/series?range=1h").json();
            T.check(Json.list(series, "points").size() >= 3, "raw series has points");
            T.eq(List.of("t", "avg", "min", "max", "p95", "uptime"), series.get("columns"), "column layout");
            Map<String, Object> sum = Json.map(series, "summary");
            T.check(Json.lng(sum, "checks", 0) >= 3, "summary counts checks");
            double up = ((Number) sum.get("uptime")).doubleValue();
            T.check(up > 0 && up < 1, "uptime reflects the outage: " + up);
            for (String range : new String[] {"24h", "7d", "30d", "bogus"}) {
                T.eq(200, a.get("/api/monitors/" + id + "/series?range=" + range).status, "series " + range);
            }
            List<Object> days = Json.list(a.get("/api/monitors/" + id + "/uptime?days=90").json(), "days");
            T.eq(90, days.size(), "90 day bars");
            T.check(Json.asMap(days.get(89)).get("uptime") != null, "today has data");
            T.check(Json.asMap(days.get(0)).get("uptime") == null, "90 days ago has none");
            List<Object> checks = Json.list(a.get("/api/monitors/" + id + "/checks?limit=5").json(), "checks");
            T.check(checks.size() >= 3 && checks.size() <= 5, "recent checks limited");
            T.check(Json.list(a.get("/api/deliveries").json(), "deliveries").size() >= 2, "delivery log");
            T.notContains(a.get("/api/deliveries").body, "payload", "delivery log omits payloads");
            // 手动检查
            r = a.post("/api/monitors/" + id + "/check", null);
            T.eq(200, r.status, "check now: " + r.body);
            T.eq("up", r.json().get("status"), "check result");
            // 审计日志记录了这些操作
            String audit = a.get("/api/audit").body;
            for (String act : new String[] {"setup", "monitor.create", "incident.ack", "incident.note", "channels.create", "rules.create"}) {
                T.contains(audit, "\"" + act + "\"", "audit has " + act);
            }
        }
    }

    public static void testSecretsMaskedByRole() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Client editor = h.user(a, "erin", "editor");
            Client viewer = h.user(a, "vera", "viewer");
            long mid = a.post("/api/monitors", Json.obj("name", "api", "type", "http", "url", "http://127.0.0.1:1/x", "method", "POST",
                    "headers", Json.obj("Authorization", "Bearer SECRET-HEADER-VALUE"), "body", "password=SECRET-BODY-VALUE")).id();
            Map<String, Object> pm = a.post("/api/monitors", Json.obj("name", "job", "type", "push")).json();
            String token = (String) pm.get("token");
            T.check(token.length() > 20, "admin sees the push token");
            long cid = a.post("/api/channels", Json.obj("name", "hook", "type", "webhook", "url", "https://hooks.example.internal/services/T000/SECRET-PATH",
                    "headers", Json.obj("X-Key", "SECRET-CHANNEL-HEADER"))).id();
            // viewer：监控的头、体、令牌都看不到
            for (String path : new String[] {"/api/monitors", "/api/monitors/" + mid, "/api/monitors/" + Json.lng(pm, "id", 0)}) {
                String body = viewer.get(path).body;
                T.notContains(body, "SECRET-HEADER-VALUE", "viewer: header value hidden in " + path);
                T.notContains(body, "SECRET-BODY-VALUE", "viewer: body hidden in " + path);
                T.notContains(body, token, "viewer: push token hidden in " + path);
            }
            T.contains(viewer.get("/api/monitors/" + mid).body, "Authorization", "header names stay visible");
            T.contains(editor.get("/api/monitors/" + mid).body, "SECRET-HEADER-VALUE", "editor can see what they may edit");
            // 渠道密钥：只有 admin 能看
            for (Client c : new Client[] {viewer, editor}) {
                String body = c.get("/api/channels").body;
                T.notContains(body, "SECRET-PATH", "non-admin: webhook path hidden");
                T.notContains(body, "SECRET-CHANNEL-HEADER", "non-admin: channel header hidden");
                T.contains(body, "hooks.example.internal", "host still shown so the channel is recognisable");
            }
            T.contains(a.get("/api/channels").body, "SECRET-PATH", "admin sees the full URL");
            T.eq(403, editor.put("/api/channels/" + cid, Json.obj("name", "x", "type", "webhook", "url", "http://evil.invalid/")).status, "editor cannot repoint a channel");
            // 用户与令牌列表不含哈希
            T.notContains(a.get("/api/users").body, "pbkdf2", "password hashes never leave the server");
            T.notContains(a.get("/api/users").body, "pwHash", "no hash field");
            Client.Resp tr = a.post("/api/tokens", Json.obj("name", "ci", "role", "viewer"));
            String plain = (String) tr.json().get("token");
            T.check(plain.startsWith("pw_"), "token shown once");
            String list = a.get("/api/tokens").body;
            T.notContains(list, plain, "token not listed again");
            T.notContains(list, "hash", "token hash not exposed");
            T.notContains(Files.readString(h.dir.resolve("meta.json")), plain, "plain token is not stored on disk");
            T.notContains(Files.readString(h.dir.resolve("meta.json")), Harness.ADMIN_PW, "plain password is not stored on disk");
            // 导出含密钥，仅管理员
            T.eq(403, editor.get("/api/export").status, "export is admin only");
            T.contains(a.get("/api/export").body, "SECRET-PATH", "export contains channel secrets (documented)");
            T.notContains(a.get("/api/export").body, "pbkdf2", "export has no users");
            T.eq(403, editor.get("/api/admin/backup").status, "backup is admin only");
            T.eq(403, viewer.get("/api/settings").status, "settings are admin only");
            T.eq(403, viewer.get("/api/audit").status, "audit is admin only");
        }
    }

    /** 角色 × 接口授权矩阵。 */
    public static void testAuthorizationMatrix() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client admin = h.admin();
            Client editor = h.user(admin, "erin", "editor");
            Client viewer = h.user(admin, "vera", "viewer");
            Client anon = h.anon();
            long mid = admin.post("/api/monitors", httpMonitor("m", "http://127.0.0.1:1/")).id();
            long cid = admin.post("/api/channels", Json.obj("name", "c", "type", "file", "file", "a.log")).id();
            long rid = admin.post("/api/rules", Json.obj("name", "r", "events", Json.obj("down", true), "channelIds", List.of(cid))).id();
            long wid = admin.post("/api/maintenance", Json.obj("name", "w", "type", "once", "timezone", "UTC", "start", "2030-01-01T00:00", "end", "2030-01-01T01:00")).id();
            long iid = Json.lng(h.app.ops.put("incidents", Json.obj("monitorId", mid, "monitorName", "m", "startedAt", 1L, "status", "closed", "notes", new ArrayList<>())), "id", 0);
            long uid = Json.lng(h.app.meta.list("users").get(2), "id", 0);
            // {方法, 路径, 请求体, 最低角色（0 公开 1 viewer 2 editor 3 admin）}
            Object[][] cases = {
                {"GET", "/health", null, 0}, {"GET", "/api/session", null, 0}, {"GET", "/api/public/status", null, 0},
                {"GET", "/metrics", null, 1}, {"GET", "/api/dashboard", null, 1}, {"GET", "/api/monitors", null, 1},
                {"GET", "/api/monitors/" + mid, null, 1}, {"GET", "/api/monitors/" + mid + "/series", null, 1},
                {"GET", "/api/monitors/" + mid + "/uptime", null, 1}, {"GET", "/api/monitors/" + mid + "/checks", null, 1},
                {"GET", "/api/incidents", null, 1}, {"GET", "/api/incidents/" + iid, null, 1}, {"GET", "/api/channels", null, 1},
                {"GET", "/api/rules", null, 1}, {"GET", "/api/maintenance", null, 1}, {"GET", "/api/deliveries", null, 1},
                {"POST", "/api/monitors", "{}", 2}, {"PUT", "/api/monitors/" + mid, "{}", 2}, {"POST", "/api/monitors/" + mid + "/pause", null, 2},
                {"POST", "/api/monitors/" + mid + "/resume", null, 2}, {"POST", "/api/monitors/" + mid + "/check", null, 2},
                {"POST", "/api/incidents/" + iid + "/ack", "{\"ack\":true}", 2}, {"POST", "/api/incidents/" + iid + "/notes", "{\"text\":\"n\"}", 2},
                {"POST", "/api/rules", "{}", 2}, {"PUT", "/api/rules/" + rid, "{}", 2}, {"POST", "/api/maintenance", "{}", 2},
                {"PUT", "/api/maintenance/" + wid, "{}", 2},
                {"POST", "/api/channels", "{}", 3}, {"PUT", "/api/channels/" + cid, "{}", 3}, {"POST", "/api/channels/" + cid + "/test", null, 3},
                {"GET", "/api/users", null, 3}, {"POST", "/api/users", "{}", 3}, {"PUT", "/api/users/" + uid, "{}", 3},
                {"GET", "/api/tokens", null, 3}, {"POST", "/api/tokens", "{}", 3}, {"DELETE", "/api/tokens/999", null, 3},
                {"GET", "/api/audit", null, 3}, {"GET", "/api/settings", null, 3}, {"PUT", "/api/settings", "{}", 3},
                {"GET", "/api/export", null, 3}, {"POST", "/api/import", "{}", 3}, {"GET", "/api/admin/backup", null, 3},
                {"DELETE", "/api/users/999", null, 3}, {"DELETE", "/api/rules/999", null, 2}, {"DELETE", "/api/maintenance/999", null, 2},
                {"DELETE", "/api/channels/999", null, 3}, {"DELETE", "/api/monitors/999", null, 2},
            };
            Client[] who = {anon, viewer, editor, admin};
            int checked = 0;
            for (Object[] c : cases) {
                int min = (Integer) c[3];
                for (int level = 0; level < who.length; level++) {
                    Client.Resp r = who[level].send((String) c[0], (String) c[1], (String) c[2], "application/json");
                    String what = c[0] + " " + c[1] + " as level " + level + " -> " + r.status;
                    if (level >= min) {
                        T.check(r.status != 401 && r.status != 403, "should be allowed: " + what);
                    } else if (level == 0) {
                        T.eq(401, r.status, "anonymous must get 401: " + what);
                    } else {
                        T.eq(403, r.status, "insufficient role must get 403: " + what);
                    }
                    checked++;
                }
            }
            T.eq(cases.length * 4, checked, "matrix fully exercised");
            // 被拒绝的写请求确实没有产生效果
            T.eq(1, h.app.meta.count("monitors"), "no monitor created or deleted by unauthorized callers");
            T.eq(3, h.app.meta.count("users"), "no user changes");
        }
    }

    public static void testApiTokens() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            String viewerTok = (String) a.post("/api/tokens", Json.obj("name", "prom", "role", "viewer")).json().get("token");
            Client.Resp er = a.post("/api/tokens", Json.obj("name", "ci", "role", "editor"));
            String editorTok = (String) er.json().get("token");
            Client t = h.anon();
            T.eq(401, t.get("/metrics").status, "metrics need a token");
            t.bearer = "pw_wrong";
            T.eq(401, t.get("/metrics").status, "wrong token");
            t.bearer = viewerTok;
            Client.Resp m = t.get("/metrics");
            T.eq(200, m.status, "metrics with token");
            T.contains(m.header("content-type"), "text/plain", "prometheus content type");
            T.contains(m.body, "# TYPE pulsewatch_monitors gauge", "metric metadata");
            T.contains(m.body, "pulsewatch_build_info{version=\"", "build info");
            T.eq(403, t.post("/api/monitors", httpMonitor("x", "http://127.0.0.1:1/")).status, "viewer token cannot write");
            t.bearer = editorTok;
            T.eq(201, t.post("/api/monitors", httpMonitor("by \"token\"\n", "http://127.0.0.1:1/")).status, "editor token writes without CSRF token (not cookie based)");
            T.eq(403, t.get("/api/users").status, "editor token is not admin");
            T.eq(403, t.put("/api/account/password", Json.obj("current", "x", "password", "new-password-123")).status, "tokens have no password to change");
            T.eq(403, t.get("/api/events").status, "event stream is for browser sessions");
            // 指标里的标签转义
            t.bearer = viewerTok;
            T.contains(t.get("/metrics").body, "name=\"by \\\"token\\\"\"", "label values escaped (and trimmed)");
            // 吊销
            T.eq(200, a.delete("/api/tokens/" + er.id()).status, "revoked");
            t.bearer = editorTok;
            T.eq(401, t.get("/api/monitors").status, "revoked token stops working immediately");
            T.contains(a.get("/api/audit").body, "token.revoke", "audited");
        }
    }

    public static void testPushEndpoint() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Map<String, Object> m = a.post("/api/monitors", Json.obj("name", "cron", "type", "push", "intervalSec", 60, "graceSec", 10)).json();
            String tok = (String) m.get("token");
            Client anon = h.anon();
            T.eq(404, anon.get("/api/push/nope").status, "unknown token is 404");
            Client.Resp r = anon.get("/api/push/" + tok);
            T.eq(200, r.status, "heartbeat by GET without auth");
            T.eq("up", r.json().get("status"), "status");
            T.eq(200, anon.send("POST", "/api/push/" + tok, "anything=1", "application/x-www-form-urlencoded").status, "POST with any body (cron/curl friendly)");
            T.eq(405, anon.send("DELETE", "/api/push/" + tok, null, null).status, "other methods refused");
            T.eq("up", Json.map(a.get("/api/monitors/" + Json.lng(m, "id", 0)).json(), "state").get("status"), "monitor is up");
            T.eq("not_checkable", a.post("/api/monitors/" + Json.lng(m, "id", 0) + "/check", null).code(), "push monitors cannot be probed");
            a.post("/api/monitors/" + Json.lng(m, "id", 0) + "/pause", null);
            T.eq("paused", anon.get("/api/push/" + tok).json().get("status"), "paused monitors ignore heartbeats");
        }
    }

    public static void testPublicStatusPageLeaksNothing() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Client anon = h.anon();
            Client.Resp r = anon.get("/api/public/status");
            T.eq(404, r.status, "disabled by default");
            T.eq("status_page_disabled", r.code(), "code");
            long pub = a.post("/api/monitors", Json.obj("name", "Public API", "type", "http", "url", "http://internal-host.corp.example:8443/secret-path?token=abc",
                    "headers", Json.obj("Authorization", "Bearer TOPSECRET"), "tags", List.of("internal-tag"))).id();
            long priv = a.post("/api/monitors", Json.obj("name", "Private DB", "type", "tcp", "host", "db01.corp.example", "port", 5432)).id();
            long push = a.post("/api/monitors", Json.obj("name", "Job", "type", "push")).id();
            String tok = (String) a.get("/api/monitors/" + push).json().get("token");
            h.app.ops.put("incidents", Json.obj("monitorId", pub, "monitorName", "Public API", "startedAt", System.currentTimeMillis() - 60_000, "endedAt", System.currentTimeMillis(),
                    "durationMs", 60_000L, "status", "closed", "cause", "connect_failed: internal-host.corp.example", "notes", List.of(Json.obj("text", "INTERNAL-NOTE", "user", "admin", "at", 1L))));
            h.app.ops.put("incidents", Json.obj("monitorId", priv, "monitorName", "Private DB", "startedAt", System.currentTimeMillis() - 60_000, "status", "closed", "notes", new ArrayList<>()));
            T.eq(200, a.put("/api/settings", Json.obj("statusPage", Json.obj("enabled", true, "title", "Acme Status", "description", "hello",
                    "sections", List.of(Json.obj("name", "Core", "monitorIds", List.of(pub, push)))))).status, "enable status page");
            r = anon.get("/api/public/status");
            T.eq(200, r.status, "now public");
            Map<String, Object> j = r.json();
            T.eq("Acme Status", j.get("title"), "title");
            T.eq("operational", j.get("overall"), "overall");
            Map<String, Object> sec = Json.asMap(Json.list(j, "sections").get(0));
            T.eq(2, Json.list(sec, "monitors").size(), "only selected monitors");
            T.eq(90, Json.list(Json.asMap(Json.list(sec, "monitors").get(0)), "days").size(), "90 day history");
            T.eq(1, Json.list(j, "incidents").size(), "only incidents of published monitors");
            for (String secret : new String[] {"internal-host", "secret-path", "TOPSECRET", "Private DB", "db01", "5432", tok, "internal-tag", "INTERNAL-NOTE",
                    "connect_failed", "admin", "\"id\"", "headers", "127.0.0.1"}) {
                T.notContains(r.body, secret, "status page must not leak " + secret);
            }
            T.eq(200, anon.get("/status").status, "status html served without login");
            T.contains(anon.get("/api/session").body, "\"statusPageEnabled\":true", "login page can link to it");
            a.delete("/api/monitors/" + pub);
            T.eq(1, Json.list(Json.asMap(Json.list(anon.get("/api/public/status").json(), "sections").get(0)), "monitors").size(), "deleted monitors disappear from the page");
        }
    }

    public static void testUsersAndAccountRules() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            long adminId = Json.lng(h.app.meta.list("users").get(0), "id", 0);
            T.eq("last_admin", a.put("/api/users/" + adminId, Json.obj("role", "viewer")).code(), "cannot demote the last admin");
            T.eq("last_admin", a.put("/api/users/" + adminId, Json.obj("disabled", true)).code(), "cannot disable the last admin");
            T.eq("cannot_delete_self", a.delete("/api/users/" + adminId).code(), "cannot delete yourself");
            T.eq("username_taken", a.post("/api/users", Json.obj("username", "ADMIN", "password", "another-password-1", "role", "viewer")).code(), "user names are case-insensitively unique");
            T.eq("invalid", a.post("/api/users", Json.obj("username", "bob", "password", "another-password-1", "role", "superuser")).code(), "unknown role");
            Client bob = h.user(a, "bob", "editor");
            Client bob2 = h.anon();
            T.eq(200, bob2.login("bob", "bob-password-1").status, "second session");
            long bobId = Json.lng(h.app.meta.list("users").get(1), "id", 0);
            // 自己改密码：其它会话失效，当前会话保留
            T.eq("wrong_password", bob.put("/api/account/password", Json.obj("current", "nope", "password", "brand-new-password")).code(), "current password required");
            T.eq(200, bob.put("/api/account/password", Json.obj("current", "bob-password-1", "password", "brand-new-password")).status, "password changed");
            T.eq(200, bob.get("/api/monitors").status, "current session survives");
            T.eq(401, bob2.get("/api/monitors").status, "other sessions are revoked");
            T.eq(401, h.anon().login("bob", "bob-password-1").status, "old password no longer works");
            T.eq(200, h.anon().login("bob", "brand-new-password").status, "new password works");
            // 降级立即生效
            T.eq(200, a.put("/api/users/" + bobId, Json.obj("role", "viewer")).status, "demote");
            T.eq(401, bob.post("/api/monitors", httpMonitor("x", "http://127.0.0.1:1/")).status, "role change revokes existing sessions");
            Client bob3 = h.anon();
            bob3.login("bob", "brand-new-password");
            T.eq(403, bob3.post("/api/monitors", httpMonitor("x", "http://127.0.0.1:1/")).status, "new session has the new role");
            // 停用
            T.eq(200, a.put("/api/users/" + bobId, Json.obj("disabled", true)).status, "disable");
            T.eq(401, bob3.get("/api/monitors").status, "disabled user's session dies");
            T.eq(401, h.anon().login("bob", "brand-new-password").status, "disabled user cannot log in");
            T.eq(200, a.delete("/api/users/" + bobId).status, "delete");
            // 第二个管理员存在时可以降级第一个
            Client root2 = h.user(a, "root2", "admin");
            T.eq(200, root2.put("/api/users/" + adminId, Json.obj("role", "viewer")).status, "demotion allowed when another admin exists");
        }
    }

    public static void testExportImportRoundTrip() throws Exception {
        Map<String, Object> export;
        String pushToken;
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            long m1 = a.post("/api/monitors", Json.obj("name", "web", "type", "http", "url", "http://127.0.0.1:1/", "tags", List.of("prod"))).id();
            Map<String, Object> pm = a.post("/api/monitors", Json.obj("name", "job", "type", "push")).json();
            pushToken = (String) pm.get("token");
            a.post("/api/monitors/" + m1 + "/pause", null);
            long ch = a.post("/api/channels", Json.obj("name", "log", "type", "file", "file", "a.log")).id();
            a.post("/api/rules", Json.obj("name", "r1", "scope", "monitor", "monitorIds", List.of(m1), "events", Json.obj("down", true), "channelIds", List.of(ch)));
            a.post("/api/maintenance", Json.obj("name", "w1", "type", "weekly", "timezone", "Asia/Tokyo", "days", List.of(1L, 3L), "startTime", "02:00", "durationMin", 30, "scope", "monitor", "monitorIds", List.of(m1)));
            a.put("/api/settings", Json.obj("instanceName", "Source", "statusPage", Json.obj("enabled", true, "title", "S", "sections", List.of(Json.obj("name", "A", "monitorIds", List.of(m1))))));
            export = a.get("/api/export").json();
            T.eq("pulsewatch-export", export.get("format"), "format marker");
        }
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            // 先占用一些 id，确保引用确实被重新映射
            a.post("/api/monitors", Json.obj("name", "existing", "type", "push"));
            a.post("/api/channels", Json.obj("name", "other", "type", "file", "file", "b.log"));
            Client.Resp r = a.post("/api/import?applySettings=1", export);
            T.eq(200, r.status, "import: " + r.body);
            T.eq(2, Json.map(r.json(), "monitors").get("added"), "monitors added");
            T.eq(1, Json.map(r.json(), "rules").get("added"), "rule added");
            Map<String, Object> web = null, job = null;
            for (Object o : Json.list(a.get("/api/monitors").json(), "monitors")) {
                Map<String, Object> m = Json.asMap(o);
                if ("web".equals(m.get("name"))) web = m;
                if ("job".equals(m.get("name"))) job = m;
            }
            T.check(web != null && job != null, "imported monitors present");
            T.eq(true, web.get("paused"), "paused flag preserved");
            T.eq(pushToken, job.get("token"), "push token preserved so heartbeat URLs keep working");
            long newWebId = Json.lng(web, "id", 0);
            Map<String, Object> rule = Json.asMap(Json.list(a.get("/api/rules").json(), "rules").get(0));
            T.eq(List.of(newWebId), rule.get("monitorIds"), "rule points at the new monitor id");
            long logCh = 0;
            for (Object o : Json.list(a.get("/api/channels").json(), "channels")) if ("log".equals(Json.asMap(o).get("name"))) logCh = Json.lng(Json.asMap(o), "id", 0);
            T.eq(List.of(logCh), rule.get("channelIds"), "rule points at the new channel id");
            Map<String, Object> st = Json.map(a.get("/api/settings").json(), "settings");
            T.eq("Source", st.get("instanceName"), "settings applied on request");
            T.eq(List.of(newWebId), Json.asMap(Json.list(Json.map(st, "statusPage"), "sections").get(0)).get("monitorIds"), "status page remapped");
            // 再导入一次：全部跳过，不产生重复
            r = a.post("/api/import", export);
            T.eq(0, Json.map(r.json(), "monitors").get("added"), "second import adds nothing");
            T.eq(2, Json.map(r.json(), "monitors").get("skipped"), "all skipped");
            // 坏文件：整体拒绝且不落盘
            int before = h.app.meta.count("monitors");
            T.eq("invalid_import", a.post("/api/import", Json.obj("format", "something-else")).code(), "wrong format");
            Map<String, Object> bad = Json.copyMap(export);
            Json.list(bad, "monitors").add(Json.obj("name", "broken", "type", "http", "url", "javascript:alert(1)"));
            Json.asMap(Json.list(bad, "monitors").get(0)).put("name", "would-be-new");
            T.eq("invalid_url", a.post("/api/import", bad).code(), "one invalid entry fails the whole import");
            T.eq(before, h.app.meta.count("monitors"), "nothing was written by the failed import");
        }
    }

    public static void testBackupAndRestore() throws Exception {
        byte[] zip;
        long mid;
        try (Harness h = new Harness(); Servers.Web target = new Servers.Web()) {
            Client a = h.admin();
            mid = a.post("/api/monitors", httpMonitor("backed-up", target.url("/"))).id();
            T.await(() -> h.app.engine.checksTotal.get() >= 2, 6000, "some data");
            java.net.http.HttpResponse<byte[]> r = java.net.http.HttpClient.newHttpClient().send(
                    java.net.http.HttpRequest.newBuilder(java.net.URI.create(a.base + "/api/admin/backup")).header("Cookie", a.cookie).build(),
                    java.net.http.HttpResponse.BodyHandlers.ofByteArray());
            T.eq(200, r.statusCode(), "backup download");
            T.contains(r.headers().firstValue("content-disposition").orElse(""), "attachment", "served as a download");
            zip = r.body();
            T.check(zip.length > 200 && zip[0] == 'P' && zip[1] == 'K', "zip file");
        }
        Path restored = T.tmp("restored");
        int n = Portability.restore(new ByteArrayInputStream(zip), restored);
        T.check(n >= 3, "files restored: " + n);
        try (App app = new App(EngineTest.cfg(restored), TimeSource.SYSTEM)) {
            T.eq("backed-up", app.meta.get("monitors", mid).get("name"), "config restored");
            T.eq(1, app.meta.count("users"), "users restored");
            T.check(app.ts.recent(mid, 10).size() >= 1, "history restored");
        }
        // zip-slip 和非备份文件必须被拒绝
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        try (java.util.zip.ZipOutputStream z = new java.util.zip.ZipOutputStream(bos)) {
            z.putNextEntry(new java.util.zip.ZipEntry("../../evil.txt"));
            z.write("x".getBytes(StandardCharsets.UTF_8));
            z.closeEntry();
        }
        Path victim = T.tmp("victim");
        T.throwsEx(java.io.IOException.class, () -> Portability.restore(new ByteArrayInputStream(bos.toByteArray()), victim.resolve("data")), "path traversal entry rejected");
        T.check(!Files.exists(victim.resolve("evil.txt")) && !Files.exists(victim.getParent().resolve("evil.txt")), "nothing written outside");
        T.throwsEx(java.io.IOException.class, () -> Portability.restore(new ByteArrayInputStream(new byte[] {1, 2, 3}), T.tmp("junk")), "garbage is not a backup");
    }

    public static void testServerSentEvents() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            long id = a.post("/api/monitors", httpMonitor("m", "http://127.0.0.1:1/")).id();
            T.eq(401, h.anon().get("/api/events").status, "events need a session");
            List<String> lines = new CopyOnWriteArrayList<>();
            Socket s = new Socket("127.0.0.1", h.port());
            s.getOutputStream().write(("GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: " + a.cookie + "\r\nAccept: text/event-stream\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            Thread reader = Thread.ofVirtual().start(() -> {
                try (InputStream in = s.getInputStream()) {
                    java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(in, StandardCharsets.UTF_8));
                    String line;
                    while ((line = br.readLine()) != null) lines.add(line);
                } catch (Exception e) {
                    // 连接关闭
                }
            });
            T.await(() -> lines.stream().anyMatch(l -> l.contains("text/event-stream")), 3000, "stream opened");
            T.await(() -> h.http.sse.clientCount() == 1, 2000, "client registered");
            a.post("/api/monitors/" + id + "/pause", null);
            T.await(() -> lines.contains("event: monitor"), 3000, "monitor event pushed");
            T.check(lines.stream().anyMatch(l -> l.startsWith("data: ") && l.contains("\"status\":\"paused\"")), "event carries the new status");
            // 登出后流应在下一次保活检查时结束；这里直接验证关闭连接后服务端会清理
            s.close();
            reader.join(2000);
            a.post("/api/monitors/" + id + "/resume", null);
            a.post("/api/monitors/" + id + "/pause", null);
            T.await(() -> h.http.sse.clientCount() == 0, 5000, "disconnected client is dropped");
        }
    }

    public static void testSettingsAndCrudOfRulesChannelsWindows() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Map<String, Object> s = a.get("/api/settings").json();
            T.eq(7, Json.map(s, "settings").get("rawDays"), "defaults");
            T.check(Json.map(s, "storage").containsKey("rawBytes"), "storage stats");
            T.eq(200, a.put("/api/settings", Json.obj("rawDays", 14, "flapThreshold", 0, "notifyLang", "ja")).status, "update");
            T.eq(14, Json.map(a.get("/api/settings").json(), "settings").get("rawDays"), "persisted");
            T.eq("out_of_range", a.put("/api/settings", Json.obj("h1Days", 1)).code(), "validated");
            T.eq("invalid", a.put("/api/settings", Json.obj("notifyLang", "xx")).code(), "language validated");
            long ch = a.post("/api/channels", Json.obj("name", "file", "type", "file", "file", "out.log")).id();
            Client.Resp t = a.send("POST", "/api/channels/" + ch + "/test", null, null, "Accept-Language", "zh");
            T.eq(true, t.json().get("ok"), "test notification ok");
            T.contains(Files.readString(h.dir.resolve("notify/out.log")), "这是一条来自 PulseWatch 的测试通知", "test message written in the request language (channel has no language, falls back to caller)");
            long bad = a.post("/api/channels", Json.obj("name", "dead", "type", "webhook", "url", "http://127.0.0.1:1/hook")).id();
            t = a.post("/api/channels/" + bad + "/test", null);
            T.eq(false, t.json().get("ok"), "failed test reported, not thrown");
            T.check(!((String) t.json().get("error")).isEmpty(), "with an error message");
            long rule = a.post("/api/rules", Json.obj("name", "r", "events", Json.obj("down", true), "channelIds", List.of(ch, bad))).id();
            T.eq(200, a.delete("/api/channels/" + bad).status, "delete channel");
            T.eq(List.of(ch), Json.asMap(Json.list(a.get("/api/rules").json(), "rules").get(0)).get("channelIds"), "deleted channel removed from rules");
            long mid = a.post("/api/monitors", httpMonitor("m", "http://127.0.0.1:1/")).id();
            Map<String, Object> rj = Json.asMap(Json.list(a.get("/api/rules").json(), "rules").get(0));
            rj.put("scope", "monitor");
            rj.put("monitorIds", List.of(mid));
            T.eq(200, a.put("/api/rules/" + rule, rj).status, "rule update");
            long win = a.post("/api/maintenance", Json.obj("name", "w", "type", "once", "timezone", "UTC", "start", "2020-01-01T00:00", "end", "2099-01-01T00:00", "scope", "monitor", "monitorIds", List.of(mid))).id();
            T.eq(true, Json.asMap(Json.list(a.get("/api/maintenance").json(), "maintenance").get(0)).get("active"), "window reported active");
            T.eq(true, a.get("/api/monitors/" + mid).json().get("inMaintenance"), "monitor flagged as in maintenance");
            a.delete("/api/monitors/" + mid);
            T.eq(List.of(), Json.asMap(Json.list(a.get("/api/rules").json(), "rules").get(0)).get("monitorIds"), "deleted monitor removed from rules");
            T.eq(List.of(), Json.asMap(Json.list(a.get("/api/maintenance").json(), "maintenance").get(0)).get("monitorIds"), "and from windows");
            T.eq(200, a.delete("/api/maintenance/" + win).status, "delete window");
            T.eq(200, a.delete("/api/rules/" + rule).status, "delete rule");
        }
    }
}
