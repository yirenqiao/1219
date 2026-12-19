package pulsewatch.web;

import com.sun.net.httpserver.HttpExchange;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import pulsewatch.core.ApiError;
import pulsewatch.util.Json;

/** 一次请求的上下文。 */
public final class Ctx {
    public final HttpExchange ex;
    public final String method;
    public final String path;
    public final Map<String, String> params = new HashMap<>();
    public final Map<String, String> query = new HashMap<>();
    public String lang = "en";
    public Auth.Principal who;
    public String ip = "";
    public byte[] rawBody = new byte[0];
    public int status;
    public long bytes;
    private Map<String, Object> parsed;

    public Ctx(HttpExchange ex, String path) {
        this.ex = ex;
        this.method = ex.getRequestMethod();
        this.path = path;
    }

    /** 把请求体解析为 JSON 对象；空或非法时抛 400。 */
    public Map<String, Object> body() {
        if (parsed != null) return parsed;
        if (rawBody.length == 0) throw ApiError.bad("invalid_json", null);
        try {
            String s = StandardCharsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(rawBody)).toString();
            parsed = Json.parseObject(s);
            return parsed;
        } catch (java.nio.charset.CharacterCodingException | RuntimeException e) {
            throw ApiError.bad("invalid_json", null);
        }
    }

    /** 取路径里的数字 id；不是合法正整数时按 404 处理。 */
    public long id(String name) {
        String v = params.get(name);
        try {
            if (v == null || v.length() > 18) throw ApiError.notFound();
            long l = Long.parseLong(v);
            if (l <= 0) throw ApiError.notFound();
            return l;
        } catch (NumberFormatException e) {
            throw ApiError.notFound();
        }
    }

    public int queryInt(String name, int def, int min, int max) {
        String v = query.get(name);
        if (v == null) return def;
        try {
            return Math.max(min, Math.min(max, Integer.parseInt(v)));
        } catch (NumberFormatException e) {
            return def;
        }
    }

    public String header(String name) { return ex.getRequestHeaders().getFirst(name); }

    public void json(int code, Object o) throws IOException {
        send(code, "application/json; charset=utf-8", Json.write(o).getBytes(StandardCharsets.UTF_8));
    }

    public void ok(Object o) throws IOException { json(200, o); }

    public void send(int code, String contentType, byte[] data) throws IOException {
        ex.getResponseHeaders().set("Content-Type", contentType);
        status = code;
        bytes = data.length;
        boolean head = method.equals("HEAD");
        if (code == 204 || code == 304 || head) {
            ex.sendResponseHeaders(code, -1);
        } else {
            ex.sendResponseHeaders(code, data.length == 0 ? -1 : data.length);
            if (data.length > 0) {
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(data);
                }
            }
        }
    }
}
