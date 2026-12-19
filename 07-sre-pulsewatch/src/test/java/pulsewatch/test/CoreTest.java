package pulsewatch.test;

import java.net.InetAddress;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.EnumSet;
import java.util.List;
import java.util.Map;
import pulsewatch.alert.Messages;
import pulsewatch.core.ApiError;
import pulsewatch.core.Config;
import pulsewatch.core.Maintenance;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.MonitorState;
import pulsewatch.core.NetPolicy;
import pulsewatch.core.StateMachine;
import pulsewatch.core.StateMachine.Event;
import pulsewatch.core.Validate;
import pulsewatch.i18n.Msg;
import pulsewatch.store.CheckResult;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;

/** 纯逻辑：状态机、维护窗口时间计算、校验、网络策略、密码学小工具。 */
public final class CoreTest {
    private CoreTest() {}

    private static EnumSet<Event> step(MonitorState st, long ts, int status, int retries) {
        return StateMachine.apply(st, new CheckResult(1, ts, status, 10, 200, -1, status == CheckResult.DOWN ? "timeout" : "ok"),
                retries, 6, 600_000);
    }

    public static void testStateMachineConfirmsAfterRetries() {
        MonitorState st = new MonitorState();
        T.check(step(st, 1000, CheckResult.UP, 2).isEmpty(), "first up: no event");
        T.eq("up", st.status, "up");
        T.check(step(st, 2000, CheckResult.DOWN, 2).isEmpty(), "1st failure tolerated");
        T.check(step(st, 3000, CheckResult.DOWN, 2).isEmpty(), "2nd failure tolerated");
        T.eq("up", st.status, "still up while unconfirmed");
        T.eq(2000L, st.firstFailureAt, "first failure remembered");
        T.eq(EnumSet.of(Event.WENT_DOWN), step(st, 4000, CheckResult.DOWN, 2), "3rd consecutive failure confirms");
        T.eq("down", st.status, "down");
        T.eq(4000L, st.since, "since");
        T.check(step(st, 5000, CheckResult.DOWN, 2).isEmpty(), "staying down emits nothing");
        T.eq(EnumSet.of(Event.RECOVERED), step(st, 6000, CheckResult.UP, 2), "recovery on first success");
        T.eq("up", st.status, "up again");
        T.eq(0, st.failures, "failure counter reset");
    }

    public static void testStateMachineInterruptedFailuresDoNotAccumulate() {
        MonitorState st = new MonitorState();
        for (int i = 0; i < 20; i++) {
            T.check(step(st, i * 1000L, i % 2 == 0 ? CheckResult.DOWN : CheckResult.UP, 1).isEmpty(), "alternating single failures never confirm with retries=1");
        }
        T.eq("up", st.status, "up");
    }

    public static void testStateMachineZeroRetriesAndDegraded() {
        MonitorState st = new MonitorState();
        T.eq(EnumSet.of(Event.WENT_DOWN), step(st, 1000, CheckResult.DOWN, 0), "retries=0: down immediately, even from unknown");
        T.eq(EnumSet.of(Event.RECOVERED), step(st, 2000, CheckResult.DEGRADED, 0), "degraded result recovers from down");
        T.eq("degraded", st.status, "degraded");
        T.check(step(st, 3000, CheckResult.UP, 0).isEmpty(), "degraded to up is not an incident event");
        T.eq("up", st.status, "up");
        T.eq(3000L, st.since, "since updated on degraded->up");
    }

