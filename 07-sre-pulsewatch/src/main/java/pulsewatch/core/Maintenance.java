package pulsewatch.core;

import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;

/**
 * 维护窗口计算。
 *  - once：start / end 是所选时区的本地时间（yyyy-MM-ddTHH:mm）；
 *  - weekly：days（1=周一 … 7=周日）+ startTime（HH:mm）+ durationMin，按所选时区的墙上时间开始，
 *    持续时间按实际流逝的分钟计算（跨夏令时切换时结束的墙上时间会相应偏移）。
 * 夏令时"不存在"的本地时间会顺延到切换之后；"重复"的本地时间取较早的那次。
 */
public final class Maintenance {
    private Maintenance() {}

    public static boolean active(Map<String, Object> w, long nowMs) {
        if (!Json.bool(w, "enabled", true)) return false;
        try {
            ZoneId zone = ZoneId.of(Json.str(w, "timezone", "UTC"));
            Instant now = Instant.ofEpochMilli(nowMs);
            if ("weekly".equals(Json.str(w, "type", "once"))) {
                LocalTime st = LocalTime.parse(Json.str(w, "startTime", "00:00"));
                int dur = Json.integer(w, "durationMin", 60);
                List<Object> days = Json.list(w, "days");
                LocalDate today = now.atZone(zone).toLocalDate();
                // 窗口最长 24 小时，所以只需看今天和之前两天开始的那几次
                for (int back = 0; back <= 2; back++) {
                    LocalDate d = today.minusDays(back);
                    if (!containsDay(days, d.getDayOfWeek().getValue())) continue;
                    Instant s = ZonedDateTime.of(d, st, zone).toInstant();
                    Instant e = s.plusSeconds(dur * 60L);
                    if (!now.isBefore(s) && now.isBefore(e)) return true;
                }
                return false;
            }
            Instant s = ZonedDateTime.of(LocalDateTime.parse(Json.str(w, "start", "")), zone).toInstant();
            Instant e = ZonedDateTime.of(LocalDateTime.parse(Json.str(w, "end", "")), zone).toInstant();
            return !now.isBefore(s) && now.isBefore(e);
        } catch (DateTimeException e) {
            return false;
        }
    }

    private static boolean containsDay(List<Object> days, int d) {
        for (Object o : days) if (o instanceof Number n && n.intValue() == d) return true;
        return false;
    }

    /** 窗口是否覆盖某个监控：scope 为 all、指定监控或指定标签。 */
    public static boolean covers(Map<String, Object> w, MonitorDef m) {
        return scopeMatches(w, m);
    }

    /** 通用的作用范围匹配（维护窗口和告警规则共用）。 */
    public static boolean scopeMatches(Map<String, Object> o, MonitorDef m) {
        String scope = Json.str(o, "scope", "all");
        if (scope.equals("all")) return true;
        if (scope.equals("monitor")) {
            for (Object id : Json.list(o, "monitorIds")) if (id instanceof Number n && n.longValue() == m.id) return true;
            return false;
        }
        if (scope.equals("tag")) {
            for (String t : Json.strList(o, "tags")) if (m.tags.contains(t)) return true;
            return false;
        }
        return false;
    }
}
