package pulsewatch.web;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import pulsewatch.core.ApiError;
import pulsewatch.core.App;
import pulsewatch.i18n.Msg;
import pulsewatch.store.DocStore;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;
import pulsewatch.util.Log;
import pulsewatch.util.ServerTuning;

/**
 * HTTP 服务：路由、认证与授权、CSRF、安全响应头、静态文件、访问日志。
 * 基于 JDK 自带的 com.sun.net.httpserver，每个请求一个虚拟线程。
 */
public final class HttpApp implements AutoCloseable {

    /** 路由处理器。 */
    public interface Handler {
        void handle(Ctx c) throws Exception;
    }

    private record Route(String method, String[] segs, int minLevel, Handler h) {}

    static {
        ServerTuning.apply();
    }

    public static final String COOKIE = "pw_sid";
    public static final int MAX_BODY = 1 << 20;
    private static final int MAX_THREADS = 600;
    private static final int MAX_IMPORT_BODY = 16 << 20;
    private static final Pattern STATIC_PATH = Pattern.compile("^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\\.(html|js|css|json|svg)$");
    private static final String CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
            + "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

    private final App app;
    public final Auth auth;
    public final Sse sse;
    private final List<Route> routes = new ArrayList<>();
    private final HttpServer server;
    /**
     * 请求线程池用平台线程而不是虚拟线程：JDK 自带 HttpServer 读请求的代码在 synchronized 块里做阻塞读，
     * 虚拟线程会被"钉"在载体线程上，几个只发半个请求头的慢连接就能占满所有载体线程，
     * 连带把检查引擎的虚拟线程一起饿死。平台线程池有上限，慢连接最多占用到读请求超时为止。
     */
    private final ThreadPoolExecutor exec = new ThreadPoolExecutor(16, MAX_THREADS, 30, TimeUnit.SECONDS, new SynchronousQueue<>(), r -> {
        Thread t = new Thread(r, "pw-http");
        t.setDaemon(true);
        return t;
    });
    private final PrintStream accessOut;
    private final boolean accessOwned;

    public HttpApp(App app) throws IOException {
        this.app = app;
        this.auth = new Auth(app.meta, app.clock, app.cfg.sessionHours);
        this.sse = new Sse(app.bus);
        String al = app.cfg.accessLog == null ? "off" : app.cfg.accessLog;
        if (al.equals("off")) { accessOut = null; accessOwned = false; }
        else if (al.equals("stdout")) { accessOut = System.out; accessOwned = false; }
        else {
            accessOut = new PrintStream(new java.io.FileOutputStream(al, true), true, StandardCharsets.UTF_8);
            accessOwned = true;
        }
        new Api(app, auth, sse).register(this);
        server = HttpServer.create(new InetSocketAddress(app.cfg.host, app.cfg.port), 256);
        server.setExecutor(exec);
        server.createContext("/", this::handle);
    }

    public void route(String method, String pattern, int minLevel, Handler h) {
        routes.add(new Route(method, pattern.substring(1).split("/"), minLevel, h));
    }

    public void start() { server.start(); }

    public int port() { return server.getAddress().getPort(); }

    @Override
    public void close() {
        sse.close();
        server.stop(1);
        exec.shutdown();
        if (accessOwned) accessOut.close();
    }

    // ---------- 请求处理 ----------

    private void handle(HttpExchange ex) {
        long t0 = System.nanoTime();
        String path = ex.getRequestURI().getPath();
        if (path == null) path = "/";
        Ctx c = new Ctx(ex, path);
        try {
            c.lang = Msg.fromAcceptLanguage(c.header("Accept-Language"));
            c.ip = clientIp(ex);
            securityHeaders(ex);
            boolean api = path.startsWith("/api/") || path.equals("/health") || path.equals("/metrics");
            try {
                if (api) handleApi(c);
                else handleStatic(c);
            } catch (ApiError e) {
                error(c, e.status, e.code, e.field, e.args);
            } catch (DocStore.ConflictException e) {
                error(c, 409, "conflict", null);
            } catch (IOException e) {
                throw e;
            } catch (Exception e) {
                Log.error("unhandled error on " + c.method + " " + safe(path), e);
                error(c, 500, "internal", null);
            }
        } catch (IOException e) {
            // 多数是客户端中途断开；但也可能是存储写入失败，这种情况要让调用方知道而不是悄悄断开
            if (c.status == 0) {
                Log.error("I/O error on " + c.method + " " + safe(path), e);
                try { error(c, 500, "internal", null); } catch (IOException | RuntimeException ignored) { /* 连接已不可用 */ }
            }
        } catch (RuntimeException e) {
            Log.error("request failed", e);
        } finally {
            ex.close();
            accessLog(c, t0);
        }
    }

