package pulsewatch.alert;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import pulsewatch.core.MonitorDef;
import pulsewatch.core.NetPolicy;
import pulsewatch.store.DocStore;
import pulsewatch.util.Json;
import pulsewatch.util.Log;
import pulsewatch.util.TimeSource;

/**
 * 通知投递：每条投递记在投递日志里，失败按指数退避重试，重启后未完成的会继续。
 * 渠道类型：webhook（通用 JSON）、slack（Slack 兼容负载）、file（追加到数据目录下的文件）。
 */
public final class Notifier {

    /** 实际发送动作，测试可替换。失败时抛异常。 */
    public interface Sender {
        void send(Map<String, Object> channel, Map<String, Object> payload) throws Exception;
    }

    private static final int MAX_LOG = 1000;
    private final DocStore ops;
    private final DocStore meta;
    private final TimeSource clock;
    private volatile Sender sender;
    private volatile long backoffBaseMs = 10_000;
    private volatile int maxAttempts = 5;
    private volatile boolean running;
    private Thread worker;

    public Notifier(DocStore meta, DocStore ops, TimeSource clock, NetPolicy policy, Path notifyDir) {
        this.meta = meta;
        this.ops = ops;
        this.clock = clock;
        this.sender = new DefaultSender(policy, notifyDir);
    }

    public void setSender(Sender s) { this.sender = s; }

    public void setBackoff(long baseMs, int attempts) {
        this.backoffBaseMs = baseMs;
        this.maxAttempts = attempts;
    }

    public synchronized void start() {
        if (running) return;
        running = true;
        worker = Thread.ofPlatform().daemon().name("pw-notifier").start(() -> {
            while (running) {
                try {
                    processDue(clock.now());
                    Thread.sleep(500);
                } catch (InterruptedException e) {
                    return;
                } catch (RuntimeException e) {
                    Log.error("notifier loop error", e);
                }
            }
        });
    }

    public synchronized void stop() {
        running = false;
        if (worker != null) worker.interrupt();
    }

    /** 加入投递队列，返回投递记录 id。 */
    public long enqueue(Map<String, Object> channel, Map<String, Object> payload, String event, MonitorDef m, long ruleId) {
        Map<String, Object> d = base(channel, event, m, ruleId);
        d.put("status", "pending");
        d.put("attempts", 0);
        d.put("nextAttemptAt", clock.now());
        d.put("payload", payload);
        return save(d);
    }

    /** 记录一条被抑制（维护窗口 / 抖动）的通知，便于事后追查"为什么没收到"。 */
    public long logSuppressed(String event, MonitorDef m, long ruleId, String reason) {
        Map<String, Object> d = base(null, event, m, ruleId);
        d.put("status", "suppressed");
        d.put("reason", reason);
        d.put("attempts", 0);
        return save(d);
    }

    private Map<String, Object> base(Map<String, Object> channel, String event, MonitorDef m, long ruleId) {
        Map<String, Object> d = new LinkedHashMap<>();
        d.put("createdAt", clock.now());
        d.put("event", event);
        d.put("monitorId", m == null ? 0 : m.id);
        d.put("monitorName", m == null ? "" : m.name);
        d.put("channelId", channel == null ? 0 : Json.lng(channel, "id", 0));
        d.put("channelName", channel == null ? "" : Json.str(channel, "name", ""));
        d.put("ruleId", ruleId);
        return d;
    }

    private long save(Map<String, Object> d) {
        try {
            synchronized (ops) {
                Map<String, Object> s = ops.put("deliveries", d, false);
                ops.trim("deliveries", MAX_LOG, x -> {
                    String st = Json.str(x, "status", "");
                    return !st.equals("pending") && !st.equals("retrying");
                });
                return Json.lng(s, "id", 0);
            }
        } catch (IOException e) {
            Log.error("cannot record delivery", e);
            return 0;
        }
    }

    /** 处理所有到期的投递（公开以便测试用假时钟驱动）。 */
    public void processDue(long now) {
        List<Map<String, Object>> due = new ArrayList<>();
        for (Map<String, Object> d : ops.list("deliveries")) {
            String st = Json.str(d, "status", "");
            if ((st.equals("pending") || st.equals("retrying")) && Json.lng(d, "nextAttemptAt", 0) <= now) due.add(d);
        }
        for (Map<String, Object> d : due) attempt(d, now);
    }

