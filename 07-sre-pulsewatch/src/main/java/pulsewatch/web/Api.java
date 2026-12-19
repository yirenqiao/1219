package pulsewatch.web;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import pulsewatch.core.ApiError;
import pulsewatch.core.App;
import pulsewatch.core.Maintenance;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.MonitorState;
import pulsewatch.core.Portability;
import pulsewatch.core.Validate;
import pulsewatch.core.Version;
import pulsewatch.store.Bucket;
import pulsewatch.store.CheckResult;
import pulsewatch.store.TsStore;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;

/** REST API 的全部处理器。角色级别：1=viewer，2=editor，3=admin，0=公开。 */
public final class Api {
    private static final int PUBLIC = 0, VIEWER = 1, EDITOR = 2, ADMIN = 3;
    private static final String MASK = "********";

    private final App app;
    private final Auth auth;
    private final Sse sse;
    private HttpApp http;

    public Api(App app, Auth auth, Sse sse) {
        this.app = app;
        this.auth = auth;
        this.sse = sse;
    }

    public void register(HttpApp h) {
        this.http = h;
        h.route("GET", "/health", PUBLIC, this::health);
        h.route("GET", "/metrics", VIEWER, this::metrics);
        h.route("GET", "/api/session", PUBLIC, this::session);
        h.route("POST", "/api/setup", PUBLIC, this::setup);
        h.route("POST", "/api/login", PUBLIC, this::login);
        h.route("POST", "/api/logout", PUBLIC, this::logout);
        h.route("PUT", "/api/account/password", VIEWER, this::changePassword);
        h.route("GET", "/api/events", VIEWER, this::events);
        h.route("GET", "/api/dashboard", VIEWER, this::dashboard);

        h.route("GET", "/api/monitors", VIEWER, this::listMonitors);
        h.route("POST", "/api/monitors", EDITOR, this::createMonitor);
        h.route("GET", "/api/monitors/{id}", VIEWER, this::getMonitor);
        h.route("PUT", "/api/monitors/{id}", EDITOR, this::updateMonitor);
        h.route("DELETE", "/api/monitors/{id}", EDITOR, this::deleteMonitor);
        h.route("POST", "/api/monitors/{id}/pause", EDITOR, c -> setPaused(c, true));
        h.route("POST", "/api/monitors/{id}/resume", EDITOR, c -> setPaused(c, false));
        h.route("POST", "/api/monitors/{id}/check", EDITOR, this::checkNow);
        h.route("GET", "/api/monitors/{id}/series", VIEWER, this::series);
        h.route("GET", "/api/monitors/{id}/uptime", VIEWER, this::uptimeDays);
        h.route("GET", "/api/monitors/{id}/checks", VIEWER, this::recentChecks);

        h.route("GET", "/api/incidents", VIEWER, this::listIncidents);
        h.route("GET", "/api/incidents/{id}", VIEWER, this::getIncident);
        h.route("POST", "/api/incidents/{id}/ack", EDITOR, this::ackIncident);
        h.route("POST", "/api/incidents/{id}/notes", EDITOR, this::addNote);

        crud(h, "channels", VIEWER, ADMIN);
        h.route("POST", "/api/channels/{id}/test", ADMIN, this::testChannel);
        crud(h, "rules", VIEWER, EDITOR);
        crud(h, "maintenance", VIEWER, EDITOR);
        h.route("GET", "/api/deliveries", VIEWER, this::deliveries);

        h.route("GET", "/api/users", ADMIN, this::listUsers);
        h.route("POST", "/api/users", ADMIN, this::createUser);
        h.route("PUT", "/api/users/{id}", ADMIN, this::updateUser);
        h.route("DELETE", "/api/users/{id}", ADMIN, this::deleteUser);
        h.route("GET", "/api/tokens", ADMIN, this::listTokens);
        h.route("POST", "/api/tokens", ADMIN, this::createToken);
        h.route("DELETE", "/api/tokens/{id}", ADMIN, this::deleteToken);
        h.route("GET", "/api/audit", ADMIN, this::audit);
        h.route("GET", "/api/settings", ADMIN, this::getSettings);
        h.route("PUT", "/api/settings", ADMIN, this::putSettings);
        h.route("GET", "/api/export", ADMIN, c -> { audit(c, "config.export", "", ""); c.ok(Portability.export(app)); });
        h.route("POST", "/api/import", ADMIN, this::importConfig);
        h.route("GET", "/api/admin/backup", ADMIN, this::backup);

        h.route("GET", "/api/public/status", PUBLIC, this::publicStatus);
        h.route("*", "/api/push/{token}", PUBLIC, this::push);
    }

    private void crud(HttpApp h, String coll, int readLevel, int writeLevel) {
        h.route("GET", "/api/" + coll, readLevel, c -> listColl(c, coll));
        h.route("POST", "/api/" + coll, writeLevel, c -> saveColl(c, coll, false));
        h.route("PUT", "/api/" + coll + "/{id}", writeLevel, c -> saveColl(c, coll, true));
        h.route("DELETE", "/api/" + coll + "/{id}", writeLevel, c -> deleteColl(c, coll));
    }

    private void audit(Ctx c, String action, String target, String detail) {
        app.audit.append(app.clock.now(), c.who == null ? "-" : c.who.username(), action, target, detail, c.ip);
    }

    // ---------- 基础 ----------

    private void health(Ctx c) throws IOException {
        c.ok(Json.obj("status", "ok", "version", Version.VERSION, "uptimeSec", (app.clock.now() - app.startedAt) / 1000,
                "monitors", app.engine.monitorCount()));
    }

    private Map<String, Object> userView(Auth.Principal p) {
        return Json.obj("username", p.username(), "role", p.role(), "kind", p.kind());
    }