    private void error(Ctx c, int status, String code, String field, Object... args) throws IOException {
        if (c.status != 0) return; // 响应已经开始，无法再改写
        if (status == 429) c.ex.getResponseHeaders().set("Retry-After", String.valueOf(Auth.FAIL_WINDOW_MS / 1000));
        Map<String, Object> err = Json.obj("code", code, "message", Msg.t(c.lang, "error." + code, args == null ? new Object[0] : args));
        if (field != null) err.put("field", field);
        c.json(status, Json.obj("error", err));
    }

    private String clientIp(HttpExchange ex) {
        if (app.cfg.trustProxy) {
            String xff = ex.getRequestHeaders().getFirst("X-Forwarded-For");
            if (xff != null && !xff.isBlank()) {
                String first = xff.split(",")[0].trim();
                if (first.matches("^[0-9A-Fa-f:.]{2,45}$")) return first;
            }
        }
        InetSocketAddress a = ex.getRemoteAddress();
        return a == null || a.getAddress() == null ? "?" : a.getAddress().getHostAddress();
    }

    private void securityHeaders(HttpExchange ex) {
        var h = ex.getResponseHeaders();
        h.set("Content-Security-Policy", CSP);
        h.set("X-Content-Type-Options", "nosniff");
        h.set("X-Frame-Options", "DENY");
        h.set("Referrer-Policy", "no-referrer");
        h.set("Cross-Origin-Opener-Policy", "same-origin");
        h.set("Cross-Origin-Resource-Policy", "same-origin");
        h.set("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
    }

    private static String safe(String s) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < Math.min(s.length(), 200); i++) {
            char ch = s.charAt(i);
            sb.append(ch < 0x20 || ch == 0x7f || ch == '"' ? '?' : ch);
        }
        return sb.toString();
    }

    private void accessLog(Ctx c, long t0) {
        if (accessOut == null) return;
        String p = c.path.startsWith("/api/push/") ? "/api/push/***" : safe(c.path);
        String user = c.who == null ? "-" : safe(c.who.username());
        long ms = (System.nanoTime() - t0) / 1_000_000;
        accessOut.println(c.ip + " " + user + " [" + Instant.now() + "] \"" + safe(c.method) + " " + p + "\" "
                + (c.status == 0 ? 499 : c.status) + " " + c.bytes + " " + ms + "ms");
    }

    /**
     * 读取请求体，超过上限返回 413。
     * 超限时先把多余的内容读掉（有上限）再回应：否则客户端还在发送时连接就被关闭，它只会看到"连接被重置"而看不到 413。
     */
    private static byte[] readBody(HttpExchange ex, int limit) throws IOException {
        String cl = ex.getRequestHeaders().getFirst("Content-Length");
        long declared = -1;
        if (cl != null) {
            try {
                declared = Long.parseLong(cl.trim());
            } catch (NumberFormatException e) {
                throw ApiError.bad("invalid_json", null);
            }
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        boolean tooBig = declared > limit;
        long drainCap = 4L * limit, total = 0;
        try (InputStream in = ex.getRequestBody()) {
            int n;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (!tooBig && total > limit) tooBig = true;
                if (tooBig) {
                    if (total > drainCap) break; // 太离谱的就不再奉陪，直接断开
                } else {
                    out.write(buf, 0, n);
                }
            }
        }
        if (tooBig) throw new ApiError(413, "body_too_large", null);
        return out.toByteArray();
    }

    private static String cookie(HttpExchange ex, String name) {
        List<String> hs = ex.getRequestHeaders().get("Cookie");
        if (hs == null) return null;
        for (String h : hs) {
            for (String part : h.split(";")) {
                String p = part.trim();
                if (p.startsWith(name + "=")) return p.substring(name.length() + 1);
            }
        }
        return null;
    }

    public void setSessionCookie(Ctx c, String sid) {
        String v = COOKIE + "=" + (sid == null ? "" : sid) + "; Path=/; HttpOnly; SameSite=Strict; Max-Age="
                + (sid == null ? 0 : app.cfg.sessionHours * 3600L);
        if (app.cfg.secureCookie) v += "; Secure";
        c.ex.getResponseHeaders().add("Set-Cookie", v);
    }

    public String sessionId(Ctx c) { return cookie(c.ex, COOKIE); }

    private void parseQuery(Ctx c) {
        String q = c.ex.getRequestURI().getRawQuery();
        if (q == null) return;
        for (String kv : q.split("&")) {
            if (kv.isEmpty() || c.query.size() >= 50) continue;
            int i = kv.indexOf('=');
            try {
                String k = URLDecoder.decode(i < 0 ? kv : kv.substring(0, i), StandardCharsets.UTF_8);
                String v = i < 0 ? "" : URLDecoder.decode(kv.substring(i + 1), StandardCharsets.UTF_8);
                c.query.put(k, v);
            } catch (IllegalArgumentException e) {
                // 非法的百分号编码：忽略该参数
            }
        }
    }

    private void handleApi(Ctx c) throws Exception {
        c.ex.getResponseHeaders().set("Cache-Control", "no-store");
        String[] segs = c.path.substring(1).split("/", -1);
        Route found = null;
        boolean pathMatch = false;
        for (Route r : routes) {
            if (r.segs.length != segs.length) continue;
            boolean ok = true;
            for (int i = 0; i < segs.length && ok; i++) {
                if (!r.segs[i].startsWith("{") && !r.segs[i].equals(segs[i])) ok = false;
            }
            if (!ok) continue;
            pathMatch = true;
            String m = c.method.equals("HEAD") ? "GET" : c.method;
            if (r.method.equals(m) || r.method.equals("*")) { found = r; break; }
        }
        if (found == null) throw pathMatch ? new ApiError(405, "method_not_allowed", null) : ApiError.notFound();
        for (int i = 0; i < segs.length; i++) {
            if (found.segs[i].startsWith("{")) c.params.put(found.segs[i].substring(1, found.segs[i].length() - 1), segs[i]);
        }
        parseQuery(c);
        boolean push = c.path.startsWith("/api/push/");
        boolean mutating = !c.method.equals("GET") && !c.method.equals("HEAD");
        if (mutating && !push) {
            // 同源检查：浏览器发起的跨站请求会带 Origin，与 Host 不一致就拒绝
            String origin = c.header("Origin");
            if (origin != null && !origin.equals("null") && !sameOrigin(origin, c.header("Host"))) {
                throw new ApiError(403, "csrf", null);
            }
            if (origin != null && origin.equals("null")) throw new ApiError(403, "csrf", null);
            String site = c.header("Sec-Fetch-Site");
            if (site != null && site.equals("cross-site")) throw new ApiError(403, "csrf", null);
        }
        // 认证
        String authz = c.header("Authorization");
        if (authz != null && authz.regionMatches(true, 0, "Bearer ", 0, 7)) {
            c.who = auth.byToken(authz.substring(7).trim());
            if (c.who == null) throw ApiError.unauthorized();
        } else {
            c.who = auth.bySession(sessionId(c));
        }
        if (found.minLevel > 0) {
            if (c.who == null) throw ApiError.unauthorized();
            if (c.who.level() < found.minLevel) throw ApiError.forbidden();
        }
        if (mutating && !push) {
            if (c.who != null && c.who.isSession()) {
                String tok = c.header("X-CSRF-Token");
                if (tok == null || !Crypto.constantEquals(tok, c.who.csrf())) throw new ApiError(403, "csrf", null);
            }
            c.rawBody = readBody(c.ex, c.path.equals("/api/import") ? MAX_IMPORT_BODY : MAX_BODY);
            if (c.rawBody.length > 0) {
                // 只接受 JSON：跨站表单无法在不触发预检的情况下发送这个类型
                String ct = c.header("Content-Type");
                if (ct == null || !ct.toLowerCase(java.util.Locale.ROOT).startsWith("application/json")) {
                    throw new ApiError(415, "unsupported_media_type", null);
                }
            }
        } else {
            // GET / 心跳：丢弃请求体，但不无限读
            try (InputStream in = c.ex.getRequestBody()) {
                byte[] buf = new byte[4096];
                int total = 0, n;
                while (total < 65536 && (n = in.read(buf)) > 0) total += n;
            }
        }
        found.h.handle(c);
        if (c.status == 0) c.send(204, "application/json; charset=utf-8", new byte[0]);
    }

    private static boolean sameOrigin(String origin, String host) {
        if (host == null) return false;
        int i = origin.indexOf("://");
        if (i < 0) return false;
        return origin.substring(i + 3).equalsIgnoreCase(host);
    }

    private void handleStatic(Ctx c) throws IOException {
        if (!c.method.equals("GET") && !c.method.equals("HEAD")) {
            c.ex.getRequestBody().close();
            throw new ApiError(405, "method_not_allowed", null);
        }
        String p = c.path;
        if (p.equals("/")) p = "/index.html";
        else if (p.equals("/status") || p.equals("/status/")) p = "/status.html";
        String rel = p.substring(1);
        // 白名单式路径校验：只允许字母数字、下划线、连字符和固定扩展名，天然排除 .. 和编码绕过
        if (!STATIC_PATH.matcher(rel).matches()) throw ApiError.notFound();
        byte[] data;
        try (InputStream in = HttpApp.class.getResourceAsStream("/pulsewatch/web/" + rel)) {
            if (in == null) throw ApiError.notFound();
            data = in.readAllBytes();
        }
        String type = rel.endsWith(".html") ? "text/html; charset=utf-8"
                : rel.endsWith(".js") ? "text/javascript; charset=utf-8"
                : rel.endsWith(".css") ? "text/css; charset=utf-8"
                : rel.endsWith(".svg") ? "image/svg+xml"
                : "application/json; charset=utf-8";
        c.ex.getResponseHeaders().set("Cache-Control", "no-cache");
        c.send(200, type, data);
    }
}
