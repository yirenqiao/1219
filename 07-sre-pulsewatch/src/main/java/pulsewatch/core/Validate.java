package pulsewatch.core;

import java.net.URI;
import java.time.DateTimeException;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;
import pulsewatch.util.Crypto;
import pulsewatch.util.Json;

/** 所有用户输入的校验与归一化。未知字段一律丢弃，返回可直接入库的干净对象。 */
public final class Validate {
    private Validate() {}

    public static final Set<String> TYPES = Set.of("http", "tcp", "dns", "push");
    public static final Set<String> METHODS = Set.of("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS");
    public static final Set<String> ROLES = Set.of("admin", "editor", "viewer");
    private static final Set<String> RESTRICTED_HEADERS = Set.of("connection", "content-length", "expect", "host", "upgrade");
    private static final Pattern HEADER_NAME = Pattern.compile("^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$");
    private static final Pattern HOSTNAME = Pattern.compile("^[A-Za-z0-9]([A-Za-z0-9._:-]{0,251}[A-Za-z0-9.])?$");
    private static final Pattern USERNAME = Pattern.compile("^[A-Za-z0-9._-]{3,32}$");
    private static final Pattern FILENAME = Pattern.compile("^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$");

    // ---------- 基础字段 ----------

    /** 单行文本：去首尾空白，禁止控制字符，限制长度。 */
    public static String text(Map<String, Object> in, String key, int max, boolean required) {
        Object v = in.get(key);
        if (v == null) {
            if (required) throw ApiError.bad("required", key);
            return "";
        }
        if (!(v instanceof String)) throw ApiError.bad("invalid", key);
        String s = ((String) v).strip();
        if (s.isEmpty() && required) throw ApiError.bad("required", key);
        if (s.codePointCount(0, s.length()) > max) throw ApiError.bad("too_long", key, max);
        for (int i = 0; i < s.length(); i++) {
            if (unsafeChar(s.charAt(i))) throw ApiError.bad("invalid", key);
        }
        return s;
    }

    /** 单行文本里不允许的字符：控制字符、Unicode 行 / 段分隔符、双向文字覆盖符（可用来伪造显示内容）。 */
    static boolean unsafeChar(char c) {
        if (c < 0x20 || (c >= 0x7f && c < 0xa0)) return true;
        if (c == 0x2028 || c == 0x2029) return true;
        return (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
    }

    public static int range(Map<String, Object> in, String key, int def, int min, int max) {
        Object v = in.get(key);
        if (v == null) return def;
        if (!(v instanceof Number n) || (v instanceof Double d && d != Math.rint(d))) throw ApiError.bad("invalid", key);
        long l = n.longValue();
        if (l < min || l > max) throw ApiError.bad("out_of_range", key, min, max);
        return (int) l;
    }

    public static boolean flag(Map<String, Object> in, String key, boolean def) {
        Object v = in.get(key);
        if (v == null) return def;
        if (!(v instanceof Boolean b)) throw ApiError.bad("invalid", key);
        return b;
    }

    private static String oneOf(Map<String, Object> in, String key, Set<String> allowed, String def) {
        Object v = in.get(key);
        if (v == null) {
            if (def == null) throw ApiError.bad("required", key);
            return def;
        }
        if (!(v instanceof String s) || !allowed.contains(s)) throw ApiError.bad("invalid", key);
        return s;
    }

    private static List<Object> tags(Map<String, Object> in, String key) {
        Object v = in.get(key);
        LinkedHashSet<String> out = new LinkedHashSet<>();
        if (v == null) return new ArrayList<>();
        if (!(v instanceof List<?> l)) throw ApiError.bad("invalid", key);
        if (l.size() > 20) throw ApiError.bad("too_many", key, 20);
        for (Object o : l) {
            if (!(o instanceof String s)) throw ApiError.bad("invalid", key);
            String t = s.strip();
            if (t.isEmpty()) continue;
            if (t.codePointCount(0, t.length()) > 32) throw ApiError.bad("too_long", key, 32);
            for (int i = 0; i < t.length(); i++) {
                char c = t.charAt(i);
                if (unsafeChar(c) || c == ',') throw ApiError.bad("invalid", key);
            }
            out.add(t);
        }
        return new ArrayList<>(out);
    }

    private static List<Object> idList(Map<String, Object> in, String key, int max) {
        Object v = in.get(key);
        LinkedHashSet<Long> out = new LinkedHashSet<>();
        if (v == null) return new ArrayList<>();
        if (!(v instanceof List<?> l)) throw ApiError.bad("invalid", key);
        if (l.size() > max) throw ApiError.bad("too_many", key, max);
        for (Object o : l) {
            if (!(o instanceof Number n) || n.longValue() <= 0) throw ApiError.bad("invalid", key);
            out.add(n.longValue());
        }
        return new ArrayList<>(out);
    }

    /** 校验 http/https URL，返回归一化后的字符串。 */
    public static String httpUrl(Map<String, Object> in, String key, boolean required) {
        Object v = in.get(key);
        if (v == null || (v instanceof String s0 && s0.isBlank())) {
            if (required) throw ApiError.bad("required", key);
            return "";
        }
        if (!(v instanceof String)) throw ApiError.bad("invalid", key);
        String s = ((String) v).strip();
        if (s.length() > 2000) throw ApiError.bad("too_long", key, 2000);
        try {
            URI u = new URI(s);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) throw ApiError.bad("invalid_url", key);
            if (u.getHost() == null || u.getHost().isEmpty()) throw ApiError.bad("invalid_url", key);
            if (u.getUserInfo() != null) throw ApiError.bad("invalid_url", key);
            return u.toString();
        } catch (java.net.URISyntaxException e) {
            throw ApiError.bad("invalid_url", key);
        }
    }

