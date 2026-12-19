package pulsewatch.test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import pulsewatch.core.App;
import pulsewatch.core.Config;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.MonitorState;
import pulsewatch.core.Validate;
import pulsewatch.store.CheckResult;
import pulsewatch.util.Json;
import pulsewatch.util.TimeSource;

/** 引擎与告警：用假时钟驱动状态机、事件、规则求值、通知重试；另有少量真实调度的集成测试。 */
public final class EngineTest {
    private EngineTest() {}

    static final long T0 = 1_797_000_000_000L; // 2026-12 附近的一个固定时刻

    static Config cfg(Path dir) {
        Config c = new Config();
        c.dataDir = dir;
        c.minIntervalSec = 1;
        c.accessLog = "off";
        c.port = 0;
        return c;
    }

    static App app(TimeSource clock) throws IOException {
        return new App(cfg(T.tmp("app")), clock);
    }

    static MonitorDef addMonitor(App app, Object... kv) throws IOException {
        Map<String, Object> in = Json.obj("name", "svc", "type", "http", "url", "http://127.0.0.1:9/", "intervalSec", 60, "retries", 0);
        for (int i = 0; i + 1 < kv.length; i += 2) in.put((String) kv[i], kv[i + 1]);
        Map<String, Object> saved = app.meta.put("monitors", Validate.monitor(in, null, app.cfg, app.clock.now()));
        app.engine.sync();
        return app.engine.def(Json.lng(saved, "id", 0));
    }

    /** 记录所有发送的通知，可设置前 N 次失败。 */
    static final class Recorder implements pulsewatch.alert.Notifier.Sender {
        final List<Map<String, Object>> sent = new CopyOnWriteArrayList<>();
        volatile int failFirst;
        int calls;
        @Override public synchronized void send(Map<String, Object> ch, Map<String, Object> payload) throws Exception {
            calls++;
            if (calls <= failFirst) throw new IOException("simulated failure " + calls);
            Map<String, Object> rec = Json.copyMap(payload);
            rec.put("_channel", ch.get("name"));
            sent.add(rec);
        }
        List<String> events() {
            List<String> l = new ArrayList<>();
            for (Map<String, Object> m : sent) l.add((String) m.get("event"));
            return l;
        }
    }

