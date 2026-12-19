package pulsewatch.alert;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import pulsewatch.core.Maintenance;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.MonitorState;
import pulsewatch.store.DocStore;
import pulsewatch.util.Json;

/**
 * 告警规则求值。规则按监控 / 标签 / 全部匹配，事件有四种：
 *  down（确认宕机）、recovery（恢复）、cert（证书即将到期，每 24 小时最多一次）、
 *  slow（连续慢响应达到 N 分钟，每段慢响应只发一次）。
 * 宕机未确认（ack）时按 renotifyMinutes 重复提醒；维护窗口内的事件只记录不发送。
 */
public final class AlertEngine {
    private static final long DAY = 86_400_000L;
    private final DocStore meta;
    private final DocStore ops;
    private final Notifier notifier;
    /** 去重状态：键 → 上次发送时间（或慢响应段的起点）。 */
    private final Map<String, Long> sent = new ConcurrentHashMap<>();
    private volatile boolean dirty;

    public AlertEngine(DocStore meta, DocStore ops, Notifier notifier) {
        this.meta = meta;
        this.ops = ops;
        this.notifier = notifier;
        for (Map.Entry<String, Object> e : ops.section("alertState").entrySet()) {
            if (e.getValue() instanceof Number n) sent.put(e.getKey(), n.longValue());
        }
    }

    /** 把去重状态写回存储（由后台任务定期调用）。 */
    public void persist(long now) throws IOException {
        if (!dirty) return;
        dirty = false;
        sent.values().removeIf(v -> now - v > 40 * DAY);
        ops.setSection("alertState", new LinkedHashMap<String, Object>(sent), false);
    }

    private String lang(Map<String, Object> channel) {
        String l = Json.str(channel, "lang", "");
        return l.isEmpty() ? Json.str(meta.section("settings"), "notifyLang", "en") : l;
    }

    public boolean inMaintenance(MonitorDef m, long now) {
        for (Map<String, Object> w : meta.list("maintenance")) {
            if (Maintenance.covers(w, m) && Maintenance.active(w, now)) return true;
        }
        return false;
    }

    private boolean matches(Map<String, Object> rule, MonitorDef m, String event) {
        if (!Json.bool(rule, "enabled", true)) return false;
        if (!Json.bool(Json.map(rule, "events"), event, false)) return false;
        return Maintenance.scopeMatches(rule, m);
    }

    private void dispatch(Map<String, Object> rule, String event, MonitorDef m, String lastMessage,
            Map<String, Object> incident, long value, long now, String suppressReason) {
        long ruleId = Json.lng(rule, "id", 0);
        if (suppressReason != null) {
            notifier.logSuppressed(event, m, ruleId, suppressReason);
            return;
        }
        for (Object cid : Json.list(rule, "channelIds")) {
            if (!(cid instanceof Number n)) continue;
            Map<String, Object> ch = meta.get("channels", n.longValue());
            if (ch == null || !Json.bool(ch, "enabled", true)) continue;
            notifier.enqueue(ch, Messages.build(event, m, lastMessage, incident, value, lang(ch), now), event, m, ruleId);
        }
    }

    public void onDown(MonitorDef m, MonitorState st, Map<String, Object> incident, long now, boolean flapping) {
        String sup = flapping ? "flapping" : inMaintenance(m, now) ? "maintenance" : null;
        for (Map<String, Object> rule : meta.list("rules")) {
            if (!matches(rule, m, "down")) continue;
            dispatch(rule, "down", m, st.lastMessage, incident, 0, now, sup);
            if (incident != null) {
                sent.put("down|" + rule.get("id") + "|" + incident.get("id"), now);
                dirty = true;
            }
        }
    }

    public void onRecovery(MonitorDef m, MonitorState st, Map<String, Object> incident, long now, boolean flapping) {
        String sup = flapping ? "flapping" : inMaintenance(m, now) ? "maintenance" : null;
        for (Map<String, Object> rule : meta.list("rules")) {
            if (!matches(rule, m, "recovery")) continue;
            dispatch(rule, "recovery", m, st.lastMessage, incident, 0, now, sup);
        }
    }

    /** 每次检查结果后调用：处理证书到期和持续慢响应。 */
    public void onResult(MonitorDef m, MonitorState st, long now) {
        boolean certDue = st.certDays >= 0 && m.certWarnDays > 0 && st.certDays <= m.certWarnDays;
        boolean slow = st.slowSince > 0;
        if (!certDue && !slow) return;
        Boolean maint = null;
        for (Map<String, Object> rule : meta.list("rules")) {
            Object rid = rule.get("id");
            if (certDue && matches(rule, m, "cert")) {
                String key = "cert|" + rid + "|" + m.id;
                Long last = sent.get(key);
                if (last == null || now - last >= DAY || now < last) {
                    if (maint == null) maint = inMaintenance(m, now);
                    dispatch(rule, "cert", m, st.lastMessage, null, st.certDays, now, maint ? "maintenance" : null);
                    sent.put(key, now);
                    dirty = true;
                }
            }
            if (slow && matches(rule, m, "slow")) {
                int minutes = Json.integer(rule, "slowMinutes", 5);
                String key = "slow|" + rid + "|" + m.id;
                Long episode = sent.get(key);
                if (now - st.slowSince >= minutes * 60_000L && (episode == null || episode != st.slowSince)) {
                    if (maint == null) maint = inMaintenance(m, now);
                    dispatch(rule, "slow", m, st.lastMessage, null, minutes, now, maint ? "maintenance" : null);
                    sent.put(key, st.slowSince);
                    dirty = true;
                }
            }
        }
    }

    /** 周期调用：对未确认的进行中事件按规则重复提醒。 */
    public void tick(long now, java.util.function.LongFunction<MonitorDef> defs,
            java.util.function.LongFunction<MonitorState> states) {
        for (Map<String, Object> inc : ops.list("incidents")) {
            if (!"open".equals(Json.str(inc, "status", "")) || Json.lng(inc, "ackAt", 0) > 0) continue;
            MonitorDef m = defs.apply(Json.lng(inc, "monitorId", 0));
            if (m == null || m.paused) continue;
            MonitorState st = states.apply(m.id);
            if (st == null || !"down".equals(st.status) || st.flapping) continue;
            for (Map<String, Object> rule : meta.list("rules")) {
                int every = Json.integer(rule, "renotifyMinutes", 0);
                if (every <= 0 || !matches(rule, m, "down")) continue;
                String key = "down|" + rule.get("id") + "|" + inc.get("id");
                Long last = sent.get(key);
                if (last == null) last = Json.lng(inc, "startedAt", now);
                if (now - last >= every * 60_000L) {
                    dispatch(rule, "down", m, st.lastMessage, inc, 0, now, inMaintenance(m, now) ? "maintenance" : null);
                    sent.put(key, now);
                    dirty = true;
                }
            }
        }
    }
}