    public static void testStateMachineFlapping() {
        MonitorState st = new MonitorState();
        long t = 0;
        EnumSet<Event> all = EnumSet.noneOf(Event.class);
        // 3 个 down/up 来回 = 6 次转换，第 6 次触发抖动
        for (int i = 0; i < 3; i++) {
            all.addAll(step(st, t += 1000, CheckResult.DOWN, 0));
            T.check(!st.flapping || i == 2, "not flapping too early");
            EnumSet<Event> ev = step(st, t += 1000, CheckResult.UP, 0);
            if (i == 2) T.check(ev.contains(Event.FLAP_START), "6th transition starts flapping");
        }
        T.check(st.flapping, "flapping");
        T.check(step(st, t += 1000, CheckResult.DOWN, 0).contains(Event.WENT_DOWN), "state still tracked while flapping");
        // 窗口过去后解除
        EnumSet<Event> ev = step(st, t + 700_000, CheckResult.DOWN, 0);
        T.check(ev.contains(Event.FLAP_END), "flapping ends after quiet window");
        T.check(!st.flapping, "not flapping");
    }

    public static void testStateMachineClockJumpBackwards() {
        MonitorState st = new MonitorState();
        step(st, 1_000_000, CheckResult.DOWN, 0);
        step(st, 1_001_000, CheckResult.UP, 0);
        step(st, 1_002_000, CheckResult.DOWN, 0);
        // 时钟回拨一小时：不应抛异常，"未来"的转换记录被清掉
        EnumSet<Event> ev = step(st, 1_002_000 - 3_600_000, CheckResult.UP, 0);
        T.check(ev.contains(Event.RECOVERED), "still recovers");
        T.eq(1, st.transitions.size(), "future transitions dropped");
        T.check(!st.flapping, "no bogus flapping");
    }

    private static long at(String local, String zone) {
        return ZonedDateTime.of(LocalDateTime.parse(local), ZoneId.of(zone)).toInstant().toEpochMilli();
    }

    public static void testMaintenanceOnce() {
        Map<String, Object> w = Json.obj("type", "once", "timezone", "Asia/Tokyo", "start", "2026-03-10T01:00", "end", "2026-03-10T03:00");
        T.check(!Maintenance.active(w, at("2026-03-10T00:59:59", "Asia/Tokyo")), "before");
        T.check(Maintenance.active(w, at("2026-03-10T01:00", "Asia/Tokyo")), "start inclusive");
        T.check(Maintenance.active(w, at("2026-03-09T17:30", "UTC")), "same instant expressed in UTC");
        T.check(!Maintenance.active(w, at("2026-03-10T03:00", "Asia/Tokyo")), "end exclusive");
        w.put("enabled", false);
        T.check(!Maintenance.active(w, at("2026-03-10T02:00", "Asia/Tokyo")), "disabled");
        T.check(!Maintenance.active(Json.obj("type", "once", "timezone", "Nowhere/Zone", "start", "x", "end", "y"), 0), "garbage never active, never throws");
    }

    public static void testMaintenanceWeeklyAcrossMidnight() {
        // 周六 23:00 开始持续 120 分钟 → 跨到周日 01:00
        Map<String, Object> w = Json.obj("type", "weekly", "timezone", "Asia/Shanghai", "days", List.of(6L), "startTime", "23:00", "durationMin", 120);
        T.check(Maintenance.active(w, at("2026-12-19T23:30", "Asia/Shanghai")), "saturday night");
        T.check(Maintenance.active(w, at("2026-12-20T00:59", "Asia/Shanghai")), "sunday early, started saturday");
        T.check(!Maintenance.active(w, at("2026-12-20T01:00", "Asia/Shanghai")), "ended");
        T.check(!Maintenance.active(w, at("2026-12-20T23:30", "Asia/Shanghai")), "sunday night is not selected");
        T.check(!Maintenance.active(w, at("2026-12-18T23:30", "Asia/Shanghai")), "friday night is not selected");
    }