    private void attempt(Map<String, Object> d, long now) {
        int attempts = Json.integer(d, "attempts", 0) + 1;
        d.put("attempts", attempts);
        Map<String, Object> ch = meta.get("channels", Json.lng(d, "channelId", 0));
        String err = null;
        if (ch == null) {
            err = "channel deleted";
            attempts = maxAttempts;
        } else {
            try {
                sender.send(ch, Json.map(d, "payload"));
            } catch (Exception e) {
                err = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                if (err.length() > 200) err = err.substring(0, 200);
            }
        }
        if (err == null) {
            d.put("status", "sent");
            d.put("sentAt", now);
            d.put("lastError", "");
        } else {
            d.put("lastError", err);
            if (attempts >= maxAttempts) {
                d.put("status", "failed");
            } else {
                d.put("status", "retrying");
                d.put("nextAttemptAt", now + backoffBaseMs * (1L << Math.min(20, attempts - 1)));
            }
        }
        try {
            ops.put("deliveries", d, false);
        } catch (IOException | RuntimeException e) {
            Log.error("cannot update delivery", e);
        }
    }

    /** 立即发送一条测试通知（不进队列、不重试），返回 null 表示成功，否则是错误信息。 */
    public String sendTest(Map<String, Object> channel, String lang) {
        Map<String, Object> payload = Messages.build("test", null, "", null, 0, lang, clock.now());
        payload.put("test", true);
        String err = null;
        try {
            sender.send(channel, payload);
        } catch (Exception e) {
            err = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
        }
        Map<String, Object> d = base(channel, "test", null, 0);
        d.put("status", err == null ? "sent" : "failed");
        d.put("attempts", 1);
        d.put("lastError", err == null ? "" : err);
        if (err == null) d.put("sentAt", clock.now());
        save(d);
        return err;
    }

    /** 默认发送器。 */
    public static final class DefaultSender implements Sender {
        private final NetPolicy policy;
        private final Path dir;
        private final HttpClient http = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                .version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(5)).build();

        public DefaultSender(NetPolicy policy, Path dir) {
            this.policy = policy;
            this.dir = dir;
        }

        @Override
        public void send(Map<String, Object> ch, Map<String, Object> payload) throws Exception {
            String type = Json.str(ch, "type", "");
            if (type.equals("file")) {
                String name = Json.str(ch, "file", "");
                // 再次校验文件名，确保只会写到通知目录内
                if (!name.matches("^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$")) throw new IOException("invalid file name");
                Files.createDirectories(dir);
                Files.writeString(dir.resolve(name), Json.write(payload) + "\n", StandardCharsets.UTF_8,
                        StandardOpenOption.CREATE, StandardOpenOption.APPEND);
                return;
            }
            URI uri = URI.create(Json.str(ch, "url", ""));
            try {
                policy.resolve(uri.getHost());
            } catch (NetPolicy.Blocked e) {
                throw new IOException("target blocked by network policy");
            }
            Object body = payload;
            if (type.equals("slack")) body = slackPayload(payload);
            HttpRequest.Builder b = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json; charset=utf-8")
                    .header("User-Agent", "PulseWatch/" + pulsewatch.core.Version.VERSION)
                    .POST(HttpRequest.BodyPublishers.ofString(Json.write(body), StandardCharsets.UTF_8));
            Map<String, Object> hs = Json.map(ch, "headers");
            if (hs != null) for (var e : hs.entrySet()) b.header(e.getKey(), String.valueOf(e.getValue()));
            HttpResponse<Void> r = http.send(b.build(), HttpResponse.BodyHandlers.discarding());
            if (r.statusCode() / 100 != 2) throw new IOException("HTTP " + r.statusCode());
        }

        static Map<String, Object> slackPayload(Map<String, Object> p) {
            String event = Json.str(p, "event", "");
            String color = switch (event) {
                case "down" -> "#d92d20";
                case "recovery" -> "#12b76a";
                case "test" -> "#2e90fa";
                default -> "#f79009";
            };
            String title = Json.str(p, "title", "");
            String text = Json.str(p, "message", "");
            List<Object> att = new ArrayList<>();
            att.add(Json.obj("color", color, "title", title, "text", text, "footer", "PulseWatch",
                    "ts", System.currentTimeMillis() / 1000));
            return Json.obj("text", title, "attachments", att);
        }
    }
}
