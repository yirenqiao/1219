package pulsewatch.test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import pulsewatch.cli.Cli;
import pulsewatch.core.App;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;
import pulsewatch.util.TimeSource;

/** 命令行：退出码、三语输出、离线管理命令、导入导出、备份恢复。 */
public final class CliTest {
    private CliTest() {}

    /** 一次命令行调用的结果。 */
    static final class Run {
        int code;
        String out, err;
    }

    static Run run(Map<String, String> env, String stdin, String... args) {
        ByteArrayOutputStream o = new ByteArrayOutputStream(), e = new ByteArrayOutputStream();
        Run r = new Run();
        Map<String, String> full = new HashMap<>(env);
        full.putIfAbsent("PULSEWATCH_LANG", "en");
        full.putIfAbsent("PULSEWATCH_MIN_INTERVAL_SEC", "1");
        r.code = new Cli(new PrintStream(o, true, StandardCharsets.UTF_8), new PrintStream(e, true, StandardCharsets.UTF_8), full,
                new ByteArrayInputStream((stdin == null ? "" : stdin).getBytes(StandardCharsets.UTF_8))).run(args);
        r.out = o.toString(StandardCharsets.UTF_8);
        r.err = e.toString(StandardCharsets.UTF_8);
        return r;
    }

    static Map<String, String> env(Path data) { return Map.of("PULSEWATCH_DATA_DIR", data.toString()); }

    public static void testVersionHelpAndUsageErrors() {
        Run r = run(Map.of(), null, "version");
        T.eq(Cli.OK, r.code, "version exit code");
        T.contains(r.out, "PulseWatch 1.", "version text");
        r = run(Map.of(), null, "help");
        T.eq(Cli.OK, r.code, "help exit code");
        T.contains(r.out, "Usage:", "usage in English");
        T.eq(Cli.USAGE, run(Map.of(), null).code, "no command is a usage error");
        r = run(Map.of(), null, "frobnicate");
        T.eq(Cli.USAGE, r.code, "unknown command exit code");
        T.contains(r.err, "Unknown command: frobnicate", "unknown command message");
        T.eq(Cli.USAGE, run(Map.of(), null, "check").code, "check without url");
        T.eq(Cli.USAGE, run(Map.of(), null, "monitor").code, "monitor without subcommand");
        T.eq(Cli.USAGE, run(Map.of(), null, "monitor", "pause", "abc").code, "bad id");
        T.eq(Cli.USAGE, run(Map.of(), null, "check", "http://x", "--timeout").code, "option without value");
        T.eq(Cli.USAGE, run(env(Path.of("build/test-tmp/none")), null, "monitor", "list", "--bogus-flag", "1").code, "unknown option");
    }

    public static void testLocalizedOutput() {
        T.contains(run(Map.of("PULSEWATCH_LANG", "zh"), null, "help").out, "用法：", "zh from env");
        T.contains(run(Map.of("PULSEWATCH_LANG", "ja"), null, "help").out, "使い方：", "ja from env");
        T.contains(run(Map.of("PULSEWATCH_LANG", "ja"), null, "--lang", "zh", "help").out, "用法：", "--lang overrides env");
        T.contains(run(Map.of(), null, "--lang=ja", "nope").err, "不明なコマンド", "errors localized, --lang=value form");
        T.contains(run(Map.of("PULSEWATCH_LANG", "zh"), null, "nope").err, "未知命令", "zh error");
        T.contains(run(Map.of("PULSEWATCH_LANG", "zh_CN.UTF-8"), null, "help").out, "用法：", "locale-style value accepted");
    }

