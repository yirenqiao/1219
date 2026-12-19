package pulsewatch.alert;

import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.LinkedHashMap;
import java.util.Map;
import pulsewatch.core.MonitorDef;
import pulsewatch.i18n.Msg;
import pulsewatch.util.Json;

/** 构造通知内容（按渠道语言本地化）。 */
public final class Messages {
    private Messages() {}

    /** 把 "原因码: 细节" 翻译成人话。 */
    public static String reason(String lang, String message) {
        if (message == null || message.isEmpty()) return Msg.t(lang, "reason.unknown");
        int i = message.indexOf(':');
        String code = (i < 0 ? message : message.substring(0, i)).trim();
        String detail = i < 0 ? "" : message.substring(i + 1).trim();
        String key = "reason." + code;
        String base = Msg.has(key) ? Msg.t(lang, key) : message;
        if (!Msg.has(key)) return base;
        return detail.isEmpty() ? base : base + " (" + detail + ")";
    }

    public static String duration(long ms) {
        long s = Math.max(0, ms) / 1000;
        if (s < 60) return s + "s";
        if (s < 3600) return (s / 60) + "m " + (s % 60) + "s";
        if (s < 86400) return (s / 3600) + "h " + ((s % 3600) / 60) + "m";
        return (s / 86400) + "d " + ((s % 86400) / 3600) + "h";
    }

    private static String iso(long ms) {
        return Instant.ofEpochMilli(ms).truncatedTo(ChronoUnit.SECONDS).toString();
    }

    /**
     * 生成与渠道无关的通知负载。
     * event：down / recovery / cert / slow / test。
     */
    public static Map<String, Object> build(String event, MonitorDef m, String lastMessage, Map<String, Object> incident,
            long value, String lang, long now) {
        String l = Msg.normalize(lang);
        Map<String, Object> p = new LinkedHashMap<>();
        p.put("event", event);
        p.put("timestamp", iso(now));
        String title, text;
        switch (event) {
            case "down" -> {
                long since = incident == null ? now : Json.lng(incident, "startedAt", now);
                title = Msg.t(l, "notify.down.title", m.name);
                text = Msg.t(l, "notify.down.body", m.name, m.target(), reason(l, lastMessage), iso(since));
            }
            case "recovery" -> {
                long dur = incident == null ? 0 : Json.lng(incident, "durationMs", 0);
                title = Msg.t(l, "notify.recovery.title", m.name);
                text = Msg.t(l, "notify.recovery.body", m.name, m.target(), duration(dur));
            }
            case "cert" -> {
                title = Msg.t(l, "notify.cert.title", m.name);
                text = Msg.t(l, "notify.cert.body", m.name, m.target(), value);
            }
            case "slow" -> {
                title = Msg.t(l, "notify.slow.title", m.name);
                text = Msg.t(l, "notify.slow.body", m.name, m.target(), value);
            }
            default -> {
                title = Msg.t(l, "notify.test.title");
                text = Msg.t(l, "notify.test.body");
            }
        }
        p.put("title", title);
        p.put("message", text);
        if (m != null) {
            p.put("monitor", Json.obj("id", m.id, "name", m.name, "type", m.type, "target", m.target(),
                    "tags", new java.util.ArrayList<Object>(m.tags)));
        }
        if (incident != null) {
            p.put("incident", Json.obj("id", incident.get("id"), "startedAt", iso(Json.lng(incident, "startedAt", now)),
                    "durationSec", Json.lng(incident, "durationMs", 0) / 1000));
        }
        return p;
    }
}