    public static void testMaintenanceDstSpringForward() {
        // 纽约 2026-03-08 02:00 跳到 03:00。每周日 02:30 开始的窗口那天从 03:30 起算（不存在的时间顺延）。
        Map<String, Object> w = Json.obj("type", "weekly", "timezone", "America/New_York", "days", List.of(7L), "startTime", "02:30", "durationMin", 60);
        T.check(!Maintenance.active(w, at("2026-03-08T01:59", "America/New_York")), "before the gap");
        T.check(!Maintenance.active(w, at("2026-03-08T03:15", "America/New_York")), "03:15 EDT is before the shifted start");
        T.check(Maintenance.active(w, at("2026-03-08T03:45", "America/New_York")), "inside shifted window");
        T.check(!Maintenance.active(w, at("2026-03-08T04:30", "America/New_York")), "after 60 real minutes");
        // 平常的周日照旧
        T.check(Maintenance.active(w, at("2026-03-15T02:45", "America/New_York")), "normal sunday");
        // 01:00 开始、持续 120 分钟：按实际流逝时间，当天结束在 04:00 EDT
        Map<String, Object> w2 = Json.obj("type", "weekly", "timezone", "America/New_York", "days", List.of(7L), "startTime", "01:00", "durationMin", 120);
        T.check(Maintenance.active(w2, at("2026-03-08T03:59", "America/New_York")), "duration is elapsed time across the gap");
        T.check(!Maintenance.active(w2, at("2026-03-08T04:00", "America/New_York")), "ends after 120 elapsed minutes");
    }

    public static void testMaintenanceDstFallBack() {
        // 柏林 2026-10-25 03:00 回拨到 02:00，02:30 出现两次；窗口取较早的那次开始，持续 60 分钟真实时间
        Map<String, Object> w = Json.obj("type", "weekly", "timezone", "Europe/Berlin", "days", List.of(7L), "startTime", "02:30", "durationMin", 60);
        long firstTwoThirty = ZonedDateTime.of(LocalDateTime.parse("2026-10-25T02:30"), ZoneId.of("Europe/Berlin")).withEarlierOffsetAtOverlap().toInstant().toEpochMilli();
        T.check(!Maintenance.active(w, firstTwoThirty - 1), "just before first 02:30");
        T.check(Maintenance.active(w, firstTwoThirty), "first 02:30 (CEST)");
        T.check(Maintenance.active(w, firstTwoThirty + 59 * 60_000L), "59 minutes later (wall clock shows 02:29 CET)");
        T.check(!Maintenance.active(w, firstTwoThirty + 60 * 60_000L), "second 02:30 (CET) is already outside");
        // 一次性窗口跨回拨：本地 01:00 → 04:00 实际是 4 小时
        Map<String, Object> once = Json.obj("type", "once", "timezone", "Europe/Berlin", "start", "2026-10-25T01:00", "end", "2026-10-25T04:00");
        long s = at("2026-10-25T01:00", "Europe/Berlin");
        T.check(Maintenance.active(once, s + 4 * 3_600_000L - 1), "one-off window spans the repeated hour");
        T.check(!Maintenance.active(once, s + 4 * 3_600_000L), "and ends at local 04:00");
    }

    public static void testScopeMatching() {
        MonitorDef m = new MonitorDef(Json.obj("id", 7L, "name", "m", "tags", List.of("prod", "api")));
        T.check(Maintenance.scopeMatches(Json.obj("scope", "all"), m), "all");
        T.check(Maintenance.scopeMatches(Json.obj("scope", "monitor", "monitorIds", List.of(3L, 7L)), m), "by id");
        T.check(!Maintenance.scopeMatches(Json.obj("scope", "monitor", "monitorIds", List.of(3L)), m), "other id");
        T.check(Maintenance.scopeMatches(Json.obj("scope", "tag", "tags", List.of("api")), m), "by tag");
        T.check(!Maintenance.scopeMatches(Json.obj("scope", "tag", "tags", List.of("API")), m), "tags are case sensitive");
        T.check(!Maintenance.scopeMatches(Json.obj("scope", "bogus"), m), "unknown scope matches nothing");
    }

    private static String code(T.Block b) {
        return T.throwsEx(ApiError.class, b, "validation error expected").code;
    }