    /** 回归：C / POSIX 区域设置下标准输出曾被当成 ASCII，中日文全部变成问号。 */
    public static void testOutputCharsetFallsBackToUtf8() {
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset("US-ASCII"), "ASCII cannot show CJK -> UTF-8");
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset("ANSI_X3.4-1968"), "POSIX locale name -> UTF-8");
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset("ISO-8859-1"), "Latin-1 -> UTF-8");
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset(null), "unknown -> UTF-8");
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset("no-such-charset"), "bogus name -> UTF-8");
        T.eq(StandardCharsets.UTF_8, Cli.outputCharset("UTF-8"), "UTF-8 kept");
        if (java.nio.charset.Charset.isSupported("GBK")) T.eq("GBK", Cli.outputCharset("GBK").name(), "a CJK-capable console encoding is respected");
    }

    public static void testCheckCommandExitCodes() throws Exception {
        try (Servers.Web web = new Servers.Web()) {
            Run r = run(Map.of(), null, "check", web.url("/"));
            T.eq(Cli.OK, r.code, "up -> 0: " + r.err);
            T.contains(r.out, "UP", "status shown");
            T.contains(r.out, "200", "http code shown");
            web.status = 503;
            r = run(Map.of(), null, "check", web.url("/"));
            T.eq(Cli.DOWN, r.code, "down -> 2");
            T.contains(r.out, "DOWN", "status shown");
            T.contains(r.out, "Unexpected HTTP status (503)", "reason shown");
            r = run(Map.of("PULSEWATCH_LANG", "zh"), null, "check", web.url("/"));
            T.contains(r.out, "宕机", "zh status");
            T.contains(r.out, "HTTP 状态码不符合预期", "zh reason");
            r = run(Map.of("PULSEWATCH_LANG", "ja"), null, "check", web.url("/"), "--status", "503");
            T.eq(Cli.OK, r.code, "--status accepted");
            T.contains(r.out, "正常", "ja status");
            web.status = 200;
            r = run(Map.of(), null, "check", web.url("/"), "--keyword", "nope", "--json");
            T.eq(Cli.DOWN, r.code, "keyword miss -> 2");
            Map<String, Object> j = Json.parseObject(r.out);
            T.eq("down", j.get("status"), "json status");
            T.eq("keyword_missing", j.get("message"), "json message keeps the stable code");
            r = run(Map.of(), null, "check", "notaurl");
            T.eq(Cli.ERROR, r.code, "invalid url is an error, not 'down'");
            T.contains(r.err, "url", "names the field");
            r = run(Map.of("PULSEWATCH_DENY_PRIVATE_TARGETS", "1"), null, "check", web.url("/"));
            T.eq(Cli.DOWN, r.code, "deny switch from env applies to check");
            T.contains(r.out, "network policy", "blocked reason");
        }
    }

    public static void testMonitorCommandsOffline() throws Exception {
        Path data = T.tmp("cli");
        Map<String, String> env = env(data);
        Run r = run(env, null, "monitor", "list");
        T.eq(Cli.OK, r.code, "list on empty dir");
        T.contains(r.out, "No monitors.", "empty message");
        r = run(env, null, "monitor", "add", "--name", "Web shop", "--url", "http://127.0.0.1:1/", "--interval", "30", "--tags", "prod, web");
        T.eq(Cli.OK, r.code, "add: " + r.err);
        T.contains(r.out, "created: Web shop", "confirmation");
        r = run(env, null, "monitor", "add", "--name", "db", "--type", "tcp", "--target-host", "127.0.0.1", "--target-port", "5432");
        T.eq(Cli.OK, r.code, "add tcp: " + r.err);
        r = run(env, null, "monitor", "add", "--name", "cron", "--type", "push", "--grace", "120");
        T.eq(Cli.OK, r.code, "add push");
        T.contains(r.out, "/api/push/", "push path printed");
        r = run(env, null, "monitor", "add", "--name", "bad", "--url", "ftp://x");
        T.eq(Cli.ERROR, r.code, "validation error -> 1");
        T.contains(r.err, "url", "field named");
        T.eq(Cli.USAGE, run(env, null, "monitor", "add", "--url", "http://x").code, "missing --name");
        r = run(env, null, "monitor", "list");
        T.contains(r.out, "Web shop", "listed");
        T.contains(r.out, "127.0.0.1:5432", "tcp target");
        T.contains(r.out, "UNKNOWN", "status column");
        r = run(env, null, "monitor", "list", "--json");
        T.eq(3, Json.asList(Json.parse(r.out)).size(), "json list");
        long id = Json.lng(Json.asMap(Json.asList(Json.parse(r.out)).get(0)), "id", 0);
        T.eq(Cli.OK, run(env, null, "monitor", "pause", String.valueOf(id)).code, "pause");
        T.contains(run(Map.of("PULSEWATCH_DATA_DIR", data.toString(), "PULSEWATCH_LANG", "zh"), null, "monitor", "list").out, "已暂停", "paused, in zh");
        T.eq(Cli.OK, run(env, null, "monitor", "resume", String.valueOf(id)).code, "resume");
        T.eq(Cli.OK, run(env, null, "monitor", "remove", String.valueOf(id)).code, "remove");
        T.eq(Cli.ERROR, run(env, null, "monitor", "remove", String.valueOf(id)).code, "remove again -> not found");
        try (App app = new App(EngineTest.cfg(data), TimeSource.SYSTEM)) {
            T.eq(2, app.meta.count("monitors"), "two monitors remain");
            T.check(app.audit.tail(20).toString().contains("monitor.create"), "CLI actions are audited");
        }
    }

    public static void testLockedDataDirAndRemoteMode() throws Exception {
        try (Harness h = new Harness(TimeSource.SYSTEM, false, false)) {
            Client a = h.admin();
            Map<String, String> env = env(h.dir);
            Run r = run(env, null, "monitor", "list");
            T.eq(Cli.LOCKED, r.code, "offline command against a running server's data dir -> 3");
            T.contains(r.err, "in use", "explains why");
            T.eq(Cli.LOCKED, run(env, "x\n", "user", "list").code, "user commands too");
            T.eq(Cli.LOCKED, run(env, null, "export").code, "export too");
            // 远程模式：通过 API 令牌操作正在运行的服务
            String tok = (String) a.post("/api/tokens", Json.obj("name", "cli", "role", "editor")).json().get("token");
            String server = "http://127.0.0.1:" + h.port();
            r = run(Map.of(), null, "monitor", "add", "--server", server, "--token", tok, "--name", "remote", "--url", "http://127.0.0.1:1/", "--interval", "5");
            T.eq(Cli.OK, r.code, "remote add: " + r.err);
            r = run(Map.of("PULSEWATCH_SERVER", server, "PULSEWATCH_TOKEN", tok), null, "monitor", "list");
            T.eq(Cli.OK, r.code, "remote list via env");
            T.contains(r.out, "remote", "remote monitor listed");
            long id = Json.lng(h.app.meta.list("monitors").get(0), "id", 0);
            T.eq(Cli.OK, run(Map.of(), null, "monitor", "pause", String.valueOf(id), "--server", server, "--token", tok).code, "remote pause");
            T.eq(true, h.app.meta.get("monitors", id).get("paused"), "paused on the server");
            r = run(Map.of("PULSEWATCH_LANG", "ja"), null, "monitor", "remove", "999", "--server", server, "--token", tok);
            T.eq(Cli.ERROR, r.code, "remote error -> 1");
            T.contains(r.err, "見つかりません", "server error message arrives in the CLI language");
            T.eq(Cli.ERROR, run(Map.of(), null, "monitor", "list", "--server", server, "--token", "pw_bad").code, "bad token");
            T.eq(Cli.USAGE, run(Map.of(), null, "monitor", "list", "--server", server).code, "token required");
        }
    }

    public static void testUserCommands() throws Exception {
        Path data = T.tmp("cliuser");
        Map<String, String> env = env(data);
        Run r = run(env, "a-long-password\n", "user", "add", "alice", "--role", "admin", "--password-stdin");
        T.eq(Cli.OK, r.code, "user add: " + r.err);
        T.eq(Cli.ERROR, run(env, "a-long-password\n", "user", "add", "Alice", "--role", "viewer", "--password-stdin").code, "duplicate (case-insensitive)");
        T.eq(Cli.ERROR, run(env, "short\n", "user", "add", "bob", "--password-stdin").code, "short password");
        T.eq(Cli.ERROR, run(env, "a-long-password\n", "user", "add", "bob", "--role", "god", "--password-stdin").code, "bad role");
        T.eq(Cli.USAGE, run(env, null, "user", "add", "bob").code, "no password source without a terminal");
        Map<String, String> envPw = Map.of("PULSEWATCH_DATA_DIR", data.toString(), "PULSEWATCH_PASSWORD", "from-environment-1");
        T.eq(Cli.OK, run(envPw, null, "user", "add", "bob").code, "password from env");
        r = run(env, null, "user", "list");
        T.contains(r.out, "alice", "listed");
        T.contains(r.out, "viewer", "default role");
        T.notContains(r.out, "pbkdf2", "no hashes in output");
        T.eq(Cli.OK, run(env, "changed-password-9\n", "user", "passwd", "alice", "--password-stdin").code, "passwd");
        T.eq(Cli.ERROR, run(env, "changed-password-9\n", "user", "passwd", "nobody", "--password-stdin").code, "passwd unknown user");
        try (App app = new App(EngineTest.cfg(data), TimeSource.SYSTEM)) {
            Map<String, Object> alice = app.meta.list("users").get(0);
            T.check(Crypto.verifyPassword("changed-password-9", (String) alice.get("pwHash")), "new password set");
            T.check(!Crypto.verifyPassword("a-long-password", (String) alice.get("pwHash")), "old password gone");
        }
    }

    public static void testExportImportBackupRestore() throws Exception {
        Path src = T.tmp("clisrc"), dst = T.tmp("clidst"), files = T.tmp("clifiles");
        run(env(src), null, "monitor", "add", "--name", "one", "--url", "http://127.0.0.1:1/");
        run(env(src), null, "monitor", "add", "--name", "two", "--type", "push");
        Path json = files.resolve("export.json");
        Run r = run(env(src), null, "export", "--out", json.toString());
        T.eq(Cli.OK, r.code, "export: " + r.err);
        T.contains(r.out, "2 monitor", "count reported");
        r = run(env(src), null, "export");
        T.eq("pulsewatch-export", Json.parseObject(r.out).get("format"), "export to stdout is valid JSON");
        r = run(env(dst), null, "import", json.toString());
        T.eq(Cli.OK, r.code, "import: " + r.err);
        T.contains(r.out, "Monitors: 2 added, 0 skipped", "import report");
        T.contains(run(env(dst), null, "import", json.toString()).out, "Monitors: 0 added, 2 skipped", "idempotent");
        T.eq(Cli.ERROR, run(env(dst), null, "import", files.resolve("missing.json").toString()).code, "missing file");
        Files.writeString(files.resolve("bad.json"), "{not json");
        T.eq(Cli.ERROR, run(env(dst), null, "import", files.resolve("bad.json").toString()).code, "bad file");
        // 备份与恢复
        Path zip = files.resolve("backup.zip");
        r = run(env(src), null, "backup", zip.toString());
        T.eq(Cli.OK, r.code, "backup: " + r.err);
        T.check(Files.size(zip) > 100, "zip written");
        Path fresh = T.tmp("clirestore");
        r = run(env(fresh), null, "restore", zip.toString());
        T.eq(Cli.OK, r.code, "restore into empty dir: " + r.err);
        T.contains(r.out, "2 monitor", "restored monitors");
        r = run(env(fresh), null, "restore", zip.toString());
        T.eq(Cli.ERROR, r.code, "restore refuses a non-empty dir");
        T.contains(r.err, "--force", "hint");
        run(env(fresh), null, "monitor", "add", "--name", "three", "--type", "push");
        T.eq(Cli.OK, run(env(fresh), null, "restore", zip.toString(), "--force").code, "restore --force");
        T.eq(2, Json.asList(Json.parse(run(env(fresh), null, "monitor", "list", "--json").out)).size(), "state replaced by the backup");
        Files.writeString(files.resolve("fake.zip"), "this is not a zip");
        T.eq(Cli.ERROR, run(env(T.tmp("clirestore2")), null, "restore", files.resolve("fake.zip").toString()).code, "garbage backup rejected");
    }

    public static void testSeedDemoIsLabelledAndIdempotent() throws Exception {
        Path data = T.tmp("clidemo");
        Run r = run(env(data), null, "seed-demo");
        T.eq(Cli.OK, r.code, "seed: " + r.err);
        T.contains(r.out, "8 demo monitor", "created");
        T.contains(run(env(data), null, "seed-demo").out, "already exists", "second run does nothing");
        try (App app = new App(EngineTest.cfg(data), TimeSource.SYSTEM)) {
            T.eq(8, app.meta.count("monitors"), "eight monitors");
            for (Map<String, Object> m : app.meta.list("monitors")) {
                T.check(((String) m.get("name")).startsWith("[DEMO]"), "demo monitors are labelled: " + m.get("name"));
                T.check(Json.strList(m, "tags").contains("demo"), "and tagged");
                T.eq(true, m.get("demo"), "and flagged");
                String target = m.get("url") + " " + m.get("host");
                T.check(!"http".equals(m.get("type")) || target.contains("127.0.0.1"), "demo targets are loopback only: " + target);
            }
            long id = Json.lng(app.meta.list("monitors").get(0), "id", 0);
            long now = System.currentTimeMillis();
            T.check(app.ts.queryRollup(true, id, now - 31L * 86_400_000L, now).size() > 600, "30 days of synthetic hourly history");
            T.check(!Double.isNaN(app.ts.uptime(id, now - 30L * 86_400_000L, now)), "uptime available immediately");
            T.eq(true, pulsewatch.util.Json.map(app.settings(), "statusPage").get("enabled"), "status page enabled for the demo");
            T.check(app.ops.list("incidents").stream().allMatch(i -> Boolean.TRUE.equals(i.get("demo"))), "synthetic incidents are flagged as demo");
        }
        // 重启后合成历史仍在（验证没有提交标记时的恢复路径）
        try (App app = new App(EngineTest.cfg(data), TimeSource.SYSTEM)) {
            long id = Json.lng(app.meta.list("monitors").get(0), "id", 0);
            long now = System.currentTimeMillis();
            T.check(!Double.isNaN(app.ts.uptime(id, now - 30L * 86_400_000L, now)), "uptime cache rebuilt after restart");
            T.eq(List.of(), List.of(), "ok");
        }
    }
}
