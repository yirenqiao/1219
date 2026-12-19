package pulsewatch.test;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;

/** 测试用 HTTP 客户端：自己管理会话 Cookie 和 CSRF 令牌，便于构造各种"不守规矩"的请求。 */
public final class Client {
    /** 一次响应。 */
    public static final class Resp {
        public final int status;
        public final String body;
        public final HttpResponse<String> raw;
        Resp(HttpResponse<String> r) { status = r.statusCode(); body = r.body(); raw = r; }
        public Map<String, Object> json() { return Json.parseObject(body); }
        public String code() {
            Map<String, Object> e = Json.map(json(), "error");
            return e == null ? null : (String) e.get("code");
        }
        public String message() { return (String) Json.map(json(), "error").get("message"); }
        public String field() { return (String) Json.map(json(), "error").get("field"); }
        public String header(String n) { return raw.headers().firstValue(n).orElse(null); }
        public long id() { return Json.lng(json(), "id", 0); }
    }

    private static final HttpClient HTTP = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5)).followRedirects(HttpClient.Redirect.NEVER).build();
    public final String base;
    public String cookie;
    public String csrf;
    public String bearer;
    public String lang = "en";

    public Client(int port) { this.base = "http://127.0.0.1:" + port; }

    public Resp send(String method, String path, String body, String contentType, String... headers) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(20));
        b.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
        if (body != null && contentType != null) b.header("Content-Type", contentType);
        boolean customCsrf = false, customLang = false;
        for (int i = 0; i + 1 < headers.length; i += 2) {
            b.header(headers[i], headers[i + 1]);
            if (headers[i].equalsIgnoreCase("X-CSRF-Token")) customCsrf = true;
            if (headers[i].equalsIgnoreCase("Accept-Language")) customLang = true;
        }
        if (cookie != null) b.header("Cookie", cookie);
        if (csrf != null && !customCsrf && !method.equals("GET")) b.header("X-CSRF-Token", csrf);
        if (bearer != null) b.header("Authorization", "Bearer " + bearer);
        if (!customLang) b.header("Accept-Language", lang);
        HttpResponse<String> r = HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        List<String> sc = r.headers().allValues("set-cookie");
        for (String c : sc) {
            if (c.startsWith("pw_sid=")) {
                String v = c.substring(0, c.indexOf(';'));
                cookie = v.equals("pw_sid=") ? null : v;
            }
        }
        return new Resp(r);
    }

    public Resp get(String path) throws Exception { return send("GET", path, null, null); }
    public Resp post(String path, Object body) throws Exception { return send("POST", path, body == null ? null : Json.write(body), "application/json"); }
    public Resp put(String path, Object body) throws Exception { return send("PUT", path, Json.write(body), "application/json"); }
    public Resp delete(String path) throws Exception { return send("DELETE", path, null, null); }

    public Resp login(String user, String pass) throws Exception {
        Resp r = post("/api/login", Json.obj("username", user, "password", pass));
        if (r.status == 200) csrf = (String) r.json().get("csrf");
        return r;
    }

    public Resp setup(String user, String pass) throws Exception {
        Resp r = post("/api/setup", Json.obj("username", user, "password", pass));
        if (r.status == 200) csrf = (String) r.json().get("csrf");
        return r;
    }
}
