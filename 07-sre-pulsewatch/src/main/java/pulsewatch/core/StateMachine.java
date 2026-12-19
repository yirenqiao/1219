package pulsewatch.core;

import java.util.EnumSet;
import pulsewatch.store.CheckResult;

/**
 * 监控状态机（纯逻辑，不做 IO，便于用假时钟测试）。
 *
 * 规则：
 *  - 连续失败次数超过 retries 才确认为 down（retries=0 表示首次失败即 down）；
 *  - 任意一次成功即恢复为 up / degraded；
 *  - 在 flapWindowMs 内 up↔down 转换次数达到 flapThreshold 时标记为抖动（flapping），
 *    窗口内转换次数降下来后解除。
 */
public final class StateMachine {
    private StateMachine() {}

    public enum Event { WENT_DOWN, RECOVERED, FLAP_START, FLAP_END }

    public static EnumSet<Event> apply(MonitorState st, CheckResult r, int retries, int flapThreshold, long flapWindowMs) {
        EnumSet<Event> ev = EnumSet.noneOf(Event.class);
        long now = r.ts();
        st.lastCheckAt = now;
        st.lastLatency = r.latencyMs();
        st.lastCode = r.code();
        st.lastMessage = r.message() == null ? "" : r.message();
        String prev = st.status;
        if (r.status() == CheckResult.DOWN) {
            if (st.failures == 0) st.firstFailureAt = now;
            st.failures++;
            if (!prev.equals("down") && st.failures > retries) {
                st.status = "down";
                st.since = now;
                st.transitions.add(now);
                ev.add(Event.WENT_DOWN);
            }
        } else {
            st.failures = 0;
            st.firstFailureAt = 0;
            String next = r.status() == CheckResult.DEGRADED ? "degraded" : "up";
            if (prev.equals("down")) {
                st.transitions.add(now);
                ev.add(Event.RECOVERED);
            }
            if (!prev.equals(next)) {
                st.status = next;
                st.since = now;
            }
        }
        // 抖动判定：只看窗口内的转换；时钟回拨时把"未来"的记录也清掉
        st.transitions.removeIf(t -> t > now || now - t > flapWindowMs);
        boolean flap = flapThreshold > 0 && st.transitions.size() >= flapThreshold;
        if (flap && !st.flapping) { st.flapping = true; ev.add(Event.FLAP_START); }
        else if (!flap && st.flapping) { st.flapping = false; ev.add(Event.FLAP_END); }
        return ev;
    }
}
