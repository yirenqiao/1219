package pulsewatch.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import pulsewatch.util.Json;

/** 监控项的运行时状态。所有字段的读写都在该对象的锁内进行。 */
public final class MonitorState {
    public String status = "unknown";
    public long since;
    public int failures;
    public long firstFailureAt;
    public long lastCheckAt;
    public int lastLatency = -1;
    public int lastCode = -1;
    public String lastMessage = "";
    public int certDays = -1;
    public long certNotAfter;
    public long lastHeartbeatAt;
    public long lastMissAt;
    public boolean flapping;
    public final List<Long> transitions = new ArrayList<>();
    public long openIncidentId;
    public long slowSince;

    public synchronized Map<String, Object> toMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("status", status);
        m.put("since", since);
        m.put("failures", failures);
        m.put("firstFailureAt", firstFailureAt);
        m.put("lastCheckAt", lastCheckAt);
        m.put("lastLatency", lastLatency);
        m.put("lastCode", lastCode);
        m.put("lastMessage", lastMessage);
        m.put("certDays", certDays);
        m.put("certNotAfter", certNotAfter);
        m.put("lastHeartbeatAt", lastHeartbeatAt);
        m.put("flapping", flapping);
        m.put("transitions", new ArrayList<Object>(transitions));
        m.put("openIncidentId", openIncidentId);
        m.put("slowSince", slowSince);
        return m;
    }

    public static MonitorState fromMap(Map<String, Object> m) {
        MonitorState s = new MonitorState();
        if (m == null) return s;
        s.status = Json.str(m, "status", "unknown");
        s.since = Json.lng(m, "since", 0);
        s.failures = Json.integer(m, "failures", 0);
        s.firstFailureAt = Json.lng(m, "firstFailureAt", 0);
        s.lastCheckAt = Json.lng(m, "lastCheckAt", 0);
        s.lastLatency = Json.integer(m, "lastLatency", -1);
        s.lastCode = Json.integer(m, "lastCode", -1);
        s.lastMessage = Json.str(m, "lastMessage", "");
        s.certDays = Json.integer(m, "certDays", -1);
        s.certNotAfter = Json.lng(m, "certNotAfter", 0);
        s.lastHeartbeatAt = Json.lng(m, "lastHeartbeatAt", 0);
        s.flapping = Json.bool(m, "flapping", false);
        for (Object o : Json.list(m, "transitions")) if (o instanceof Number n) s.transitions.add(n.longValue());
        s.openIncidentId = Json.lng(m, "openIncidentId", 0);
        s.slowSince = Json.lng(m, "slowSince", 0);
        return s;
    }
}