    private static Map<String, Object> headers(Map<String, Object> in, String key) {
        Object v = in.get(key);
        Map<String, Object> out = new LinkedHashMap<>();
        if (v == null) return out;
        if (!(v instanceof Map)) throw ApiError.bad("invalid", key);
        Map<String, Object> m = Json.asMap(v);
        if (m.size() > 20) throw ApiError.bad("too_many", key, 20);
        for (Map.Entry<String, Object> e : m.entrySet()) {
            String name = e.getKey().strip();
            if (!HEADER_NAME.matcher(name).matches()) throw ApiError.bad("invalid_header", key, name);
            if (RESTRICTED_HEADERS.contains(name.toLowerCase(Locale.ROOT))) throw ApiError.bad("restricted_header", key, name);
            if (!(e.getValue() instanceof String val)) throw ApiError.bad("invalid", key);
            if (val.length() > 2000) throw ApiError.bad("too_long", key, 2000);
            for (int i = 0; i < val.length(); i++) {
                char c = val.charAt(i);
                // 头的值只允许可见 ASCII 和空格 / 制表符，杜绝 CR/LF 注入
                if ((c < 0x20 && c != '\t') || c >= 0x7f) throw ApiError.bad("invalid_header", key, name);
            }
            out.put(name, val.strip());
        }
        return out;
    }

    private static String hostname(Map<String, Object> in, String key) {
        String h = text(in, key, 253, true);
        if (!HOSTNAME.matcher(h).matches()) throw ApiError.bad("invalid_host", key);
        return h;
    }

    // ---------- 监控 ----------

