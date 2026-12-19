package pulsewatch.cli;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PrintStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import pulsewatch.alert.Messages;
import pulsewatch.core.ApiError;
import pulsewatch.core.App;
import pulsewatch.core.Checkers;
import pulsewatch.core.Config;
import pulsewatch.core.DemoSeeder;
import pulsewatch.core.DemoTarget;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.MonitorState;
import pulsewatch.core.NetPolicy;
import pulsewatch.core.Portability;
import pulsewatch.core.Validate;
import pulsewatch.core.Version;
import pulsewatch.i18n.Msg;
import pulsewatch.store.CheckResult;
import pulsewatch.store.DocStore;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;
import pulsewatch.util.Log;
import pulsewatch.util.TimeSource;
import pulsewatch.web.HttpApp;

/**
 * 命令行。退出码：0 成功；1 一般错误；2 检查结果为 down；3 数据目录被占用；64 用法错误。
 */
public final class Cli {
    public static final int OK = 0, ERROR = 1, DOWN = 2, LOCKED = 3, USAGE = 64;
    /** serve 启动成功后返回它，表示主线程不要退出进程。 */
    public static final int KEEP_RUNNING = -1;

    private final PrintStream out;
    private final PrintStream err;
    private final Map<String, String> env;
    private final InputStream stdin;
    private String lang;
    private final Map<String, String> opts = new LinkedHashMap<>();
    private final List<String> pos = new ArrayList<>();

    /** 用法错误。 */
    private static final class UsageError extends RuntimeException {
        private static final long serialVersionUID = 1L;
        UsageError(String m) { super(m); }
    }

    public Cli(PrintStream out, PrintStream err, Map<String, String> env, InputStream stdin) {
        this.out = out;
        this.err = err;
        this.env = env;
        this.stdin = stdin;
    }

    private String t(String key, Object... args) { return Msg.t(lang, key, args); }

    /** 选择输出编码：声明的编码能表示中日文就用它，否则（或未知时）用 UTF-8。 */
    public static java.nio.charset.Charset outputCharset(String declared) {
        try {
            if (declared != null && !declared.isBlank()) {
                java.nio.charset.Charset cs = java.nio.charset.Charset.forName(declared);
                if (cs.canEncode() && cs.newEncoder().canEncode("中あ")) return cs;
            }
        } catch (RuntimeException e) {
            // 不认识的编码名：用 UTF-8
        }
        return StandardCharsets.UTF_8;
    }

    private static final java.util.Set<String> SWITCHES = java.util.Set.of("json", "insecure", "force", "apply-settings",
            "password-stdin", "no-follow", "help", "paused");

    private void parse(String[] args) {
        for (int i = 0; i < args.length; i++) {
            String a = args[i];
            if (a.startsWith("--") && a.length() > 2) {
                String name = a.substring(2);
                String val = null;
                int eq = name.indexOf('=');
                if (eq > 0) { val = name.substring(eq + 1); name = name.substring(0, eq); }
                if (SWITCHES.contains(name) || Config.isSwitch(name)) {
                    opts.put(name, val == null ? "true" : val);
                } else {
                    if (val == null) {
                        if (i + 1 >= args.length) throw new UsageError(Msg.t(lang, "cli.missing_value", "--" + name));
                        val = args[++i];
                    }
                    opts.put(name, val);
                }
            } else {
                pos.add(a);
            }
        }
    }