    private void session(Ctx c) throws IOException {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("version", Version.VERSION);
        out.put("setupRequired", auth.setupRequired());
        Map<String, Object> s = app.settings();
        out.put("instanceName", Json.str(s, "instanceName", "PulseWatch"));
        out.put("statusPageEnabled", Json.bool(Json.map(s, "statusPage"), "enabled", false));
        out.put("authenticated", c.who != null);
        if (c.who != null) {
            out.put("user", userView(c.who));
            out.put("csrf", c.who.csrf());
            out.put("minIntervalSec", app.cfg.minIntervalSec);
            out.put("denyPrivateTargets", app.cfg.denyPrivateTargets);
        }
        c.ok(out);
    }

    private void setup(Ctx c) throws IOException {
        Map<String, Object> b = c.body();
        if (!auth.setupRequired()) throw new ApiError(409, "setup_done", null);
        String u = Validate.username(b);
        String p = Validate.password(b, "password");
        Map<String, Object> user = auth.setup(u, p);
        Auth.Principal who = auth.sessionFor(user);
        http.setSessionCookie(c, who.sid());
        c.who = who;
        audit(c, "setup", u, "first admin created");
        c.ok(Json.obj("user", userView(who), "csrf", who.csrf()));
    }

    private void login(Ctx c) throws IOException {
        Map<String, Object> b = c.body();
        String u = Json.str(b, "username", "");
        String p = Json.str(b, "password", "");
        if (u.length() > 64 || p.length() > 200) throw new ApiError(401, "bad_credentials", null);
        try {
            auth.logout(http.sessionId(c)); // 登录前作废旧会话，登录后一定是全新的会话 id
            Auth.Principal who = auth.login(u, p, c.ip);
            http.setSessionCookie(c, who.sid());
            c.who = who;
            audit(c, "login", who.username(), "");
            c.ok(Json.obj("user", userView(who), "csrf", who.csrf()));
        } catch (ApiError e) {
            app.audit.append(app.clock.now(), "-", "login.failed", u.replaceAll("[^A-Za-z0-9._-]", "?"), e.code, c.ip);
            throw e;
        }
    }

    private void logout(Ctx c) throws IOException {
        if (c.who != null && c.who.isSession()) {
            auth.logout(c.who.sid());
            audit(c, "logout", c.who.username(), "");
        }
        http.setSessionCookie(c, null);
        c.ok(Json.obj("ok", true));
    }

    private void changePassword(Ctx c) throws IOException {
        if (!c.who.isSession()) throw ApiError.forbidden();
        Map<String, Object> b = c.body();
        Map<String, Object> u = app.meta.get("users", c.who.userId());
        if (u == null) throw ApiError.unauthorized();
        if (!Crypto.verifyPassword(Json.str(b, "current", ""), Json.str(u, "pwHash", ""))) {
            throw ApiError.bad("wrong_password", "current");
        }
        String np = Validate.password(b, "password");
        String hash = Crypto.hashPassword(np);
        app.meta.update("users", c.who.userId(), x -> x.put("pwHash", hash), true);
        auth.revokeUserSessions(c.who.userId(), c.who.sid());
        audit(c, "user.password", c.who.username(), "self");
        c.ok(Json.obj("ok", true));
    }

    private void events(Ctx c) throws IOException {
        if (!c.who.isSession()) throw ApiError.forbidden();
        String sid = c.who.sid();
        if (!sse.serve(c, () -> auth.bySession(sid) != null)) throw new ApiError(503, "too_many_streams", null);
    }

    // ---------- 监控 ----------

    private static Double nan(double d) { return Double.isNaN(d) ? null : d; }

    private Map<String, Object> monitorView(Map<String, Object> m, int level, long now) {
        Map<String, Object> v = new LinkedHashMap<>(m);
        MonitorDef d = new MonitorDef(m);
        v.put("target", d.target());
        if (level < EDITOR) {
            // 只读角色看不到请求头、请求体和心跳令牌（可能含凭据）
            if (v.containsKey("headers")) {
                Map<String, Object> masked = new LinkedHashMap<>();
                for (String k : d.headers.keySet()) masked.put(k, MASK);
                v.put("headers", masked);
            }
            if (v.containsKey("body") && !d.body.isEmpty()) v.put("body", MASK);
            if (v.containsKey("token")) v.put("token", "");
        }
        MonitorState st = app.engine.state(d.id);
        Map<String, Object> sm = st == null ? new MonitorState().toMap() : st.toMap();
        sm.remove("transitions");
        v.put("state", sm);
        v.put("uptime24h", nan(app.ts.uptime(d.id, now - TsStore.DAY, now + 1)));
        v.put("uptime7d", nan(app.ts.uptime(d.id, now - 7 * TsStore.DAY, now + 1)));
        v.put("uptime30d", nan(app.ts.uptime(d.id, now - 30 * TsStore.DAY, now + 1)));
        v.put("inMaintenance", app.alerts.inMaintenance(d, now));
        return v;
    }

    private Map<String, Object> monitorOr404(long id) {
        Map<String, Object> m = app.meta.get("monitors", id);
        if (m == null) throw ApiError.notFound();
        return m;
    }

    private void listMonitors(Ctx c) throws IOException {
        long now = app.clock.now();
        List<Object> out = new ArrayList<>();
        for (Map<String, Object> m : app.meta.list("monitors")) out.add(monitorView(m, c.who.level(), now));
        c.ok(Json.obj("monitors", out));
    }

    private void getMonitor(Ctx c) throws IOException {
        c.ok(monitorView(monitorOr404(c.id("id")), c.who.level(), app.clock.now()));
    }