    public static Map<String, Object> monitor(Map<String, Object> in, Map<String, Object> existing, Config cfg, long now) {
        Map<String, Object> m = new LinkedHashMap<>();
        if (existing != null) {
            m.put("id", existing.get("id"));
            if (in.get("version") instanceof Number) m.put("version", in.get("version"));
        }
        m.put("name", text(in, "name", 100, true));
        String type = oneOf(in, "type", TYPES, existing == null ? null : Json.str(existing, "type"));
        if (existing != null && !type.equals(existing.get("type"))) throw ApiError.bad("type_immutable", "type");
        m.put("type", type);
        m.put("paused", existing != null && Json.bool(existing, "paused", false));
        m.put("intervalSec", range(in, "intervalSec", 60, cfg.minIntervalSec, 86400));
        m.put("timeoutSec", range(in, "timeoutSec", 10, 1, 120));
        m.put("retries", range(in, "retries", 2, 0, 10));
        m.put("tags", tags(in, "tags"));
        switch (type) {
            case "http" -> {
                m.put("url", httpUrl(in, "url", true));
                m.put("method", oneOf(in, "method", METHODS, "GET"));
                m.put("headers", headers(in, "headers"));
                Object b = in.get("body");
                if (b != null && !(b instanceof String)) throw ApiError.bad("invalid", "body");
                String body = b == null ? "" : (String) b;
                if (body.length() > 65536) throw ApiError.bad("too_long", "body", 65536);
                m.put("body", body);
                String es = text(in, "expectedStatus", 100, false);
                if (es.isEmpty()) es = "200-299";
                if (MonitorDef.parseStatus(es) == null) throw ApiError.bad("invalid_status_set", "expectedStatus");
                m.put("expectedStatus", es);
                String mode = oneOf(in, "keywordMode", Set.of("contains", "absent", "regex"), "contains");
                Object kw = in.get("keyword");
                if (kw != null && !(kw instanceof String)) throw ApiError.bad("invalid", "keyword");
                String keyword = kw == null ? "" : (String) kw;
                if (keyword.length() > 500) throw ApiError.bad("too_long", "keyword", 500);
                if (mode.equals("regex") && !keyword.isEmpty()) {
                    try { Pattern.compile(keyword); } catch (PatternSyntaxException e) { throw ApiError.bad("invalid_regex", "keyword"); }
                }
                m.put("keyword", keyword);
                m.put("keywordMode", mode);
                m.put("maxResponseMs", range(in, "maxResponseMs", 0, 0, 600_000));
                m.put("followRedirects", flag(in, "followRedirects", true));
                m.put("tlsVerify", flag(in, "tlsVerify", true));
                m.put("certWarnDays", range(in, "certWarnDays", 14, 0, 365));
            }
            case "tcp" -> {
                m.put("host", hostname(in, "host"));
                if (in.get("port") == null) throw ApiError.bad("required", "port");
                m.put("port", range(in, "port", 0, 1, 65535));
                m.put("maxResponseMs", range(in, "maxResponseMs", 0, 0, 600_000));
            }
            case "dns" -> {
                m.put("host", hostname(in, "host"));
                String ea = text(in, "expectedAddress", 64, false);
                if (!ea.isEmpty() && !ea.matches("^[0-9A-Fa-f:.]{2,45}$")) throw ApiError.bad("invalid_address", "expectedAddress");
                m.put("expectedAddress", ea);
            }
            default -> {
                m.put("graceSec", range(in, "graceSec", 60, 0, 86400));
                String tok = existing == null ? "" : Json.str(existing, "token", "");
                m.put("token", tok.isEmpty() ? Crypto.randomToken(18) : tok);
            }
        }
        m.put("createdAt", existing == null ? now : Json.lng(existing, "createdAt", now));
        m.put("resumedAt", existing == null ? now : Json.lng(existing, "resumedAt", now));
        m.put("updatedAt", now);
        if (existing != null && Json.bool(existing, "demo", false)) m.put("demo", true);
        return m;
    }

    // ---------- 通知渠道 ----------

    public static Map<String, Object> channel(Map<String, Object> in, Map<String, Object> existing) {
        Map<String, Object> m = new LinkedHashMap<>();
        if (existing != null) {
            m.put("id", existing.get("id"));
            if (in.get("version") instanceof Number) m.put("version", in.get("version"));
        }
        m.put("name", text(in, "name", 80, true));
        String type = oneOf(in, "type", Set.of("webhook", "slack", "file"), existing == null ? null : Json.str(existing, "type"));
        m.put("type", type);
        m.put("enabled", flag(in, "enabled", true));
        String lang = text(in, "lang", 5, false);
        if (!lang.isEmpty() && !pulsewatch.i18n.Msg.LANGS.contains(lang)) throw ApiError.bad("invalid", "lang");
        m.put("lang", lang);
        if (type.equals("file")) {
            String f = text(in, "file", 64, true);
            if (!FILENAME.matcher(f).matches()) throw ApiError.bad("invalid_filename", "file");
            m.put("file", f);
        } else {
            m.put("url", httpUrl(in, "url", true));
            if (type.equals("webhook")) m.put("headers", headers(in, "headers"));
        }
        m.put("createdAt", existing == null ? System.currentTimeMillis() : Json.lng(existing, "createdAt", 0));
        return m;
    }

