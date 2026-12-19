package pulsewatch.core;

import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.BiConsumer;

/** 进程内事件总线：引擎发布状态变化，SSE 等订阅者接收。 */
public final class EventBus {
    private final CopyOnWriteArrayList<BiConsumer<String, Map<String, Object>>> subs = new CopyOnWriteArrayList<>();

    public void subscribe(BiConsumer<String, Map<String, Object>> s) { subs.add(s); }
    public void unsubscribe(BiConsumer<String, Map<String, Object>> s) { subs.remove(s); }

    public void publish(String type, Map<String, Object> data) {
        for (BiConsumer<String, Map<String, Object>> s : subs) {
            try {
                s.accept(type, data);
            } catch (RuntimeException e) {
                // 订阅者出错不能影响发布方
            }
        }
    }
}