    private void createMonitor(Ctx c) throws IOException {
        if (app.meta.count("monitors") >= app.cfg.maxMonitors) throw ApiError.bad("limit_reached", null, app.cfg.maxMonitors);
        Map<String, Object> clean = Validate.monitor(c.body(), null, app.cfg, app.clock.now());
        Map<String, Object> saved = app.meta.put("monitors", clean);
        app.engine.sync();
        audit(c, "monitor.create", String.valueOf(saved.get("id")), Json.str(saved, "name", ""));
        app.bus.publish("config", Json.obj("kind", "monitors"));
        c.json(201, monitorView(saved, c.who.level(), app.clock.now()));
    }

    private void updateMonitor(Ctx c) throws IOException {
        Map<String, Object> existing = monitorOr404(c.id("id"));
        Map<String, Object> clean = Validate.monitor(c.body(), existing, app.cfg, app.clock.now());
        Map<String, Object> saved = app.meta.put("monitors", clean);
        app.engine.sync();
        audit(c, "monitor.update", String.valueOf(saved.get("id")), Json.str(saved, "name", ""));
        app.bus.publish("config", Json.obj("kind", "monitors"));
        c.ok(monitorView(saved, c.who.level(), app.clock.now()));
    }

    private void deleteMonitor(Ctx c) throws IOException {
        long id = c.id("id");
        Map<String, Object> m = monitorOr404(id);
        app.meta.delete("monitors", id);
        // 清理对它的引用：规则、维护窗口、状态页
        app.meta.batch(() -> {
            try {
                for (String coll : List.of("rules", "maintenance")) {
                    for (Map<String, Object> r : app.meta.list(coll)) {
                        List<Object> ids = Json.list(r, "monitorIds");
                        if (ids.removeIf(x -> x instanceof Number n && n.longValue() == id)) {
                            app.meta.update(coll, Json.lng(r, "id", 0), x -> x.put("monitorIds", ids), true);
                        }
                    }
                }
                Map<String, Object> s = app.settings();
                Map<String, Object> sp = Json.map(s, "statusPage");
                boolean changed = false;
                if (sp != null) {
                    for (Object sec : Json.list(sp, "sections")) {
                        if (sec instanceof Map) {
                            changed |= Json.list(Json.asMap(sec), "monitorIds").removeIf(x -> x instanceof Number n && n.longValue() == id);
                        }
                    }
                }
                if (changed) app.meta.setSection("settings", s);
            } catch (IOException e) {
                throw new java.io.UncheckedIOException(e);
            }
        });
        app.engine.sync();
        audit(c, "monitor.delete", String.valueOf(id), Json.str(m, "name", ""));
        app.bus.publish("config", Json.obj("kind", "monitors"));
        c.ok(Json.obj("ok", true));
    }

    private void setPaused(Ctx c, boolean paused) throws IOException {
        long id = c.id("id");
        monitorOr404(id);
        long now = app.clock.now();
        Map<String, Object> saved = app.meta.update("monitors", id, x -> {
            x.put("paused", paused);
            if (!paused) x.put("resumedAt", now);
        }, true);
        if (saved == null) throw ApiError.notFound();
        app.engine.sync();
        audit(c, paused ? "monitor.pause" : "monitor.resume", String.valueOf(id), Json.str(saved, "name", ""));
        app.bus.publish("monitor", Json.obj("id", id, "status", paused ? "paused" : "unknown", "changed", true));
        c.ok(monitorView(saved, c.who.level(), now));
    }

    private static Map<String, Object> checkView(CheckResult r) {
        return Json.obj("ts", r.ts(), "status", CheckResult.statusName(r.status()), "latency", r.latencyMs(),
                "code", r.code(), "message", r.message());
    }

    private void checkNow(Ctx c) throws IOException {
        long id = c.id("id");
        Map<String, Object> m = monitorOr404(id);
        if (Json.bool(m, "paused", false)) throw ApiError.bad("monitor_paused", null);
        if ("push".equals(m.get("type"))) throw ApiError.bad("not_checkable", null);
        CheckResult r = app.engine.checkNow(id);
        if (r == null) throw new ApiError(409, "check_in_progress", null);
        c.ok(checkView(r));
    }

    private void recentChecks(Ctx c) throws IOException {
        long id = c.id("id");
        monitorOr404(id);
        List<Object> out = new ArrayList<>();
        for (CheckResult r : app.ts.recent(id, c.queryInt("limit", 30, 1, 100))) out.add(checkView(r));
        c.ok(Json.obj("checks", out));
    }

    private void uptimeDays(Ctx c) throws IOException {
        long id = c.id("id");
        monitorOr404(id);
        c.ok(Json.obj("days", dayList(id, c.queryInt("days", 90, 1, 90), app.clock.now())));
    }

    private List<Object> dayList(long id, int days, long now) {
        List<Object> out = new ArrayList<>();
        for (long[] d : app.ts.daily(id, days, now)) {
            out.add(Json.obj("day", d[0], "checks", d[1], "uptime", d[1] == 0 ? null : (Object) ((double) d[2] / d[1])));
        }
        return out;
    }

    /** 可合并的统计点。合并时 p95 取各桶 p95 的最大值（上界近似）。 */
    private static final class Agg {
        long n, up, latN, sum;
        int min = Integer.MAX_VALUE, max, p95;
        void add(Bucket b) {
            n += b.count(); up += b.up();
            if (b.latN() > 0) {
                latN += b.latN(); sum += b.sum();
                min = Math.min(min, b.min()); max = Math.max(max, b.max()); p95 = Math.max(p95, b.p95());
            }
        }
    }

    /** 把"还没汇总成分钟桶"的最新原始结果补进序列，这样新建的监控不用等一分钟图上才有点。 */
    private void rawTail(long id, long now, List<Bucket> src) throws IOException {
        long mm = app.ts.minuteMark();
        long from = mm == Long.MIN_VALUE ? now - TsStore.HOUR : Math.max(mm, now - TsStore.HOUR);
        for (CheckResult r : app.ts.queryRaw(id, from, now + 1, 5000)) {
            boolean ok = !r.isDown();
            int lat = Math.max(0, r.latencyMs());
            src.add(new Bucket(r.ts(), 1, ok ? 1 : 0, 0, ok ? 1 : 0, lat, lat, lat, lat));
        }
    }