    static Recorder wire(App app, Object... ruleKv) throws IOException {
        Recorder rec = new Recorder();
        app.notifier.setSender(rec);
        long ch = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "rec", "type", "file", "file", "x.log", "lang", "en"), null)), "id", 0);
        Map<String, Object> rule = Json.obj("name", "r", "scope", "all", "events", Json.obj("down", true, "recovery", true, "cert", true, "slow", true),
                "channelIds", List.of(ch), "slowMinutes", 5, "renotifyMinutes", 0);
        for (int i = 0; i + 1 < ruleKv.length; i += 2) rule.put((String) ruleKv[i], ruleKv[i + 1]);
        app.meta.put("rules", Validate.rule(rule, null, app.ids("monitors"), app.ids("channels")));
        return rec;
    }

    static void feed(App app, MonitorDef d, TimeSource.Fake clock, int status, String msg, int latency) {
        app.engine.process(d, new CheckResult(d.id, clock.now(), status, latency, status == CheckResult.DOWN ? 503 : 200, -1, msg), 0);
        app.notifier.processDue(clock.now());
    }

    static void down(App app, MonitorDef d, TimeSource.Fake clock) { feed(app, d, clock, CheckResult.DOWN, "status_mismatch: 503", 12); }
    static void up(App app, MonitorDef d, TimeSource.Fake clock) { feed(app, d, clock, CheckResult.UP, "ok", 12); }

    static List<Map<String, Object>> incidents(App app) { return app.ops.list("incidents"); }

    public static void testIncidentLifecycleAndNotifications() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "retries", 1);
            Recorder rec = wire(app);
            up(app, d, clock);
            T.eq("up", app.engine.state(d.id).status, "up");
            clock.advance(60_000);
            down(app, d, clock);
            T.eq(0, incidents(app).size(), "first failure does not open an incident (retries=1)");
            T.eq(0, rec.sent.size(), "no notification yet");
            clock.advance(60_000);
            down(app, d, clock);
            T.eq("down", app.engine.state(d.id).status, "confirmed down");
            T.eq(1, incidents(app).size(), "incident opened");
            Map<String, Object> inc = incidents(app).get(0);
            T.eq("open", inc.get("status"), "open");
            T.eq(T0 + 60_000, inc.get("startedAt"), "incident starts at the first failed check, not at confirmation");
            T.eq("status_mismatch: 503", inc.get("cause"), "cause");
            T.eq(List.of("down"), rec.events(), "down notification sent");
            T.contains((String) rec.sent.get(0).get("title"), "[DOWN] svc", "title");
            T.contains((String) rec.sent.get(0).get("message"), "Unexpected HTTP status (503)", "reason in message");
            clock.advance(60_000);
            down(app, d, clock);
            T.eq(1, rec.sent.size(), "no repeat while still down (renotify off)");
            clock.advance(60_000);
            up(app, d, clock);
            inc = incidents(app).get(0);
            T.eq("closed", inc.get("status"), "closed");
            T.eq(180_000L, inc.get("durationMs"), "duration from first failure to recovery");
            T.eq(List.of("down", "recovery"), rec.events(), "recovery notification");
            T.contains((String) rec.sent.get(1).get("message"), "3m 0s", "downtime in message");
            T.eq(0L, app.engine.state(d.id).openIncidentId, "no open incident");
            // 投递日志
            List<Map<String, Object>> dl = app.ops.list("deliveries");
            T.eq(2, dl.size(), "two deliveries logged");
            T.eq("sent", dl.get(0).get("status"), "sent");
            T.eq(1L, dl.get(0).get("attempts"), "one attempt");
        }
    }

    public static void testNotificationLanguagePerChannel() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "name", "订单服务");
            Recorder rec = new Recorder();
            app.notifier.setSender(rec);
            long zh = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "zh", "type", "file", "file", "a.log", "lang", "zh"), null)), "id", 0);
            long ja = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "ja", "type", "file", "file", "b.log", "lang", "ja"), null)), "id", 0);
            long def = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "def", "type", "file", "file", "c.log"), null)), "id", 0);
            app.meta.put("rules", Validate.rule(Json.obj("name", "r", "events", Json.obj("down", true), "channelIds", List.of(zh, ja, def)), null, app.ids("monitors"), app.ids("channels")));
            down(app, d, clock);
            T.eq(3, rec.sent.size(), "three channels");
            for (Map<String, Object> m : rec.sent) {
                String title = (String) m.get("title"), text = (String) m.get("message");
                switch ((String) m.get("_channel")) {
                    case "zh" -> { T.contains(title, "[宕机] 订单服务", "zh title"); T.contains(text, "HTTP 状态码不符合预期", "zh reason"); }
                    case "ja" -> { T.contains(title, "[停止] 订单服务", "ja title"); T.contains(text, "想定外の HTTP ステータス", "ja reason"); }
                    default -> T.contains(title, "[DOWN]", "default language from settings is en");
                }
            }
        }
    }

    public static void testRenotifyUntilAcknowledged() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app, "renotifyMinutes", 10);
            down(app, d, clock);
            T.eq(1, rec.sent.size(), "initial");
            clock.advance(9 * 60_000);
            app.engine.tickAlerts(clock.now());
            app.notifier.processDue(clock.now());
            T.eq(1, rec.sent.size(), "not yet");
            clock.advance(60_000);
            app.engine.tickAlerts(clock.now());
            app.notifier.processDue(clock.now());
            T.eq(2, rec.sent.size(), "reminder after 10 minutes");
            app.engine.tickAlerts(clock.now());
            app.notifier.processDue(clock.now());
            T.eq(2, rec.sent.size(), "tick is idempotent within the interval");
            long incId = Json.lng(incidents(app).get(0), "id", 0);
            app.ops.update("incidents", incId, x -> { x.put("ackAt", clock.now()); x.put("ackBy", "alice"); }, true);
            clock.advance(30 * 60_000);
            app.engine.tickAlerts(clock.now());
            app.notifier.processDue(clock.now());
            T.eq(2, rec.sent.size(), "acknowledged incidents are not re-notified");
            up(app, d, clock);
            T.eq(List.of("down", "down", "recovery"), rec.events(), "recovery still sent after ack");
        }
    }

    public static void testMaintenanceSuppressesButLogs() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "tags", List.of("infra"));
            MonitorDef other = addMonitor(app, "name", "other");
            Recorder rec = wire(app);
            String start = java.time.Instant.ofEpochMilli(T0 - 600_000).atZone(java.time.ZoneId.of("Asia/Tokyo")).toLocalDateTime().withSecond(0).withNano(0).toString();
            String end = java.time.Instant.ofEpochMilli(T0 + 3_600_000).atZone(java.time.ZoneId.of("Asia/Tokyo")).toLocalDateTime().withSecond(0).withNano(0).toString();
            app.meta.put("maintenance", Validate.maintenance(Json.obj("name", "patching", "type", "once", "timezone", "Asia/Tokyo",
                    "start", start, "end", end, "scope", "tag", "tags", List.of("infra")), null, app.ids("monitors")));
            down(app, d, clock);
            T.eq(0, rec.sent.size(), "suppressed during maintenance");
            T.eq(1, incidents(app).size(), "incident is still recorded");
            Map<String, Object> dl = app.ops.list("deliveries").get(0);
            T.eq("suppressed", dl.get("status"), "logged as suppressed");
            T.eq("maintenance", dl.get("reason"), "with reason");
            down(app, other, clock);
            T.eq(1, rec.sent.size(), "monitors outside the window still alert");
            clock.advance(2 * 3_600_000L);
            up(app, d, clock);
            T.eq(List.of("down", "recovery"), rec.events(), "after the window, recovery is sent");
        }
    }

    public static void testFlappingSuppression() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app);
            for (int i = 0; i < 6; i++) {
                clock.advance(10_000);
                down(app, d, clock);
                clock.advance(10_000);
                up(app, d, clock);
            }
            MonitorState st = app.engine.state(d.id);
            T.check(st.flapping, "detected flapping");
            // 前 2.5 个来回正常通知（5 条），第 6 次转换起被抑制
            T.eq(List.of("down", "recovery", "down", "recovery", "down"), rec.events(), "notifications stop once flapping starts");
            long open = incidents(app).stream().filter(i -> "open".equals(i.get("status"))).count();
            T.eq(1L, open, "one incident stays open while flapping instead of a string of tiny ones");
            T.eq(3, incidents(app).size(), "no new incidents were created after flapping began");
            long suppressed = app.ops.list("deliveries").stream().filter(x -> "flapping".equals(x.get("reason"))).count();
            T.check(suppressed >= 6, "suppressed notifications are logged: " + suppressed);
            // 稳定之后：窗口过去，状态为 up → 关闭事件并发恢复通知
            clock.advance(700_000);
            up(app, d, clock);
            T.check(!st.flapping, "flapping ended");
            T.eq(0L, incidents(app).stream().filter(i -> "open".equals(i.get("status"))).count(), "incident closed once stable");
            T.eq("recovery", rec.events().get(rec.events().size() - 1), "single recovery notification at the end");
        }
    }

    public static void testFlappingEndsWhileDownSendsDeferredAlert() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app);
            for (int i = 0; i < 4; i++) {
                clock.advance(10_000);
                down(app, d, clock);
                clock.advance(10_000);
                if (i < 3) up(app, d, clock);
            }
            // 最后停在 down；此时共 7 次转换，处于抖动
            T.check(app.engine.state(d.id).flapping, "flapping");
            int before = rec.sent.size();
            clock.advance(700_000);
            down(app, d, clock);
            T.eq(before + 1, rec.sent.size(), "down alert delivered once flapping ends and the monitor is still down");
            T.eq("down", rec.events().get(rec.events().size() - 1), "it is a down alert");
        }
    }

    public static void testSlowForNMinutes() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "maxResponseMs", 100);
            Recorder rec = wire(app, "slowMinutes", 5);
            for (int i = 0; i < 5; i++) {
                feed(app, d, clock, CheckResult.DEGRADED, "slow", 900);
                clock.advance(60_000);
            }
            T.eq(0, rec.sent.size(), "4 minutes of slowness is not enough");
            feed(app, d, clock, CheckResult.DEGRADED, "slow", 900);
            T.eq(List.of("slow"), rec.events(), "fires at 5 minutes");
            clock.advance(60_000);
            feed(app, d, clock, CheckResult.DEGRADED, "slow", 900);
            T.eq(1, rec.sent.size(), "only once per slow episode");
            T.eq(0, incidents(app).size(), "slowness is not an incident");
            clock.advance(60_000);
            up(app, d, clock);
            for (int i = 0; i < 6; i++) {
                clock.advance(60_000);
                feed(app, d, clock, CheckResult.DEGRADED, "slow", 900);
            }
            T.eq(2, rec.sent.size(), "a new episode fires again");
            // 一次快的响应会重置计时
            clock.advance(60_000);
            up(app, d, clock);
            for (int i = 0; i < 4; i++) {
                clock.advance(60_000);
                feed(app, d, clock, CheckResult.DEGRADED, "slow", 900);
            }
            T.eq(2, rec.sent.size(), "interrupted slowness does not accumulate");
        }
    }

    public static void testCertExpiryOncePerDay() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "url", "https://127.0.0.1:9/", "certWarnDays", 14);
            Recorder rec = wire(app);
            for (int i = 0; i < 5; i++) {
                app.engine.process(d, new CheckResult(d.id, clock.now(), CheckResult.DEGRADED, 10, 200, 7, "cert_expiring: 7"), clock.now() + 7 * 86_400_000L);
                app.notifier.processDue(clock.now());
                clock.advance(3_600_000);
            }
            T.eq(List.of("cert"), rec.events(), "one certificate warning per 24 hours");
            T.contains((String) rec.sent.get(0).get("message"), "7 day", "days in message");
            T.eq(7, app.engine.state(d.id).certDays, "state records days left");
            clock.advance(20 * 3_600_000L);
            app.engine.process(d, new CheckResult(d.id, clock.now(), CheckResult.DEGRADED, 10, 200, 6, "cert_expiring: 6"), 1);
            app.notifier.processDue(clock.now());
            T.eq(2, rec.sent.size(), "again the next day");
            app.engine.process(d, new CheckResult(d.id, clock.now(), CheckResult.UP, 10, 200, 80, "ok"), 1);
            app.notifier.processDue(clock.now());
            T.eq(2, rec.sent.size(), "no warning for a fresh certificate");
        }
    }

    public static void testDeliveryRetriesWithBackoff() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app);
            rec.failFirst = 2;
            app.notifier.setBackoff(10_000, 5);
            down(app, d, clock);
            Map<String, Object> dl = app.ops.list("deliveries").get(0);
            T.eq("retrying", dl.get("status"), "first attempt failed");
            T.eq(T0 + 10_000, dl.get("nextAttemptAt"), "backoff 10s");
            T.contains((String) dl.get("lastError"), "simulated failure", "error recorded");
            clock.advance(9_000);
            app.notifier.processDue(clock.now());
            T.eq(1, rec.calls, "not retried before it is due");
            clock.advance(1_000);
            app.notifier.processDue(clock.now());
            dl = app.ops.list("deliveries").get(0);
            T.eq(2L, dl.get("attempts"), "second attempt");
            T.eq(clock.now() + 20_000, dl.get("nextAttemptAt"), "backoff doubles");
            clock.advance(20_000);
            app.notifier.processDue(clock.now());
            dl = app.ops.list("deliveries").get(0);
            T.eq("sent", dl.get("status"), "third attempt succeeds");
            T.eq(3L, dl.get("attempts"), "attempt count");
            T.eq(1, rec.sent.size(), "delivered exactly once");
            // 一直失败：到达上限后标记 failed，不再重试
            rec.failFirst = Integer.MAX_VALUE;
            app.notifier.setBackoff(1_000, 3);
            clock.advance(60_000);
            up(app, d, clock);
            for (int i = 0; i < 10; i++) {
                clock.advance(60_000);
                app.notifier.processDue(clock.now());
            }
            dl = app.ops.list("deliveries").get(1);
            T.eq("failed", dl.get("status"), "gives up");
            T.eq(3L, dl.get("attempts"), "after max attempts");
        }
    }

    public static void testPendingDeliveriesSurviveRestart() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        Path dir = T.tmp("restart-dl");
        try (App app = new App(cfg(dir), clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app);
            rec.failFirst = 1;
            down(app, d, clock);
            T.eq("retrying", app.ops.list("deliveries").get(0).get("status"), "pending retry at shutdown");
        }
        clock.advance(60_000);
        try (App app = new App(cfg(dir), clock)) {
            Recorder rec = new Recorder();
            app.notifier.setSender(rec);
            app.notifier.processDue(clock.now());
            T.eq(1, rec.sent.size(), "retried after restart");
            T.eq("sent", app.ops.list("deliveries").get(0).get("status"), "now sent");
        }
    }

    public static void testRealChannelsWebhookSlackFile() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock); Servers.Web hook = new Servers.Web()) {
            MonitorDef d = addMonitor(app, "name", "checkout <b>");
            long w = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "w", "type", "webhook", "url", hook.url("/hook?k=secret"),
                    "headers", Json.obj("X-Auth", "tok-123")), null)), "id", 0);
            long s = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "s", "type", "slack", "url", hook.url("/slack")), null)), "id", 0);
            long f = Json.lng(app.meta.put("channels", Validate.channel(Json.obj("name", "f", "type", "file", "file", "alerts.log"), null)), "id", 0);
            app.meta.put("rules", Validate.rule(Json.obj("name", "r", "events", Json.obj("down", true), "channelIds", List.of(w, s, f)), null, app.ids("monitors"), app.ids("channels")));
            down(app, d, clock);
            T.eq(2, hook.bodies.size(), "two webhook posts");
            Map<String, Object> generic = null, slack = null;
            for (int i = 0; i < 2; i++) {
                Map<String, Object> body = Json.parseObject(hook.bodies.get(i));
                if (hook.requests.get(i).contains("/slack")) slack = body; else generic = body;
                T.contains(hook.requests.get(i).toLowerCase(), "content-type=[application/json", "json content type");
            }
            T.eq("down", generic.get("event"), "generic payload event");
            T.eq("checkout <b>", Json.map(generic, "monitor").get("name"), "monitor name survives JSON encoding");
            T.check(Json.map(generic, "incident") != null, "incident info included");
            T.check(hook.requests.stream().anyMatch(r -> r.toLowerCase().contains("x-auth=[tok-123]")), "custom header sent");
            T.contains((String) slack.get("text"), "[DOWN] checkout <b>", "slack text");
            T.eq("#d92d20", Json.asMap(Json.list(slack, "attachments").get(0)).get("color"), "slack attachment colour");
            String file = Files.readString(app.cfg.dataDir.resolve("notify").resolve("alerts.log"));
            T.eq("down", Json.parseObject(file.trim()).get("event"), "file channel wrote one JSON line");
            // 测试通知：失败时返回错误，不重试
            hook.status = 500;
            String err = app.notifier.sendTest(app.meta.get("channels", w), "ja");
            T.contains(err, "HTTP 500", "test failure reported");
            hook.status = 200;
            T.check(app.notifier.sendTest(app.meta.get("channels", w), "ja") == null, "test ok");
            T.contains(hook.bodies.get(hook.bodies.size() - 1), "PulseWatch テスト通知", "test message localized");
        }
    }

    public static void testPushHeartbeat() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app, "name", "cron", "type", "push", "intervalSec", 60, "graceSec", 30, "url", null);
            Recorder rec = wire(app);
            T.check(app.engine.heartbeat("wrong-token") == null, "unknown token");
            T.check(app.engine.heartbeat(null) == null, "null token");
            T.eq("unknown", app.engine.state(d.id).status, "no data yet");
            clock.advance(80_000);
            app.engine.evaluatePush(d);
            T.eq("unknown", app.engine.state(d.id).status, "within interval + grace of creation");
            T.eq("up", app.engine.heartbeat(d.token), "heartbeat accepted");
            T.eq("up", app.engine.state(d.id).status, "up after heartbeat");
            clock.advance(89_000);
            app.engine.evaluatePush(d);
            T.eq("up", app.engine.state(d.id).status, "89s later: still inside interval + grace");
            clock.advance(2_000);
            app.engine.evaluatePush(d);
            app.notifier.processDue(clock.now());
            T.eq("down", app.engine.state(d.id).status, "91s without heartbeat: down");
            T.eq("heartbeat_missed", incidents(app).get(0).get("cause"), "cause");
            T.eq(List.of("down"), rec.events(), "alerted");
            int rawBefore = app.ts.recent(d.id, 100).size();
            for (int i = 0; i < 5; i++) { clock.advance(10_000); app.engine.evaluatePush(d); }
            T.eq(rawBefore, app.ts.recent(d.id, 100).size(), "a miss is recorded at most once per interval, not on every evaluation");
            clock.advance(15_000);
            app.engine.evaluatePush(d);
            T.eq(rawBefore + 1, app.ts.recent(d.id, 100).size(), "next miss after a full interval");
            app.engine.heartbeat(d.token);
            app.notifier.processDue(clock.now());
            T.eq("up", app.engine.state(d.id).status, "heartbeat recovers");
            T.eq(List.of("down", "recovery"), rec.events(), "recovery");
        }
    }

    public static void testPauseDeleteAndStalePausedResults() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            Recorder rec = wire(app);
            down(app, d, clock);
            T.eq(1, rec.sent.size(), "down");
            clock.advance(5000);
            app.meta.update("monitors", d.id, x -> x.put("paused", true), true);
            app.engine.sync();
            T.eq("paused", app.engine.state(d.id).status, "paused");
            Map<String, Object> inc = incidents(app).get(0);
            T.eq("closed", inc.get("status"), "pausing closes the incident");
            T.eq("paused", inc.get("resolution"), "resolution recorded");
            T.eq(1, rec.sent.size(), "no recovery notification for a pause");
            // 暂停前发出的检查晚到：必须被丢弃
            down(app, d, clock);
            T.eq("paused", app.engine.state(d.id).status, "late result ignored");
            T.eq(1, incidents(app).size(), "no new incident");
            app.meta.update("monitors", d.id, x -> { x.put("paused", false); x.put("resumedAt", clock.now()); }, true);
            app.engine.sync();
            T.eq("unknown", app.engine.state(d.id).status, "resumed starts fresh");
            d = app.engine.def(d.id);
            down(app, d, clock);
            T.eq(2, incidents(app).size(), "new incident after resume");
            app.meta.delete("monitors", d.id);
            app.engine.sync();
            T.check(app.engine.state(d.id) == null, "state dropped");
            T.eq(0L, incidents(app).stream().filter(i -> "open".equals(i.get("status"))).count(), "deleting closes the incident");
            down(app, d, clock); // 删除后晚到的结果
            T.eq(2, incidents(app).size(), "result for deleted monitor ignored");
        }
    }

    public static void testClockJumpBackwardsNeverGivesNegativeDuration() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        try (App app = app(clock)) {
            MonitorDef d = addMonitor(app);
            wire(app);
            down(app, d, clock);
            clock.set(T0 - 3_600_000);
            up(app, d, clock);
            Map<String, Object> inc = incidents(app).get(0);
            T.eq("closed", inc.get("status"), "closed");
            T.eq(0L, inc.get("durationMs"), "duration clamped at zero");
            T.check(Json.lng(inc, "endedAt", 0) >= Json.lng(inc, "startedAt", 0), "end not before start");
            // 时钟往前大跳也不出错
            clock.set(T0 + 400L * 86_400_000L);
            down(app, d, clock);
            app.housekeep(600 * 1 + 5);
            app.housekeep(10);
            T.eq("down", app.engine.state(d.id).status, "still functional after a forward jump");
        }
    }

    public static void testStateAndOpenIncidentSurviveRestart() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        Path dir = T.tmp("restart");
        long id;
        try (App app = new App(cfg(dir), clock)) {
            MonitorDef d = addMonitor(app);
            id = d.id;
            wire(app);
            down(app, d, clock);
        }
        clock.advance(600_000);
        try (App app = new App(cfg(dir), clock)) {
            T.eq("down", app.engine.state(id).status, "status restored");
            T.eq(1, incidents(app).size(), "incident still there");
            T.eq("open", incidents(app).get(0).get("status"), "still open");
            Recorder rec = new Recorder();
            app.notifier.setSender(rec);
            up(app, app.engine.def(id), clock);
            T.eq(600_000L, incidents(app).get(0).get("durationMs"), "duration spans the restart");
            T.eq(List.of("recovery"), rec.events(), "recovery after restart");
        }
    }

    public static void testOrphanIncidentsClosedOnStartup() throws Exception {
        TimeSource.Fake clock = new TimeSource.Fake(T0);
        Path dir = T.tmp("orphan");
        try (App app = new App(cfg(dir), clock)) {
            // 状态没来得及落盘就崩溃：事件表里有 open，状态里没有引用
            app.ops.put("incidents", Json.obj("monitorId", 42L, "monitorName", "ghost", "startedAt", T0 - 5000, "status", "open", "notes", new ArrayList<>()));
        }
        try (App app = new App(cfg(dir), clock)) {
            Map<String, Object> inc = incidents(app).get(0);
            T.eq("closed", inc.get("status"), "orphan closed");
            T.eq("orphaned", inc.get("resolution"), "marked");
        }
    }

    public static void testDataDirLock() throws Exception {
        Path dir = T.tmp("lock");
        try (App app = new App(cfg(dir), TimeSource.SYSTEM)) {
            T.throwsEx(App.LockedException.class, () -> new App(cfg(dir), TimeSource.SYSTEM), "second open of the same data dir is refused");
            T.check(app.meta != null, "first instance fine");
        }
        try (App again = new App(cfg(dir), TimeSource.SYSTEM)) {
            T.check(again.meta != null, "lock released on close");
        }
    }

    // ---------- 真实调度 ----------

    public static void testSchedulerRunsChecksAndDetectsOutage() throws Exception {
        try (App app = app(TimeSource.SYSTEM); Servers.Web web = new Servers.Web()) {
            Recorder rec = wire(app);
            app.notifier.setBackoff(200, 3);
            app.start();
            MonitorDef d = addMonitor(app, "url", web.url("/"), "intervalSec", 1, "timeoutSec", 1, "retries", 1);
            T.await(() -> "up".equals(app.engine.state(d.id).status), 5000, "monitor goes up");
            web.status = 500;
            T.await(() -> "down".equals(app.engine.state(d.id).status), 6000, "monitor goes down after retries");
            T.await(() -> rec.events().contains("down"), 3000, "down notification delivered by the background worker");
            web.status = 200;
            T.await(() -> "up".equals(app.engine.state(d.id).status), 5000, "monitor recovers");
            T.await(() -> rec.events().contains("recovery"), 3000, "recovery notification");
            T.check(app.engine.checksTotal.get() >= 4, "checks counted");
            T.check(app.engine.lagMaxMs.get() < 1500, "scheduling lag reasonable: " + app.engine.lagMaxMs.get());
        }
    }

    public static void testNoOverlapForSlowTarget() throws Exception {
        java.util.concurrent.atomic.AtomicInteger concurrent = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger maxConcurrent = new java.util.concurrent.atomic.AtomicInteger();
        try (App app = app(TimeSource.SYSTEM); Servers.Web web = new Servers.Web()) {
            web.http.createContext("/slow", ex -> {
                int c = concurrent.incrementAndGet();
                maxConcurrent.accumulateAndGet(c, Math::max);
                try { Thread.sleep(2500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                concurrent.decrementAndGet();
                Servers.Web.respond(ex, 200, "ok");
            });
            app.start();
            MonitorDef d = addMonitor(app, "url", web.url("/slow"), "intervalSec", 1, "timeoutSec", 5);
            T.await(() -> app.engine.skippedOverlap.get() >= 2, 8000, "overlapping runs are skipped");
            T.eq(1, maxConcurrent.get(), "never two checks of the same monitor at once");
            T.check(d != null, "monitor exists");
        }
    }

    public static void testConcurrencyLimitIsRespected() throws Exception {
        java.util.concurrent.atomic.AtomicInteger concurrent = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger maxConcurrent = new java.util.concurrent.atomic.AtomicInteger();
        Config c = cfg(T.tmp("conc"));
        c.maxConcurrency = 3;
        try (App app = new App(c, TimeSource.SYSTEM); Servers.Web web = new Servers.Web()) {
            web.http.createContext("/s", ex -> {
                int n = concurrent.incrementAndGet();
                maxConcurrent.accumulateAndGet(n, Math::max);
                try { Thread.sleep(300); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                concurrent.decrementAndGet();
                Servers.Web.respond(ex, 200, "ok");
            });
            app.start();
            for (int i = 0; i < 12; i++) addMonitor(app, "name", "m" + i, "url", web.url("/s"), "intervalSec", 1, "timeoutSec", 5);
            T.await(() -> app.engine.checksTotal.get() >= 12, 10_000, "all monitors checked");
            T.check(maxConcurrent.get() <= 3, "at most 3 concurrent checks, saw " + maxConcurrent.get());
            T.check(maxConcurrent.get() >= 2, "but does run in parallel");
        }
    }

    public static void testGracefulShutdownFlushesEverything() throws Exception {
        Path dir = T.tmp("shutdown");
        long id;
        try (App app = new App(cfg(dir), TimeSource.SYSTEM); Servers.Web web = new Servers.Web()) {
            app.start();
            MonitorDef d = addMonitor(app, "url", web.url("/"), "intervalSec", 1, "timeoutSec", 1);
            id = d.id;
            T.await(() -> app.engine.checksTotal.get() >= 2, 6000, "some checks ran");
        }
        try (App app = new App(cfg(dir), TimeSource.SYSTEM)) {
            T.check(app.ts.recent(id, 10).size() >= 2, "results written before close are readable after reopen");
            T.eq("up", app.engine.state(id).status, "state persisted on shutdown");
            T.eq(0L, ((Number) app.ts.stats().get("truncatedBytes")).longValue(), "clean shutdown leaves no torn tail");
        }
    }
}