    public int run(String[] args) {
        lang = Msg.normalize(env.getOrDefault("PULSEWATCH_LANG", defaultLang()));
        // --lang 要先于其它解析生效，这样用法错误也能本地化
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--lang") && i + 1 < args.length) lang = Msg.normalize(args[i + 1]);
            else if (args[i].startsWith("--lang=")) lang = Msg.normalize(args[i].substring(7));
        }
        try {
            parse(args);
            if (pos.isEmpty() || pos.get(0).equals("help") || opts.containsKey("help")) {
                out.println(t("cli.usage"));
                return pos.isEmpty() && !opts.containsKey("help") ? USAGE : OK;
            }
            String cmd = pos.remove(0);
            return switch (cmd) {
                case "version" -> { out.println("PulseWatch " + Version.VERSION); yield OK; }
                case "serve" -> serve();
                case "check" -> check();
                case "monitor" -> monitor();
                case "export" -> export();
                case "import" -> importCmd();
                case "user" -> user();
                case "backup" -> backup();
                case "restore" -> restore();
                case "seed-demo" -> seedDemo();
                default -> throw new UsageError(t("cli.unknown_command", cmd));
            };
        } catch (UsageError e) {
            err.println(t("cli.error", e.getMessage()));
            err.println(t("cli.see_help"));
            return USAGE;
        } catch (ApiError e) {
            String msg = Msg.t(lang, "error." + e.code, e.args == null ? new Object[0] : e.args);
            err.println(t("cli.error", e.field == null ? msg : e.field + ": " + msg));
            return ERROR;
        } catch (App.LockedException e) {
            err.println(t("cli.locked", e.getMessage()));
            return LOCKED;
        } catch (DocStore.StoreException e) {
            err.println(t("cli.error", e.getMessage()));
            return ERROR;
        } catch (IOException | RuntimeException e) {
            err.println(t("cli.error", e.getMessage() == null ? e.toString() : e.getMessage()));
            if (Boolean.getBoolean("pulsewatch.debug")) e.printStackTrace(err);
            return ERROR;
        }
    }

    private static String defaultLang() {
        String l = System.getProperty("user.language", "en");
        return l;
    }

    private Config config() {
        Config c = Config.fromEnv(env);
        for (Map.Entry<String, String> e : opts.entrySet()) {
            String k = e.getKey();
            if (k.equals("lang") || SWITCHES.contains(k) || LOCAL_OPTS.contains(k)) continue;
            if (!c.applyFlag(k, e.getValue())) throw new UsageError(t("cli.bad_option", "--" + k));
        }
        return c;
    }

    private static final java.util.Set<String> LOCAL_OPTS = java.util.Set.of("name", "type", "url", "interval", "timeout",
            "retries", "tags", "keyword", "method", "status", "role", "out", "server", "token", "grace", "max-ms", "target-host",
            "target-port");

    private App openOffline() throws IOException {
        return new App(config(), TimeSource.SYSTEM);
    }

    // ---------- serve ----------

    private int serve() throws IOException {
        Config cfg = config();
        App app = new App(cfg, TimeSource.SYSTEM);
        HttpApp http;
        DemoTarget demo = null;
        try {
            if (cfg.demo) {
                demo = new DemoTarget(cfg.demoPort);
                demo.start();
                int n = DemoSeeder.seed(app, demo.httpPort(), demo.tcpPort());
                out.println(t("cli.demo_started", demo.httpPort(), n));
            }
            http = new HttpApp(app);
        } catch (IOException | RuntimeException e) {
            if (demo != null) demo.close();
            app.close();
            throw e;
        }
        app.start();
        http.start();
        if (cfg.demo) startDemoHeartbeat(app);
        final DemoTarget demoF = demo;
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            Log.info("shutting down");
            http.close();
            if (demoF != null) demoF.close();
            app.close();
            Log.info("storage flushed, bye");
        }, "pw-shutdown"));
        out.println(t("cli.serving", "http://" + (cfg.host.contains(":") ? "[" + cfg.host + "]" : cfg.host) + ":" + http.port(),
                cfg.dataDir.toAbsolutePath()));
        if (!cfg.host.equals("127.0.0.1") && !cfg.host.equals("localhost") && !cfg.host.equals("::1")) {
            out.println(t("cli.exposed_warning"));
        }
        if (http.auth.setupRequired()) out.println(t("cli.setup_hint"));
        out.flush();
        return KEEP_RUNNING;
    }

    /** 演示模式下替"夜间任务"定时打心跳，让推送型监控保持正常。 */
    private static void startDemoHeartbeat(App app) {
        Thread.ofVirtual().name("pw-demo-heartbeat").start(() -> {
            while (true) {
                try {
                    for (MonitorDef d : app.engine.allDefs()) {
                        if (d.type.equals("push") && d.name.startsWith("[DEMO]")) app.engine.heartbeat(d.token);
                    }
                    Thread.sleep(20_000);
                } catch (InterruptedException e) {
                    return;
                } catch (RuntimeException e) {
                    // 演示心跳失败不影响服务
                }
            }
        });
    }

    // ---------- check ----------

    private int check() {
        if (pos.size() != 1) throw new UsageError(t("cli.check_usage"));
        Config cfg = Config.fromEnv(env);
        cfg.minIntervalSec = 1;
        Map<String, Object> in = new LinkedHashMap<>();
        in.put("name", "cli");
        in.put("type", "http");
        in.put("url", pos.get(0));
        in.put("timeoutSec", intOpt("timeout", 10));
        if (opts.containsKey("method")) in.put("method", opts.get("method").toUpperCase(java.util.Locale.ROOT));
        if (opts.containsKey("keyword")) in.put("keyword", opts.get("keyword"));
        if (opts.containsKey("status")) in.put("expectedStatus", opts.get("status"));
        if (opts.containsKey("max-ms")) in.put("maxResponseMs", intOpt("max-ms", 0));
        in.put("tlsVerify", !opts.containsKey("insecure"));
        in.put("followRedirects", !opts.containsKey("no-follow"));
        MonitorDef d = new MonitorDef(Validate.monitor(in, null, cfg, System.currentTimeMillis()));
        Checkers.Outcome o;
        try (Checkers ck = new Checkers(new NetPolicy(cfg.denyPrivateTargets), cfg.maxBodyBytes)) {
            o = ck.run(d);
        }
        String status = CheckResult.statusName(o.status());
        if (opts.containsKey("json")) {
            out.println(Json.write(Json.obj("url", d.url, "status", status, "latencyMs", o.latencyMs(), "code", o.code(),
                    "certDays", o.certDays(), "message", o.message())));
        } else {
            out.println(t("cli.check_result", t("status." + status), d.url));
            out.println(t("cli.check_detail", o.code() < 0 ? "-" : String.valueOf(o.code()), o.latencyMs(),
                    Messages.reason(lang, o.message())));
            if (o.certDays() >= 0) out.println(t("cli.check_cert", o.certDays()));
        }
        return o.status() == CheckResult.DOWN ? DOWN : OK;
    }

    private int intOpt(String name, int def) {
        String v = opts.get(name);
        if (v == null) return def;
        try {
            return Integer.parseInt(v);
        } catch (NumberFormatException e) {
            throw new UsageError(t("cli.bad_option", "--" + name));
        }
    }

    // ---------- monitor ----------

    private String remoteServer() { return opts.getOrDefault("server", env.get("PULSEWATCH_SERVER")); }

    private Map<String, Object> remote(String method, String path, Map<String, Object> body) throws IOException {
        String server = remoteServer();
        String token = opts.getOrDefault("token", env.getOrDefault("PULSEWATCH_TOKEN", ""));
        if (token.isEmpty()) throw new UsageError(t("cli.token_required"));
        HttpClient hc = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).version(HttpClient.Version.HTTP_1_1).build();
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(server.replaceAll("/+$", "") + path))
                .timeout(Duration.ofSeconds(30)).header("Authorization", "Bearer " + token).header("Accept-Language", lang);
        if (body != null) b.header("Content-Type", "application/json");
        b.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(Json.write(body)));
        HttpResponse<String> r;
        try {
            r = hc.send(b.build(), HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted");
        }
        Map<String, Object> res;
        try {
            res = r.body().isBlank() ? new LinkedHashMap<>() : Json.parseObject(r.body());
        } catch (RuntimeException e) {
            throw new IOException("HTTP " + r.statusCode());
        }
        if (r.statusCode() >= 400) {
            Map<String, Object> e = Json.map(res, "error");
            throw new IOException(e == null ? "HTTP " + r.statusCode() : Json.str(e, "message", "HTTP " + r.statusCode()));
        }
        return res;
    }

    private Map<String, Object> monitorInput() {
        Map<String, Object> in = new LinkedHashMap<>();
        if (!opts.containsKey("name")) throw new UsageError(t("cli.missing_option", "--name"));
        in.put("name", opts.get("name"));
        String type = opts.getOrDefault("type", "http");
        in.put("type", type);
        if (opts.containsKey("url")) in.put("url", opts.get("url"));
        if (opts.containsKey("target-host")) in.put("host", opts.get("target-host"));
        if (opts.containsKey("target-port")) in.put("port", (long) intOpt("target-port", 0));
        if (opts.containsKey("interval")) in.put("intervalSec", (long) intOpt("interval", 60));
        if (opts.containsKey("timeout")) in.put("timeoutSec", (long) intOpt("timeout", 10));
        if (opts.containsKey("retries")) in.put("retries", (long) intOpt("retries", 2));
        if (opts.containsKey("grace")) in.put("graceSec", (long) intOpt("grace", 60));
        if (opts.containsKey("keyword")) in.put("keyword", opts.get("keyword"));
        if (opts.containsKey("method")) in.put("method", opts.get("method").toUpperCase(java.util.Locale.ROOT));
        if (opts.containsKey("status")) in.put("expectedStatus", opts.get("status"));
        if (opts.containsKey("tags")) {
            List<Object> tg = new ArrayList<>();
            for (String s : opts.get("tags").split(",")) if (!s.isBlank()) tg.add(s.trim());
            in.put("tags", tg);
        }
        return in;
    }

    private long idArg() {
        if (pos.size() < 2) throw new UsageError(t("cli.monitor_usage"));
        try {
            return Long.parseLong(pos.get(1));
        } catch (NumberFormatException e) {
            throw new UsageError(t("cli.bad_id", pos.get(1)));
        }
    }

    private void printMonitors(List<Map<String, Object>> rows) {
        if (opts.containsKey("json")) {
            out.println(Json.pretty(rows));
            return;
        }
        if (rows.isEmpty()) {
            out.println(t("cli.no_monitors"));
            return;
        }
        out.println(String.format("%-5s %-10s %-5s %-32s %s", "ID", t("cli.col_status"), t("cli.col_type"), t("cli.col_name"), t("cli.col_target")));
        for (Map<String, Object> m : rows) {
            String st = Json.str(Json.map(m, "state"), "status", "unknown");
            out.println(String.format("%-5s %-10s %-5s %-32s %s", m.get("id"), t("status." + st), m.get("type"),
                    clip(Json.str(m, "name", ""), 32), Json.str(m, "target", "")));
        }
    }

    private static String clip(String s, int n) {
        // 去掉控制字符，避免终端转义注入
        String c = s.replaceAll("\\p{Cntrl}", "?");
        return c.length() > n ? c.substring(0, n - 1) + "…" : c;
    }

    private Map<String, Object> offlineView(App app, Map<String, Object> m) {
        MonitorDef d = new MonitorDef(m);
        MonitorState st = app.engine.state(d.id);
        m.put("target", d.target());
        m.put("state", Json.obj("status", st == null ? "unknown" : st.status));
        return m;
    }

    private int monitor() throws IOException {
        if (pos.isEmpty()) throw new UsageError(t("cli.monitor_usage"));
        String sub = pos.get(0);
        boolean isRemote = remoteServer() != null && !remoteServer().isBlank();
        switch (sub) {
            case "list" -> {
                List<Map<String, Object>> rows = new ArrayList<>();
                if (isRemote) {
                    for (Object o : Json.list(remote("GET", "/api/monitors", null), "monitors")) rows.add(Json.asMap(o));
                } else {
                    try (App app = openOffline()) {
                        for (Map<String, Object> m : app.meta.list("monitors")) rows.add(offlineView(app, m));
                    }
                }
                printMonitors(rows);
                return OK;
            }
            case "add" -> {
                Map<String, Object> in = monitorInput();
                Map<String, Object> saved;
                if (isRemote) {
                    saved = remote("POST", "/api/monitors", in);
                } else {
                    try (App app = openOffline()) {
                        if (app.meta.count("monitors") >= app.cfg.maxMonitors) throw ApiError.bad("limit_reached", null, app.cfg.maxMonitors);
                        Map<String, Object> clean = Validate.monitor(in, null, app.cfg, app.clock.now());
                        if (opts.containsKey("paused")) clean.put("paused", true);
                        saved = app.meta.put("monitors", clean);
                        app.audit.append(app.clock.now(), "cli", "monitor.create", String.valueOf(saved.get("id")), Json.str(saved, "name", ""), "local");
                    }
                }
                out.println(t("cli.monitor_added", saved.get("id"), clip(Json.str(saved, "name", ""), 60)));
                if ("push".equals(saved.get("type"))) out.println(t("cli.push_url", "/api/push/" + saved.get("token")));
                return OK;
            }
            case "pause", "resume", "remove" -> {
                long id = idArg();
                if (isRemote) {
                    if (sub.equals("remove")) remote("DELETE", "/api/monitors/" + id, null);
                    else remote("POST", "/api/monitors/" + id + "/" + sub, null);
                } else {
                    try (App app = openOffline()) {
                        if (app.meta.get("monitors", id) == null) throw ApiError.notFound();
                        long now = app.clock.now();
                        if (sub.equals("remove")) {
                            app.meta.delete("monitors", id);
                        } else {
                            boolean p = sub.equals("pause");
                            app.meta.update("monitors", id, x -> { x.put("paused", p); if (!p) x.put("resumedAt", now); }, true);
                        }
                        app.engine.sync();
                        app.audit.append(now, "cli", "monitor." + (sub.equals("remove") ? "delete" : sub), String.valueOf(id), "", "local");
                    }
                }
                out.println(t("cli.monitor_" + (sub.equals("remove") ? "removed" : sub + "d"), id));
                return OK;
            }
            default -> throw new UsageError(t("cli.monitor_usage"));
        }
    }

    // ---------- export / import / backup / restore ----------

    private int export() throws IOException {
        Map<String, Object> doc;
        try (App app = openOffline()) {
            doc = Portability.export(app);
        }
        String json = Json.pretty(doc);
        if (opts.containsKey("out")) {
            Files.writeString(Path.of(opts.get("out")), json, StandardCharsets.UTF_8);
            out.println(t("cli.exported", opts.get("out"), Json.list(doc, "monitors").size()));
        } else {
            out.print(json);
        }
        return OK;
    }

    private int importCmd() throws IOException {
        if (pos.size() != 1) throw new UsageError(t("cli.import_usage"));
        Path f = Path.of(pos.get(0));
        if (!Files.isRegularFile(f)) throw new IOException(t("cli.no_such_file", f));
        Map<String, Object> doc;
        try {
            doc = Json.parseObject(Files.readString(f, StandardCharsets.UTF_8));
        } catch (RuntimeException e) {
            throw ApiError.bad("invalid_import", null);
        }
        try (App app = openOffline()) {
            Map<String, Object> rep = Portability.importConfig(app, doc, opts.containsKey("apply-settings"));
            app.audit.append(app.clock.now(), "cli", "config.import", "", Json.write(rep), "local");
            for (Map.Entry<String, Object> e : rep.entrySet()) {
                Map<String, Object> r = Json.asMap(e.getValue());
                out.println(t("cli.import_line", t("cli.kind." + e.getKey()), r.get("added"), r.get("skipped")));
            }
        }
        return OK;
    }

    private int backup() throws IOException {
        if (pos.size() != 1) throw new UsageError(t("cli.backup_usage"));
        Path f = Path.of(pos.get(0));
        try (App app = openOffline(); OutputStream os = Files.newOutputStream(f)) {
            Portability.backup(app, os);
        }
        out.println(t("cli.backup_done", f, Files.size(f)));
        return OK;
    }

    private int restore() throws IOException {
        if (pos.size() != 1) throw new UsageError(t("cli.backup_usage"));
        Path f = Path.of(pos.get(0));
        if (!Files.isRegularFile(f)) throw new IOException(t("cli.no_such_file", f));
        Config cfg = config();
        if (Files.isDirectory(cfg.dataDir)) {
            boolean empty;
            try (Stream<Path> st = Files.list(cfg.dataDir)) {
                empty = st.findAny().isEmpty();
            }
            if (!empty) {
                if (!opts.containsKey("force")) throw new IOException(t("cli.restore_not_empty", cfg.dataDir));
                // --force：确认没有服务在用这个目录，再清空
                try (App app = new App(cfg, TimeSource.SYSTEM)) {
                    app.meta.flush();
                }
                deleteTree(cfg.dataDir);
            }
        }
        int n;
        try (InputStream in = Files.newInputStream(f)) {
            n = Portability.restore(in, cfg.dataDir);
        }
        // 打开一次以验证恢复出来的数据确实可用
        try (App app = new App(cfg, TimeSource.SYSTEM)) {
            out.println(t("cli.restore_done", n, app.meta.count("monitors")));
        }
        return OK;
    }

    private static void deleteTree(Path dir) throws IOException {
        try (Stream<Path> st = Files.walk(dir)) {
            List<Path> all = st.sorted(java.util.Comparator.reverseOrder()).toList();
            for (Path p : all) if (!p.equals(dir)) Files.deleteIfExists(p);
        }
    }

    // ---------- user ----------

    private String readPassword() throws IOException {
        String p;
        if (opts.containsKey("password-stdin")) {
            p = new BufferedReader(new InputStreamReader(stdin, StandardCharsets.UTF_8)).readLine();
        } else if (env.get("PULSEWATCH_PASSWORD") != null) {
            p = env.get("PULSEWATCH_PASSWORD");
        } else if (System.console() != null) {
            char[] a = System.console().readPassword("%s", t("cli.password_prompt"));
            char[] b = System.console().readPassword("%s", t("cli.password_again"));
            if (a == null || b == null || !java.util.Arrays.equals(a, b)) throw new IOException(t("cli.password_mismatch"));
            p = new String(a);
        } else {
            throw new UsageError(t("cli.password_source"));
        }
        return Validate.password(Json.obj("password", p == null ? "" : p), "password");
    }

    private int user() throws IOException {
        if (pos.isEmpty()) throw new UsageError(t("cli.user_usage"));
        String sub = pos.get(0);
        switch (sub) {
            case "list" -> {
                try (App app = openOffline()) {
                    out.println(String.format("%-5s %-24s %-8s %s", "ID", t("cli.col_name"), t("cli.col_role"), t("cli.col_status")));
                    for (Map<String, Object> u : app.meta.list("users")) {
                        out.println(String.format("%-5s %-24s %-8s %s", u.get("id"), u.get("username"), u.get("role"),
                                Json.bool(u, "disabled", false) ? t("cli.disabled") : t("cli.active")));
                    }
                }
                return OK;
            }
            case "add" -> {
                if (pos.size() != 2) throw new UsageError(t("cli.user_usage"));
                String name = Validate.username(Json.obj("username", pos.get(1)));
                String role = Validate.role(Json.obj("role", opts.getOrDefault("role", "viewer")), "viewer");
                String pw = readPassword();
                try (App app = openOffline()) {
                    for (Map<String, Object> u : app.meta.list("users")) {
                        if (name.equalsIgnoreCase(Json.str(u, "username", ""))) throw new ApiError(409, "username_taken", "username");
                    }
                    app.meta.put("users", Json.obj("username", name, "pwHash", Crypto.hashPassword(pw), "role", role,
                            "disabled", false, "createdAt", app.clock.now(), "lastLoginAt", 0L));
                    app.audit.append(app.clock.now(), "cli", "user.create", name, role, "local");
                }
                out.println(t("cli.user_added", name, role));
                return OK;
            }
            case "passwd" -> {
                if (pos.size() != 2) throw new UsageError(t("cli.user_usage"));
                String name = pos.get(1);
                String pw = readPassword();
                try (App app = openOffline()) {
                    long id = 0;
                    for (Map<String, Object> u : app.meta.list("users")) {
                        if (name.equalsIgnoreCase(Json.str(u, "username", ""))) id = Json.lng(u, "id", 0);
                    }
                    if (id == 0) throw ApiError.notFound();
                    String hash = Crypto.hashPassword(pw);
                    app.meta.update("users", id, x -> x.put("pwHash", hash), true);
                    app.audit.append(app.clock.now(), "cli", "user.password", name, "", "local");
                }
                out.println(t("cli.user_passwd", clip(name, 40)));
                return OK;
            }
            default -> throw new UsageError(t("cli.user_usage"));
        }
    }

    private int seedDemo() throws IOException {
        try (App app = openOffline()) {
            int n = DemoSeeder.seed(app, app.cfg.demoPort, app.cfg.demoPort + 1);
            out.println(n == 0 ? t("cli.demo_exists") : t("cli.demo_seeded", n));
        }
        return OK;
    }
}