    private void series(Ctx c) throws IOException {
        long id = c.id("id");
        monitorOr404(id);
        String range = c.query.getOrDefault("range", "24h");
        long now = app.clock.now();
        long span, width;
        List<Bucket> src = new ArrayList<>();
        switch (range) {
            case "1h" -> {
                span = TsStore.HOUR;
                List<CheckResult> raw = app.ts.queryRaw(id, now - span, now + 1, 20_000);
                width = raw.size() > 360 ? 10_000 : 1;
                for (CheckResult r : raw) {
                    boolean ok = !r.isDown();
                    int lat = Math.max(0, r.latencyMs());
                    src.add(new Bucket(r.ts(), 1, ok ? 1 : 0, 0, ok ? 1 : 0, lat, lat, lat, lat));
                }
            }
            case "7d", "30d" -> {
                span = (range.equals("7d") ? 7 : 30) * TsStore.DAY;
                width = range.equals("7d") ? TsStore.HOUR : 2 * TsStore.HOUR;
                src.addAll(app.ts.queryRollup(true, id, now - span, now + 1));
                // 还没汇总成小时桶的部分用分钟桶补上，再往后用原始结果补上
                long hm = app.ts.hourMark();
                long tail = hm == Long.MIN_VALUE ? now - 3 * TsStore.HOUR : Math.max(now - span, Math.min(hm, now));
                src.addAll(app.ts.queryRollup(false, id, tail, now + 1));
                rawTail(id, now, src);
            }
            default -> {
                range = "24h";
                span = TsStore.DAY;
                width = 5 * TsStore.MINUTE;
                src.addAll(app.ts.queryRollup(false, id, now - span, now + 1));
                rawTail(id, now, src);
            }
        }
        TreeMap<Long, Agg> groups = new TreeMap<>();
        Agg total = new Agg();
        for (Bucket b : src) {
            groups.computeIfAbsent(width == 1 ? b.ts() : Math.floorDiv(b.ts(), width) * width, k -> new Agg()).add(b);
            total.add(b);
        }
        List<Object> pts = new ArrayList<>();
        for (Map.Entry<Long, Agg> e : groups.entrySet()) {
            Agg a = e.getValue();
            List<Object> p = new ArrayList<>(7);
            p.add(e.getKey());
            p.add(a.latN == 0 ? null : (Object) (Math.round(a.sum * 10.0 / a.latN) / 10.0));
            p.add(a.latN == 0 ? null : (Object) a.min);
            p.add(a.latN == 0 ? null : (Object) a.max);
            p.add(a.latN == 0 ? null : (Object) a.p95);
            p.add(a.n == 0 ? null : (Object) ((double) a.up / a.n));
            pts.add(p);
        }
        c.ok(Json.obj("range", range, "from", now - span, "to", now, "bucketMs", width,
                "columns", List.of("t", "avg", "min", "max", "p95", "uptime"), "points", pts,
                "summary", Json.obj("checks", total.n, "uptime", total.n == 0 ? null : (Object) ((double) total.up / total.n),
                        "avg", total.latN == 0 ? null : (Object) (Math.round(total.sum * 10.0 / total.latN) / 10.0),
                        "min", total.latN == 0 ? null : (Object) total.min, "max", total.latN == 0 ? null : (Object) total.max,
                        "p95", total.latN == 0 ? null : (Object) total.p95)));
    }

    private void dashboard(Ctx c) throws IOException {
        long now = app.clock.now();
        Map<String, Object> counts = Json.obj("up", 0, "down", 0, "degraded", 0, "paused", 0, "unknown", 0);
        long[][] agg = new long[3][2];
        long[] spans = {TsStore.DAY, 7 * TsStore.DAY, 30 * TsStore.DAY};
        int total = 0;
        for (MonitorDef d : app.engine.allDefs()) {
            total++;
            MonitorState st = app.engine.state(d.id);
            String s = st == null ? "unknown" : st.status;
            counts.merge(s, 1, (a, b) -> (Integer) a + (Integer) b);
            for (int i = 0; i < 3; i++) {
                long[] u = app.ts.uptimeCounts(d.id, now - spans[i], now + 1);
                agg[i][0] += u[0];
                agg[i][1] += u[1];
            }
        }
        List<Object> open = new ArrayList<>();
        List<Map<String, Object>> incs = app.ops.list("incidents");
        incs.sort((a, b) -> Long.compare(Json.lng(b, "startedAt", 0), Json.lng(a, "startedAt", 0)));
        List<Object> recent = new ArrayList<>();
        for (Map<String, Object> i : incs) {
            if ("open".equals(i.get("status"))) open.add(i);
            else if (recent.size() < 8) recent.add(i);
        }
        List<Object> maint = new ArrayList<>();
        for (Map<String, Object> w : app.meta.list("maintenance")) {
            if (Maintenance.active(w, now)) maint.add(Json.obj("id", w.get("id"), "name", w.get("name")));
        }
        c.ok(Json.obj("total", total, "counts", counts, "openIncidents", open, "recentIncidents", recent,
                "activeMaintenance", maint,
                "uptime24h", agg[0][0] == 0 ? null : (Object) ((double) agg[0][1] / agg[0][0]),
                "uptime7d", agg[1][0] == 0 ? null : (Object) ((double) agg[1][1] / agg[1][0]),
                "uptime30d", agg[2][0] == 0 ? null : (Object) ((double) agg[2][1] / agg[2][0])));
    }

    // ---------- 事件 ----------

