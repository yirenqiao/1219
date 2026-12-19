package pulsewatch.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import pulsewatch.util.Json;

/** 监控项的只读类型化视图，由存储中的 JSON 对象解析而来。 */
public final class MonitorDef {
    public final long id;
    public final String name;
    public final String type;
    public final boolean paused;
    public final int intervalSec;
    public final int timeoutSec;
    public final int retries;
    public final List<String> tags;
    public final long createdAt;
    public final long resumedAt;
    // HTTP
    public final String url;
    public final String method;
    public final Map<String, String> headers;
    public final String body;
    public final List<int[]> expectedStatus;
    public final String keyword;
    public final String keywordMode;
    public final Pattern regex;
    public final int maxResponseMs;
    public final boolean followRedirects;
    public final boolean tlsVerify;
    public final int certWarnDays;
    // TCP / DNS
    public final String host;
    public final int port;
    public final String expectedAddress;
    // Push
    public final String token;
    public final int graceSec;

    public MonitorDef(Map<String, Object> m) {
        id = Json.lng(m, "id", 0);
        name = Json.str(m, "name", "");
        type = Json.str(m, "type", "http");
        paused = Json.bool(m, "paused", false);
        intervalSec = Json.integer(m, "intervalSec", 60);
        timeoutSec = Json.integer(m, "timeoutSec", 10);
        retries = Json.integer(m, "retries", 0);
        tags = List.copyOf(Json.strList(m, "tags"));
        createdAt = Json.lng(m, "createdAt", 0);
        resumedAt = Json.lng(m, "resumedAt", createdAt);
        url = Json.str(m, "url", "");
        method = Json.str(m, "method", "GET");
        Map<String, String> h = new LinkedHashMap<>();
        Map<String, Object> hm = Json.map(m, "headers");
        if (hm != null) for (Map.Entry<String, Object> e : hm.entrySet()) h.put(e.getKey(), String.valueOf(e.getValue()));
        headers = h;
        body = Json.str(m, "body", "");
        expectedStatus = parseStatus(Json.str(m, "expectedStatus", "200-299"));
        keyword = Json.str(m, "keyword", "");
        keywordMode = Json.str(m, "keywordMode", "contains");
        Pattern p = null;
        if (keywordMode.equals("regex") && !keyword.isEmpty()) {
            try { p = Pattern.compile(keyword); } catch (RuntimeException e) { p = null; }
        }
        regex = p;
        maxResponseMs = Json.integer(m, "maxResponseMs", 0);
        followRedirects = Json.bool(m, "followRedirects", true);
        tlsVerify = Json.bool(m, "tlsVerify", true);
        certWarnDays = Json.integer(m, "certWarnDays", 14);
        host = Json.str(m, "host", "");
        port = Json.integer(m, "port", 0);
        expectedAddress = Json.str(m, "expectedAddress", "");
        token = Json.str(m, "token", "");
        graceSec = Json.integer(m, "graceSec", 60);
    }

    /** 解析 "200-299,301" 形式的状态码集合；格式不对时返回 null。 */
    public static List<int[]> parseStatus(String s) {
        List<int[]> out = new ArrayList<>();
        if (s == null || s.isBlank()) return null;
        for (String part : s.split(",")) {
            String p = part.trim();
            if (p.isEmpty()) return null;
            try {
                int dash = p.indexOf('-');
                int a, b;
                if (dash > 0) {
                    a = Integer.parseInt(p.substring(0, dash).trim());
                    b = Integer.parseInt(p.substring(dash + 1).trim());
                } else {
                    a = b = Integer.parseInt(p);
                }
                if (a < 100 || b > 599 || a > b) return null;
                out.add(new int[] {a, b});
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return out;
    }

    public boolean statusOk(int code) {
        if (expectedStatus == null) return code >= 200 && code < 300;
        for (int[] r : expectedStatus) if (code >= r[0] && code <= r[1]) return true;
        return false;
    }

    /** 给人看的目标描述（不含请求头等敏感内容）。 */
    public String target() {
        return switch (type) {
            case "http" -> url;
            case "tcp" -> host + ":" + port;
            case "dns" -> host;
            default -> "push";
        };
    }
}
