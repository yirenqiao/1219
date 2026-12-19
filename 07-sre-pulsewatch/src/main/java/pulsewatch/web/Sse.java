package pulsewatch.web;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import pulsewatch.core.EventBus;
import pulsewatch.util.Json;

/** Server-Sent Events：把引擎事件实时推给已登录的浏览器。 */
public final class Sse {
    private static final int MAX_CLIENTS = 100;
    private static final String CLOSE = "\u0000close";
    private final Set<LinkedBlockingQueue<String>> clients = ConcurrentHashMap.newKeySet();
    private volatile boolean closed;

    public Sse(EventBus bus) {
        bus.subscribe(this::broadcast);
    }

    private void broadcast(String type, Map<String, Object> data) {
        if (clients.isEmpty()) return;
        String frame = "event: " + type + "\ndata: " + Json.write(data) + "\n\n";
        for (LinkedBlockingQueue<String> q : clients) q.offer(frame); // 队列满则丢弃，慢客户端不能拖累别人
    }

    public int clientCount() { return clients.size(); }

    /** 进入事件流，直到客户端断开、会话失效或服务关闭。返回 false 表示连接数已满。 */
    public boolean serve(Ctx c, BooleanSupplier stillValid) throws IOException {
        if (closed || clients.size() >= MAX_CLIENTS) return false;
        LinkedBlockingQueue<String> q = new LinkedBlockingQueue<>(500);
        clients.add(q);
        c.ex.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
        c.ex.getResponseHeaders().set("Cache-Control", "no-store");
        c.ex.getResponseHeaders().set("X-Accel-Buffering", "no");
        c.status = 200;
        c.ex.sendResponseHeaders(200, 0);
        try (OutputStream os = c.ex.getResponseBody()) {
            os.write("retry: 3000\n: connected\n\n".getBytes(StandardCharsets.UTF_8));
            os.flush();
            while (!closed) {
                String f = q.poll(15, TimeUnit.SECONDS);
                if (f == null) {
                    if (!stillValid.getAsBoolean()) break;
                    f = ": ping\n\n";
                } else if (f.equals(CLOSE)) {
                    break;
                }
                os.write(f.getBytes(StandardCharsets.UTF_8));
                os.flush();
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (IOException e) {
            // 客户端断开
        } finally {
            clients.remove(q);
        }
        return true;
    }

    public void close() {
        closed = true;
        for (LinkedBlockingQueue<String> q : clients) {
            q.clear();
            q.offer(CLOSE);
        }
    }
}