    private void listIncidents(Ctx c) throws IOException {
        String status = c.query.get("status");
        long mid = 0;
        try { mid = Long.parseLong(c.query.getOrDefault("monitorId", "0")); } catch (NumberFormatException e) { mid = -1; }
        int limit = c.queryInt("limit", 100, 1, 500);
        List<Map<String, Object>> incs = app.ops.list("incidents");
        incs.sort((a, b) -> Long.compare(Json.lng(b, "startedAt", 0), Json.lng(a, "startedAt", 0)));
        List<Object> out = new ArrayList<>();
        for (Map<String, Object> i : incs) {
            if (status != null && !status.isEmpty() && !status.equals(i.get("status"))) continue;
            if (mid != 0 && Json.lng(i, "monitorId", 0) != mid) continue;
            out.add(i);
            if (out.size() >= limit) break;
        }
        c.ok(Json.obj("incidents", out));
    }

    private void getIncident(Ctx c) throws IOException {
        Map<String, Object> i = app.ops.get("incidents", c.id("id"));
        if (i == null) throw ApiError.notFound();
        c.ok(i);
    }

    private void ackIncident(Ctx c) throws IOException {
        long id = c.id("id");
        boolean ack = c.rawBody.length == 0 || Validate.flag(c.body(), "ack", true);
        long now = app.clock.now();
        String user = c.who.username();
        Map<String, Object> saved = app.ops.update("incidents", id, x -> {
            x.put("ackAt", ack ? now : 0L);
            x.put("ackBy", ack ? user : "");
        }, true);
        if (saved == null) throw ApiError.notFound();
        audit(c, ack ? "incident.ack" : "incident.unack", String.valueOf(id), Json.str(saved, "monitorName", ""));
        app.bus.publish("incident", Json.obj("id", id, "monitorId", saved.get("monitorId"), "status", saved.get("status")));
        c.ok(saved);
    }

    private void addNote(Ctx c) throws IOException {
        long id = c.id("id");
        Object t = c.body().get("text");
        if (!(t instanceof String s) || s.isBlank()) throw ApiError.bad("required", "text");
        if (s.length() > 2000) throw ApiError.bad("too_long", "text", 2000);
        // 备注允许换行，其余控制字符去掉
        String text = s.strip().replaceAll("[\\p{Cntrl}&&[^\\n]]", "");
        long now = app.clock.now();
        String user = c.who.username();
        boolean[] full = {false};
        Map<String, Object> saved = app.ops.update("incidents", id, x -> {
            List<Object> notes = Json.list(x, "notes");
            if (notes.size() >= 200) { full[0] = true; return; }
            notes.add(Json.obj("at", now, "user", user, "text", text));
            x.put("notes", notes);
        }, true);
        if (saved == null) throw ApiError.notFound();
        if (full[0]) throw ApiError.bad("too_many", "text", 200);
        audit(c, "incident.note", String.valueOf(id), "");
        c.ok(saved);
    }

    // ---------- 渠道 / 规则 / 维护窗口 ----------