    // ---------- 告警规则 ----------

    private static void scope(Map<String, Object> in, Map<String, Object> m, Set<Long> monitorIds) {
        String scope = oneOf(in, "scope", Set.of("all", "monitor", "tag"), "all");
        m.put("scope", scope);
        List<Object> ids = idList(in, "monitorIds", 500);
        List<Object> tg = tags(in, "tags");
        if (scope.equals("monitor")) {
            if (ids.isEmpty()) throw ApiError.bad("required", "monitorIds");
            for (Object id : ids) if (!monitorIds.contains(id)) throw ApiError.bad("unknown_monitor", "monitorIds");
        }
        if (scope.equals("tag") && tg.isEmpty()) throw ApiError.bad("required", "tags");
        m.put("monitorIds", scope.equals("monitor") ? ids : new ArrayList<>());
        m.put("tags", scope.equals("tag") ? tg : new ArrayList<>());
    }

    public static Map<String, Object> rule(Map<String, Object> in, Map<String, Object> existing, Set<Long> monitorIds,
            Set<Long> channelIds) {
        Map<String, Object> m = new LinkedHashMap<>();
        if (existing != null) {
            m.put("id", existing.get("id"));
            if (in.get("version") instanceof Number) m.put("version", in.get("version"));
        }
        m.put("name", text(in, "name", 80, true));
        m.put("enabled", flag(in, "enabled", true));
        scope(in, m, monitorIds);
        Map<String, Object> ev = Json.map(in, "events");
        if (ev == null) ev = new LinkedHashMap<>();
        Map<String, Object> events = new LinkedHashMap<>();
        boolean any = false;
        for (String k : List.of("down", "recovery", "cert", "slow")) {
            boolean b = flag(ev, k, false);
            events.put(k, b);
            any |= b;
        }
        if (!any) throw ApiError.bad("required", "events");
        m.put("events", events);
        m.put("slowMinutes", range(in, "slowMinutes", 5, 1, 1440));
        m.put("renotifyMinutes", range(in, "renotifyMinutes", 0, 0, 10080));
        List<Object> ch = idList(in, "channelIds", 50);
        if (ch.isEmpty()) throw ApiError.bad("required", "channelIds");
        for (Object id : ch) if (!channelIds.contains(id)) throw ApiError.bad("unknown_channel", "channelIds");
        m.put("channelIds", ch);
        return m;
    }

    // ---------- 维护窗口 ----------

    public static Map<String, Object> maintenance(Map<String, Object> in, Map<String, Object> existing, Set<Long> monitorIds) {
        Map<String, Object> m = new LinkedHashMap<>();
        if (existing != null) {
            m.put("id", existing.get("id"));
            if (in.get("version") instanceof Number) m.put("version", in.get("version"));
        }
        m.put("name", text(in, "name", 80, true));
        m.put("enabled", flag(in, "enabled", true));
        String type = oneOf(in, "type", Set.of("once", "weekly"), "once");
        m.put("type", type);
        String tz = text(in, "timezone", 64, true);
        try { ZoneId.of(tz); } catch (DateTimeException e) { throw ApiError.bad("invalid_timezone", "timezone"); }
        m.put("timezone", tz);
        try {
            if (type.equals("once")) {
                LocalDateTime s, e;
                try { s = LocalDateTime.parse(text(in, "start", 30, true)); } catch (DateTimeException ex) { throw ApiError.bad("invalid_datetime", "start"); }
                try { e = LocalDateTime.parse(text(in, "end", 30, true)); } catch (DateTimeException ex) { throw ApiError.bad("invalid_datetime", "end"); }
                if (!e.isAfter(s)) throw ApiError.bad("end_before_start", "end");
                m.put("start", s.toString());
                m.put("end", e.toString());
            } else {
                List<Object> days = idList(in, "days", 7);
                if (days.isEmpty()) throw ApiError.bad("required", "days");
                for (Object d : days) if ((Long) d > 7) throw ApiError.bad("invalid", "days");
                m.put("days", days);
                LocalTime st;
                try { st = LocalTime.parse(text(in, "startTime", 8, true)); } catch (DateTimeException ex) { throw ApiError.bad("invalid_datetime", "startTime"); }
                m.put("startTime", st.toString());
                m.put("durationMin", range(in, "durationMin", 60, 1, 1440));
            }
        } catch (DateTimeException e) {
            throw ApiError.bad("invalid_datetime", "start");
        }
        scope(in, m, monitorIds);
        return m;
    }