    public static void testValidateMonitor() {
        Config cfg = new Config();
        Map<String, Object> ok = Validate.monitor(Json.obj("name", "  Site  ", "type", "http", "url", "https://example.internal/x?y=1",
                "tags", List.of("a", " a ", "b", ""), "headers", Json.obj("X-Token", " abc "), "junk", "dropped"), null, cfg, 5);
        T.eq("Site", ok.get("name"), "trimmed");
        T.eq(List.of("a", "b"), ok.get("tags"), "tags deduplicated and cleaned");
        T.check(!ok.containsKey("junk"), "unknown fields dropped");
        T.eq(60, ok.get("intervalSec"), "default interval");
        T.eq("200-299", ok.get("expectedStatus"), "default status set");
        T.eq("required", code(() -> Validate.monitor(Json.obj("type", "http", "url", "http://a"), null, cfg, 0)), "name required");
        T.eq("required", code(() -> Validate.monitor(Json.obj("name", "x", "url", "http://a"), null, cfg, 0)), "type required");
        T.eq("invalid_url", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "ftp://a"), null, cfg, 0)), "scheme");
        T.eq("invalid_url", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "javascript:alert(1)"), null, cfg, 0)), "javascript url");
        T.eq("invalid_url", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://user:pw@host/"), null, cfg, 0)), "credentials in url");
        T.eq("invalid_url", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a b/"), null, cfg, 0)), "space in url");
        T.eq("out_of_range", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "intervalSec", 1), null, cfg, 0)), "interval below minimum");
        T.eq("invalid", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "intervalSec", "60"), null, cfg, 0)), "string for number");
        T.eq("invalid", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "intervalSec", 60.5), null, cfg, 0)), "fractional number");
        T.eq("invalid", code(() -> Validate.monitor(Json.obj("name", "a\u0007b", "type", "http", "url", "http://a"), null, cfg, 0)), "control char in name");
        T.eq("too_long", code(() -> Validate.monitor(Json.obj("name", "x".repeat(101), "type", "http", "url", "http://a"), null, cfg, 0)), "name length");
        T.eq("invalid_status_set", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "expectedStatus", "200-abc"), null, cfg, 0)), "status set");
        T.eq("invalid_regex", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "keywordMode", "regex", "keyword", "(["), null, cfg, 0)), "regex");
        T.eq("invalid_header", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "headers", Json.obj("X-A", "v\r\nInjected: 1")), null, cfg, 0)), "CRLF in header value");
        T.eq("invalid_header", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "headers", Json.obj("Bad Name", "v")), null, cfg, 0)), "bad header name");
        T.eq("restricted_header", code(() -> Validate.monitor(Json.obj("name", "x", "type", "http", "url", "http://a", "headers", Json.obj("Host", "evil")), null, cfg, 0)), "restricted header");
        T.eq("invalid_host", code(() -> Validate.monitor(Json.obj("name", "x", "type", "tcp", "host", "bad host", "port", 80), null, cfg, 0)), "tcp host");
        T.eq("required", code(() -> Validate.monitor(Json.obj("name", "x", "type", "tcp", "host", "h"), null, cfg, 0)), "tcp port required");
        T.eq("out_of_range", code(() -> Validate.monitor(Json.obj("name", "x", "type", "tcp", "host", "h", "port", 70000), null, cfg, 0)), "tcp port range");
        Map<String, Object> push = Validate.monitor(Json.obj("name", "p", "type", "push"), null, cfg, 0);
        String tok = (String) push.get("token");
        T.check(tok.length() >= 20, "push token generated");
        push.put("id", 1L);
        T.eq(tok, Validate.monitor(Json.obj("name", "p2", "type", "push", "token", "attacker-chosen"), push, cfg, 0).get("token"), "token cannot be set by the client");
        T.eq("type_immutable", code(() -> Validate.monitor(Json.obj("name", "p", "type", "http", "url", "http://a"), push, cfg, 0)), "type immutable");
    }

    public static void testValidateOthers() {
        T.eq("invalid_filename", code(() -> Validate.channel(Json.obj("name", "c", "type", "file", "file", "../../etc/passwd"), null)), "file traversal");
        T.eq("invalid_filename", code(() -> Validate.channel(Json.obj("name", "c", "type", "file", "file", ".hidden"), null)), "dot file");
        T.eq("invalid_url", code(() -> Validate.channel(Json.obj("name", "c", "type", "slack", "url", "file:///etc/passwd"), null)), "webhook scheme");
        T.eq("required", code(() -> Validate.rule(Json.obj("name", "r", "events", Json.obj("down", true)), null, java.util.Set.of(), java.util.Set.of())), "channels required");
        T.eq("unknown_channel", code(() -> Validate.rule(Json.obj("name", "r", "events", Json.obj("down", true), "channelIds", List.of(5L)), null, java.util.Set.of(), java.util.Set.of(1L))), "unknown channel");
        T.eq("required", code(() -> Validate.rule(Json.obj("name", "r", "events", Json.obj("down", false), "channelIds", List.of(1L)), null, java.util.Set.of(), java.util.Set.of(1L))), "at least one event");
        T.eq("unknown_monitor", code(() -> Validate.rule(Json.obj("name", "r", "scope", "monitor", "monitorIds", List.of(9L), "events", Json.obj("down", true), "channelIds", List.of(1L)), null, java.util.Set.of(1L), java.util.Set.of(1L))), "unknown monitor");
        T.eq("invalid_timezone", code(() -> Validate.maintenance(Json.obj("name", "w", "timezone", "Mars/Olympus", "start", "2026-01-01T00:00", "end", "2026-01-01T01:00"), null, java.util.Set.of())), "timezone");
        T.eq("end_before_start", code(() -> Validate.maintenance(Json.obj("name", "w", "timezone", "UTC", "start", "2026-01-01T02:00", "end", "2026-01-01T01:00"), null, java.util.Set.of())), "end before start");
        T.eq("invalid_datetime", code(() -> Validate.maintenance(Json.obj("name", "w", "timezone", "UTC", "start", "yesterday", "end", "2026-01-01T01:00"), null, java.util.Set.of())), "datetime");
        T.eq("invalid", code(() -> Validate.maintenance(Json.obj("name", "w", "type", "weekly", "timezone", "UTC", "days", List.of(8L), "startTime", "01:00"), null, java.util.Set.of())), "weekday range");
        T.eq("invalid_username", code(() -> Validate.username(Json.obj("username", "a b"))), "username");
        T.eq("password_too_short", code(() -> Validate.password(Json.obj("password", "short"), "password")), "password length");
        T.eq("invalid", code(() -> Validate.role(Json.obj("role", "root"), null)), "role");
        Map<String, Object> s = Validate.settings(Json.obj("rawDays", 3, "statusPage", Json.obj("enabled", true, "title", "T",
                "sections", List.of(Json.obj("name", "S", "monitorIds", List.of(1L, 99L))))), Validate.defaultSettings(), java.util.Set.of(1L));
        T.eq(3, s.get("rawDays"), "setting applied");
        T.eq(30, s.get("m1Days"), "others untouched");
        T.eq(List.of(1L), Json.list(Json.asMap(Json.list(Json.map(s, "statusPage"), "sections").get(0)), "monitorIds"), "unknown monitors removed from status page");
        T.eq("out_of_range", code(() -> Validate.settings(Json.obj("rawDays", 0), Validate.defaultSettings(), java.util.Set.of())), "settings range");
    }

    public static void testStatusSetParsing() {
        MonitorDef d = new MonitorDef(Json.obj("expectedStatus", "200-204, 301,404"));
        T.check(d.statusOk(200) && d.statusOk(204) && d.statusOk(301) && d.statusOk(404), "listed codes ok");
        T.check(!d.statusOk(205) && !d.statusOk(500) && !d.statusOk(302), "others not ok");
        T.check(MonitorDef.parseStatus("") == null && MonitorDef.parseStatus("99") == null && MonitorDef.parseStatus("300-200") == null
                && MonitorDef.parseStatus("200,,300") == null && MonitorDef.parseStatus("600") == null, "bad sets rejected");
    }

    public static void testNetPolicyClassification() throws Exception {
        for (String a : new String[] {"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1",
                "::1", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "224.0.0.1", "64:ff9b::7f00:1"}) {
            T.check(NetPolicy.isPrivate(InetAddress.getByName(a)), a + " must be private");
        }
        for (String a : new String[] {"8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2001:4860:4860::8888", "::ffff:8.8.8.8"}) {
            T.check(!NetPolicy.isPrivate(InetAddress.getByName(a)), a + " must be public");
        }
        T.throwsEx(NetPolicy.Blocked.class, () -> new NetPolicy(true).resolve("127.0.0.1"), "deny policy blocks loopback");
        T.throwsEx(NetPolicy.Blocked.class, () -> new NetPolicy(true).resolve("localhost"), "deny policy blocks names resolving to loopback");
        T.check(new NetPolicy(false).resolve("127.0.0.1").length == 1, "default policy allows loopback");
    }

    public static void testPasswordHashing() {
        String h = Crypto.hashPassword("correct horse", 1000);
        T.check(h.startsWith("pbkdf2-sha256$1000$"), "format");
        T.check(Crypto.verifyPassword("correct horse", h), "verifies");
        T.check(!Crypto.verifyPassword("wrong", h), "wrong password");
        T.check(!Crypto.hashPassword("correct horse", 1000).equals(h), "salted");
        T.check(!Crypto.verifyPassword("x", "garbage") && !Crypto.verifyPassword("x", null) && !Crypto.verifyPassword(null, h)
                && !Crypto.verifyPassword("x", "pbkdf2-sha256$abc$AA$AA") && !Crypto.verifyPassword("x", "pbkdf2-sha256$999999999999$AA$AA"), "malformed hashes never verify or throw");
        T.check(Crypto.DEFAULT_ITERATIONS >= 1000, "iterations configured");
        T.check(Crypto.randomToken(32).length() >= 40 && !Crypto.randomToken(32).equals(Crypto.randomToken(32)), "tokens random");
    }

    public static void testAcceptLanguage() {
        T.eq("zh", Msg.fromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh");
        T.eq("ja", Msg.fromAcceptLanguage("fr;q=0.9, ja;q=0.8, en;q=0.5"), "first supported by q");
        T.eq("en", Msg.fromAcceptLanguage("en-US,ja;q=0.9"), "en");
        T.eq("ja", Msg.fromAcceptLanguage("en;q=0.1, ja"), "q ordering");
        T.eq("en", Msg.fromAcceptLanguage(null), "default");
        T.eq("en", Msg.fromAcceptLanguage("xx, ;;q=abc, *"), "garbage");
        T.eq("zh", Msg.normalize("zh_TW"), "normalize");
    }

    public static void testReasonAndDurationText() {
        T.eq("超时", Messages.reason("zh", "timeout"), "zh");
        T.eq("想定外の HTTP ステータス (503)", Messages.reason("ja", "status_mismatch: 503"), "ja with detail");
        T.eq("something odd", Messages.reason("en", "something odd"), "unknown code passes through");
        T.eq("Unknown", Messages.reason("en", ""), "empty");
        T.eq("45s", Messages.duration(45_999), "seconds");
        T.eq("2m 5s", Messages.duration(125_000), "minutes");
        T.eq("3h 1m", Messages.duration(3 * 3600_000 + 60_000), "hours");
        T.eq("2d 0h", Messages.duration(2 * 86400_000L), "days");
        T.eq("0s", Messages.duration(-5), "negative clamped");
    }
}