    private static String maskUrl(String url) {
        try {
            java.net.URI u = java.net.URI.create(url);
            return u.getScheme() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "") + "/" + MASK;
        } catch (RuntimeException e) {
            return MASK;
        }
    }

    private Map<String, Object> collView(String coll, Map<String, Object> o, int level, long now) {
        if (coll.equals("channels") && level < ADMIN) {
            // 非管理员看不到 Webhook 地址和自定义头（都可能是密钥）
            if (o.containsKey("url")) o.put("url", maskUrl(Json.str(o, "url", "")));
            Map<String, Object> hs = Json.map(o, "headers");
            if (hs != null) hs.replaceAll((k, v) -> MASK);
            o.put("masked", true);
        }
        if (coll.equals("maintenance")) o.put("active", Maintenance.active(o, now));
        return o;
    }

    private void listColl(Ctx c, String coll) throws IOException {
        long now = app.clock.now();
        List<Object> out = new ArrayList<>();
        for (Map<String, Object> o : app.meta.list(coll)) out.add(collView(coll, o, c.who.level(), now));
        c.ok(Json.obj(coll, out));
    }

    private void saveColl(Ctx c, String coll, boolean update) throws IOException {
        Map<String, Object> existing = null;
        if (update) {
            existing = app.meta.get(coll, c.id("id"));
            if (existing == null) throw ApiError.notFound();
        } else if (app.meta.count(coll) >= 500) {
            throw ApiError.bad("limit_reached", null, 500);
        }
        Map<String, Object> clean = switch (coll) {
            case "channels" -> Validate.channel(c.body(), existing);
            case "rules" -> Validate.rule(c.body(), existing, app.ids("monitors"), app.ids("channels"));
            default -> Validate.maintenance(c.body(), existing, app.ids("monitors"));
        };
        Map<String, Object> saved = app.meta.put(coll, clean);
        audit(c, coll + (update ? ".update" : ".create"), String.valueOf(saved.get("id")), Json.str(saved, "name", ""));
        c.json(update ? 200 : 201, collView(coll, saved, c.who.level(), app.clock.now()));
    }

    private void deleteColl(Ctx c, String coll) throws IOException {
        long id = c.id("id");
        Map<String, Object> o = app.meta.get(coll, id);
        if (o == null) throw ApiError.notFound();
        app.meta.delete(coll, id);
        if (coll.equals("channels")) {
            for (Map<String, Object> r : app.meta.list("rules")) {
                List<Object> ids = Json.list(r, "channelIds");
                if (ids.removeIf(x -> x instanceof Number n && n.longValue() == id)) {
                    app.meta.update("rules", Json.lng(r, "id", 0), x -> x.put("channelIds", ids), true);
                }
            }
        }
        audit(c, coll + ".delete", String.valueOf(id), Json.str(o, "name", ""));
        c.ok(Json.obj("ok", true));
    }

    private void testChannel(Ctx c) throws IOException {
        Map<String, Object> ch = app.meta.get("channels", c.id("id"));
        if (ch == null) throw ApiError.notFound();
        String lang = Json.str(ch, "lang", "");
        String err = app.notifier.sendTest(ch, lang.isEmpty() ? c.lang : lang);
        audit(c, "channels.test", String.valueOf(ch.get("id")), err == null ? "ok" : "failed");
        c.ok(Json.obj("ok", err == null, "error", err == null ? "" : err));
    }

    private void deliveries(Ctx c) throws IOException {
        int limit = c.queryInt("limit", 100, 1, 500);
        List<Map<String, Object>> all = app.ops.list("deliveries");
        List<Object> out = new ArrayList<>();
        for (int i = all.size() - 1; i >= 0 && out.size() < limit; i--) {
            Map<String, Object> d = all.get(i);
            d.remove("payload");
            out.add(d);
        }
        c.ok(Json.obj("deliveries", out));
    }

    // ---------- 用户 / 令牌 / 审计 / 设置 ----------

    private static Map<String, Object> userRow(Map<String, Object> u) {
        return Json.obj("id", u.get("id"), "username", u.get("username"), "role", u.get("role"),
                "disabled", Json.bool(u, "disabled", false), "createdAt", u.get("createdAt"), "lastLoginAt", u.get("lastLoginAt"));
    }

    private void listUsers(Ctx c) throws IOException {
        List<Object> out = new ArrayList<>();
        for (Map<String, Object> u : app.meta.list("users")) out.add(userRow(u));
        c.ok(Json.obj("users", out));
    }

    private void createUser(Ctx c) throws IOException {
        Map<String, Object> b = c.body();
        if (app.meta.count("users") >= 500) throw ApiError.bad("limit_reached", null, 500);
        Map<String, Object> u = auth.createUser(Validate.username(b), Validate.password(b, "password"), Validate.role(b, null));
        audit(c, "user.create", Json.str(u, "username", ""), Json.str(u, "role", ""));
        c.json(201, userRow(u));
    }

    private int activeAdmins(long excludeId) {
        int n = 0;
        for (Map<String, Object> u : app.meta.list("users")) {
            if (Json.lng(u, "id", 0) != excludeId && "admin".equals(u.get("role")) && !Json.bool(u, "disabled", false)) n++;
        }
        return n;
    }

    private void updateUser(Ctx c) throws IOException {
        long id = c.id("id");
        Map<String, Object> u = app.meta.get("users", id);
        if (u == null) throw ApiError.notFound();
        Map<String, Object> b = c.body();
        String role = b.containsKey("role") ? Validate.role(b, null) : Json.str(u, "role", "viewer");
        boolean disabled = Validate.flag(b, "disabled", Json.bool(u, "disabled", false));
        String hash = b.get("password") != null ? Crypto.hashPassword(Validate.password(b, "password")) : null;
        synchronized (auth) {
            // 不能让系统失去最后一个可用的管理员
            if ((!role.equals("admin") || disabled) && activeAdmins(id) == 0) throw ApiError.bad("last_admin", null);
            app.meta.update("users", id, x -> {
                x.put("role", role);
                x.put("disabled", disabled);
                if (hash != null) x.put("pwHash", hash);
            }, true);
        }
        boolean self = c.who.isSession() && c.who.userId() == id;
        if (hash != null || disabled || !role.equals(u.get("role"))) auth.revokeUserSessions(id, self && !disabled ? c.who.sid() : null);
        audit(c, "user.update", Json.str(u, "username", ""), "role=" + role + " disabled=" + disabled + (hash != null ? " password-reset" : ""));
        c.ok(userRow(app.meta.get("users", id)));
    }

    private void deleteUser(Ctx c) throws IOException {
        long id = c.id("id");
        Map<String, Object> u = app.meta.get("users", id);
        if (u == null) throw ApiError.notFound();
        if (c.who.isSession() && c.who.userId() == id) throw ApiError.bad("cannot_delete_self", null);
        synchronized (auth) {
            if (activeAdmins(id) == 0) throw ApiError.bad("last_admin", null);
            app.meta.delete("users", id);
        }
        auth.revokeUserSessions(id, null);
        audit(c, "user.delete", Json.str(u, "username", ""), "");
        c.ok(Json.obj("ok", true));
    }

    private static Map<String, Object> tokenRow(Map<String, Object> t) {
        Map<String, Object> o = new LinkedHashMap<>(t);
        o.remove("hash");
        return o;
    }

    private void listTokens(Ctx c) throws IOException {
        List<Object> out = new ArrayList<>();
        for (Map<String, Object> t : app.meta.list("tokens")) out.add(tokenRow(t));
        c.ok(Json.obj("tokens", out));
    }

    private void createToken(Ctx c) throws IOException {
        Map<String, Object> b = c.body();
        if (app.meta.count("tokens") >= 200) throw ApiError.bad("limit_reached", null, 200);
        String name = Validate.text(b, "name", 60, true);
        String role = Validate.role(b, "viewer");
        Object[] r = auth.createToken(name, role, c.who.username());
        Map<String, Object> row = tokenRow(Json.asMap(r[0]));
        row.put("token", r[1]); // 明文只返回这一次
        audit(c, "token.create", name, role);
        c.json(201, row);
    }

    private void deleteToken(Ctx c) throws IOException {
        long id = c.id("id");
        Map<String, Object> t = app.meta.get("tokens", id);
        if (t == null) throw ApiError.notFound();
        app.meta.delete("tokens", id);
        audit(c, "token.revoke", Json.str(t, "name", ""), "");
        c.ok(Json.obj("ok", true));
    }

    private void audit(Ctx c) throws IOException {
        c.ok(Json.obj("entries", app.audit.tail(c.queryInt("limit", 200, 1, 1000))));
    }

    private void getSettings(Ctx c) throws IOException {
        Map<String, Object> s = app.settings();
        c.ok(Json.obj("settings", s, "storage", app.ts.stats(),
                "runtime", Json.obj("version", Version.VERSION, "dataDir", app.cfg.dataDir.toAbsolutePath().toString(),
                        "host", app.cfg.host, "port", app.cfg.port, "denyPrivateTargets", app.cfg.denyPrivateTargets,
                        "maxConcurrency", app.cfg.maxConcurrency, "minIntervalSec", app.cfg.minIntervalSec,
                        "secureCookie", app.cfg.secureCookie, "java", System.getProperty("java.version"))));
    }

    private void putSettings(Ctx c) throws IOException {
        Map<String, Object> s = Validate.settings(c.body(), app.settings(), app.ids("monitors"));
        app.meta.setSection("settings", s);
        audit(c, "settings.update", "", "");
        c.ok(Json.obj("settings", s));
    }

    private void importConfig(Ctx c) throws IOException {
        Map<String, Object> b = c.body();
        boolean apply = "1".equals(c.query.get("applySettings")) || "true".equals(c.query.get("applySettings"));
        Map<String, Object> report = Portability.importConfig(app, b, apply);
        audit(c, "config.import", "", Json.write(report));
        app.bus.publish("config", Json.obj("kind", "monitors"));
        c.ok(report);
    }

    private void backup(Ctx c) throws IOException {
        audit(c, "backup.download", "", "");
        // 直接流式写出，不把整个备份攒在内存里（历史数据可能有几个 GB）
        c.ex.getResponseHeaders().set("Content-Type", "application/zip");
        c.ex.getResponseHeaders().set("Content-Disposition", "attachment; filename=\"pulsewatch-backup.zip\"");
        c.status = 200;
        c.ex.sendResponseHeaders(200, 0);
        try (java.io.OutputStream os = c.ex.getResponseBody()) {
            Portability.backup(app, os);
        }
    }

    // ---------- 心跳 ----------

    private void push(Ctx c) throws IOException {
        if (!c.method.equals("GET") && !c.method.equals("POST") && !c.method.equals("HEAD")) {
            throw new ApiError(405, "method_not_allowed", null);
        }
        String st = app.engine.heartbeat(c.params.get("token"));
        if (st == null) throw ApiError.notFound();
        c.ok(Json.obj("ok", true, "status", st));
    }

    // ---------- 公开状态页 ----------

    private void publicStatus(Ctx c) throws IOException {
        Map<String, Object> s = app.settings();
        Map<String, Object> sp = Json.map(s, "statusPage");
        if (sp == null || !Json.bool(sp, "enabled", false)) throw new ApiError(404, "status_page_disabled", null);
        long now = app.clock.now();
        Set<Long> included = new HashSet<>();
        List<Object> sections = new ArrayList<>();
        int worst = 0;
        for (Object so : Json.list(sp, "sections")) {
            if (!(so instanceof Map)) continue;
            Map<String, Object> sec = Json.asMap(so);
            List<Object> mons = new ArrayList<>();
            for (Object ido : Json.list(sec, "monitorIds")) {
                if (!(ido instanceof Number n)) continue;
                MonitorDef d = app.engine.def(n.longValue());
                MonitorState st = app.engine.state(n.longValue());
                if (d == null || st == null) continue;
                included.add(d.id);
                String status = st.status;
                if (!status.equals("paused") && app.alerts.inMaintenance(d, now)) status = "maintenance";
                if (status.equals("down")) worst = Math.max(worst, 2);
                else if (status.equals("degraded")) worst = Math.max(worst, 1);
                long[] u = app.ts.uptimeCounts(d.id, now - 90 * TsStore.DAY, now + 1);
                // 只公开名称、状态和可用率；不含 URL、主机、错误细节等内部信息
                mons.add(Json.obj("name", d.name, "status", status,
                        "uptime90", u[0] == 0 ? null : (Object) ((double) u[1] / u[0]), "days", dayList(d.id, 90, now)));
            }
            sections.add(Json.obj("name", Json.str(sec, "name", ""), "monitors", mons));
        }
        List<Map<String, Object>> incs = app.ops.list("incidents");
        incs.sort((a, b) -> Long.compare(Json.lng(b, "startedAt", 0), Json.lng(a, "startedAt", 0)));
        List<Object> history = new ArrayList<>();
        for (Map<String, Object> i : incs) {
            long mid = Json.lng(i, "monitorId", 0);
            if (!included.contains(mid) || Json.lng(i, "startedAt", 0) < now - 90 * TsStore.DAY) continue;
            MonitorDef d = app.engine.def(mid);
            history.add(Json.obj("monitor", d == null ? Json.str(i, "monitorName", "") : d.name, "status", i.get("status"),
                    "startedAt", i.get("startedAt"), "endedAt", i.get("endedAt"), "durationMs", i.get("durationMs")));
            if (history.size() >= 30) break;
        }
        c.ex.getResponseHeaders().set("Cache-Control", "public, max-age=15");
        c.ok(Json.obj("title", Json.str(sp, "title", ""), "description", Json.str(sp, "description", ""),
                "generatedAt", now, "overall", worst == 2 ? "outage" : worst == 1 ? "degraded" : "operational",
                "sections", sections, "incidents", history));
    }

    // ---------- Prometheus 指标 ----------

    private static String label(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
    }

    private void metrics(Ctx c) throws IOException {
        StringBuilder sb = new StringBuilder(4096);
        sb.append("# HELP pulsewatch_build_info Build information.\n# TYPE pulsewatch_build_info gauge\n");
        sb.append("pulsewatch_build_info{version=\"").append(Version.VERSION).append("\"} 1\n");
        Map<String, Integer> counts = new LinkedHashMap<>();
        for (String s : List.of("up", "down", "degraded", "paused", "unknown")) counts.put(s, 0);
        StringBuilder up = new StringBuilder(), rt = new StringBuilder(), cert = new StringBuilder(), info = new StringBuilder();
        List<MonitorDef> defs = app.engine.allDefs();
        defs.sort((a, b) -> Long.compare(a.id, b.id));
        for (MonitorDef d : defs) {
            MonitorState st = app.engine.state(d.id);
            if (st == null) continue;
            counts.merge(st.status, 1, Integer::sum);
            String lbl = "{id=\"" + d.id + "\",name=\"" + label(d.name) + "\",type=\"" + d.type + "\"}";
            info.append("pulsewatch_monitor_info{id=\"").append(d.id).append("\",name=\"").append(label(d.name)).append("\",type=\"")
                    .append(d.type).append("\",status=\"").append(st.status).append("\"} 1\n");
            if (st.status.equals("up") || st.status.equals("degraded") || st.status.equals("down")) {
                up.append("pulsewatch_monitor_up").append(lbl).append(' ').append(st.status.equals("down") ? 0 : 1).append('\n');
            }
            if (st.lastLatency >= 0 && st.lastCheckAt > 0) {
                rt.append("pulsewatch_monitor_response_ms").append(lbl).append(' ').append(st.lastLatency).append('\n');
            }
            if (st.certDays >= 0) cert.append("pulsewatch_monitor_cert_days").append(lbl).append(' ').append(st.certDays).append('\n');
        }
        sb.append("# HELP pulsewatch_monitors Number of monitors by status.\n# TYPE pulsewatch_monitors gauge\n");
        for (var e : counts.entrySet()) sb.append("pulsewatch_monitors{status=\"").append(e.getKey()).append("\"} ").append(e.getValue()).append('\n');
        sb.append("# HELP pulsewatch_monitor_info One series per monitor with its current status as a label.\n# TYPE pulsewatch_monitor_info gauge\n").append(info);
        sb.append("# HELP pulsewatch_monitor_up 1 if the monitor is up or degraded, 0 if down.\n# TYPE pulsewatch_monitor_up gauge\n").append(up);
        sb.append("# HELP pulsewatch_monitor_response_ms Last response time in milliseconds.\n# TYPE pulsewatch_monitor_response_ms gauge\n").append(rt);
        sb.append("# HELP pulsewatch_monitor_cert_days Days until the TLS certificate expires.\n# TYPE pulsewatch_monitor_cert_days gauge\n").append(cert);
        counter(sb, "pulsewatch_checks_total", "Checks executed since start.", app.engine.checksTotal.get());
        counter(sb, "pulsewatch_checks_failed_total", "Failed checks since start.", app.engine.checksFailed.get());
        counter(sb, "pulsewatch_checks_skipped_total", "Check runs skipped because the previous run was still in progress.", app.engine.skippedOverlap.get());
        long lc = app.engine.lagCount.get();
        gauge(sb, "pulsewatch_scheduler_lag_ms_avg", "Average delay between a check's due time and its start.", lc == 0 ? 0 : (double) app.engine.lagSumMs.get() / lc);
        gauge(sb, "pulsewatch_scheduler_lag_ms_max", "Maximum scheduling delay since start.", app.engine.lagMaxMs.get());
        gauge(sb, "pulsewatch_checks_running", "Checks currently in progress.", app.engine.runningChecks());
        int open = 0;
        for (Map<String, Object> i : app.ops.list("incidents")) if ("open".equals(i.get("status"))) open++;
        gauge(sb, "pulsewatch_incidents_open", "Open incidents.", open);
        Map<String, Integer> dl = new TreeMap<>();
        for (Map<String, Object> d : app.ops.list("deliveries")) dl.merge(Json.str(d, "status", "unknown"), 1, Integer::sum);
        sb.append("# HELP pulsewatch_notifications Notification deliveries in the delivery log by status.\n# TYPE pulsewatch_notifications gauge\n");
        for (var e : dl.entrySet()) sb.append("pulsewatch_notifications{status=\"").append(label(e.getKey())).append("\"} ").append(e.getValue()).append('\n');
        Map<String, Object> stt = app.ts.stats();
        sb.append("# HELP pulsewatch_storage_bytes Size of the time-series store.\n# TYPE pulsewatch_storage_bytes gauge\n");
        sb.append("pulsewatch_storage_bytes{store=\"raw\"} ").append(stt.get("rawBytes")).append('\n');
        sb.append("pulsewatch_storage_bytes{store=\"m1\"} ").append(stt.get("m1Bytes")).append('\n');
        sb.append("pulsewatch_storage_bytes{store=\"h1\"} ").append(stt.get("h1Bytes")).append('\n');
        gauge(sb, "pulsewatch_sse_clients", "Connected live-update streams.", sse.clientCount());
        Runtime r = Runtime.getRuntime();
        gauge(sb, "pulsewatch_jvm_memory_used_bytes", "JVM heap in use.", r.totalMemory() - r.freeMemory());
        gauge(sb, "pulsewatch_uptime_seconds", "Seconds since the server started.", (app.clock.now() - app.startedAt) / 1000.0);
        c.send(200, "text/plain; version=0.0.4; charset=utf-8", sb.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void counter(StringBuilder sb, String name, String help, long v) {
        sb.append("# HELP ").append(name).append(' ').append(help).append("\n# TYPE ").append(name).append(" counter\n")
                .append(name).append(' ').append(v).append('\n');
    }

    private static void gauge(StringBuilder sb, String name, String help, double v) {
        sb.append("# HELP ").append(name).append(' ').append(help).append("\n# TYPE ").append(name).append(" gauge\n")
                .append(name).append(' ');
        if (v == Math.rint(v)) sb.append((long) v); else sb.append(v);
        sb.append('\n');
    }
}