    // ---------- 用户 ----------

    public static String username(Map<String, Object> in) {
        String u = text(in, "username", 32, true);
        if (!USERNAME.matcher(u).matches()) throw ApiError.bad("invalid_username", "username");
        return u;
    }

    public static String password(Map<String, Object> in, String key) {
        Object v = in.get(key);
        if (!(v instanceof String p) || p.isEmpty()) throw ApiError.bad("required", key);
        if (p.length() < 10) throw ApiError.bad("password_too_short", key, 10);
        if (p.length() > 200) throw ApiError.bad("too_long", key, 200);
        return p;
    }

    public static String role(Map<String, Object> in, String def) {
        return oneOf(in, "role", ROLES, def);
    }

    // ---------- 设置 ----------

    public static Map<String, Object> defaultSettings() {
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("instanceName", "PulseWatch");
        s.put("rawDays", 7);
        s.put("m1Days", 30);
        s.put("h1Days", 400);
        s.put("flapThreshold", 6);
        s.put("flapWindowSec", 600);
        s.put("notifyLang", "en");
        s.put("statusPage", Json.obj("enabled", false, "title", "Service Status", "description", "",
                "sections", new ArrayList<>()));
        return s;
    }

    public static Map<String, Object> settings(Map<String, Object> in, Map<String, Object> cur, Set<Long> monitorIds) {
        Map<String, Object> s = new LinkedHashMap<>(cur);
        if (in.containsKey("instanceName")) s.put("instanceName", text(in, "instanceName", 60, true));
        if (in.containsKey("rawDays")) s.put("rawDays", range(in, "rawDays", 7, 1, 90));
        if (in.containsKey("m1Days")) s.put("m1Days", range(in, "m1Days", 30, 1, 365));
        if (in.containsKey("h1Days")) s.put("h1Days", range(in, "h1Days", 400, 30, 1825));
        if (in.containsKey("flapThreshold")) s.put("flapThreshold", range(in, "flapThreshold", 6, 0, 50));
        if (in.containsKey("flapWindowSec")) s.put("flapWindowSec", range(in, "flapWindowSec", 600, 60, 86400));
        if (in.containsKey("notifyLang")) s.put("notifyLang", oneOf(in, "notifyLang", Set.copyOf(pulsewatch.i18n.Msg.LANGS), "en"));
        if (in.containsKey("statusPage")) {
            Map<String, Object> sp = Json.map(in, "statusPage");
            if (sp == null) throw ApiError.bad("invalid", "statusPage");
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("enabled", flag(sp, "enabled", false));
            out.put("title", text(sp, "title", 80, true));
            out.put("description", text(sp, "description", 500, false));
            List<Object> secs = new ArrayList<>();
            Object raw = sp.get("sections");
            if (raw != null && !(raw instanceof List)) throw ApiError.bad("invalid", "sections");
            List<Object> rl = raw == null ? new ArrayList<>() : Json.asList(raw);
            if (rl.size() > 20) throw ApiError.bad("too_many", "sections", 20);
            for (Object o : rl) {
                if (!(o instanceof Map)) throw ApiError.bad("invalid", "sections");
                Map<String, Object> sec = Json.asMap(o);
                List<Object> ids = idList(sec, "monitorIds", 200);
                ids.removeIf(id -> !monitorIds.contains(id));
                secs.add(Json.obj("name", text(sec, "name", 60, true), "monitorIds", ids));
            }
            out.put("sections", secs);
            s.put("statusPage", out);
        }
        return s;
    }
}
